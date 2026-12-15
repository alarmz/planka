"""Planka adapter (ADR-0003, ADR-0010 §3-§4): projection, webhook inbox processing, reconcile.

- Projection: the managed card of a task lives in the list implied by the task state (projected_list). Engine
  state is authoritative; Planka is a projection plus a source of human *intents* (drag to Ready).
- Webhooks are hints: dedup by sha256(canonical body) on receipt, then always re-fetch the card from Planka.
- Echo suppression: events whose user is the Engine's service user are recorded and ignored.
- Reconcile never issues commands; it only restores projections (a lost Ready-drag must be redone by a human).
- No DB lock is held while calling Planka.
"""
from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any

from cc_engine.adapters.planka import cardnotes
from cc_engine.adapters.planka.client import Planka, PlankaError
from cc_engine.db.conn import must, tx
from cc_engine.domain import access, deps, service
from cc_engine.domain.errors import ApiError

log = logging.getLogger("cc_engine.planka")

MARKER = cardnotes.MARKER
READ_CONCURRENCY = 8  # parallel Planka board reads per reconcile pass
DONE_REJECT = ("Command Center：此卡片是受管任務（目前狀態 {state}），尚未通過審查與驗收，不能移到 Done；已移回 {list}。"
               "只有通過驗收與受保護合併的任務才會由系統移到 Done。")


def projected_list(state: str) -> str:
    if state in ("DRAFT", "WAIT_APPROVAL", "HOLD", "BLOCKED"):
        return "backlog"
    if state == "READY":
        return "ready"
    if state in ("LEASED", "RUNNING", "CANCEL_REQUESTED", "RECOVERY_PENDING"):
        return "running"
    if state == "DONE":
        return "done"
    return "review"


def _parse(ts: str | None) -> datetime | None:
    return datetime.fromisoformat(ts.replace("Z", "+00:00")) if ts else None


class PlankaSync:
    def __init__(self, dsn: str, planka: Planka, grace_s: float = 15.0, public_url: str | None = None) -> None:
        self.dsn, self.pk, self.grace_s = dsn, planka, grace_s
        self.public_url = (public_url or "").rstrip("/") or None  # SPEC §3.2: the card links to the Command Center task page
        self._service_user_id: str | None = None

    def service_user_id(self) -> str:
        if self._service_user_id is None:
            self._service_user_id = str(self.pk.me()["id"])
        return self._service_user_id

    # ------------------------------------------------------------------ projection
    def _task_binding(self, task_id: Any) -> tuple[dict[str, Any], dict[str, Any]] | None:
        with tx(self.dsn) as conn:
            row = conn.execute("""select t.*, b.board_id, b.list_mapping from engine.tasks t join engine.board_bindings b on b.project_id = t.project_id
                                  where t.id = %s""", [task_id]).fetchone()
        return (row, dict(row["list_mapping"])) if row else None

    def project_task(self, task_id: Any) -> str:
        found = self._task_binding(task_id)
        if not found:
            return "unbound"
        t, lists = found
        if t["card_state"] == "deleted":
            return "card_deleted"  # waiting for the owner's decision (restore / cancel): never re-created on our own
        want = lists[projected_list(t["state"])]
        if t["planka_card_id"] is None:
            card = self._find_marked(t["board_id"], str(t["id"])) or self.pk.create_card(want, t["title"], self._description(t))
            with tx(self.dsn) as conn:
                conn.execute("update engine.tasks set planka_card_id = %s where id = %s and planka_card_id is null", [card["id"], t["id"]])
            if card["listId"] != want:
                self.pk.move_card(card["id"], want)
            return "created"
        try:
            card = self.pk.card(t["planka_card_id"])
        except PlankaError as e:
            if e.status == 404:  # deleted in Planka: a traceable attention + owner decision, never silently recreated
                self._card_gone(t["id"], str(t["planka_card_id"]), "planka_404")
                return "card_missing"
            raise
        link = self._link(t)
        if link and link not in (card.get("description") or "") and cardnotes.is_marked(card.get("description"), str(t["id"])):
            self.pk.set_description(card["id"], self._description(t))  # cards made before the link existed get it once
        if card["listId"] != want:
            self.pk.move_card(card["id"], want)
            return "moved"
        return "ok"

    def _link(self, t: dict[str, Any]) -> str | None:
        return f"{self.public_url}/projects/{t['project_id']}/tasks/{t['id']}" if self.public_url else None

    def _description(self, t: dict[str, Any]) -> str:
        return cardnotes.description(str(t["id"]), self._link(t))

    def post_notes(self, events: list[dict[str, Any]]) -> int:
        """One short comment per stage result on the task's card (SPEC §3.2); deduplicated by the outbox event id."""
        posted, seen = 0, {}
        for e in events:
            with tx(self.dsn) as conn:
                t = conn.execute("select * from engine.tasks where id = %s", [e["aggregate_id"]]).fetchone()
                if not t or not t["planka_card_id"] or t["card_state"] == "deleted":
                    continue
                facts: dict[str, Any] = {"candidate_sha": t.get("candidate_sha"), "merge_result": t.get("merge_result")}
                for stage in ("review", "validation"):
                    a = conn.execute("""select verdict, findings from engine.attempts where task_id = %s and stage_kind = %s
                                        and state = 'succeeded' order by seq desc limit 1""", [t["id"], stage]).fetchone()
                    if a:
                        facts[stage] = {"verdict": a["verdict"], "findings": list(a["findings"] or [])}
            text = cardnotes.note({"event_id": str(e["event_id"]), "payload": dict(e["payload"] or {})}, facts, self._link(t))
            if text is None:
                continue
            card_id = str(t["planka_card_id"])
            if card_id not in seen:
                seen[card_id] = self.pk.comments(card_id)
            if cardnotes.already_posted(seen[card_id], str(e["event_id"])):
                continue
            try:
                self.pk.comment(card_id, text)
            except PlankaError as err:
                if err.status is not None and 400 <= err.status < 500:  # refused for good: never block the projection on a note
                    log.warning("card note for event %s refused by Planka: HTTP %s", e["event_id"], err.status)
                    continue
                raise  # Planka unavailable: the outbox batch stays unpublished and is retried (dedup by marker)
            seen[card_id].append({"text": text})
            posted += 1
        return posted

    def _card_gone(self, task_id: Any, card_id: str, source: str) -> bool:
        with tx(self.dsn) as conn:
            return deps.card_deleted(conn, task_id, card_id, source)

    def _find_marked(self, board_id: str, task_id: str) -> dict[str, Any] | None:
        """Crash between 'card created' and 'id stored' must not create a second card: look for our marker first."""
        cards = self.pk.board(board_id)["included"]["cards"]
        return next((c for c in cards if cardnotes.is_marked(c.get("description"), task_id)), None)

    def publish_outbox(self, limit: int = 100) -> int:
        with tx(self.dsn) as conn:
            rows = conn.execute("""select event_id, aggregate_id, type, payload from engine.outbox where published_at is null
                                   order by created_at, event_id limit %s""", [limit]).fetchall()
        tasks = list(dict.fromkeys(r["aggregate_id"] for r in rows if r["type"].startswith("task.")))
        for task_id in tasks:
            self.project_task(task_id)
        self.post_notes([r for r in rows if r["type"] == "task.transitioned"])
        if rows:
            with tx(self.dsn) as conn:
                conn.execute("update engine.outbox set published_at = now() where event_id = any(%s)", [[r["event_id"] for r in rows]])
        return len(rows)

    # ------------------------------------------------------------------ webhook inbox
    def process_inbox(self, limit: int = 50) -> int:
        with tx(self.dsn) as conn:
            rows = conn.execute("""select dedup_key, payload from engine.inbox where source = 'planka' and processed_at is null
                                   order by received_at limit %s""", [limit]).fetchall()
        for r in rows:
            try:
                outcome = self.handle_delivery(r["dedup_key"], dict(r["payload"]))
            except PlankaError as e:
                log.warning("planka delivery %s: %s", r["dedup_key"][:12], e)
                return 0  # Planka unavailable: keep it pending and retry on the next pass
            with tx(self.dsn) as conn:
                conn.execute("update engine.inbox set processed_at = now(), outcome = %s where source = 'planka' and dedup_key = %s",
                             [outcome, r["dedup_key"]])
        return len(rows)

    def handle_delivery(self, dedup_key: str, body: dict[str, Any]) -> str:
        if body.get("event") == "cardDelete":
            item_id = str(((body.get("data") or {}).get("item") or {}).get("id", ""))
            with tx(self.dsn) as conn:
                t = conn.execute("select id from engine.tasks where planka_card_id = %s", [item_id]).fetchone()
            if not t:
                return "unmanaged"
            try:  # ADR-0003 §2: never trust the payload; only Planka saying "not found" means deleted (internal review S7)
                self.pk.card(item_id)
                return "card_still_exists"
            except PlankaError as e:
                if e.status != 404:
                    raise  # Planka unavailable: the delivery stays unprocessed and is retried
            return "card_deleted" if self._card_gone(t["id"], item_id, "webhook") else "noop"
        if body.get("event") not in ("cardUpdate", "cardCreate"):
            return "ignored_event"
        user_id = str((body.get("user") or {}).get("id", ""))
        if user_id and user_id == self.service_user_id():
            return "echo"
        item_id = str(((body.get("data") or {}).get("item") or {}).get("id", ""))
        with tx(self.dsn) as conn:
            t = conn.execute("""select t.*, b.list_mapping from engine.tasks t join engine.board_bindings b on b.project_id = t.project_id
                                where t.planka_card_id = %s""", [item_id]).fetchone()
        if not t:
            return "unmanaged"
        card = self.pk.card(item_id)  # authoritative state, never the payload
        lists = dict(t["list_mapping"])
        if card["listId"] == lists["ready"] and t["state"] == "HOLD":
            # ADR-0010 §3 step 4 / SPEC §3.2: the drag is a request of the Command Center user bound to that Planka user, who
            # needs at least operator on the project; anybody else's drag is undone (internal review S1)
            with tx(self.dsn) as conn:
                who = conn.execute("select id, username from engine.users where planka_user_id = %s and not disabled",
                                   [user_id]).fetchone() if user_id else None
                role = access.role_in(conn, who, t["project_id"]) if who else None
                if role is None or access.RANK[role] < access.RANK["operator"]:
                    service.audit(conn, f"planka:{user_id}", "task.ready", f"task:{t['id']}", "refused: no operator grant",
                                  f"planka-{dedup_key[:16]}")
            if who is None or role is None or access.RANK[role] < access.RANK["operator"]:
                log.info("ready intent for task %s refused: Planka user %s has no operator grant", t["id"], user_id)
                self.project_task(t["id"])
                return "ready_rejected:forbidden"
            try:
                with tx(self.dsn) as conn:
                    service.run_command(conn, t["id"], f"planka:{dedup_key}", {"command": "ready", "expected_version": t["version"]},
                                        f"user:{who['username']}", f"planka-{dedup_key[:16]}")
            except ApiError as e:  # raced with another change: restore the projection instead
                log.info("ready intent for task %s rejected: %s", t["id"], e.code)
                self.project_task(t["id"])
                return f"ready_rejected:{e.code}"
            self.project_task(t["id"])
            return "ready"
        return self._restore(t, card, lists)

    def _restore(self, t: dict[str, Any], card: dict[str, Any], lists: dict[str, str]) -> str:
        cur = self._fresh_state(t["id"])
        want_key = projected_list(cur)
        if card["listId"] == lists[want_key]:
            return "noop"
        self.pk.move_card(card["id"], lists[want_key])
        if card["listId"] == lists["done"] and cur != "DONE":
            self.pk.comment(card["id"], DONE_REJECT.format(state=cur, list=want_key.capitalize()))
            return "rejected_done"
        return "reprojected"

    def _fresh_state(self, task_id: Any) -> str:
        with tx(self.dsn) as conn:
            row = conn.execute("select state from engine.tasks where id = %s", [task_id]).fetchone()
        row = must(row)
        return str(row["state"])

    # ------------------------------------------------------------------ reconcile
    def read_boards(self, board_ids: list[str]) -> dict[str, dict[str, Any]]:
        """Cards of every board, keyed by board then card id. Reads run concurrently (C1-004: one-by-one reads of ~1300 boards
        outlasted the 30 s live window). Any failed read raises, so the pass fails and the status never turns live falsely."""
        def one(board_id: str) -> tuple[str, dict[str, Any]]:
            return board_id, {c["id"]: c for c in self.pk.board(board_id)["included"]["cards"]}
        with ThreadPoolExecutor(max_workers=READ_CONCURRENCY) as ex:
            return dict(ex.map(one, list(dict.fromkeys(board_ids))))

    def reconcile(self) -> dict[str, int]:
        stats = {"boards": 0, "restored": 0, "created": 0}
        with tx(self.dsn) as conn:
            bindings = conn.execute("select project_id, board_id, list_mapping from engine.board_bindings").fetchall()
        boards = self.read_boards([b["board_id"] for b in bindings])
        by_project: dict[Any, list[dict[str, Any]]] = {}
        with tx(self.dsn) as conn:  # one read of the tasks, not one transaction per board
            for row in conn.execute("""select t.* from engine.tasks t join engine.board_bindings b on b.project_id = t.project_id
                                       where t.card_state is distinct from 'deleted'""").fetchall():
                by_project.setdefault(row["project_id"], []).append(row)
        now = datetime.now(UTC)
        for b in bindings:
            lists = dict(b["list_mapping"])
            cards = boards[b["board_id"]]
            for t in by_project.get(b["project_id"], []):
                if t["card_state"] == "deleted":
                    continue
                if t["planka_card_id"] is None:
                    self.project_task(t["id"])
                    stats["created"] += 1
                    continue
                c = cards.get(t["planka_card_id"])
                if c is None:  # not in the (earlier) board read: ask for the card itself; only a 404 is a deletion
                    self.project_task(t["id"])
                    continue
                if c["listId"] == lists[projected_list(t["state"])]:
                    continue
                try:  # the board read may be seconds old (concurrent pass): decide on the card as it is now
                    c = self.pk.card(c["id"])
                except PlankaError as e:
                    if e.status != 404:
                        raise
                    self.project_task(t["id"])
                    continue
                if c["listId"] == lists[projected_list(self._fresh_state(t["id"]))]:
                    continue
                moved_at = _parse(c.get("listChangedAt")) or _parse(c.get("updatedAt"))
                if moved_at and (now - moved_at).total_seconds() < self.grace_s:
                    continue  # a human just moved it: its webhook decides (e.g. a Ready drag), not reconcile
                if self._restore(t, c, lists) != "noop":
                    stats["restored"] += 1
            stats["boards"] += 1
        with tx(self.dsn) as conn:
            conn.execute("update engine.sync_state set last_reconciled_at = now(), last_error = null, updated_at = now() where id = 1")
        return stats

    def mark_error(self, err: str) -> None:
        with tx(self.dsn) as conn:
            conn.execute("update engine.sync_state set last_error = %s, updated_at = now() where id = 1", [err[:500]])

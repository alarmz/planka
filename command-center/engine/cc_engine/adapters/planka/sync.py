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
from datetime import UTC, datetime
from typing import Any

from cc_engine.adapters.planka.client import Planka, PlankaError
from cc_engine.db.conn import must, tx
from cc_engine.domain import deps, service
from cc_engine.domain.errors import ApiError

log = logging.getLogger("cc_engine.planka")

MARKER = "cc-task:"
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
    def __init__(self, dsn: str, planka: Planka, grace_s: float = 15.0) -> None:
        self.dsn, self.pk, self.grace_s = dsn, planka, grace_s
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
            card = self._find_marked(t["board_id"], str(t["id"])) or self.pk.create_card(want, t["title"], f"{MARKER}{t['id']}")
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
        if card["listId"] != want:
            self.pk.move_card(card["id"], want)
            return "moved"
        return "ok"

    def _card_gone(self, task_id: Any, card_id: str, source: str) -> bool:
        with tx(self.dsn) as conn:
            return deps.card_deleted(conn, task_id, card_id, source)

    def _find_marked(self, board_id: str, task_id: str) -> dict[str, Any] | None:
        """Crash between 'card created' and 'id stored' must not create a second card: look for our marker first."""
        cards = self.pk.board(board_id)["included"]["cards"]
        return next((c for c in cards if (c.get("description") or "").strip() == f"{MARKER}{task_id}"), None)

    def publish_outbox(self, limit: int = 100) -> int:
        with tx(self.dsn) as conn:
            rows = conn.execute("""select event_id, aggregate_id, type from engine.outbox where published_at is null
                                   order by created_at limit %s""", [limit]).fetchall()
        tasks = list(dict.fromkeys(r["aggregate_id"] for r in rows if r["type"].startswith("task.")))
        for task_id in tasks:
            self.project_task(task_id)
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
            try:
                with tx(self.dsn) as conn:
                    service.run_command(conn, t["id"], f"planka:{dedup_key}", {"command": "ready", "expected_version": t["version"]},
                                        f"planka:{user_id}", f"planka-{dedup_key[:16]}")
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
    def reconcile(self) -> dict[str, int]:
        stats = {"boards": 0, "restored": 0, "created": 0}
        with tx(self.dsn) as conn:
            bindings = conn.execute("select project_id, board_id, list_mapping from engine.board_bindings").fetchall()
        now = datetime.now(UTC)
        for b in bindings:
            lists = dict(b["list_mapping"])
            cards = {c["id"]: c for c in self.pk.board(b["board_id"])["included"]["cards"]}
            with tx(self.dsn) as conn:
                tasks = conn.execute("select * from engine.tasks where project_id = %s", [b["project_id"]]).fetchall()
            for t in tasks:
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

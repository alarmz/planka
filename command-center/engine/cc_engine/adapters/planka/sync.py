"""Planka adapter (ADR-0003, ADR-0010 §3-§4): projection, webhook inbox processing, reconcile.

- Projection: the managed card of a task lives in the list implied by the task state (projected_list). Engine
  state is authoritative; Planka is a projection plus a source of human *intents* (drag to Ready).
- Webhooks are hints: dedup by sha256(canonical body) on receipt, then always re-fetch the card from Planka.
  Card commands use the Planka comment id for execution and reply deduplication.
- Echo suppression: events whose user is the Engine's service user are recorded and ignored.
- Reconcile never issues commands; it only restores projections (a lost Ready-drag must be redone by a human).
- No DB lock is held while calling Planka.
"""
from __future__ import annotations

import logging
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from cc_engine.adapters.planka import cardnotes, commands
from cc_engine.adapters.planka.client import Planka, PlankaError
from cc_engine.db.conn import must, tx
from cc_engine.domain import access, deps, service
from cc_engine.domain.errors import ApiError

log = logging.getLogger("cc_engine.planka")

MARKER = cardnotes.MARKER
READ_CONCURRENCY = 8  # parallel Planka board reads per reconcile pass
LIST_NAMES = {"backlog": "Backlog", "ready": "Ready", "running": "Running", "review": "Review", "done": "Done", "waiting": "等待處理"}
DONE_REJECT = ("Command Center：此卡片是受管任務（目前狀態 {state}），尚未通過審查與驗收，不能移到 Done；已移回 {list}。"
               "只有通過驗收與受保護合併的任務才會由系統移到 Done。")
WAITING_RESTORE = "Command Center：受管卡片的位置由任務狀態決定（目前狀態 {state}），已移回 {list}。"
QUESTION_EVENTS = ("task.question_asked", "task.question_answered", "task.question_canceled")


def projected_list(state: str, lists: dict[str, str] | None = None) -> str:
    if state in ("DRAFT", "WAIT_APPROVAL", "HOLD", "BLOCKED"):
        return "backlog"
    if state == "READY":
        return "ready"
    if state in ("LEASED", "RUNNING", "CANCEL_REQUESTED", "RECOVERY_PENDING"):
        return "running"
    if state == "DONE":
        return "done"
    if state == "NEEDS_ATTENTION" and lists is not None and "waiting" in lists:
        return "waiting"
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
        want = lists[projected_list(t["state"], lists)]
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

    def post_question_notes(self, events: list[dict[str, Any]]) -> int:
        posted = 0
        for event in events:
            question_id = (event["payload"] or {}).get("question_id")
            if not question_id:
                log.warning("question note event %s has no question_id", event["event_id"])
                continue
            with tx(self.dsn) as conn:
                question = conn.execute("""select q.*, t.project_id, t.planka_card_id, u.username as answered_by_username
                    from engine.task_questions q join engine.tasks t on t.id = q.task_id
                    left join engine.users u on u.id = q.answered_by
                    where q.id = %s and t.id = %s and t.card_state is distinct from 'deleted'""",
                    [question_id, event["aggregate_id"]]).fetchone()
            if not question or not question["planka_card_id"]:
                continue
            asked = event["type"] == "task.question_asked"
            event_id, card_id = str(event["event_id"]), str(question["planka_card_id"])
            marker = f"cc-question:{question_id}" if asked else f"cc-event:{event_id}"
            try:
                prior = cardnotes.marker_comment(self.pk.comments(card_id), marker, self.service_user_id())
                if prior is None:
                    link = self._link({"id": question["task_id"], "project_id": question["project_id"]})
                    if asked:
                        text = cardnotes.question_note(event_id, question, link)
                        prior = self.pk.req("POST", f"/api/cards/{card_id}/comments", {"text": text})["item"]
                    elif event["type"] == "task.question_canceled":
                        self.pk.comment(card_id, f"這個問題已取消\n\ncc-event:{event_id}")
                    else:
                        self.pk.comment(card_id, cardnotes.answered_note(event_id, question, link))
                    posted += 1
            except PlankaError as err:
                if 400 <= err.status < 500 and err.status != 429:
                    log.warning("question note for event %s refused by Planka: HTTP %s", event_id, err.status)
                    continue
                raise
            if asked and prior is not None:
                with tx(self.dsn) as conn:
                    conn.execute("""update engine.task_questions set planka_comment_id = %s
                                    where id = %s and planka_comment_id is distinct from %s""", [prior["id"], question_id, prior["id"]])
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
        self.post_question_notes([r for r in rows if r["type"] in QUESTION_EVENTS])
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
        if body.get("event") == "commentCreate":
            return self._handle_comment(body)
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
                who = conn.execute("select id, username from engine.users where planka_user_id = %s and not disabled and not must_change_password",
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
        previous = ((body.get("prevData") or {}).get("item") or {}).get("listId")
        target = ((body.get("data") or {}).get("item") or {}).get("listId")
        moved = bool(user_id and body["event"] == "cardUpdate" and previous and previous != target == card["listId"])
        return self._restore(t, card, lists, notify=moved)

    def _handle_comment(self, body: dict[str, Any]) -> str:
        data = body.get("data")
        item = data.get("item") if isinstance(data, dict) else None
        if not isinstance(item, dict):
            return "ignored_comment"
        comment_id, card_id = item.get("id"), item.get("cardId")
        if not isinstance(comment_id, str) or not isinstance(card_id, str):
            return "ignored_comment"
        if not all(re.fullmatch(r"[0-9]{1,30}", v) for v in (comment_id, card_id)):
            return "ignored_comment"
        # Cheap pre-filter on the payload. It can only decide "do nothing": a forged payload makes one delivery a no-op,
        # while Planka's own delivery of a real command has another body and is still handled below (R6-N2).
        claimed_text, claimed_author = item.get("text"), item.get("userId")
        if isinstance(claimed_text, str) and commands.parse(claimed_text) is None:
            return "ignored_comment"
        try:
            if isinstance(claimed_author, str) and claimed_author == self.service_user_id():
                return "echo"
            comments = self.pk.comments(card_id)
            source = next((c for c in comments if c.get("id") == comment_id and c.get("cardId", card_id) == card_id), None)
            if source is None:
                return "comment_missing"
            author, text = source.get("userId"), source.get("text")
            if not isinstance(author, str) or not re.fullmatch(r"[0-9]{1,30}", author) or not isinstance(text, str):
                return "ignored_comment"
            service_user = self.service_user_id()
            if author == service_user:
                return "echo"
            cmd = commands.parse(text)
            if cmd is None:
                return "ignored_comment"
            card = self.pk.card(card_id)
            head = (card.get("description") or "").strip().partition("\n")[0].strip()
            if not head.startswith(MARKER):
                return "unmanaged"
            try:
                task_id = UUID(head[len(MARKER):])
            except ValueError:
                return "unmanaged"
            if head != f"{MARKER}{task_id}":
                return "unmanaged"
            with tx(self.dsn) as conn:
                task = conn.execute("""select * from engine.tasks where id = %s and planka_card_id = %s
                                      and card_state is distinct from 'deleted'""", [task_id, card_id]).fetchone()
            if task is None:
                return "unmanaged"
            if cardnotes.marker_comment(comments, f"cc-reply:{comment_id}", service_user):
                return "comment_duplicate"
            result = self._comment_result({**task, "comment_created_at": source.get("createdAt")}, comment_id, author, cmd)
            self.pk.comment(card_id, cardnotes.reply_note(comment_id, result))
            return "comment_replied"
        except PlankaError as err:
            if 400 <= err.status < 500 and err.status != 429:
                log.warning("card command comment %s refused by Planka: HTTP %s", comment_id, err.status)
                return "comment_unavailable"
            raise

    def _comment_result(self, task: dict[str, Any], comment_id: str, author: str, cmd: commands.Command) -> str:
        scope = "planka:comment"
        with tx(self.dsn) as conn:
            # Persist the outcome with the command so a retry after a failed Planka post cannot act on a newer task or question.
            conn.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", [f"{scope}:{comment_id}"])
            digest, previous = service.idempotent(conn, scope, comment_id, {})
            if previous:
                return str(previous[1]["reply"])
            users = conn.execute("select id, username from engine.users where planka_user_id = %s and not disabled and not must_change_password limit 2",
                                 [author]).fetchall()
            user = users[0] if len(users) == 1 else None
            result = commands.execute(conn, user, task, cmd, f"planka-{comment_id}")
            service.remember(conn, scope, comment_id, digest, 200, {"reply": result})
            return result

    def _restore(self, t: dict[str, Any], card: dict[str, Any], lists: dict[str, str], *, notify: bool) -> str:
        cur = self._fresh_state(t["id"])
        want_key = projected_list(cur, lists)
        if card["listId"] == lists[want_key]:
            return "noop"
        self.pk.move_card(card["id"], lists[want_key])
        if not notify:
            return "reprojected"
        if card["listId"] == lists["done"] and cur != "DONE":
            self.pk.comment(card["id"], DONE_REJECT.format(state=cur, list=LIST_NAMES[want_key]))
            return "rejected_done"
        if "waiting" in lists and (want_key == "waiting" or card["listId"] == lists["waiting"]):
            self.pk.comment(card["id"], WAITING_RESTORE.format(state=cur, list=LIST_NAMES[want_key]))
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
                if c["listId"] == lists[projected_list(t["state"], lists)]:
                    continue
                try:  # the board read may be seconds old (concurrent pass): decide on the card as it is now
                    c = self.pk.card(c["id"])
                except PlankaError as e:
                    if e.status != 404:
                        raise
                    self.project_task(t["id"])
                    continue
                if c["listId"] == lists[projected_list(self._fresh_state(t["id"]), lists)]:
                    continue
                moved_at = _parse(c.get("listChangedAt")) or _parse(c.get("updatedAt"))
                if moved_at and (now - moved_at).total_seconds() < self.grace_s:
                    continue  # a human just moved it: its webhook decides (e.g. a Ready drag), not reconcile
                # Engine never projects an unfinished task into Done, so a card found there was dragged by a person:
                # that refusal is explained even when reconcile gets to it before the webhook does (FR-C1-005).
                if self._restore(t, c, lists, notify=c["listId"] == lists["done"]) != "noop":
                    stats["restored"] += 1
            stats["boards"] += 1
        with tx(self.dsn) as conn:
            conn.execute("update engine.sync_state set last_reconciled_at = now(), last_error = null, updated_at = now() where id = 1")
        return stats

    def mark_error(self, err: str) -> None:
        with tx(self.dsn) as conn:
            conn.execute("update engine.sync_state set last_error = %s, updated_at = now() where id = 1", [err[:500]])

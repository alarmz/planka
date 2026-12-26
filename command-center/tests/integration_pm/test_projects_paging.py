"""PM-R5 #8 / PM-R6 #4: GET /projects is paged, so a project past the 200th can still be chosen in a filter."""
from __future__ import annotations

from uuid import uuid4

from cc_testkit.dbw import execute
from cc_testkit.stack import Stack


def test_projects_pages_follow_next_cursor_without_repeats_or_gaps():
    stack = Stack()
    op = stack.engine_as("operator")
    stack.seed_board(f"paging-{uuid4().hex[:8]}")
    visible = int(execute("""select count(*) from engine.project_grants g join engine.users u on u.id = g.user_id
                             where u.username = :'username'""", username=stack.env["CC_OPERATOR_USERNAME"])[0])
    seen: list[str] = []
    path = "/api/v1/projects"
    for _ in range(50):
        r = op.get(path)
        assert r.status == 200, r.body
        assert len(r.body["items"]) <= 200
        seen += [p["id"] for p in r.body["items"]]
        if r.body["next_cursor"] is None:
            break
        path = f"/api/v1/projects?cursor={r.body['next_cursor']}"
    assert len(seen) == len(set(seen)) == visible
    assert op.get("/api/v1/projects?cursor=nonsense").status == 400

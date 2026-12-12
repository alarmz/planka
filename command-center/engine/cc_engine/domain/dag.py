"""Task dependency graph (ADR-0012 §4, §6): cycle checks, critical path, progress. Pure functions; edges are
(task, prerequisite) pairs, i.e. `task` depends on `prerequisite`."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from typing import Any

Edge = tuple[str, str]


def _adj(edges: Iterable[Edge]) -> dict[str, list[str]]:
    g: dict[str, list[str]] = defaultdict(list)
    for t, p in edges:
        g[t].append(p)
    return g


def find_cycle(edges: Iterable[Edge]) -> list[str] | None:
    """A cycle as a list of nodes, or None. Iterative DFS (white/grey/black), deterministic order."""
    g = _adj(edges)
    color: dict[str, int] = {}
    for root in sorted(set(g) | {p for ps in g.values() for p in ps}):
        if color.get(root):
            continue
        stack: list[tuple[str, int]] = [(root, 0)]
        path: list[str] = []
        while stack:
            node, i = stack.pop()
            if i == 0:
                color[node] = 1
                path.append(node)
            nxt = sorted(g.get(node, []))
            if i < len(nxt):
                stack.append((node, i + 1))
                child = nxt[i]
                if color.get(child) == 1:
                    return path[path.index(child):] + [child]
                if not color.get(child):
                    stack.append((child, 0))
            else:
                color[node] = 2
                path.pop()
    return None


def would_cycle(edges: Iterable[Edge], task: str, prerequisites: Iterable[str]) -> bool:
    """Would replacing `task`'s prerequisites with `prerequisites` create a cycle?"""
    kept = [(t, p) for t, p in edges if t != task]
    return find_cycle(kept + [(task, p) for p in prerequisites]) is not None


def critical_path(states: dict[str, str], edges: Iterable[Edge]) -> list[str]:
    """Longest chain (in nodes) of unfinished tasks, prerequisites first. No durations are invented (SPEC §3.1)."""
    open_ = {n for n, s in states.items() if s not in ("DONE", "CANCELED", "FAILED")}
    g = _adj((t, p) for t, p in edges if t in open_ and p in open_)
    memo: dict[str, list[str]] = {}

    def longest(n: str, seen: frozenset[str]) -> list[str]:  # chain ending at n
        if n in memo:
            return memo[n]
        best: list[str] = []
        for p in sorted(g.get(n, [])):
            if p in seen:
                continue
            c = longest(p, seen | {p})
            if len(c) > len(best):
                best = c
        memo[n] = best + [n]
        return memo[n]

    out: list[str] = []
    for n in sorted(open_):
        c = longest(n, frozenset({n}))
        if len(c) > len(out):
            out = c
    return out


def progress(tasks: Iterable[dict[str, Any]]) -> tuple[int, int]:
    """(DONE, scope): approved, not canceled, not a parent (a parent groups children and is never counted)."""
    ts = list(tasks)
    parents = {t["parent"] for t in ts if t.get("parent")}
    scope = [t for t in ts if t["approved"] and t["state"] != "CANCELED" and t["id"] not in parents]
    return sum(1 for t in scope if t["state"] == "DONE"), len(scope)


def progress_ratio(done: int, scope: int) -> float | None:
    return None if scope == 0 else done / scope

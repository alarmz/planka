// Phase 2 wave 2 (W7, ADR-0026). Placeholder exports: the names and props are fixed by docs/dev/P2-WEB-CONTRACT.md §3.

/** `/settings/users`: accounts, global roles, default grants (user_admin only). */
export function UsersPage(_: { go: (p: string) => void }) { return null; }
/** `/projects/:id/members`: who is in the project and with which role (project owner or user_admin edits). */
export function ProjectMembersPage(_: { projectId: string; go: (p: string) => void }) { return null; }

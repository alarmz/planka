// Phase 2 wave 2 (W6, ADR-0025). Placeholder exports: the names and props are fixed by docs/dev/P2-WEB-CONTRACT.md §3.

/** `/settings/integrations`: the Notion key (repo_admin only). */
export function IntegrationsPage(_: { go: (p: string) => void }) { return null; }
/** `/projects/:id/notion`: destination, automatic archive, ADR archive (project owner edits). */
export function ProjectNotionPage(_: { projectId: string; go: (p: string) => void }) { return null; }
/** "歸檔到 Notion" for one document, with its state. Renders nothing when the project has no Notion destination. */
export function ArchiveButton(_: { projectId: string; kind: 'spec' | 'task' | 'run'; docId: string; role: string | null | undefined }) { return null; }

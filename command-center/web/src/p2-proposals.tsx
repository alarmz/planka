// Phase 2 wave 2 (W3, ADR-0022). Placeholder exports: the names and props are fixed by docs/dev/P2-WEB-CONTRACT.md §3.

/** `/proposals`: the list plus "提出新專案". */
export function ProposalsPage(_: { go: (p: string) => void }) { return null; }
/** `/proposals/:id`: one proposal, its draft and the actions the viewer may take. */
export function ProposalPage(_: { proposalId: string; go: (p: string) => void }) { return null; }
/** Next to a revision: who wrote it (person or AI agent). Renders nothing for a person. */
export function SpecAuthorLabel(_: { authorKind?: string | null; authorAgentId?: string | null }) { return null; }
/** "請 AI 起草": on the project's spec list (no specId) and in the spec studio (specId). Hidden when `role` may not ask. */
export function AiDraftButton(_: { projectId: string; specId?: string; role: string | null | undefined; go: (p: string) => void }) { return null; }

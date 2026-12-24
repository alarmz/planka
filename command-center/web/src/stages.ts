// The task flow as people read it (ADR-0028 §2). Mirrors engine/cc_engine/domain/stages.py: keep the two in step.
export const FLOW_ORDER = ['DRAFT', 'WAIT_APPROVAL', 'HOLD', 'BLOCKED', 'READY', 'LEASED', 'RUNNING', 'RECOVERY_PENDING', 'REVIEW_QUEUED',
  'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING', 'MERGE_PENDING', 'DONE', 'NEEDS_ATTENTION', 'FAILED', 'CANCEL_REQUESTED', 'CANCELED'] as const;
export const STAGES: { key: string; label: string; states: string[] }[] = [
  { key: 'planning', label: '規劃', states: ['DRAFT', 'WAIT_APPROVAL', 'HOLD'] },
  { key: 'queued', label: '待開始', states: ['BLOCKED', 'READY'] },
  { key: 'dev', label: '開發', states: ['LEASED', 'RUNNING', 'RECOVERY_PENDING'] },
  { key: 'check', label: '審查與驗證', states: ['REVIEW_QUEUED', 'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING'] },
  { key: 'merge', label: '等待合併', states: ['MERGE_PENDING'] },
  { key: 'done', label: '完成', states: ['DONE'] },
];
export const ALERT_STATES = ['NEEDS_ATTENTION', 'FAILED'];
export const HIDDEN_STATES = ['CANCEL_REQUESTED', 'CANCELED'];

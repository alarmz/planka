// B0-003 證據正反控制 — NEGATIVE control (FR-B0-003). Runs only in its own run (project "negative-control").
// It asserts something that is false on the real app, so it MUST FAIL and the gate MUST reject that run.
import { test, expect, checkpoint, uiLogin } from '../support/fixtures';

test('B0-003 | negative control (must fail)', {
  annotation: [{ type: 'case_id', description: 'B0-003' }, { type: 'control', description: 'negative' }],
}, async ({ page }, info) => {
  await uiLogin(page);
  await checkpoint(page, info, 'home');
  await expect(page.getByText('這張卡片不存在-NEGATIVE-CONTROL'), 'deliberately false assertion').toBeVisible({ timeout: 3_000 });
});

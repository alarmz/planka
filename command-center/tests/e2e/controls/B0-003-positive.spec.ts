// B0-003 證據正反控制 — positive control (FR-B0-003). Must PASS on the real app.
import { test, expect, checkpoint, uiLogin, PlankaApi } from '../support/fixtures';

test('B0-003 | positive control', {
  annotation: [{ type: 'case_id', description: 'B0-003' }, { type: 'control', description: 'positive' }],
}, async ({ page, request }, info) => {
  await uiLogin(page);
  await expect(page.getByRole('button', { name: '創建專案' }).first()).toBeVisible();
  await checkpoint(page, info, 'home');
  const me = await (await PlankaApi.login(request)).get('/api/users/me');
  expect(me.item.username).toBe('cc_admin');
});

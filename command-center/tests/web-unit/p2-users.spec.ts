import { expect, test } from '@playwright/test';
import { ApiError } from '../../web/src/api';
// @ts-ignore TS6142 Root test config does not enable JSX.
import * as users from '../../web/src/p2-users';

test('W7-2/3/6/7/8 U7-003 伺服器拒絕原因與衝突提示', () => {
  for (const [code, reason] of Object.entries({
    username_taken: '已存在', self_disable: '自己', self_role: '自己', last_user_admin: '最後一位',
    last_owner: '最後一位', rule_exists: '已有', external_account: 'AD', version_conflict: '資料已被別人更新',
  })) expect(users.userMessage(new ApiError(409, code, ''))).toContain(reason);
  expect(users.userMessage(new ApiError(400, 'validation_failed', 'invalid account fields'))).toContain('空白');
  expect(users.userMessage(new ApiError(400, 'validation_failed', 'password must have 12 to 256 characters'))).toContain('12');
  expect(users.userMessage(new ApiError(500, 'unknown', 'private'))).not.toContain('private');
});

test('W7-1/3/4/5 U7-005 本機和 AD 操作、自己的限制與角色用途', () => {
  expect(users.accountActions('local', false)).toEqual({ reset: true, edit: true });
  expect(users.accountActions('ad', false)).toEqual({ reset: false, edit: true });
  expect(users.accountActions('local', true).edit).toBe(false);
  expect(Object.keys(users.globalRoles).sort()).toEqual(['fleet_admin', 'project_creator', 'repo_admin', 'user_admin']);
  for (const description of Object.values(users.globalRoles)) expect(description).toMatch(/[一-龥]/);
});

test('W7-7/8 U7-002 僅管理員或本專案 owner 可編輯，使用目標帳號版本', () => {
  expect(users.canManage(['user_admin'], 'a', [])).toBe(true);
  const members = [{ user_id: 'a', role: 'owner' }, { user_id: 'b', role: 'operator' }];
  expect(users.canManage([], 'a', members)).toBe(true);
  expect(users.canManage(['repo_admin'], 'b', members)).toBe(false);
  expect(users.canManage([], 'c', members)).toBe(false);
  expect(users.memberBody({ version: 42 }, 'viewer')).toEqual({ expected_version: 42, role: 'viewer' });
  expect(users.memberBody({ version: 8 }, null)).toEqual({ expected_version: 8 });
});

test('W7-6 U7-004 只查到所有跨頁規則對象為止，不以當頁猜測姓名', async () => {
  const pages: number[] = [];
  const names = await users.ruleNames([{ user_id: 'a' }, { user_id: 'b' }], [{ id: 'a', username: 'Alice' }], async (n: number) => {
    pages.push(n);
    return { items: n === 2 ? [{ id: 'b', username: 'Bob' }] : [], next_page: n + 1 };
  });
  expect(pages).toEqual([1, 2]);
  expect(names.get('a')).toBe('Alice');
  expect(names.get('b')).toBe('Bob');
});

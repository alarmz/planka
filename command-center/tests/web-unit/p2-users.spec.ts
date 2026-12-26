import { expect, test } from '@playwright/test';
import { ApiError } from '../../web/src/api';
// @ts-ignore TS6142 Root test config does not enable JSX.
import * as users from '../../web/src/p2-users';

test('W7-2/3/6/7/8 U7-003 伺服器拒絕原因與衝突提示', () => {
  for (const [code, reason] of Object.entries({
    username_taken: '已存在', self_disable: '停用自己的帳號', self_role: '修改自己的全域角色', last_user_admin: '最後一位已啟用的使用者管理員',
    last_owner: '最後一位有效的專案擁有者', rule_exists: '已有', external_account: 'AD', version_conflict: '資料已被別人更新',
  })) expect(users.userMessage(new ApiError(409, code, ''))).toContain(reason);
  expect(users.userMessage(new ApiError(400, 'validation_failed', 'invalid account fields'))).toContain('空白');
  expect(users.userMessage(new ApiError(400, 'validation_failed', 'password must have 12 to 256 characters'))).toContain('12');
  expect(users.userMessage(new ApiError(409, 'idempotency_conflict', ''))).toContain('其他內容');
  expect(users.userMessage(new ApiError(0, 'offline', ''))).toContain('無法連線');
  expect(users.userMessage(new ApiError(409, 'unknown', ''))).toContain('資料已被別人更新');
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

test('FIX-W7 minor-2 只確認 user_admin 異動，列出帳號與後果', () => {
  expect(users.roleConfirmation('Alice', 'user_admin', true)).toMatch(/Alice.*user_admin.*管理帳號.*授權/);
  expect(users.roleConfirmation('Bob', 'user_admin', false)).toMatch(/移除.*Bob.*user_admin.*登出/);
  for (const role of ['repo_admin', 'fleet_admin', 'project_creator']) {
    for (const add of [true, false]) expect(users.roleConfirmation('Alice', role, add)).toBeNull();
  }
});

test('FIX-W7 minor-3 管理權限與寫入對象消失分開說明', () => {
  expect(users.userMessage(new ApiError(403, 'forbidden', ''))).toContain('使用者管理員（user_admin）權限');
  expect(users.userMessage(new ApiError(404, 'not_found', ''))).toContain('對象已不存在');
});

test('FIX-W7 minor-4 專案建立者可審核所有提案', () => {
  expect(users.globalRoles.project_creator).toMatch(/建立與匯入專案.*核准或拒絕所有.*提案/);
});

test('FIX-W7 minor-5 跨快照只補查缺少的規則帳號，末頁停止', async () => {
  const cache = new Map<string, string>();
  const calls: number[] = [];
  const read = async (n: number) => {
    calls.push(n);
    return { items: [{ id: 'b', username: 'Bob' }], next_page: null };
  };
  const rules = [{ user_id: 'b' }];
  await users.ruleNames(rules, [], read, cache);
  const names = await users.ruleNames(rules, [], read, cache);
  expect(names.get('b')).toBe('Bob');
  expect(calls).toEqual([1]);
  const latest = await users.ruleNames([...rules, { user_id: 'missing' }], [{ id: 'b', username: 'Robert' }], read, cache);
  expect(latest.get('b')).toBe('Robert');
  expect(latest.has('missing')).toBe(false);
  expect(calls).toEqual([1, 1]);
});

test('FIX-W7 major-1 (b) 成員頁：不是擁有者或使用者管理員的人看到原因，不是「找不到」', () => {
  // ADR-0026 U7-002: the member list stays with the project owner and the user administrator; the page says so.
  expect(users.projectDenied(new ApiError(403, 'forbidden', 'owner role required'))).toBe('只有這個專案的擁有者或使用者管理員可以查看與管理成員。');
  expect(users.projectDenied(new ApiError(404, 'not_found', ''))).toBeNull();
  expect(users.projectDenied(new ApiError(500, 'internal', ''))).toBeNull();
});

// Seed step: accept first-login end-user terms for the synthetic admin via the real API,
// so UI journeys don't hit the expected 403 TERMS_ACCEPTANCE_REQUIRED response.
import { request, expect } from '@playwright/test';
import { PlankaApi } from './fixtures';

export default async function globalSetup() {
  const ctx = await request.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:47100' });
  const api = await PlankaApi.login(ctx);
  expect(api).toBeTruthy();
  await ctx.dispose();
}

// Records, per test, every expect() step with pass/fail + error, as the case's assertion_result evidence.
import fs from 'node:fs';
import path from 'node:path';
import type { Reporter, TestCase, TestResult, TestStep } from '@playwright/test/reporter';

type Rec = { title: string; ok: boolean; error?: string };

export default class AssertionReporter implements Reporter {
  private out = path.join(process.env.E2E_RUN_DIR ?? 'artifacts/e2e/local', 'assertions');
  private recs = new Map<string, Rec[]>();

  onStepEnd(test: TestCase, result: TestResult, step: TestStep) {
    if (step.category !== 'expect') return;
    const key = `${test.id}-${result.retry}`;
    const list = this.recs.get(key) ?? [];
    list.push({ title: step.title, ok: !step.error, error: step.error?.message?.slice(0, 2000) });
    this.recs.set(key, list);
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const key = `${test.id}-${result.retry}`;
    const caseId = test.annotations.find((a) => a.type === 'case_id')?.description ?? null;
    fs.mkdirSync(this.out, { recursive: true });
    fs.writeFileSync(path.join(this.out, `${key}.json`), JSON.stringify({
      test_id: test.id, case_id: caseId, title: test.title, file: path.relative(process.cwd(), test.location.file),
      project: test.parent.project()?.name, retry: result.retry, status: result.status, duration_ms: result.duration,
      assertions: this.recs.get(key) ?? [], errors: result.errors.map((e) => e.message?.slice(0, 4000)),
    }, null, 2));
  }
}

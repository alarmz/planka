// S5 Test & Evidence Center helpers (ADR-0016). Fixture runs are REAL signed evidence runs already produced on this host by
// the official suites (never hand-made PASS metadata); a case that needs a run shape the host does not have is BLOCKED by the
// precondition check, never passed.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { engineAdmin, ROOT, runScript } from './s1';

export const SPEC_CATALOG = path.resolve(ROOT, '..', 'docs', 'Planka_AI_Command_Center_Spec_v1.0', 'acceptance-cases.json');
export const REGISTRY = path.join(ROOT, 'tests', 'registry.json');
export type ManifestArtifact = { id: string; type: string; case_id: string | null; relpath: string; bytes: number; sha256: string };
export type Manifest = { run_id: string; stage: string; commit_sha: string; candidate_sha: string | null; verdict: string; finished_at: string;
  results: { case_id: string; status: string }[]; artifacts: ManifestArtifact[] };
export type FoundRun = { dir: string; manifest: Manifest };

export const importCatalog = () => engineAdmin('import-catalog', '--catalog', SPEC_CATALOG, '--registry', REGISTRY);
export const importRun = (dir: string, projectId: string) => String(engineAdmin('import-run', '--run-dir', dir, '--project-id', projectId).run_id);
export const catalogCases = (): { case_id: string; requirement_id: string; stage: string }[] => JSON.parse(fs.readFileSync(SPEC_CATALOG, 'utf8')).cases;

/** Gate-eligible signed runs of the official buckets (not dev-*, not negative-control), oldest first. S0 runs are reserved for
 *  E5-010 (retention expires evidence for good), so every other case reads S1..S7 only. */
export function officialRuns(buckets: RegExp = /^S[1-7]$/): FoundRun[] {
  const base = path.join(ROOT, 'artifacts', 'command-center');
  const out: FoundRun[] = [];
  for (const bucket of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    if (!buckets.test(bucket)) continue;
    for (const sha of fs.readdirSync(path.join(base, bucket))) {
      const shaDir = path.join(base, bucket, sha);
      if (!fs.statSync(shaDir).isDirectory()) continue;
      for (const run of fs.readdirSync(shaDir)) {
        const mf = path.join(shaDir, run, 'manifest.json');
        if (!fs.existsSync(mf)) continue;
        try {
          const m = JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest;
          // runs from before the current manifest schema (results[].tests) are not importable: never fixtures
          if (m.results.every((x) => Array.isArray((x as { tests?: unknown }).tests))) out.push({ dir: path.dirname(mf), manifest: m });
        } catch { /* not a run */ }
      }
    }
  }
  return out.sort((a, b) => a.manifest.finished_at.localeCompare(b.manifest.finished_at));
}

const cleanCache = new Map<string, boolean>();
/** The run passes TODAY's verifier (older runs predate later evidence rules and would be EVIDENCE_INCOMPLETE): fixtures only. */
export function verifiesClean(r: FoundRun): boolean {
  if (!cleanCache.has(r.dir)) {
    const out = execFileSync(path.join(ROOT, '.venv', 'bin', 'python'), ['-c',
      'import json,sys;from pathlib import Path;sys.path.insert(0,"tools");from cc_evidence import cli,verify;'
      + 'print(json.dumps(verify.verify_run(Path(sys.argv[1]),cli.verifier_key())))', r.dir], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
    cleanCache.set(r.dir, (JSON.parse(out) as string[]).length === 0);
  }
  return cleanCache.get(r.dir)!;
}

export const resultOf = (r: FoundRun, caseId: string) => r.manifest.results.find((x) => x.case_id === caseId)?.status;
const hasVideo = (r: FoundRun, caseId: string) => r.manifest.artifacts.some((a) => a.case_id === caseId && a.type === 'video');

/** A case with a FAIL run followed by a later PASS run on another commit (RED -> fix -> GREEN), both with video. */
export function failThenPass(): { caseId: string; fail: FoundRun; pass: FoundRun } | null {
  const runs = officialRuns();
  for (const fail of runs) {
    for (const c of fail.manifest.results.filter((x) => x.status === 'FAIL').map((x) => x.case_id)) {
      if (!hasVideo(fail, c)) continue;
      const pass = runs.find((r) => r.manifest.finished_at > fail.manifest.finished_at && resultOf(r, c) === 'PASS' && hasVideo(r, c)
        && r.manifest.commit_sha !== fail.manifest.commit_sha && verifiesClean(r));
      if (pass && verifiesClean(fail)) return { caseId: c, fail, pass };
    }
  }
  return null;
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The stack's own source commit (the only commit a rerun can execute at; ADR-0016 §5). */
export function stackHead(): string {
  return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}
/** A signed official run of this exact commit that contains `caseId` (any result). */
export const runAt = (sha: string, caseId?: string) => officialRuns().filter((r) => r.manifest.commit_sha === sha
  && (!caseId || r.manifest.results.some((x) => x.case_id === caseId))).reverse().find(verifiesClean) ?? null;
/** One pass of the host verification worker (scripts/rerun-worker.sh once). */
export const rerunWorkerOnce = () => JSON.parse(runScript('rerun-worker.sh', ['once'], 600_000).trim().split('\n').pop()!);
/** Run the worker (oldest job first, as in production) until it has handled job `id`; other queued jobs are handled too. */
export function rerunWorkerFor(id: string, maxJobs = 20): { job: string; state: string; detail?: string } {
  for (let i = 0; i < maxJobs; i++) {
    const w = rerunWorkerOnce();
    if (w.job === id) return w;
    if (!w.job) break;
  }
  throw new Error(`rerun job ${id} was not handled by the worker`);
}

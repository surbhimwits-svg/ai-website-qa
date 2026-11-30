import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config";
import { runAudit } from "./audit/engine";
import { runFastAudit, type FastScanContext } from "./audit/fast";
import type { AuditReport } from "./audit/types";
import * as store from "./auditStore";
import { isSupabaseConfigured } from "./supabase/server";

export interface Job {
  id: string;
  url: string;
  state: "queued" | "running" | "done" | "error";
  progress: { at: string; message: string }[];
  report?: AuditReport;
  error?: string;
  createdAt: number;
  dir: string;
  siteJobId?: string; // set when the audit is one page of a Full Website Testing job
  /** Read from Supabase: the audit ran on another server instance, so its screenshots are in Storage, not in `dir`. */
  remote?: boolean;
  /** Saved in Supabase (a Deep Testing page with shared storage): its screenshots are also in Storage. */
  persisted?: boolean;
}

const JOB_ID = /^[0-9a-f-]{36}$/;
/** Screenshot file names the audit engine produces (strict whitelist: no path traversal). */
export const SCREENSHOT_FILE = /^issue-\d{2,3}-[a-z0-9-]+\.png$/;
export const AUDIT_FAILED_ERROR = "The audit failed unexpectedly. Please try again.";
export const SAVE_FAILED_ERROR = "The audit finished, but its results could not be saved. Please try again.";
export const STALE_JOB_ERROR = "The audit stopped unexpectedly before it finished. Please try again.";
export const STORAGE_NOT_CONFIGURED_ERROR = "The audit service is not configured correctly (job storage is missing). Please contact the site administrator.";

/**
 * Thrown by createJob on a serverless host (Vercel) when Supabase is not configured. There, the route that starts an
 * audit and the route that reports its status run in different function instances that share no memory, so an
 * in-memory job could never be found again ("Audit not found or expired."). Nothing is started in that case.
 */
export class AuditStorageNotConfiguredError extends Error {
  constructor() {
    super("SUPABASE_URL and SUPABASE_SECRET_KEY must be set on serverless hosts (Vercel): in-memory audit jobs are not shared between function instances.");
    this.name = "AuditStorageNotConfiguredError";
  }
}

/** Vercel sets VERCEL=1 for builds and functions. Jobs kept only in memory cannot work there. */
const isServerlessHost = () => !!process.env.VERCEL;

/**
 * Slot pools: a page test holds a slot of its pool while it runs; waiters are served FIFO.
 *  - audit: every browser audit — a Single Page Testing job or a Deep Testing page — at most MAX_CONCURRENT_AUDITS at once.
 *  - fast:  Fast Website Scan pages (HTTP + HTML only, no browser) — at most SITE_FAST_MAX_CONCURRENT at once, server-wide.
 * The pools are separate so a lightweight Fast Scan page never waits behind a multi-minute Chromium audit.
 */
type Waiter = { start: () => void; signal?: AbortSignal; onAbort?: () => void };
interface Pool { running: number; waiters: Waiter[] }
const g = globalThis as unknown as { __qaJobs?: Map<string, Job>; __qaPools?: Record<"audit" | "fast", Pool> };
const jobs = (g.__qaJobs ??= new Map<string, Job>());
const pools = (g.__qaPools ??= { audit: { running: 0, waiters: [] }, fast: { running: 0, waiters: [] } });
const poolLimit = { audit: () => config.maxConcurrentAudits, fast: () => config.site.fastMaxConcurrentGlobal };

export const JOB_ROOT = path.join(os.tmpdir(), "ai-website-qa-jobs");

export const runningAudits = () => pools.audit.running;
export const waitingAudits = () => pools.audit.waiters.length;
export const runningFastPages = () => pools.fast.running;

function pump(kind: keyof typeof pools) {
  const pool = pools[kind];
  while (pool.running < poolLimit[kind]() && pool.waiters.length) {
    const w = pool.waiters.shift()!;
    if (w.signal?.aborted) continue;
    if (w.onAbort) w.signal?.removeEventListener("abort", w.onAbort);
    pool.running++;
    w.start();
  }
}

function acquire(kind: keyof typeof pools, signal?: AbortSignal): Promise<() => void> {
  const pool = pools[kind];
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Stopped while waiting for an audit slot."));
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pool.running--;
      pump(kind);
    };
    const w: Waiter = { start: () => resolve(release), signal };
    if (signal) {
      w.onAbort = () => {
        const i = pool.waiters.indexOf(w);
        if (i >= 0) pool.waiters.splice(i, 1);
        reject(new Error("Stopped while waiting for an audit slot."));
      };
      signal.addEventListener("abort", w.onAbort, { once: true });
    }
    pool.waiters.push(w);
    pump(kind);
  });
}

/** Waits for a free browser audit slot. Resolves to a release function that must be called exactly once. */
export const acquireAuditSlot = (signal?: AbortSignal) => acquire("audit", signal);
/** Waits for a free Fast Scan slot (separate from the browser audit slots). */
export const acquireFastSlot = (signal?: AbortSignal) => acquire("fast", signal);

function cleanup() {
  const now = Date.now();
  for (const [id, j] of jobs) {
    // pages of a website job are removed together with that job (it may run longer than the TTL)
    if (now - j.createdAt > config.jobTtlMs && j.state !== "running" && !j.siteJobId) {
      fs.rmSync(j.dir, { recursive: true, force: true });
      jobs.delete(id);
    }
  }
}

function newJob(url: string, siteJobId?: string): Job {
  const id = crypto.randomUUID();
  const dir = path.join(JOB_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const job: Job = { id, url, state: "queued", progress: [{ at: new Date().toISOString(), message: "Queued." }], createdAt: Date.now(), dir, siteJobId };
  jobs.set(id, job);
  return job;
}

const progressFn = (job: Job) => (message: string) => { job.progress.push({ at: new Date().toISOString(), message }); };

const iso = (ms: number) => new Date(ms).toISOString();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries a Supabase call that must succeed (final state, screenshot upload): 3 attempts with a short back-off. */
async function withRetry<T>(fn: () => Promise<T>, delays = [500, 1500]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= delays.length) throw e;
      await pause(delays[i]);
    }
  }
}

/**
 * Supabase writes for one Single Page Audit job running on this instance. Writes are serialised (one at a time, in
 * order), so a late progress write can never overwrite the final state. A heartbeat (with the latest progress) is
 * written every AUDIT_HEARTBEAT_SECONDS while the job is queued or running; progress messages are saved within a second.
 */
class JobPersistence {
  private chain: Promise<void> = Promise.resolve();
  private beat?: ReturnType<typeof setInterval>;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  constructor(private readonly job: Job) {}

  private enqueue(patch: () => store.AuditJobPatch): Promise<void> {
    const p = this.chain.then(() => store.updateJobRow(this.job.id, patch()));
    this.chain = p.catch(() => {}); // a failed write never blocks the next one
    return p;
  }

  private snapshot = () => ({ heartbeat_at: new Date().toISOString(), progress: [...this.job.progress] });

  /** Inserts the row. Must succeed before the job id is handed to the browser, so every instance can find it. */
  async create(ttlMs = config.jobTtlMs) {
    const j = this.job;
    await store.insertJobRow({ id: j.id, url: j.url, state: j.state, progress: [...j.progress], created_at: iso(j.createdAt),
      heartbeat_at: new Date().toISOString(), expires_at: iso(j.createdAt + ttlMs) });
    this.beat = setInterval(() => void this.heartbeat(), config.auditHeartbeatMs);
    this.beat.unref?.();
  }

  /** Liveness + latest progress. A failed heartbeat is only logged: the next one retries it. */
  heartbeat(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.enqueue(this.snapshot).catch(() => console.error("[audit] heartbeat could not be saved", this.job.id));
  }

  progressChanged() {
    if (this.stopped || this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = undefined; void this.heartbeat(); }, 1000);
    this.flushTimer.unref?.();
  }

  running(): Promise<void> {
    return this.enqueue(() => ({ state: "running", ...this.snapshot() })).catch(() => console.error("[audit] running state could not be saved", this.job.id));
  }

  /** Uploads every screenshot the report lists. Throws if any of them is missing on disk or cannot be uploaded. */
  async uploadScreenshots(report: AuditReport) {
    for (const s of report.screenshots) {
      if (!SCREENSHOT_FILE.test(s.file)) throw new Error(`Unexpected screenshot file name: ${s.file}`);
      const data = await fs.promises.readFile(path.join(this.job.dir, s.file));
      await withRetry(() => store.uploadScreenshot(this.job.id, s.file, data));
    }
  }

  stop() {
    this.stopped = true;
    if (this.beat) clearInterval(this.beat);
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }

  /** Final state (done or error). Waits for earlier writes, then retries until saved; throws if it never is. */
  async finish(patch: store.AuditJobPatch) {
    this.stop();
    await this.chain;
    await withRetry(() => store.updateJobRow(this.job.id, { ...patch, ...this.snapshot() }));
  }
}

async function failJob(job: Job, persist: JobPersistence | undefined, error: string, detail?: string) {
  job.state = "error";
  job.error = error;
  if (detail) progressFn(job)(`Error: ${detail.slice(0, 200)}`);
  if (!persist) return;
  // if this never reaches the database, readers on other instances see the job go stale and report it as failed
  await persist.finish({ state: "error", error, report: null })
    .catch(() => console.error("[audit] failed state could not be saved", job.id));
}

/**
 * `keepAlive` receives the promise of the whole audit. On serverless hosts (Vercel) the route passes Next's `after()`
 * so the function is not frozen after the 202 response while the audit (and its remote browser session) still runs.
 *
 * With Supabase configured the job is also saved in public.audit_jobs (state, progress, heartbeat, error, report) and its
 * screenshots in the private audit-screenshots bucket, so any server instance can serve it. The job is reported done
 * only after the screenshots and the report were saved. Rejects (with nothing started) if the job row cannot be created.
 */
export async function createJob(url: string, opts: { keepAlive?: (task: Promise<unknown>) => void } = {}): Promise<Job> {
  // fail fast instead of starting an audit whose status no other function instance could ever read
  if (!isSupabaseConfigured() && isServerlessHost()) throw new AuditStorageNotConfiguredError();
  cleanup();
  const job = newJob(url);
  const persist = isSupabaseConfigured() ? new JobPersistence(job) : undefined;
  if (persist) {
    try {
      await persist.create();
    } catch (e) {
      persist.stop();
      jobs.delete(job.id);
      fs.rmSync(job.dir, { recursive: true, force: true });
      throw e;
    }
  }
  const progress = (m: string) => { progressFn(job)(m); persist?.progressChanged(); };
  if (runningAudits() >= config.maxConcurrentAudits) progress(`Waiting for ${waitingAudits() + 1} audit(s) ahead in the queue…`);
  const task = acquireAuditSlot().then(async (release) => {
    try {
      job.state = "running";
      await persist?.running();
      let report: AuditReport;
      try {
        report = await runAudit(job.url, job.dir, progress);
      } catch (e) {
        console.error("[audit] job failed", job.id, e);
        return await failJob(job, persist, AUDIT_FAILED_ERROR, String((e as Error).message || e));
      }
      if (persist) {
        try {
          await persist.uploadScreenshots(report);
          await persist.finish({ state: "done", report, error: null });
        } catch (e) {
          console.error("[audit] results could not be saved", job.id, (e as Error).message);
          return await failJob(job, persist, SAVE_FAILED_ERROR);
        }
      }
      job.report = report;
      job.state = "done";
    } finally {
      persist?.stop();
      release();
    }
  });
  // expired jobs (rows + screenshots) are removed in the background; a failure never affects the new audit
  const housekeeping = persist ? store.purgeExpiredJobs().catch(() => console.error("[audit] expired job cleanup failed")) : undefined;
  opts.keepAlive?.(housekeeping ? Promise.all([task, housekeeping]) : task);
  return job;
}

const usesStore = (job: Job) => isSupabaseConfigured() && (!job.siteJobId || !!job.persisted || !!job.remote);

function rowToJob(row: store.AuditJobRow): Job {
  return {
    id: row.id, url: row.url, state: row.state,
    progress: Array.isArray(row.progress) ? row.progress : [],
    report: row.report ?? undefined, error: row.error ?? undefined,
    createdAt: Date.parse(row.created_at), dir: path.join(JOB_ROOT, row.id), remote: true,
  };
}

/**
 * A Single Page Audit job for the /api/audit/[id] routes: from this instance's memory (also Deep Testing pages of a
 * website job), otherwise from Supabase when configured. Expired jobs are not returned. A queued/running job whose
 * heartbeat stopped is returned (and saved) as failed. Throws AuditStoreError when the database cannot be read.
 */
export async function getAuditJob(id: string): Promise<Job | undefined> {
  if (!JOB_ID.test(id)) return undefined;
  const local = jobs.get(id);
  if (local || !isSupabaseConfigured()) return local;
  const row = await store.fetchJobRow(id);
  if (!row || !(Date.parse(row.expires_at) > Date.now())) return undefined;
  const job = rowToJob(row);
  if (job.state === "queued" || job.state === "running") {
    const staleBefore = Date.now() - config.auditStaleMs;
    if (!(Date.parse(row.heartbeat_at || row.created_at) > staleBefore)) {
      job.state = "error";
      job.error = STALE_JOB_ERROR;
      await store.markJobStale(id, iso(staleBefore), STALE_JOB_ERROR).catch(() => {}); // logged by the store; the reply is the same
    }
  }
  return job;
}

/** A screenshot of the job: from its local folder, else (Single Page Audit with Supabase) from private Storage. null if absent. */
export async function readJobScreenshot(job: Job, file: string): Promise<Buffer | null> {
  if (!SCREENSHOT_FILE.test(file)) return null;
  if (!job.remote) {
    try {
      return await fs.promises.readFile(path.join(job.dir, file));
    } catch {
      // not on this instance's disk: fall through to Storage
    }
  }
  return usesStore(job) ? store.downloadScreenshot(job.id, file) : null;
}

/**
 * Runs `fn` with a folder holding the job's screenshots. That is the job folder when they are on this instance's disk;
 * otherwise they are downloaded from private Storage into a new temporary folder, which is always deleted afterwards.
 * A screenshot missing from Storage is skipped (the Word report leaves out missing images); a Storage error throws.
 */
export async function withJobScreenshots<T>(job: Job, fn: (dir: string) => Promise<T>): Promise<T> {
  const files = (job.report?.screenshots || []).map((s) => s.file).filter((f) => SCREENSHOT_FILE.test(f));
  const local = !job.remote && files.every((f) => fs.existsSync(path.join(job.dir, f)));
  if (local || !files.length || !usesStore(job)) return fn(job.dir);
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ai-website-qa-shots-"));
  try {
    for (let i = 0; i < files.length; i += 4) {
      await Promise.all(files.slice(i, i + 4).map(async (f) => {
        const data = await store.downloadScreenshot(job.id, f);
        if (data) await fs.promises.writeFile(path.join(tmp, f), data);
      }));
    }
    return await fn(tmp);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs one page of a Full Website Testing job as a regular audit job (so its report, screenshots and Word export
 * are served by the existing /api/audit/[id] routes). Waits for an audit slot, then runs the existing engine.
 * Rejects if the signal aborts (timeout / cancellation) or the audit throws; the slot and browser are always released.
 */
export async function runPageAudit(url: string, siteJobId: string, opts: { signal?: AbortSignal; onStart?: (auditId: string) => void; progress?: (m: string) => void } = {}): Promise<{ auditId: string; report: AuditReport }> {
  const job = newJob(url, siteJobId);
  const progress = (m: string) => { progressFn(job)(m); opts.progress?.(m); persist?.progressChanged(); };
  let release: () => void;
  try {
    release = await acquireAuditSlot(opts.signal);
  } catch (e) {
    job.state = "error";
    job.error = (e as Error).message;
    throw e;
  }
  job.state = "running";
  // With Supabase the page's audit (report + screenshots) is also saved like a Single Page Audit, so its report,
  // screenshots and Word file are served by the /api/audit/[id] routes on any instance, as long as the website results live.
  let persist: JobPersistence | undefined = isSupabaseConfigured() ? new JobPersistence(job) : undefined;
  if (persist) {
    try {
      await persist.create(config.site.resultsTtlMs);
      job.persisted = true;
      await persist.running();
    } catch {
      persist.stop();
      persist = undefined; // the website job still keeps this page's report; only the separate audit view is unavailable
      console.error("[audit] Deep Testing page could not be saved", job.id);
    }
  }
  opts.onStart?.(job.id);
  try {
    const report = await runAudit(url, job.dir, progress, { signal: opts.signal });
    if (persist) {
      try {
        await persist.uploadScreenshots(report);
        await persist.finish({ state: "done", report, error: null });
      } catch (e) {
        console.error("[audit] Deep Testing page results could not be saved", job.id, (e as Error).message);
        await persist.finish({ state: "error", error: SAVE_FAILED_ERROR, report: null }).catch(() => {});
      }
    }
    job.report = report;
    job.state = "done";
    return { auditId: job.id, report };
  } catch (e) {
    job.state = "error";
    job.error = String((e as Error).message || e).slice(0, 200);
    await persist?.finish({ state: "error", error: job.error, report: null }).catch(() => {});
    throw Object.assign(e as Error, { auditId: job.id });
  } finally {
    persist?.stop();
    release();
  }
}

/**
 * Runs `fn` with a folder of screenshots for each given audit (page number → audit id): the audit's own folder when its
 * screenshots are on this instance's disk, otherwise a temporary folder downloaded from private Storage (always deleted
 * afterwards). An audit that cannot be found keeps its usual folder path (the Word report leaves out missing images).
 */
export async function withAuditDirs<T>(ids: Map<number, string>, fn: (dirs: Map<number, string>) => Promise<T>): Promise<T> {
  const entries = [...ids];
  const dirs = new Map<number, string>();
  const step = async (i: number): Promise<T> => {
    if (i === entries.length) return fn(dirs);
    const [no, id] = entries[i];
    let job: Job | undefined;
    try { job = await getAuditJob(id); } catch { job = undefined; }
    if (!job) { dirs.set(no, path.join(JOB_ROOT, id)); return step(i + 1); }
    return withJobScreenshots(job, async (dir) => { dirs.set(no, dir); return step(i + 1); });
  };
  return step(0);
}

/**
 * Runs one page of a Fast Website Scan. It holds a Fast Scan slot (SITE_FAST_MAX_CONCURRENT server-wide), not a browser
 * audit slot: it launches no browser and creates no job folder, so it must never queue behind
 * Chromium audits. Rejects if the signal aborts while waiting or scanning.
 */
export async function runFastPageAudit(url: string, opts: { signal?: AbortSignal; onStart?: () => void; ctx?: FastScanContext; progress?: (m: string) => void } = {}): Promise<AuditReport> {
  const release = await acquireFastSlot(opts.signal);
  try {
    opts.onStart?.();
    return await runFastAudit(url, { signal: opts.signal, ctx: opts.ctx, progress: opts.progress });
  } finally {
    release();
  }
}

/** Makes a saved Deep Testing page report available again through /api/audit/[id] after a server restart. */
export function restoreAuditJob(id: string, url: string, report: AuditReport, siteJobId: string) {
  if (!/^[0-9a-f-]{36}$/.test(id) || jobs.has(id)) return;
  jobs.set(id, { id, url, state: "done", progress: [], report, createdAt: Date.now(), dir: path.join(JOB_ROOT, id), siteJobId });
}

/** Removes the audit jobs of a website job from memory; their folders (screenshots) are deleted unless keepFiles is set. */
export function removeJobs(ids: string[], opts: { keepFiles?: boolean } = {}) {
  for (const id of ids) {
    const j = jobs.get(id);
    if (j?.state === "running") continue;
    if (!opts.keepFiles && /^[0-9a-f-]{36}$/.test(id)) fs.rmSync(j?.dir || path.join(JOB_ROOT, id), { recursive: true, force: true });
    jobs.delete(id);
  }
}

export const getJob = (id: string) => (/^[0-9a-f-]{36}$/.test(id) ? jobs.get(id) : undefined);

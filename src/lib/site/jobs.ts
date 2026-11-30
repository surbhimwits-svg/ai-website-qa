import crypto from "node:crypto";
import { config } from "../config";
import { trunc } from "../audit/common";
import { fastScanContext, type FastScanContext } from "../audit/fast";
import type { AuditReport } from "../audit/types";
import { removeJobs, restoreAuditJob, runFastPageAudit, runPageAudit } from "../jobs";
import { isSupabaseConfigured } from "../supabase/server";
import { buildSiteReport, siteProgress, summarisePage } from "./aggregate";
import { discoverSite, type DiscoverOptions, type DiscoveryResult } from "./discover";
import { supabaseSiteOps, type RemoteSiteOps, type SiteSnapshot } from "./remoteStore";
import { robotsFromJSON, robotsToJSON, type Robots } from "./robots";
import { batchOf, diskStore, type PageRecord, type PersistedJob, type SiteStore, type Stage } from "./store";
import { RETRYABLE_OUTCOMES, TERMINAL_OUTCOMES, TERMINAL_PHASES, type DeepPhase, type DiscoveryInfo, type SiteMode, type SitePage, type SitePhase, type SiteReport, type SiteStatus } from "./types";
import { dedupeKey, inScope, normalizeUrl, safeDisplayUrl } from "./urls";

/** One queue of pages (the Fast Scan of the selected URLs, or a Deep Testing run on user-selected pages). */
interface StageRun { pages: SitePage[]; reports: Map<number, AuditReport>; cancel: AbortController }

export interface DeepRun extends StageRun { phase: DeepPhase; startedAt: string; finishedAt?: string; done: Promise<void> }

export interface SiteJob {
  id: string;
  url: string;
  client: SiteClient;
  mode: SiteMode;
  requested: number | "all";
  maxPages: number;
  phase: SitePhase;
  createdAt: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  discovery?: DiscoveryInfo;
  robots?: Robots | null;
  observed?: Record<string, number>;
  pages: SitePage[];
  reports: Map<number, AuditReport>;
  log: { at: string; message: string }[];
  cancel: AbortController;
  done: Promise<void>;
  deep?: DeepRun;
  deps: SiteDeps;
  saveFailed?: boolean;
  /** Shared storage only: this instance is running the job right now (its memory copy is the live one). */
  owned?: boolean;
  /** Shared storage only: no new page is started if it could not finish before this time (the invocation's time budget). */
  deadline?: number;
  /** Shared storage only: the job is being run by another instance (this copy is a read-only snapshot). */
  runningElsewhere?: boolean;
}

/**
 * Who started a job. sid: random per-browser cookie (job ownership: "your running test").
 * ip: client address from a trusted proxy header, when present (used for the hourly start limit).
 */
export interface SiteClient { sid: string; ip?: string }

export interface SiteDeps {
  discover: (url: string, opts: DiscoverOptions) => Promise<DiscoveryResult>;
  /** Deep Testing: the existing full single-page audit for one URL; must reject when the signal aborts. */
  audit: (url: string, jobId: string, opts: { signal: AbortSignal; onStart: (auditId: string) => void }) => Promise<{ auditId: string; report: AuditReport }>;
  /** Fast Website Scan of one URL (no browser); must reject when the signal aborts. */
  fastAudit: (url: string, opts: { signal: AbortSignal; onStart: () => void; ctx: FastScanContext }) => Promise<AuditReport>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  delayMs: number; // Deep Testing: minimum gap between page starts
  fastDelayMs: number; // Fast Scan: minimum gap between page starts
  pageTimeoutMs: number; // Deep Testing per-page limit (from the moment the page starts testing)
  fastPageTimeoutMs: number;
  jobTimeoutMs: number;
  batchSize: number;
  /** Pages tested at the same time per job (Fast Scan; Deep Testing is also bounded by MAX_CONCURRENT_AUDITS). */
  concurrency: number;
  /** Automatic retries after a temporary failure, and the pause before each retry. */
  retries: number;
  retryDelayMs: number;
  /** Longest a page may wait for a free testing slot before it is reported as not tested. */
  slotWaitMs: number;
  /** Where job state and page results are saved; null = memory only. */
  store: SiteStore | null;
  /**
   * Shared storage (Supabase) for serverless hosts: every instance reads jobs from it, the running instance owns the job
   * (heartbeat), and a job is worked on for at most `runBudgetMs` per invocation, then continued by the next request.
   */
  remote?: RemoteSiteOps;
  runBudgetMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

export const defaultDeps = (): SiteDeps => {
  const base = localDeps();
  if (!isSupabaseConfigured()) return base;
  // a Deep Testing page must finish within one invocation: its time limit is capped below the run budget
  const budget = config.site.runBudgetMs;
  return remoteDeps(supabaseSiteOps(), { ...base, runBudgetMs: budget, pageTimeoutMs: Math.min(base.pageTimeoutMs, Math.max(60_000, budget - 30_000)) });
};

const localDeps = (): SiteDeps => ({
  discover: discoverSite,
  audit: (url, jobId, o) => runPageAudit(url, jobId, o),
  fastAudit: (url, o) => runFastPageAudit(url, o),
  sleep,
  delayMs: config.site.auditDelayMs,
  fastDelayMs: config.site.fastDelayMs,
  pageTimeoutMs: config.site.pageTimeoutMs,
  fastPageTimeoutMs: config.site.fastPageTimeoutMs,
  jobTimeoutMs: config.site.jobTimeoutMs,
  batchSize: config.site.batchSize,
  concurrency: config.site.concurrency,
  retries: config.site.pageRetries,
  retryDelayMs: config.site.retryDelayMs,
  slotWaitMs: config.site.slotWaitMs,
  store: diskStore(),
});

// ------------------------------------------------------------------ shared storage (Supabase) for serverless hosts
/** Identifies this server instance as the owner of the website jobs it runs. */
const INSTANCE = crypto.randomUUID();
const docActive = (d: PersistedJob) => !TERMINAL_PHASES.includes(d.phase) || d.deep?.phase === "testing";
/** Writes of one job are applied one at a time, in order (a late write never overtakes a newer one). */
const chains = new Map<string, Promise<void>>();
function enqueue(id: string, write: () => Promise<unknown>): Promise<void> {
  const p = (chains.get(id) || Promise.resolve()).then(write).then(() => {}, (e) => { console.error("[site] could not save results", id, (e as Error)?.message || e); });
  chains.set(id, p);
  return p;
}
const flushWrites = (id: string) => chains.get(id) || Promise.resolve();

/** SiteDeps whose store writes go to the shared database (only while this instance owns the job). */
export function remoteDeps(ops: RemoteSiteOps, base: SiteDeps = localDeps()): SiteDeps {
  const store: SiteStore = {
    saveJob: (doc) => { void enqueue(doc.id, () => ops.saveDoc(doc, { active: docActive(doc), owner: INSTANCE })); },
    savePage: (jobId, stage, page, report) => { const snap = structuredClone(page); void enqueue(jobId, () => ops.savePage(jobId, stage, snap, report)); },
    load: () => null, // jobs are loaded asynchronously by loadSiteJob()
    list: () => [], // expired jobs are purged in the database
    remove: () => {},
  };
  return { ...base, store, remote: ops, runBudgetMs: base.runBudgetMs ?? config.site.runBudgetMs };
}

const staleBefore = () => new Date(Date.now() - config.auditStaleMs).toISOString();

/**
 * Runs `work` as the owner of the job (shared storage only): a heartbeat with the latest state is written every
 * AUDIT_HEARTBEAT_SECONDS (it also picks up a cancellation requested on another instance), no new page starts after the
 * invocation's time budget, and when the work ends every write is flushed and ownership is released, so the next
 * request can continue the job. Returns the promise the route keeps alive with after().
 */
function launch(job: SiteJob, work: () => Promise<void>): Promise<void> {
  const ops = job.deps.remote;
  if (!ops) return work();
  job.owned = true;
  job.runningElsewhere = false;
  job.deadline = Date.now() + (job.deps.runBudgetMs ?? config.site.runBudgetMs);
  const beat = setInterval(() => {
    void enqueue(job.id, async () => {
      const doc = toPersisted(job);
      const { cancelRequested } = await ops.heartbeat(doc, INSTANCE, docActive(doc));
      if (cancelRequested) abortActive(job);
    });
  }, config.auditHeartbeatMs);
  beat.unref?.();
  return work().finally(async () => {
    clearInterval(beat);
    job.deadline = undefined;
    await flushWrites(job.id);
    const doc = toPersisted(job);
    await enqueue(job.id, () => ops.release(doc, INSTANCE, docActive(doc)));
    job.owned = false;
  });
}

/** Stops whatever stage of the job is running (cancellation). */
function abortActive(job: SiteJob) {
  if (fastActive(job) && !job.cancel.signal.aborted) { logTo(job)("Cancellation requested — stopping the current page and skipping the rest…"); job.cancel.abort(); }
  else if (deepActive(job) && !job.deep!.cancel.signal.aborted) { logTo(job)("Deep Testing cancellation requested — stopping the current page and skipping the rest…"); job.deep!.cancel.abort(); }
}

/** The promise of everything the job is doing right now (for after(): keeps a serverless function alive until it is done). */
export const jobWork = (job: SiteJob): Promise<void> => Promise.all([job.done, job.deep?.done]).then(() => flushWrites(job.id));

const g = globalThis as unknown as { __qaSites?: Map<string, SiteJob>; __qaSiteStarts?: Map<string, number[]>; __qaSiteDiskSweep?: number };
const sites = (g.__qaSites ??= new Map<string, SiteJob>());
const starts = (g.__qaSiteStarts ??= new Map<string, number[]>());
const ID = /^[0-9a-f-]{36}$/;

const fastActive = (j: SiteJob) => !TERMINAL_PHASES.includes(j.phase);
const deepActive = (j: SiteJob) => j.deep?.phase === "testing";
const isActive = (j: SiteJob) => fastActive(j) || deepActive(j);
const crawlDelayMs = (j: SiteJob) => (j.discovery?.crawlDelaySec || 0) * 1000;

function cleanup(deps: SiteDeps) {
  const now = Date.now();
  // memory: finished jobs leave memory after JOB_TTL_MINUTES; their saved results stay on disk and are reloaded on demand
  for (const [id, j] of sites) {
    if (!isActive(j) && now - Date.parse(j.deep?.finishedAt || j.finishedAt || j.startedAt) > config.jobTtlMs) {
      removeJobs((j.deep?.pages || []).map((p) => p.auditId).filter((x): x is string => !!x), { keepFiles: true });
      sites.delete(id);
    }
  }
  for (const [k, list] of starts) {
    const recent = list.filter((t) => now - t < 3600_000);
    if (recent.length) starts.set(k, recent); else starts.delete(k);
  }
  // disk: saved jobs are deleted after SITE_RESULTS_TTL_HOURS (checked at most every 10 minutes)
  if (deps.store && now - (g.__qaSiteDiskSweep || 0) > 600_000) {
    g.__qaSiteDiskSweep = now;
    try {
      for (const { id, mtimeMs } of deps.store.list()) {
        if (sites.has(id) || now - mtimeMs < config.site.resultsTtlMs) continue;
        const saved = deps.store.load(id);
        removeJobs((saved?.job.deep?.pages || []).map((p) => p.auditId).filter((x): x is string => !!x));
        deps.store.remove(id);
      }
    } catch (e) {
      console.error("[site] cleanup of saved results failed", e);
    }
  }
}

const logTo = (job: SiteJob) => (message: string) => {
  job.log.push({ at: new Date().toISOString(), message });
  if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
};

// ------------------------------------------------------------------ persistence
function toPersisted(job: SiteJob): PersistedJob {
  return {
    version: 1, id: job.id, url: job.url, client: job.client, mode: job.mode, requested: job.requested, maxPages: job.maxPages, phase: job.phase,
    createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt, error: job.error, discovery: job.discovery,
    robots: robotsToJSON(job.robots), observed: job.observed, pages: job.pages,
    deep: job.deep && { phase: job.deep.phase, startedAt: job.deep.startedAt, finishedAt: job.deep.finishedAt, pages: job.deep.pages },
    log: job.log,
  };
}

function saveFailed(job: SiteJob, e: unknown) {
  console.error("[site] could not save results", job.id, e);
  if (!job.saveFailed) logTo(job)(`Warning: results could not be saved to disk (${trunc((e as Error).message, 120)}). They are kept in memory only and will be lost if the server restarts.`);
  job.saveFailed = true;
}

function persist(job: SiteJob) {
  if (!job.deps.store) return;
  try { job.deps.store.saveJob(toPersisted(job)); } catch (e) { saveFailed(job, e); }
}

function persistPage(job: SiteJob, stage: Stage, page: SitePage, report: AuditReport | null) {
  if (!job.deps.store) return;
  try { job.deps.store.savePage(job.id, stage, page, report, job.deps.batchSize); } catch (e) { saveFailed(job, e); }
}

/** Rebuilds a job saved on disk (e.g. after a server restart). A job that was running is marked interrupted and can be resumed. */
function loadJob(id: string, deps: SiteDeps): SiteJob | undefined {
  let saved: ReturnType<SiteStore["load"]>;
  try { saved = deps.store?.load(id) ?? null; } catch { return undefined; }
  if (!saved) return undefined;
  return rebuildJob(saved, deps, "restart");
}

/**
 * Rebuilds a job from its saved state and finished pages.
 *  - restart:  (disk) the server restarted; a running job is marked interrupted (resumable), unfinished pages are not tested.
 *  - live:     (shared storage) another instance is running the job right now; the snapshot is shown as it is.
 *  - continue: (shared storage) nobody is running the unfinished job any more (time budget, function limit); unfinished
 *              pages go back to the queue so this instance can continue the job.
 */
function rebuildJob(saved: { job: PersistedJob; records: PageRecord[] }, deps: SiteDeps, mode: "restart" | "live" | "continue"): SiteJob {
  const p = saved.job;
  const now = new Date().toISOString();
  const restartNote = "Not tested: the server restarted while the website test was running. Resume to test it.";
  const rebuild = (rows: SitePage[], stage: Stage, wasRunning: boolean) => {
    const recs = new Map(saved.records.filter((r) => r.stage === stage).map((r) => [r.page.no, r]));
    const reports = new Map<number, AuditReport>();
    const pages = rows.map((row): SitePage => {
      const rec = recs.get(row.no);
      if (rec) { if (rec.report) reports.set(row.no, rec.report); return rec.page; }
      if (TERMINAL_OUTCOMES.includes(row.outcome) || mode === "live") return row;
      // a page that had not finished has no saved result: it is tested again (never counted as done)
      const base: SitePage = { no: row.no, url: row.url, outcome: "pending", issues: 0, warnings: 0, failedChecks: 0, categories: {} };
      return wasRunning && mode === "restart" ? { ...base, outcome: "skipped", reason: restartNote, retryable: true } : base;
    });
    return { pages, reports };
  };
  const wasRunning = !TERMINAL_PHASES.includes(p.phase);
  // discovery cannot be continued half-way: a job that stopped during discovery has failed (in every mode but live)
  const lostDiscovery = wasRunning && !p.discovery && mode !== "live";
  const interrupted = wasRunning && mode === "restart";
  const fast = rebuild(p.pages, "fast", wasRunning);
  const job: SiteJob = {
    id: p.id, url: p.url, client: p.client, mode: p.mode, requested: p.requested, maxPages: p.maxPages,
    phase: lostDiscovery ? "failed" : interrupted ? "interrupted" : p.phase,
    createdAt: p.createdAt, startedAt: p.startedAt, finishedAt: p.finishedAt || (interrupted || lostDiscovery ? now : undefined),
    error: lostDiscovery ? (mode === "restart" ? "The server restarted during URL discovery. Please start the website test again." : "URL discovery stopped before it finished (server time limit). Please start the website test again.") : p.error,
    discovery: p.discovery, robots: robotsFromJSON(p.robots), observed: p.observed, pages: fast.pages, reports: fast.reports, log: p.log || [],
    cancel: new AbortController(), done: Promise.resolve(), deps,
  };
  const deepWasRunning = p.deep?.phase === "testing";
  if (p.deep) {
    const d = rebuild(p.deep.pages, "deep", deepWasRunning);
    const deepInterrupted = deepWasRunning && mode === "restart";
    job.deep = { phase: deepInterrupted ? "interrupted" : p.deep.phase, startedAt: p.deep.startedAt, finishedAt: p.deep.finishedAt || (deepInterrupted ? now : undefined),
      pages: d.pages, reports: d.reports, cancel: new AbortController(), done: Promise.resolve() };
    // Deep Testing page reports (and their screenshots) are served by the existing audit routes again
    // (with shared storage they are saved in audit_jobs and Storage, and served from there by any instance)
    if (!deps.remote) for (const pg of d.pages) { const r = d.reports.get(pg.no); if (pg.auditId && r) restoreAuditJob(pg.auditId, pg.url, r, job.id); }
  }
  if (mode === "restart" && (wasRunning || deepWasRunning)) {
    logTo(job)(`The server restarted while this website test was running. ${job.pages.filter((x) => TERMINAL_OUTCOMES.includes(x.outcome) && !x.retryable).length} finished page result(s) were recovered from disk.`);
    persist(job);
  }
  if (lostDiscovery && mode === "continue") { logTo(job)(job.error!); persist(job); }
  return job;
}

/**
 * A website job for a request. Without shared storage: from memory, else from disk (getSiteJob). With shared storage:
 * the live copy when this instance is running the job; otherwise the latest saved state from the database. A job that
 * is unfinished but no longer run by anyone (its invocation reached the time budget or the function limit) is claimed
 * and continued here; `continued` is then the promise of that work, for the route to keep alive with after().
 * `reports` loads every page's full report (needed for reports and downloads, not for status polling).
 * Throws SiteStoreError when the database cannot be read.
 */
export async function loadSiteJob(id: string, opts: { reports?: boolean; deps?: SiteDeps; readOnly?: boolean } = {}): Promise<{ job: SiteJob; continued?: Promise<void> } | undefined> {
  const deps = opts.deps ?? defaultDeps();
  if (!deps.remote) { const job = getSiteJob(id, deps); return job && { job }; }
  if (!ID.test(id)) return undefined;
  const mem = sites.get(id);
  if (mem?.owned) return { job: mem };
  const snap = await deps.remote.load(id, { reports: !!opts.reports });
  if (!snap) { sites.delete(id); return undefined; }
  const live = !!snap.owner && !!snap.heartbeatAt && snap.heartbeatAt > staleBefore();
  // readOnly (exports, downloads, page views): never continues a job; a job waiting to be continued shows as running
  if (live || !docActive(snap.doc) || opts.readOnly) return { job: remember(fromSnapshot(snap, deps, "live")) };
  // unfinished and nobody is running it: continue it here (only one instance wins the claim)
  if (!(await deps.remote.claim(id, INSTANCE, staleBefore()))) return { job: remember(fromSnapshot(snap, deps, "live")) };
  // the claim succeeded: reload with every report (the continued run builds the final website report)
  const full = opts.reports ? snap : (await deps.remote.load(id, { reports: true })) ?? snap;
  const job = fromSnapshot(full, deps, "continue");
  job.owned = true; // claimed: this copy is the live one from now on
  sites.set(id, job);
  return { job, continued: continueJob(job, full.cancelRequested) };
}

function fromSnapshot(snap: SiteSnapshot, deps: SiteDeps, mode: "live" | "continue"): SiteJob {
  const job = rebuildJob({ job: snap.doc, records: snap.records }, deps, mode);
  if (mode === "live") {
    job.runningElsewhere = docActive(snap.doc);
    // shows "cancellation requested" while the owner is still stopping
    if (snap.cancelRequested && job.runningElsewhere) { job.cancel.abort(); job.deep?.cancel.abort(); }
  }
  return job;
}

/** Keeps a read-only snapshot in memory unless this instance is running that job. */
function remember(job: SiteJob): SiteJob {
  if (!sites.get(job.id)?.owned) sites.set(job.id, job);
  return job;
}

/** Continues a claimed job: the Fast Scan and/or Deep Testing pages that are still pending. */
function continueJob(job: SiteJob, cancelRequested: boolean): Promise<void> {
  return launch(job, async () => {
    if (fastActive(job)) {
      if (cancelRequested) job.cancel.abort();
      logTo(job)("Continuing the website test in a new server invocation…");
      job.done = runFast(job).catch((e) => failJob(job, e));
      await job.done;
    }
    if (job.deep && deepActive(job)) {
      const deep = job.deep;
      if (cancelRequested) deep.cancel.abort();
      logTo(job)("Continuing Deep Testing in a new server invocation…");
      deep.done = runDeep(job, deep).catch((e) => deepFailed(job, deep, e));
      await deep.done;
    }
    persist(job);
  });
}

function deepFailed(job: SiteJob, deep: DeepRun, e: unknown) {
  deep.phase = "completed_with_warnings";
  deep.finishedAt = new Date().toISOString();
  logTo(job)("Deep Testing failed unexpectedly.");
  console.error("[site] deep testing failed", job.id, e);
  persist(job);
}

// ------------------------------------------------------------------ limits
export type CreateResult = { ok: true; job: SiteJob } | { ok: false; status: number; error: string; existingId?: string };

/** Fairness limits shared by starting a job, starting Deep Testing and resuming. */
function checkLimits(client: SiteClient, self?: SiteJob, countStart = true): Exclude<CreateResult, { ok: true }> | null {
  // with shared storage the limits were already checked against the database (memory holds only snapshots there)
  if (self?.deps.remote) return null;
  const s = config.site;
  const mine = [...sites.values()].find((j) => j !== self && j.client.sid === client.sid && isActive(j));
  if (mine) return { ok: false, status: 409, error: "A full website test is already running for you. Wait for it to finish or cancel it first.", existingId: mine.id };
  if ([...sites.values()].filter((j) => j !== self && isActive(j)).length >= s.maxActiveJobs) return { ok: false, status: 429, error: "The server is busy with other full website tests. Please try again in a few minutes." };
  if (!countStart) return null;
  const rateKey = client.ip ? `ip:${client.ip}` : `sid:${client.sid}`;
  const recent = (starts.get(rateKey) || []).filter((t) => Date.now() - t < 3600_000);
  if (recent.length >= s.maxJobsPerClientPerHour) return { ok: false, status: 429, error: `Limit reached: at most ${s.maxJobsPerClientPerHour} full website tests (including Deep Testing runs) per hour. Please try again later.` };
  starts.set(rateKey, [...recent, Date.now()]);
  return null;
}

/** "all" or a whole number from 1 to the hard safety limit. */
export function parsePageCount(input: unknown): { ok: true; value: number | "all" } | { ok: false; error: string } {
  const s = config.site;
  if (input === undefined || input === null || input === "") return { ok: true, value: s.defaultMaxPages === "all" ? "all" : Math.min(s.defaultMaxPages, s.maxPagesLimit) };
  if (input === "all") return { ok: true, value: "all" };
  const n = Number(input);
  if (!Number.isInteger(n) || n < 1 || n > s.maxPagesLimit) return { ok: false, error: `The page count must be "All discovered URLs" or a whole number from 1 to ${s.maxPagesLimit} (the safety limit per job).` };
  return { ok: true, value: n };
}

/**
 * Starts a Full Website Testing job, subject to safeguards:
 *  - one active website job per browser session (cookie),
 *  - at most SITE_MAX_ACTIVE_JOBS active website jobs on the server,
 *  - at most SITE_MAX_JOBS_PER_CLIENT_PER_HOUR starts per hour per client IP (per session when no proxy supplies the IP).
 * These are fairness limits, not strong identity: the server-wide cap is the hard limit.
 */
export function createSiteJob(url: string, maxPagesInput: unknown, client: SiteClient, deps: SiteDeps = defaultDeps(), opts: { mode?: unknown } = {}): CreateResult {
  cleanup(deps);
  const prepared = prepareJob(url, maxPagesInput, client, deps, opts);
  if (!prepared.ok) return prepared;
  const limited = checkLimits(client);
  if (limited) return limited;
  const { job } = prepared;
  sites.set(job.id, job);
  persist(job);
  job.done = launch(job, () => runSiteJob(job).catch((e) => failJob(job, e)));
  return { ok: true, job };
}

function prepareJob(url: string, maxPagesInput: unknown, client: SiteClient, deps: SiteDeps, opts: { mode?: unknown }): CreateResult {
  const count = parsePageCount(maxPagesInput);
  if (!count.ok) return { ok: false, status: 400, error: count.error };
  const mode = opts.mode === undefined || opts.mode === null || opts.mode === "" ? "fast" : opts.mode;
  if (mode !== "fast" && mode !== "deep") return { ok: false, status: 400, error: 'The testing mode must be "fast" (Fast Website Scan) or "deep" (Deep Testing).' };
  return { ok: true, job: {
    id: crypto.randomUUID(), url, client, mode, requested: count.value, maxPages: count.value === "all" ? config.site.maxPagesLimit : count.value,
    phase: "discovering", createdAt: Date.now(), startedAt: new Date().toISOString(),
    pages: [], reports: new Map(), log: [], cancel: new AbortController(), done: Promise.resolve(), deps,
  } };
}

/** Fairness limits from the shared database (every instance sees every job); the hourly limit counts website jobs started. */
async function checkRemoteLimits(ops: RemoteSiteOps, client: SiteClient, self?: SiteJob, countStart = true): Promise<Exclude<CreateResult, { ok: true }> | null> {
  const s = config.site;
  const r = await ops.limits(client, { since: new Date(Date.now() - 3600_000).toISOString(), liveAfter: new Date(Date.now() - 10 * 60_000).toISOString() });
  if (r.mineActiveId && r.mineActiveId !== self?.id) return { ok: false, status: 409, error: "A full website test is already running for you. Wait for it to finish or cancel it first.", existingId: r.mineActiveId };
  if (r.active - (self && r.mineActiveId === self.id ? 1 : 0) >= s.maxActiveJobs) return { ok: false, status: 429, error: "The server is busy with other full website tests. Please try again in a few minutes." };
  if (countStart && r.recentStarts >= s.maxJobsPerClientPerHour) return { ok: false, status: 429, error: `Limit reached: at most ${s.maxJobsPerClientPerHour} full website tests (including Deep Testing runs) per hour. Please try again later.` };
  return null;
}

/**
 * Starts a website job. With shared storage the job row is saved (owned by this instance) before the id is returned, so
 * every instance can find it; `work` is the promise to keep alive with after(). Rejects (with nothing started) when the
 * database cannot be written. Without shared storage this is createSiteJob().
 */
export async function startSiteJob(url: string, maxPagesInput: unknown, client: SiteClient, deps: SiteDeps = defaultDeps(), opts: { mode?: unknown } = {}): Promise<CreateResult & { work?: Promise<void> }> {
  const ops = deps.remote;
  if (!ops) { const r = createSiteJob(url, maxPagesInput, client, deps, opts); return r.ok ? { ...r, work: jobWork(r.job) } : r; }
  cleanup(deps);
  const prepared = prepareJob(url, maxPagesInput, client, deps, opts);
  if (!prepared.ok) return prepared;
  const limited = await checkRemoteLimits(ops, client);
  if (limited) return limited;
  const { job } = prepared;
  await ops.insert(toPersisted(job), { owner: INSTANCE, active: true, expiresAt: new Date(job.createdAt + config.site.resultsTtlMs).toISOString() });
  sites.set(job.id, job);
  job.done = launch(job, () => runSiteJob(job).catch((e) => failJob(job, e)));
  // expired jobs are removed in the background; a failure never affects the new job
  const housekeeping = ops.purgeExpired().catch(() => console.error("[site] expired job cleanup failed"));
  return { ok: true, job, work: Promise.all([jobWork(job), housekeeping]).then(() => {}) };
}

/**
 * Deep Testing / retry / resume with shared storage: the job is claimed by this instance first (so two instances can never
 * run it at once), then the existing start logic runs; ownership is released again if nothing was started.
 */
export async function runOnJob(id: string, start: (job: SiteJob) => CreateResult, client: SiteClient, opts: { countStart?: boolean; deps?: SiteDeps } = {}): Promise<CreateResult & { work?: Promise<void> }> {
  const deps = opts.deps ?? defaultDeps();
  const loaded = await loadSiteJob(id, { reports: !!deps.remote, deps, readOnly: true });
  if (!loaded) return { ok: false, status: 404, error: "Website test not found or expired." };
  const ops = deps.remote;
  if (!ops) { const r = start(loaded.job); return r.ok ? { ...r, work: jobWork(r.job) } : r; }
  // a job another instance is running (or that was just continued here) cannot take new work until it has finished
  if (loaded.continued || loaded.job.runningElsewhere) return { ok: false, status: 409, error: "This website test is still running. Wait for it to finish first." };
  const limited = await checkRemoteLimits(ops, client, loaded.job, opts.countStart ?? false);
  if (limited) return limited;
  if (!(await ops.claim(id, INSTANCE, staleBefore(), { resetCancel: true }))) return { ok: false, status: 409, error: "This website test is still running." };
  // reload under ownership (another instance may have changed it between the read and the claim)
  const fresh = await ops.load(id, { reports: true });
  if (!fresh) return { ok: false, status: 404, error: "Website test not found or expired." };
  const job = fromSnapshot({ ...fresh, cancelRequested: false }, deps, "live");
  job.runningElsewhere = false;
  sites.set(id, job);
  const r = start(job);
  if (!r.ok) { await ops.release(toPersisted(job), INSTANCE, docActive(toPersisted(job))).catch(() => {}); return r; }
  return { ...r, work: jobWork(job) };
}

function failJob(job: SiteJob, e: unknown) {
  job.phase = "failed";
  job.error = "The website test failed unexpectedly.";
  job.finishedAt = new Date().toISOString();
  console.error("[site] job failed", job.id, e);
  persist(job);
}

// ------------------------------------------------------------------ the page queue (bounded concurrency)
/** Classifies a finished page. HTTP errors and unreachable pages are failures, never successes. */
function classify(job: SiteJob, page: SitePage, report: AuditReport) {
  summarisePage(page, report);
  const s = report.access.httpStatus;
  if (report.access.blocked) { page.outcome = "skipped"; page.reason = trunc(report.statusNote, 200); }
  else if (report.status === "FAILED") { page.outcome = "failed"; page.reason = trunc(report.statusNote, 200); }
  else if (s !== undefined && s >= 400) { page.outcome = "failed"; page.reason = `The page returned HTTP ${s}.`; }
  else if (report.access.outsideRedirect) { page.outcome = "skipped"; page.reason = `Redirects outside the website to ${safeDisplayUrl(report.access.outsideRedirect)}; the target was not scanned.`; }
  else if (report.status === "PARTIAL") { page.outcome = "completed_with_errors"; page.reason = trunc(report.statusNote, 200); }
  else page.outcome = "completed";
  // the title / description / H1 of an error or block page are not the page's own: never show or compare them
  if (page.outcome === "failed" || page.outcome === "skipped") { delete page.title; delete page.description; delete page.h1; delete page.sections; delete page.issueRows; }
  try {
    if (report.finalUrl && !inScope(new URL(report.finalUrl), new URL(job.url))) page.reason = `${page.reason ? page.reason + " " : ""}Redirected outside the website to ${safeDisplayUrl(report.finalUrl)}; results are for that page.`;
  } catch { /* ignore malformed final URL */ }
}

/**
 * Effective pages-at-once for a stage. A robots.txt Crawl-delay is honoured as the gap between page requests, so it means
 * one page at a time; Deep Testing is also bounded by the browser audit slots (MAX_CONCURRENT_AUDITS).
 */
function concurrencyFor(job: SiteJob, stage: Stage) {
  if (crawlDelayMs(job) > 0) return 1;
  const n = Math.max(1, Math.floor(job.deps.concurrency || 1));
  return stage === "deep" ? Math.max(1, Math.min(n, config.maxConcurrentAudits)) : n;
}

/** A failure worth another attempt: a network error, a timeout, HTTP 5xx or 429. HTTP 4xx, blocked or off-site pages are final. */
function isTransient(page: SitePage, report: AuditReport | undefined, threw: boolean) {
  if (page.outcome !== "failed") return false;
  if (threw) return true;
  const s = report?.access.httpStatus;
  if (s !== undefined) return s >= 500 || s === 429;
  return !!report?.access.error && !report.access.blocked;
}

/** Clears a page's previous attempt before it is tested again. */
function resetPage(page: SitePage) {
  for (const k of ["reason", "retryable", "startedAt", "finishedAt", "durationMs", "httpStatus", "finalUrl", "title", "description", "h1"] as const) delete page[k];
  Object.assign(page, { issues: 0, warnings: 0, failedChecks: 0, categories: {} });
}

type StopReason = { outcome: "cancelled" | "skipped"; reason: string };
const CANCELLED_BEFORE: StopReason = { outcome: "cancelled", reason: "Cancelled by the user before this page was tested." };
/** The invocation's time budget is used up: the remaining pages stay pending and the next invocation continues them. */
const PAUSED: StopReason = { outcome: "skipped", reason: "paused" };

/**
 * Processes the pending pages of one queue with a bounded worker pool: up to `concurrency` pages are tested at once; as soon
 * as one finishes, the next pending page starts (page starts are at least `delayMs` apart, so the website is never flooded).
 * Every page has its own time limit, counted from the moment it actually starts testing (time spent waiting for a free slot
 * never counts), and gets one final outcome. A temporary failure is retried automatically. Each result is saved
 * immediately. One page failing, hanging or timing out never stops or delays the others. Finished pages are never re-run.
 */
async function runQueue(job: SiteJob, stage: Stage, run: StageRun, o: {
  delayMs: number; pageTimeoutMs: number; concurrency: number; retries: number;
  exec: (page: SitePage, signal: AbortSignal, onStart: (auditId?: string) => void) => Promise<{ auditId?: string; report: AuditReport }>;
}) {
  const { deps } = job;
  const log = logTo(job);
  const signal = run.cancel.signal;
  const t0 = Date.now();
  const total = run.pages.length;
  const label = stage === "fast" ? "Scanning" : "Deep testing";
  const queue = run.pages.filter((p) => p.outcome === "pending");
  const size = deps.batchSize;
  const batchPages = (b: number) => run.pages.filter((p) => batchOf(p.no, size) === b);
  // batches that were already complete before this run (e.g. on resume) are not reported again
  const loggedBatches = new Set<number>();
  for (let b = 1; b <= Math.ceil(total / size); b++) if (batchPages(b).every((p) => TERMINAL_OUTCOMES.includes(p.outcome))) loggedBatches.add(b);
  let stop: StopReason | undefined;
  let gate: Promise<void> = Promise.resolve();
  let lastStartAt = -Infinity;
  let startedHere = 0;

  // a page is started only if it can finish (its own time limit) before the invocation's deadline; at least one page
  // is always started per invocation, so a job always makes progress
  const outOfBudget = () => job.deadline !== undefined && startedHere > 0 && Date.now() + o.pageTimeoutMs > job.deadline;
  const stopNow = (): StopReason | undefined => signal.aborted ? CANCELLED_BEFORE
    : Date.now() - t0 > deps.jobTimeoutMs ? { outcome: "skipped", reason: `Not tested: the job time limit (${Math.round(deps.jobTimeoutMs / 60000)} min) was reached.` }
      : outOfBudget() ? PAUSED : undefined;

  /** Politeness: page starts are spaced at least delayMs apart across all workers. */
  // A FIFO gate: each page start waits until delayMs after the previous page's ACTUAL start. (Reserving start times in
  // advance is not enough: when the event loop is busy, several sleeping workers wake together and would start at once.)
  function waitTurn(): Promise<void> {
    const turn = gate.then(async () => {
      for (let wait = lastStartAt + o.delayMs - Date.now(); wait > 0 && !signal.aborted; wait = lastStartAt + o.delayMs - Date.now()) await deps.sleep(wait, signal);
      lastStartAt = Date.now();
    });
    gate = turn;
    return turn;
  }

  /** One attempt. Returns whether a failure was temporary (worth retrying). */
  async function attempt(page: SitePage): Promise<boolean> {
    page.outcome = "waiting";
    const pageAc = new AbortController();
    const onCancel = () => pageAc.abort("cancelled");
    signal.addEventListener("abort", onCancel, { once: true });
    // waiting for a free slot has its own, long limit; the page's time limit starts only when testing starts
    let timer = setTimeout(() => pageAc.abort("slot-wait"), deps.slotWaitMs);
    let started = 0;
    let report: AuditReport | undefined;
    let threw = false;
    try {
      const r = await o.exec(page, pageAc.signal, (auditId) => {
        clearTimeout(timer);
        timer = setTimeout(() => pageAc.abort("timeout"), o.pageTimeoutMs);
        page.outcome = "testing";
        if (auditId) page.auditId = auditId;
        page.startedAt = new Date().toISOString();
        started = Date.now();
      });
      if (r.auditId) page.auditId = r.auditId;
      report = r.report;
      run.reports.set(page.no, report);
      classify(job, page, report);
    } catch (e) {
      const auditId = (e as { auditId?: string }).auditId;
      if (auditId) page.auditId = auditId;
      const why = pageAc.signal.reason;
      if (why === "timeout") {
        threw = true;
        page.outcome = "failed";
        page.reason = `Timed out: the page did not finish testing within ${Math.round(o.pageTimeoutMs / 1000)}s (time spent waiting for a free slot is not counted), so its test was stopped.`;
      } else if (why === "cancelled") {
        page.outcome = "cancelled"; page.retryable = true;
        page.reason = started ? "Cancelled by the user while this page was being tested; partial results were discarded." : "Cancelled by the user while this page was waiting for a free audit slot; it was not tested.";
      } else if (why === "slot-wait") {
        page.outcome = "skipped"; page.retryable = true;
        page.reason = `Not tested: no free testing slot became available within ${Math.round(deps.slotWaitMs / 60000)} min because other audits were running on the server. Retry this page.`;
      } else {
        threw = true;
        page.outcome = "failed";
        page.reason = `The test could not be completed: ${trunc((e as Error).message, 160)}`;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onCancel);
    }
    page.finishedAt = new Date().toISOString();
    if (started) page.durationMs = Date.now() - started;
    return isTransient(page, report, threw);
  }

  async function testPage(page: SitePage) {
    log(`[${page.no}/${total}] ${label} ${safeDisplayUrl(page.url)}…`);
    for (let n = 1; ; n++) {
      page.attempts = n;
      const temporary = await attempt(page);
      if (!temporary || n > o.retries || stopNow()) break;
      log(`[${page.no}/${total}] temporary failure (${page.reason}) — retrying in ${(deps.retryDelayMs / 1000).toFixed(1)}s (attempt ${n + 1} of ${o.retries + 1}).`);
      await deps.sleep(deps.retryDelayMs, signal);
      if (signal.aborted) break; // the failed result of the last attempt is kept
      run.reports.delete(page.no);
      resetPage(page);
    }
    // saved immediately: a later failure, cancellation or restart never loses this page's result
    persistPage(job, stage, page, run.reports.get(page.no) ?? null);
    const b = batchOf(page.no, size);
    if (stage === "fast" && !loggedBatches.has(b) && batchPages(b).every((p) => TERMINAL_OUTCOMES.includes(p.outcome))) {
      loggedBatches.add(b);
      persist(job);
      const nos = batchPages(b).map((p) => p.no);
      log(`Batch ${b} of ${Math.ceil(total / size)} saved (pages ${nos[0]}–${nos[nos.length - 1]}).`);
    }
    log(`[${page.no}/${total}] ${page.outcome.replace(/_/g, " ")}${page.durationMs !== undefined ? ` in ${(page.durationMs / 1000).toFixed(1)}s` : ""}${page.reason ? ` — ${page.reason}` : ""}`);
  }

  async function worker() {
    for (;;) {
      if ((stop ??= stopNow())) return;
      const page = queue.shift();
      if (!page) return;
      await waitTurn();
      if ((stop ??= stopNow())) { queue.unshift(page); return; }
      startedHere++;
      await testPage(page);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, queue.length)) }, worker));
  // a cancellation that arrives after the budget ran out still cancels the remaining pages
  const final = stop === PAUSED && signal.aborted ? CANCELLED_BEFORE : stop ?? (signal.aborted ? CANCELLED_BEFORE : undefined);
  if (final === PAUSED) return true;
  if (final) for (const p of run.pages) if (p.outcome === "pending") { p.outcome = final.outcome; p.reason = final.reason; p.retryable = true; }
  return false;
}

async function runFast(job: SiteJob) {
  const { deps } = job;
  const log = logTo(job);
  const signal = job.cancel.signal;
  job.phase = "testing";
  job.finishedAt = undefined;
  const delay = Math.max(deps.fastDelayMs, crawlDelayMs(job));
  const ctx = fastScanContext(job.url);
  const todo = job.pages.filter((p) => p.outcome === "pending").length;
  const n = concurrencyFor(job, "fast");
  log(`Fast Website Scan: ${todo} page(s) to scan, ${n === 1 ? "one page at a time" : `up to ${n} pages at a time`}${crawlDelayMs(job) ? " (robots.txt sets a Crawl-delay)" : ""}, with HTTP + HTML parsing (no browser)${delay ? `, page starts at least ${delay / 1000}s apart` : ""}; each page has its own ${Math.round(deps.fastPageTimeoutMs / 1000)}s time limit.`);
  persist(job);
  const paused = await runQueue(job, "fast", job, {
    delayMs: delay, pageTimeoutMs: deps.fastPageTimeoutMs, concurrency: n, retries: deps.retries,
    exec: async (_page, pageSignal, onStart) => ({ report: await deps.fastAudit(_page.url, { signal: pageSignal, onStart: () => onStart(), ctx }) }),
  });
  if (paused) return pauseNote(job, "Fast Website Scan");
  job.finishedAt = new Date().toISOString();
  const allOk = job.pages.every((p) => p.outcome === "completed");
  job.phase = signal.aborted ? "cancelled" : allOk ? "completed" : "completed_with_warnings";
  const scanned = job.pages.filter((p) => p.outcome === "completed" || p.outcome === "completed_with_errors").length;
  log(job.phase === "cancelled" ? `Fast Website Scan cancelled. ${scanned} page result(s) are kept; you can resume to scan the rest.` : `Fast Website Scan finished: ${scanned} of ${job.pages.length} page(s) scanned.`);
  persist(job);
}

/** The invocation's time budget ran out: progress is saved and the next request continues the job automatically. */
function pauseNote(job: SiteJob, stage: string) {
  const left = (job.deep && deepActive(job) && !fastActive(job) ? job.deep.pages : job.pages).filter((p) => p.outcome === "pending").length;
  logTo(job)(`${stage}: ${left} page(s) left. Progress saved; the test continues automatically in a new server invocation.`);
  persist(job);
}

/** Discover → deduplicate → select → queue → scan the pages (SITE_CONCURRENCY at a time), saving each result as it finishes. */
export async function runSiteJob(job: SiteJob) {
  const { deps } = job;
  const log = logTo(job);
  const signal = job.cancel.signal;
  const hard = config.site.maxPagesLimit;
  log(`Discovering pages of ${safeDisplayUrl(job.url)} (${job.requested === "all" ? `all discovered URLs, up to the safety limit of ${hard} per job` : `up to ${job.requested} page(s)`})…`);
  let found: DiscoveryResult;
  try {
    found = await deps.discover(job.url, { maxPages: job.requested, hardLimit: hard, signal, log });
  } catch (e) {
    job.finishedAt = new Date().toISOString();
    if (signal.aborted) { job.phase = "cancelled"; log("Cancelled during URL discovery. No pages were tested."); persist(job); return; }
    job.phase = "failed";
    job.error = trunc((e as Error).message, 300);
    log(job.error);
    persist(job);
    return;
  }
  job.discovery = found.info;
  job.maxPages = found.info.maxPages;
  job.robots = found.robots ?? null;
  job.observed = found.observed;
  job.pages = found.selected.map((url, i) => ({ no: i + 1, url, outcome: "pending", issues: 0, warnings: 0, failedChecks: 0, categories: {} }));
  if (found.info.overHardLimit) log(`${found.info.discovered} URLs discovered — more than the safety limit of ${hard} per job. ${found.info.selected} are tested in this job; ${found.info.discovered - found.info.selected} are listed as not selected.`);
  if (signal.aborted) {
    for (const p of job.pages) { p.outcome = "cancelled"; p.reason = "Cancelled before testing started."; p.retryable = true; }
    job.phase = "cancelled";
    job.finishedAt = new Date().toISOString();
    log("Cancelled before testing started.");
    persist(job);
    return;
  }
  if (job.mode === "deep") {
    job.phase = "ready";
    job.finishedAt = new Date().toISOString();
    log(`URL discovery finished: ${found.info.discovered} URL(s). Select up to ${config.site.deepMaxPages} page(s) for Deep Testing.`);
    persist(job);
    return;
  }
  await runFast(job);
}

// ------------------------------------------------------------------ Deep Testing on selected pages
/**
 * Runs the full single-page audit (Chromium, viewports, screenshots, page load times) on pages the user selected from this
 * website's discovered URLs — never on arbitrary URLs and never automatically on every page. Pages run one at a time.
 */
export function startDeepTesting(id: string, urlsInput: unknown, client: SiteClient): CreateResult {
  const job = getSiteJob(id);
  if (!job) return { ok: false, status: 404, error: "Website test not found or expired." };
  if (fastActive(job) || !job.discovery) return { ok: false, status: 409, error: "Deep Testing can start once URL discovery and the Fast Website Scan have finished." };
  if (deepActive(job)) return { ok: false, status: 409, error: "Deep Testing is already running for this website test." };
  const max = config.site.deepMaxPages;
  if (!Array.isArray(urlsInput) || !urlsInput.length) return { ok: false, status: 400, error: "Select at least one page for Deep Testing." };
  const allowed = new Map<string, string>();
  for (const u of [...job.discovery.queue, ...job.discovery.notSelected, ...job.pages.map((p) => p.url)]) {
    const n = normalizeUrl(u);
    if (n && !allowed.has(dedupeKey(n))) allowed.set(dedupeKey(n), u);
  }
  const picked: string[] = [];
  for (const raw of urlsInput) {
    const n = typeof raw === "string" ? normalizeUrl(raw) : null;
    const url = n && allowed.get(dedupeKey(n));
    if (!url) return { ok: false, status: 400, error: `Only URLs discovered for this website can be deep tested (${typeof raw === "string" ? safeDisplayUrl(raw) : "invalid value"}).` };
    if (!picked.includes(url)) picked.push(url);
  }
  if (picked.length > max) return { ok: false, status: 400, error: `Select at most ${max} page(s) for one Deep Testing run (SITE_DEEP_MAX_PAGES).` };
  const limited = checkLimits(client, job);
  if (limited) return limited;
  const deep: DeepRun = {
    phase: "testing", startedAt: new Date().toISOString(), pages: picked.map((url, i) => ({ no: i + 1, url, outcome: "pending", issues: 0, warnings: 0, failedChecks: 0, categories: {} })),
    reports: new Map(), cancel: new AbortController(), done: Promise.resolve(),
  };
  // a previous Deep Testing run of this job is replaced; its audit reports leave memory (screenshot folders are removed)
  if (job.deep) removeJobs(job.deep.pages.map((p) => p.auditId).filter((x): x is string => !!x));
  job.deep = deep;
  deep.done = launch(job, () => runDeep(job, deep).catch((e) => deepFailed(job, deep, e)));
  return { ok: true, job };
}

async function runDeep(job: SiteJob, deep: DeepRun) {
  const { deps } = job;
  const log = logTo(job);
  const delay = Math.max(deps.delayMs, crawlDelayMs(job));
  const n = concurrencyFor(job, "deep");
  log(`Deep Testing ${deep.pages.length} selected page(s) ${n === 1 ? "one at a time" : `up to ${n} at a time`} with the full audit (Chromium, mobile/tablet/desktop views, screenshots, page load times)${delay ? `, page starts at least ${delay / 1000}s apart` : ""}.`);
  persist(job);
  const paused = await runQueue(job, "deep", deep, {
    // a full audit is expensive and deterministic enough: no automatic retry (the user can retry a failed page)
    delayMs: delay, pageTimeoutMs: deps.pageTimeoutMs, concurrency: n, retries: 0,
    exec: (page, signal, onStart) => deps.audit(page.url, job.id, { signal, onStart }),
  });
  if (paused) return pauseNote(job, "Deep Testing");
  deep.finishedAt = new Date().toISOString();
  deep.phase = deep.cancel.signal.aborted ? "cancelled" : deep.pages.every((p) => p.outcome === "completed") ? "completed" : "completed_with_warnings";
  log(deep.phase === "cancelled" ? "Deep Testing cancelled." : `Deep Testing finished: ${deep.pages.filter((p) => p.outcome === "completed" || p.outcome === "completed_with_errors").length} of ${deep.pages.length} page(s) audited.`);
  persist(job);
}

// ------------------------------------------------------------------ resume, cancel, status
const unfinished = (p: SitePage) => p.outcome === "pending" || p.outcome === "cancelled" || (p.outcome === "skipped" && !!p.retryable) || !TERMINAL_OUTCOMES.includes(p.outcome);
const isResumable = (job: SiteJob) => !isActive(job) && !!job.discovery && job.phase !== "ready" && job.pages.some(unfinished);

/**
 * Tests selected pages again — by default every page that failed, was not tested or was cancelled. Pages that are not
 * listed keep their results. level "deep" retries pages of the last Deep Testing run. Body: { pages?: number[], level? }.
 */
export function retrySitePages(id: string, input: { pages?: unknown; level?: unknown }, client: SiteClient): CreateResult {
  const job = getSiteJob(id);
  if (!job) return { ok: false, status: 404, error: "Website test not found or expired." };
  if (isActive(job)) return { ok: false, status: 409, error: "This website test is still running. Retry failed pages when it has finished." };
  const level = input.level === "deep" ? "deep" : input.level === undefined || input.level === null || input.level === "" || input.level === "fast" ? "fast" : null;
  if (!level) return { ok: false, status: 400, error: 'The testing level must be "fast" or "deep".' };
  const run: StageRun | undefined = level === "deep" ? job.deep : job.discovery && job.phase !== "ready" ? job : undefined;
  if (!run) return { ok: false, status: 409, error: level === "deep" ? "No Deep Testing run to retry." : "This website test has no Fast Website Scan results to retry." };
  let picked: SitePage[];
  if (input.pages === undefined || input.pages === null) picked = run.pages.filter((p) => p.outcome === "failed" || p.outcome === "skipped" || p.outcome === "cancelled");
  else {
    if (!Array.isArray(input.pages) || !input.pages.length || input.pages.length > run.pages.length) return { ok: false, status: 400, error: "Select at least one page to retry." };
    picked = [];
    for (const no of input.pages) {
      const p = run.pages.find((x) => x.no === no);
      if (!p) return { ok: false, status: 400, error: `Page ${String(no).slice(0, 20)} is not part of this website test.` };
      if (!RETRYABLE_OUTCOMES.includes(p.outcome)) return { ok: false, status: 400, error: `${safeDisplayUrl(p.url)} was tested successfully; only failed, untested or cancelled pages can be retried.` };
      if (!picked.includes(p)) picked.push(p);
    }
  }
  if (!picked.length) return { ok: false, status: 409, error: "Nothing to retry: no page failed or was left untested." };
  const limited = checkLimits(client, job, false);
  if (limited) return limited;
  for (const p of picked) {
    run.reports.delete(p.no);
    resetPage(p);
    delete p.attempts;
    p.outcome = "pending";
  }
  run.cancel = new AbortController();
  logTo(job)(`Retrying ${picked.length} page(s)${level === "deep" ? " with Deep Testing" : ""}: ${picked.slice(0, 5).map((p) => safeDisplayUrl(p.url)).join(", ")}${picked.length > 5 ? "…" : ""}. Other pages keep their results.`);
  if (level === "deep") {
    const deep = job.deep!;
    deep.phase = "testing";
    deep.finishedAt = undefined;
    deep.done = launch(job, () => runDeep(job, deep).catch((e) => {
      deep.phase = "completed_with_warnings";
      deep.finishedAt = new Date().toISOString();
      console.error("[site] deep retry failed", job.id, e);
      persist(job);
    }));
  } else {
    job.error = undefined;
    job.done = launch(job, () => runFast(job).catch((e) => failJob(job, e)));
  }
  return { ok: true, job };
}

/** Continues a cancelled, interrupted or time-limited Fast Scan from the first unfinished URL; finished pages are kept, never re-tested. */
export function resumeSiteJob(id: string, client: SiteClient): CreateResult {
  const job = getSiteJob(id);
  if (!job) return { ok: false, status: 404, error: "Website test not found or expired." };
  if (isActive(job)) return { ok: false, status: 409, error: "This website test is still running." };
  if (!isResumable(job)) return { ok: false, status: 409, error: "Nothing to resume: every selected page already has a result." };
  const limited = checkLimits(client, job, false);
  if (limited) return limited;
  const todo = job.pages.filter(unfinished);
  for (const p of todo) {
    p.outcome = "pending";
    delete p.reason; delete p.retryable; delete p.startedAt; delete p.finishedAt; delete p.durationMs; delete p.attempts;
  }
  job.cancel = new AbortController();
  job.error = undefined;
  logTo(job)(`Resuming from ${safeDisplayUrl(todo[0].url)}: ${todo.length} unfinished page(s); ${job.pages.length - todo.length} finished page result(s) are kept and not tested again.`);
  job.done = launch(job, () => runFast(job).catch((e) => failJob(job, e)));
  return { ok: true, job };
}

export function cancelSiteJob(id: string): SiteJob | undefined {
  const job = getSiteJob(id);
  if (!job) return job;
  if (fastActive(job)) {
    logTo(job)("Cancellation requested — stopping the current page and skipping the rest…");
    job.cancel.abort();
  } else if (deepActive(job)) {
    logTo(job)("Deep Testing cancellation requested — stopping the current page and skipping the rest…");
    job.deep!.cancel.abort();
  }
  return job;
}

/**
 * Cancels a running job from any instance. With shared storage: the owner (this instance, or another one through the
 * database flag it reads with every heartbeat) stops the current page and skips the rest; a job waiting to be continued
 * is continued here only to record the cancellation. `work` is the promise to keep alive with after(), if any.
 */
export async function requestSiteCancel(id: string, deps: SiteDeps = defaultDeps()): Promise<{ job: SiteJob; work?: Promise<void> } | undefined> {
  if (!deps.remote) { const job = cancelSiteJob(id); return job && { job }; }
  const loaded = await loadSiteJob(id, { deps });
  if (!loaded) return undefined;
  const { job } = loaded;
  if (job.owned) { abortActive(job); return { job, work: loaded.continued ?? jobWork(job) }; }
  if (job.runningElsewhere) {
    await deps.remote.requestCancel(id);
    job.cancel.abort(); job.deep?.cancel.abort(); // shown as "cancellation requested" until the owner has stopped
  }
  return { job };
}

/** In memory, or reloaded from disk (e.g. after a server restart or after leaving memory). */
export function getSiteJob(id: string, deps: SiteDeps = defaultDeps()): SiteJob | undefined {
  if (!ID.test(id)) return undefined;
  const mem = sites.get(id);
  if (mem) return mem;
  const loaded = loadJob(id, deps);
  if (loaded) sites.set(id, loaded);
  return loaded;
}

/** Test helper: drops a job from memory, as a server restart would (its saved files stay). */
export function forgetSiteJob(id: string) { sites.delete(id); }

export function siteStatus(job: SiteJob): SiteStatus {
  const discovered = job.discovery?.discovered ?? 0;
  const deep = job.deep;
  return {
    id: job.id, url: job.url, mode: job.mode, phase: job.phase, createdAt: job.startedAt, finishedAt: job.finishedAt, maxPages: job.maxPages, error: job.error,
    cancelRequested: fastActive(job) ? job.cancel.signal.aborted : deep && deepActive(job) ? deep.cancel.signal.aborted : job.cancel.signal.aborted,
    resumable: isResumable(job), discovery: job.discovery, pages: job.pages,
    progress: siteProgress(job.pages, discovered, { stage: job.phase === "discovering" ? "discovery" : "fast", delayMs: Math.max(job.deps.fastDelayMs, crawlDelayMs(job)), batchSize: job.deps.batchSize }),
    deep: deep && { phase: deep.phase, startedAt: deep.startedAt, finishedAt: deep.finishedAt, pages: deep.pages,
      progress: siteProgress(deep.pages, discovered, { stage: "deep", delayMs: Math.max(job.deps.delayMs, crawlDelayMs(job)), batchSize: job.deps.batchSize }) },
    limits: { deepMaxPages: config.site.deepMaxPages, batchSize: job.deps.batchSize, concurrency: concurrencyFor(job, "fast") },
    log: job.log.slice(-60),
  };
}

export function siteReport(job: SiteJob): SiteReport {
  const d = job.deep;
  const deep = d ? buildSiteReport({ url: job.url, startedAt: d.startedAt, finishedAt: d.finishedAt, phase: d.phase, level: "full", discovery: job.discovery, pages: d.pages, reports: d.reports }) : undefined;
  return buildSiteReport({ url: job.url, startedAt: job.startedAt, finishedAt: job.finishedAt, phase: job.phase, error: job.error, level: "fast", discovery: job.discovery, pages: job.pages, reports: job.reports, deep });
}

/** The website summary can be exported once URL discovery has finished (while pages are still being tested it is marked IN PROGRESS). */
export const reportReady = (job: SiteJob) => !!job.discovery || !isActive(job);
export const isJobActive = isActive;

export const SESSION_COOKIE = "qa_sid";
const SID_RE = /(?:^|;\s*)qa_sid=([0-9a-f-]{36})(?:;|$)/;

/**
 * Identifies the caller: the session cookie (created if missing; returned as newSid so the route can set it) and,
 * when a reverse proxy supplies it, the client IP from X-Forwarded-For / X-Real-IP. Neither is strong identity.
 */
export function clientFrom(req: Request): { client: SiteClient; newSid?: string } {
  const sid = (req.headers.get("cookie") || "").match(SID_RE)?.[1];
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip")?.trim();
  const ip = fwd ? fwd.slice(0, 64) : undefined;
  if (sid) return { client: { sid, ip } };
  const newSid = crypto.randomUUID();
  return { client: { sid: newSid, ip }, newSid };
}

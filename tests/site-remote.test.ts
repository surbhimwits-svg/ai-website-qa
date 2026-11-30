/**
 * Full Website Testing with shared storage (Supabase) — the Vercel setup, where every request may reach a different
 * function instance and one invocation may run for at most a few minutes. The database is an in-memory fake with the
 * same semantics (owner, heartbeat, claim, cancel flag); "another instance" is simulated by dropping the job from memory.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditReport, Category, Check } from "@/lib/audit/types";
import type { RemoteSiteOps } from "@/lib/site/remoteStore";
import type { PersistedJob, Stage } from "@/lib/site/store";
import type { SitePage } from "@/lib/site/types";

process.env.AUDIT_HEARTBEAT_SECONDS = "0.05";
process.env.AUDIT_STALE_SECONDS = "90";
process.env.SITE_FAST_DELAY_MS = "0";
process.env.SITE_PAGE_RETRIES = "0";
process.env.SITE_MAX_ACTIVE_JOBS = "5";
process.env.SITE_MAX_JOBS_PER_CLIENT_PER_HOUR = "50";

const URLS = ["https://example.com/", "https://example.com/a", "https://example.com/b", "https://example.com/c", "https://example.com/d", "https://example.com/e"];

// ------------------------------------------------------------------ in-memory database with the real semantics
type Row = { doc: PersistedJob; active: boolean; owner: string | null; heartbeat_at: string | null; cancel_requested: boolean; client_sid: string; client_ip?: string; created_at: string; updated_at: string };
const db = vi.hoisted(() => ({ rows: new Map<string, unknown>(), pages: new Map<string, Map<string, unknown>>(), fastCalls: [] as string[], fastMs: 20, after: [] as Promise<unknown>[] }));
const clone = <T>(x: T): T => structuredClone(x);
const now = () => new Date().toISOString();
const row = (id: string) => db.rows.get(id) as Row | undefined;

const fakeOps: RemoteSiteOps = {
  async insert(doc, meta) {
    db.rows.set(doc.id, { doc: clone(doc), active: meta.active, owner: meta.owner, heartbeat_at: now(), cancel_requested: false, client_sid: doc.client.sid, client_ip: doc.client.ip, created_at: new Date(doc.createdAt).toISOString(), updated_at: now() } satisfies Row);
  },
  async saveDoc(doc, patch) {
    const r = row(doc.id);
    if (!r || (patch.owner && r.owner !== patch.owner)) return;
    Object.assign(r, { doc: clone(doc), active: patch.active, updated_at: now() });
  },
  async savePage(jobId: string, stage: Stage, page: SitePage, report: AuditReport | null) {
    const m = db.pages.get(jobId) ?? new Map();
    m.set(`${stage}:${page.no}`, { stage, page: clone(page), report: clone(report), savedAt: now() });
    db.pages.set(jobId, m);
  },
  async load(id, opts) {
    const r = row(id);
    if (!r) return null;
    const records = [...(db.pages.get(id)?.values() ?? [])].map((p) => { const x = clone(p) as { stage: Stage; page: SitePage; report: AuditReport | null; savedAt: string }; return { ...x, report: opts.reports ? x.report : null }; });
    return { doc: clone(r.doc), owner: r.owner, heartbeatAt: r.heartbeat_at, cancelRequested: r.cancel_requested, records };
  },
  async claim(id, owner, staleBefore, opts = {}) {
    const r = row(id);
    if (!r || (r.owner && r.heartbeat_at && r.heartbeat_at >= staleBefore)) return false;
    Object.assign(r, { owner, heartbeat_at: now(), ...(opts.resetCancel ? { cancel_requested: false } : {}) });
    return true;
  },
  async heartbeat(doc, owner, active) {
    const r = row(doc.id);
    if (!r || r.owner !== owner) return { cancelRequested: false };
    Object.assign(r, { doc: clone(doc), active, heartbeat_at: now(), updated_at: now() });
    return { cancelRequested: r.cancel_requested };
  },
  async release(doc, owner, active) {
    const r = row(doc.id);
    if (!r || r.owner !== owner) return;
    Object.assign(r, { doc: clone(doc), active, owner: null, heartbeat_at: now(), updated_at: now() });
  },
  async requestCancel(id) { const r = row(id); if (r) r.cancel_requested = true; },
  async limits(client, opts) {
    const rows = [...db.rows.values()] as Row[];
    const live = rows.filter((r) => r.active && r.updated_at > opts.liveAfter);
    return { mineActiveId: live.find((r) => r.client_sid === client.sid)?.doc.id, active: live.length, recentStarts: rows.filter((r) => r.created_at > opts.since && r.client_sid === client.sid).length };
  },
  async purgeExpired() {},
};

vi.mock("@/lib/site/remoteStore", async (orig) => ({ ...(await orig<typeof import("@/lib/site/remoteStore")>()), supabaseSiteOps: () => fakeOps }));
vi.mock("@/lib/site/discover", () => ({
  discoverSite: async (_u: string, o: { maxPages: number | "all" }) => {
    const sel = URLS.slice(0, o.maxPages === "all" ? URLS.length : o.maxPages);
    return { selected: sel, info: { startUrl: sel[0], scope: "example.com", discovered: URLS.length, selected: sel.length, maxPages: sel.length, limited: false, excluded: [], excludedTotal: 0, warnings: [], robots: "none", sitemaps: [], linkPagesFetched: 1, crawlDepth: 3, selectionRule: "rule", queue: sel, notSelected: [], finishedAt: new Date().toISOString() } };
  },
}));
vi.mock("@/lib/audit/fast", async (orig) => ({
  ...(await orig<typeof import("@/lib/audit/fast")>()),
  runFastAudit: async (url: string) => { db.fastCalls.push(url); await new Promise((r) => setTimeout(r, db.fastMs)); return makeReport(url); },
}));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (p: Promise<unknown>) => { db.after.push(p); } }));

let common: typeof import("@/lib/audit/common");
let config: typeof import("@/lib/config").config;
let site: typeof import("@/lib/site/jobs");
let POST: typeof import("@/app/api/site/route").POST;
let STATUS: typeof import("@/app/api/site/[id]/route").GET;
let CANCEL: typeof import("@/app/api/site/[id]/cancel/route").POST;
let JSON_EXPORT: typeof import("@/app/api/site/[id]/json/route").GET;
beforeAll(async () => {
  process.env.SUPABASE_URL = "https://project.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "sb_secret_test_value_never_exposed";
  common = await import("@/lib/audit/common");
  config = (await import("@/lib/config")).config;
  site = await import("@/lib/site/jobs");
  POST = (await import("@/app/api/site/route")).POST;
  STATUS = (await import("@/app/api/site/[id]/route")).GET;
  CANCEL = (await import("@/app/api/site/[id]/cancel/route")).POST;
  JSON_EXPORT = (await import("@/app/api/site/[id]/json/route")).GET;
});
const DEFAULT_BUDGET = 270_000;
/** One invocation's time budget (read by defaultDeps() for every new job / continuation). */
const budget = (ms: number) => { config.site.runBudgetMs = ms; };
afterEach(() => budget(DEFAULT_BUDGET));

function makeReport(url: string): AuditReport {
  const categories: Category[] = [common.makeCategory("seo", [common.pass("Title", "ok", "source") as Check])];
  return {
    submittedUrl: url, finalUrl: url, startedAt: new Date().toISOString(), timezone: "UTC", status: "COMPLETED", statusNote: "note",
    access: { httpStatus: 200, redirects: [] }, pageSummary: "", categories, h1List: [], headingOutline: [], perf: [], imageRows: [], spellingRows: [],
    screenshots: [], recommendations: [], limitations: { tested: [], notTested: [], tools: [], restrictions: [], unavailable: [] },
    counts: { total: 0, pass: 0, fail: 0, warning: 0, notTested: 0, na: 0, bySeverity: { Critical: 0, High: 0, Medium: 0, Low: 0, Informational: 0 } },
    score: { overall: null, message: "", method: [], categoryScores: [] },
  };
}

let sidNo = 0;
const post = (maxPages: number) => POST(new Request("https://qa.example/api/site", {
  method: "POST", headers: { "Content-Type": "application/json", cookie: `qa_sid=00000000-0000-4000-8000-${String(++sidNo).padStart(12, "0")}` },
  body: JSON.stringify({ url: "https://example.com/", maxPages }),
}));
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;
const status = async (id: string) => { const res = await STATUS(new Request(`https://qa.example/api/site/${id}`), ctx(id)); return { res, body: res.status === 200 ? await res.json() : null }; };
/** Everything kept alive with after() so far (and anything those started). */
async function drain() { while (db.after.length) await db.after.shift(); }
/** Another server instance: this job is not in its memory. */
const elsewhere = (id: string) => site.forgetSiteJob(id);

beforeEach(() => { db.rows.clear(); db.pages.clear(); db.fastCalls = []; db.fastMs = 20; db.after = []; vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe("Full Website Testing across server instances (Supabase)", () => {
  it("saves the job before replying, so a status request on another instance finds it (never 'not found')", async () => {
    const res = await post(4);
    expect(res.status).toBe(202);
    const { id } = await res.json();
    expect(row(id)?.owner).toBeTruthy(); // saved and owned before the id was returned
    elsewhere(id);
    const s = await status(id);
    expect(s.res.status).toBe(200);
    expect(s.body.status.id).toBe(id);
    await drain();
    elsewhere(id);
    const done = await status(id);
    expect(done.body.status.phase).toBe("completed");
    expect(done.body.status.pages.map((p: SitePage) => p.outcome)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(done.body.report.pages).toHaveLength(4); // the website report is built from the saved page reports
    expect(row(id)).toMatchObject({ owner: null, active: false });
    // exports read every page's full report from the database
    elsewhere(id);
    const json = await (await JSON_EXPORT(new Request("https://qa.example/x"), ctx(id))).json();
    expect(json.pageReports.map((p: { report: AuditReport | null }) => p.report?.submittedUrl)).toEqual(URLS.slice(0, 4));
  });

  it("continues a job across invocations when one invocation's time budget is used up; every page is tested exactly once", async () => {
    budget(1); // one page per invocation
    db.fastMs = 5;
    const res = await post(6);
    const { id } = await res.json();
    await drain();
    // the first invocation paused: progress saved, ownership released, pages left pending
    let r = row(id)!;
    expect(r.owner).toBeNull();
    expect(r.active).toBe(true);
    expect(r.doc.phase).toBe("testing");
    expect(r.doc.log.some((l) => /continues automatically/.test(l.message))).toBe(true);
    // each status poll (on any instance) continues the job until it is finished
    for (let i = 0; i < 20 && row(id)!.active; i++) { elsewhere(id); expect((await status(id)).res.status).toBe(200); await drain(); }
    r = row(id)!;
    expect(r.active).toBe(false);
    expect(r.doc.phase).toBe("completed");
    expect([...db.fastCalls].sort()).toEqual([...URLS].sort()); // no page tested twice, none skipped
    elsewhere(id);
    const s = await status(id);
    expect(s.body.status.pages.every((p: SitePage) => p.outcome === "completed")).toBe(true);
  });

  it("does not take over a job another instance is running (fresh heartbeat), and cancels it through the database", async () => {
    db.fastMs = 400;
    const res = await post(2);
    const { id } = await res.json();
    // pretend the owner is another (live) instance
    Object.assign(row(id)!, { owner: "other-instance", heartbeat_at: now() });
    elsewhere(id);
    const s = await status(id);
    expect(s.body.status.phase).not.toBe("interrupted");
    expect(row(id)!.owner).toBe("other-instance"); // not claimed
    const c = await CANCEL(new Request("https://qa.example/x", { method: "POST" }), ctx(id));
    expect(c.status).toBe(202);
    expect((await c.json()).status.cancelRequested).toBe(true);
    expect(row(id)!.cancel_requested).toBe(true);
    await drain().catch(() => {});
  });

  it("an owner picks up a cancellation requested on another instance with its next heartbeat", async () => {
    db.fastMs = 100;
    const res = await post(6);
    const { id } = await res.json();
    await fakeOps.requestCancel(id); // e.g. the Cancel button handled by another instance
    await drain();
    const r = row(id)!;
    expect(r.doc.phase).toBe("cancelled");
    expect(r.active).toBe(false);
    expect(db.fastCalls.length).toBeLessThan(6);
  });

  it("continues a job whose owner stopped sending heartbeats (function ended or crashed)", async () => {
    db.fastMs = 5;
    const res = await post(3);
    const { id } = await res.json();
    await drain();
    // simulate an owner that died mid-job: active, owned, heartbeat long ago, one page left without a result
    const r = row(id)!;
    r.doc.phase = "testing"; r.active = true; r.owner = "dead-instance"; r.heartbeat_at = new Date(Date.now() - 10 * 60_000).toISOString();
    r.doc.pages[2].outcome = "testing";
    db.pages.get(id)!.delete("fast:3");
    db.fastCalls = [];
    elsewhere(id);
    await status(id);
    await drain();
    expect(db.fastCalls).toEqual([URLS[2]]); // only the unfinished page is tested again
    expect(row(id)).toMatchObject({ owner: null, active: false });
    expect(row(id)!.doc.phase).toBe("completed");
  });

  it("read-only requests (exports) never continue a job", async () => {
    budget(1);
    db.fastMs = 5;
    const { id } = await (await post(4)).json();
    await drain();
    expect(row(id)!.active).toBe(true);
    const calls = db.fastCalls.length;
    elsewhere(id);
    await JSON_EXPORT(new Request("https://qa.example/x"), ctx(id));
    await drain();
    expect(db.fastCalls.length).toBe(calls);
    expect(row(id)!.owner).toBeNull();
  });

  it("returns 503 (not 404) when the database cannot be read, and 404 for an unknown job", async () => {
    const load = vi.spyOn(fakeOps, "load").mockRejectedValueOnce(new Error("db down"));
    const id = "00000000-0000-4000-8000-00000000abcd";
    expect((await status(id)).res.status).toBe(503);
    load.mockRestore();
    expect((await status(id)).res.status).toBe(404);
  });

  it("refuses to start (503) when the job cannot be saved", async () => {
    vi.spyOn(fakeOps, "insert").mockRejectedValueOnce(new Error("db down"));
    const res = await post(2);
    expect(res.status).toBe(503);
    expect(db.after).toHaveLength(0);
    expect(db.fastCalls).toHaveLength(0);
  });
});

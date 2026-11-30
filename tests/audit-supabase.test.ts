/**
 * Single Page Audit persistence: Supabase (mocked in memory) vs. the local in-memory fallback, reads from another server
 * instance, screenshots from private Storage, Word export from Storage, stale/expired jobs and error handling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuditReport } from "@/lib/audit/types";

const SECRET = "sb_secret_test_value_never_exposed";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const h = vi.hoisted(() => {
  process.env.AUDIT_HEARTBEAT_SECONDS = "0.05"; // fast heartbeats in tests
  process.env.AUDIT_STALE_SECONDS = "90";
  type Row = Record<string, unknown> & { id: string };
  const state = {
    rows: new Map<string, Row>(),
    objects: new Map<string, Buffer>(),
    fail: { insert: false, select: false, upload: false, download: false, update: (() => false) as (patch: Record<string, unknown>) => boolean },
    updates: [] as Record<string, unknown>[],
    clients: 0,
    // the fake audit engine
    audit: (async () => ({})) as (url: string, dir: string, progress: (m: string) => void) => Promise<unknown>,
    after: [] as Promise<unknown>[],
  };

  function query(table: string) {
    if (table !== "audit_jobs") throw new Error(`unexpected table ${table}`);
    let op: "select" | "insert" | "update" | "delete" = "select";
    let payload: Record<string, unknown> = {};
    const filters: ((r: Row) => boolean)[] = [];
    let single = false;
    let limit = Infinity;
    const exec = () => {
      const match = () => [...state.rows.values()].filter((r) => filters.every((f) => f(r)));
      if (op === "insert") {
        if (state.fail.insert) return { data: null, error: { message: "insert failed" } };
        const now = new Date().toISOString();
        state.rows.set(String(payload.id), { error: null, report: null, updated_at: now, ...payload } as unknown as Row);
        return { data: null, error: null };
      }
      if (op === "update") {
        if (state.fail.update(payload)) return { data: null, error: { message: "update failed" } };
        state.updates.push(payload);
        for (const r of match()) Object.assign(r, structuredClone(payload), { updated_at: new Date().toISOString() });
        return { data: null, error: null };
      }
      if (op === "delete") {
        for (const r of match()) state.rows.delete(r.id);
        return { data: null, error: null };
      }
      if (state.fail.select) return { data: null, error: { message: "select failed" } };
      const rows = match().slice(0, limit).map((r) => structuredClone(r));
      return { data: single ? rows[0] ?? null : rows, error: null };
    };
    const b = {
      insert: (r: Record<string, unknown>) => { op = "insert"; payload = structuredClone(r); return b; },
      update: (p: Record<string, unknown>) => { op = "update"; payload = structuredClone(p); return b; },
      delete: () => { op = "delete"; return b; },
      select: () => b,
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return b; },
      lt: (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) < v); return b; },
      limit: (n: number) => { limit = n; return b; },
      maybeSingle: () => { single = true; return b; },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve().then(exec).then(res, rej),
    };
    return b;
  }

  function bucket(name: string) {
    if (name !== "audit-screenshots") throw new Error(`unexpected bucket ${name}`);
    return {
      upload: async (p: string, data: Buffer) => {
        if (state.fail.upload) return { data: null, error: { message: "upload failed", status: 500 } };
        state.objects.set(p, Buffer.from(data));
        return { data: { path: p }, error: null };
      },
      download: async (p: string) => {
        if (state.fail.download) return { data: null, error: { message: "internal error", status: 500, statusCode: "500" } };
        const o = state.objects.get(p);
        if (!o) return { data: null, error: { message: "Object not found", status: 400, statusCode: "404" } };
        return { data: new Blob([new Uint8Array(o)]), error: null };
      },
      list: async (prefix: string) => ({ data: [...state.objects.keys()].filter((k) => k.startsWith(`${prefix}/`)).map((k) => ({ name: k.slice(prefix.length + 1) })), error: null }),
      remove: async (paths: string[]) => { for (const p of paths) state.objects.delete(p); return { data: [], error: null }; },
    };
  }

  const createClient = () => { state.clients++; return { from: query, storage: { from: bucket } }; };
  return { state, createClient };
});

vi.mock("@supabase/supabase-js", () => ({ createClient: vi.fn(h.createClient) }));
vi.mock("@/lib/audit/engine", () => ({ runAudit: vi.fn((url: string, dir: string, progress: (m: string) => void) => h.state.audit(url, dir, progress)) }));
// the Word builder is replaced by a probe that records which screenshots were readable in the folder it was given
const docxProbe = vi.hoisted(() => ({ calls: [] as { dir: string; files: string[] }[] }));
vi.mock("@/lib/report/docx", () => ({
  buildDocx: vi.fn(async (report: AuditReport, dir: string) => {
    const fsm = await import("node:fs");
    const files = report.screenshots.map((s) => s.file).filter((f) => fsm.existsSync(`${dir}/${f}`));
    docxProbe.calls.push({ dir, files });
    return Buffer.from("DOCX");
  }),
  reportFileName: () => "report.docx",
}));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (p: Promise<unknown>) => { h.state.after.push(p); } }));

import * as jobs from "@/lib/jobs";
import { purgeExpiredJobs } from "@/lib/auditStore";
import { POST } from "@/app/api/audit/route";
import { GET as getStatus } from "@/app/api/audit/[id]/route";
import { GET as getShot } from "@/app/api/audit/[id]/screenshot/[file]/route";
import { GET as getDocx } from "@/app/api/audit/[id]/docx/route";

const SHOTS = ["issue-01-desktop.png", "issue-02-mobile.png"];

/** Fake engine: writes the screenshots it reports into the job folder, like the real one. */
function auditWithShots(files = SHOTS, gate?: Promise<void>) {
  return async (url: string, dir: string, progress: (m: string) => void) => {
    progress("Loading the page…");
    if (gate) await gate;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f), PNG);
    progress("Done.");
    return { submittedUrl: url, startedAt: new Date().toISOString(), screenshots: files.map((file) => ({ file, caption: "c", viewport: "Desktop" })) } as unknown as AuditReport;
  };
}

async function run(url = "https://example.com/") {
  let task: Promise<unknown> | undefined;
  const job = await jobs.createJob(url, { keepAlive: (t) => { task = t; } });
  return { job, done: () => task! };
}

/** Another server instance: nothing of this job in memory or on disk. */
function forgetLocally(id: string) {
  (globalThis as unknown as { __qaJobs: Map<string, unknown> }).__qaJobs.delete(id);
  fs.rmSync(path.join(jobs.JOB_ROOT, id), { recursive: true, force: true });
}

const ctx = (p: Record<string, string>) => ({ params: Promise.resolve(p) }) as never;
const req = (u = "http://localhost/") => new Request(u);
const enableSupabase = () => { process.env.SUPABASE_URL = "https://project.supabase.co"; process.env.SUPABASE_SECRET_KEY = SECRET; };
const disableSupabase = () => { delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SECRET_KEY; };
const tmpShotDirs = () => fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith("ai-website-qa-shots-"));

beforeEach(() => {
  const s = h.state;
  s.rows.clear(); s.objects.clear(); s.updates = []; s.after = []; docxProbe.calls = [];
  s.fail = { insert: false, select: false, upload: false, download: false, update: () => false };
  s.audit = auditWithShots();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); disableSupabase(); });

describe("local fallback (no Supabase variables)", () => {
  beforeEach(disableSupabase);

  it("keeps jobs in memory and serves screenshots from the job folder without touching Supabase", async () => {
    const clientsBefore = h.state.clients;
    const { job, done } = await run();
    await done();
    expect(job.state).toBe("done");
    expect(h.state.rows.size).toBe(0);
    expect(h.state.clients).toBe(clientsBefore);
    expect(await jobs.getAuditJob(job.id)).toBe(job);
    const res = await getShot(req(), ctx({ id: job.id, file: SHOTS[0] }));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    const docx = await getDocx(req(), ctx({ id: job.id }));
    expect(docx.status).toBe(200);
    expect(docxProbe.calls[0]).toEqual({ dir: job.dir, files: SHOTS });
  });

  it("returns 404 for a job this instance does not know", async () => {
    const res = await getStatus(req(), ctx({ id: "00000000-0000-4000-8000-000000000000" }));
    expect(res.status).toBe(404);
  });
});

/**
 * Production regression ("Audit not found or expired." on Vercel): POST /api/audit and GET /api/audit/[id] run in
 * different function instances that share no memory, so an audit kept only in memory can never be found again.
 */
describe("serverless host (Vercel) without job storage", () => {
  const post = (url = "https://example.com/") =>
    POST(new Request("http://localhost/api/audit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url }) }));
  beforeEach(disableSupabase);
  afterEach(() => { delete process.env.VERCEL; });

  it("reproduces the bug: an in-memory audit is 'not found' when the status request reaches another instance", async () => {
    const res = await post();
    expect(res.status).toBe(202);
    const { id } = await res.json();
    await Promise.all(h.state.after);
    forgetLocally(id); // the status route runs in a different function instance
    const status = await getStatus(req(), ctx({ id }));
    expect(status.status).toBe(404);
    expect((await status.json()).error).toBe("Audit not found or expired.");
  });

  it("refuses to start (503 with a clear reason) instead of handing out an id that can never be found", async () => {
    process.env.VERCEL = "1";
    const engine = vi.mocked((await import("@/lib/audit/engine")).runAudit);
    engine.mockClear();
    const res = await post();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: jobs.STORAGE_NOT_CONFIGURED_ERROR });
    expect(body.id).toBeUndefined();
    expect(h.state.after).toHaveLength(0); // nothing was started or kept alive
    expect(engine).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("[audit] not started:", expect.stringContaining("SUPABASE_URL and SUPABASE_SECRET_KEY"));
    await expect(jobs.createJob("https://example.com/")).rejects.toBeInstanceOf(jobs.AuditStorageNotConfiguredError);
  });

  it("works on Vercel once Supabase is configured: the status is found from another instance", async () => {
    process.env.VERCEL = "1";
    enableSupabase();
    const res = await post();
    expect(res.status).toBe(202);
    const { id } = await res.json();
    await Promise.all(h.state.after);
    forgetLocally(id);
    const status = await getStatus(req(), ctx({ id }));
    expect(status.status).toBe(200);
    expect((await status.json()).state).toBe("done");
  });
});

describe("Deep Testing pages (Full Website Testing) with Supabase", () => {
  beforeEach(enableSupabase);
  const SITE = "11111111-1111-4111-8111-111111111111";

  it("saves the page's audit like a Single Page Audit: status, screenshots and Word images work on another instance", async () => {
    const { auditId } = await jobs.runPageAudit("https://example.com/p", SITE);
    const row = h.state.rows.get(auditId)!;
    expect(row.state).toBe("done");
    // kept as long as the website results (48 h), not just the single-audit TTL
    expect(Date.parse(String(row.expires_at)) - Date.parse(String(row.created_at))).toBeGreaterThan(24 * 3600_000);
    expect([...h.state.objects.keys()].sort()).toEqual(SHOTS.map((f) => `${auditId}/${f}`).sort());
    forgetLocally(auditId);
    const status = await getStatus(req(), ctx({ id: auditId }));
    expect(status.status).toBe(200);
    expect((await status.json()).state).toBe("done");
    expect((await getShot(req(), ctx({ id: auditId, file: SHOTS[0] }))).status).toBe(200);
    // the website Word report / page downloads get a folder with the page's screenshots (downloaded from Storage)
    const seen = await jobs.withAuditDirs(new Map([[1, auditId]]), async (dirs) => SHOTS.filter((f) => fs.existsSync(path.join(dirs.get(1)!, f))));
    expect(seen).toEqual(SHOTS);
    expect(tmpShotDirs()).toEqual([]); // temporary folders are removed afterwards
  });

  it("records a failed page audit as an error", async () => {
    h.state.audit = async () => { throw new Error("browser crashed"); };
    const e = await jobs.runPageAudit("https://example.com/p", SITE).catch((x) => x as Error & { auditId: string });
    expect(h.state.rows.get(e.auditId)!.state).toBe("error");
  });

  it("still tests the page when its audit row cannot be saved (the website job keeps the result)", async () => {
    h.state.fail.insert = true;
    const r = await jobs.runPageAudit("https://example.com/p", SITE);
    expect(r.report.screenshots).toHaveLength(2);
    expect(h.state.rows.size).toBe(0);
  });
});

describe("Supabase persistence", () => {
  beforeEach(enableSupabase);

  it("saves the job before replying, then progress, heartbeat, screenshots and the final report", async () => {
    let open!: () => void;
    h.state.audit = auditWithShots(SHOTS, new Promise<void>((r) => { open = r; }));
    const { job, done } = await run();
    const row = h.state.rows.get(job.id)!;
    expect(row).toMatchObject({ id: job.id, url: "https://example.com/", state: "queued" });
    expect(Date.parse(String(row.expires_at)) - job.createdAt).toBe(120 * 60 * 1000); // JOB_TTL_MINUTES
    expect(row.heartbeat_at).toBeTruthy();

    try {
      // while running: another instance sees the state and the progress
      await new Promise((r) => setTimeout(r, 1200));
      forgetLocally(job.id);
      const mid = await jobs.getAuditJob(job.id);
      expect(mid?.state).toBe("running");
      expect(mid?.progress.map((p) => p.message)).toContain("Loading the page…");
      const beats = h.state.updates.filter((u) => "heartbeat_at" in u).length;
      expect(beats).toBeGreaterThan(2);
    } finally {
      (globalThis as unknown as { __qaJobs: Map<string, unknown> }).__qaJobs.set(job.id, job); // back on the running instance
      open(); // always release the audit slot, so a failure here cannot block the following tests
      await done();
    }
    expect(job.state).toBe("done");
    expect([...h.state.objects.keys()].sort()).toEqual(SHOTS.map((f) => `${job.id}/${f}`).sort());
    const final = h.state.rows.get(job.id)!;
    expect(final.state).toBe("done");
    expect((final.report as AuditReport).screenshots).toHaveLength(2);
    expect((final.progress as { message: string }[]).at(-1)?.message).toBe("Done.");

    // no heartbeat after the final state
    const writes = h.state.updates.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(h.state.updates.length).toBe(writes);
  });

  it("serves status, screenshots and the Word report from another instance", async () => {
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);

    const status = await getStatus(req(), ctx({ id: job.id }));
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body).toMatchObject({ id: job.id, state: "done" });
    expect(body.report.screenshots).toHaveLength(2);

    const shot = await getShot(req(), ctx({ id: job.id, file: SHOTS[1] }));
    expect(shot.status).toBe(200);
    expect(shot.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await shot.arrayBuffer()).equals(PNG)).toBe(true);

    const before = tmpShotDirs();
    const docx = await getDocx(req(), ctx({ id: job.id }));
    expect(docx.status).toBe(200);
    expect(docxProbe.calls).toHaveLength(1);
    expect(docxProbe.calls[0].files).toEqual(SHOTS); // the screenshots were downloaded for the Word report
    expect(docxProbe.calls[0].dir).not.toBe(job.dir);
    expect(fs.existsSync(docxProbe.calls[0].dir)).toBe(false); // temporary folder removed
    expect(tmpShotDirs()).toEqual(before);
  });

  it("never exposes the secret key or a Storage URL in responses", async () => {
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);
    const text = await (await getStatus(req(), ctx({ id: job.id }))).text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("supabase.co");
  });

  it("reports an error (never done) when a screenshot upload fails", async () => {
    h.state.fail.upload = true;
    const { job, done } = await run();
    await done();
    expect(job.state).toBe("error");
    expect(job.error).toBe(jobs.SAVE_FAILED_ERROR);
    expect(job.report).toBeUndefined();
    expect(h.state.rows.get(job.id)).toMatchObject({ state: "error", error: jobs.SAVE_FAILED_ERROR, report: null });
  }, 15000);

  it("reports an error when the final report cannot be saved", async () => {
    h.state.fail.update = (p) => p.state === "done";
    const { job, done } = await run();
    await done();
    expect(job.state).toBe("error");
    expect(job.error).toBe(jobs.SAVE_FAILED_ERROR);
    expect(h.state.rows.get(job.id)?.state).toBe("error");
  }, 15000);

  it("saves the failed state when the audit itself throws", async () => {
    h.state.audit = async () => { throw new Error("browser crashed"); };
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);
    const read = await jobs.getAuditJob(job.id);
    expect(read).toMatchObject({ state: "error", error: jobs.AUDIT_FAILED_ERROR });
    expect(read?.progress.at(-1)?.message).toBe("Error: browser crashed");
  });

  it("does not start an audit when the job row cannot be created", async () => {
    h.state.fail.insert = true;
    const audit = vi.fn(h.state.audit);
    h.state.audit = audit;
    const res = await POST(new Request("http://localhost/api/audit", { method: "POST", body: JSON.stringify({ url: "https://example.com/" }) }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/could not be started/);
    expect(h.state.after).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
  });

  it("POST keeps the audit alive with after() and returns the saved job id", async () => {
    const res = await POST(new Request("http://localhost/api/audit", { method: "POST", body: JSON.stringify({ url: "https://example.com/" }) }));
    expect(res.status).toBe(202);
    const { id } = await res.json();
    expect(h.state.rows.has(id)).toBe(true);
    expect(h.state.after).toHaveLength(1);
    await h.state.after[0];
    expect(h.state.rows.get(id)?.state).toBe("done");
  });

  it("returns 503 (not 404) when the database cannot be read", async () => {
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);
    h.state.fail.select = true;
    expect((await getStatus(req(), ctx({ id: job.id }))).status).toBe(503);
    expect((await getShot(req(), ctx({ id: job.id, file: SHOTS[0] }))).status).toBe(503);
    expect((await getDocx(req(), ctx({ id: job.id }))).status).toBe(503);
  });
});

describe("stale and expired jobs", () => {
  beforeEach(enableSupabase);
  const id = "11111111-1111-4111-8111-111111111111";
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const seed = (extra: Record<string, unknown>) => h.state.rows.set(id, {
    id, url: "https://example.com/", state: "running", progress: [], error: null, report: null,
    created_at: ago(200_000), updated_at: ago(200_000), heartbeat_at: ago(5_000), expires_at: new Date(Date.now() + 3600_000).toISOString(), ...extra,
  });

  it("keeps a running job with a recent heartbeat", async () => {
    seed({});
    expect((await jobs.getAuditJob(id))?.state).toBe("running");
    expect(h.state.rows.get(id)?.state).toBe("running");
  });

  it("reports a job whose heartbeat stopped as failed and saves that", async () => {
    seed({ heartbeat_at: ago(120_000) });
    const job = await jobs.getAuditJob(id);
    expect(job).toMatchObject({ state: "error", error: jobs.STALE_JOB_ERROR });
    expect(h.state.rows.get(id)).toMatchObject({ state: "error", error: jobs.STALE_JOB_ERROR });
  });

  it("never marks a finished job stale", async () => {
    seed({ state: "done", heartbeat_at: ago(120_000), report: { screenshots: [] } });
    expect((await jobs.getAuditJob(id))?.state).toBe("done");
  });

  it("treats an expired job as not found", async () => {
    seed({ state: "done", expires_at: ago(1000) });
    expect(await jobs.getAuditJob(id)).toBeUndefined();
    expect((await getStatus(req(), ctx({ id }))).status).toBe(404);
  });

  it("purges expired rows together with their screenshots, and only those", async () => {
    seed({ state: "done", expires_at: ago(1000) });
    h.state.objects.set(`${id}/issue-01-desktop.png`, PNG);
    const live = "22222222-2222-4222-8222-222222222222";
    h.state.rows.set(live, { id: live, state: "done", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    h.state.objects.set(`${live}/issue-01-desktop.png`, PNG);
    expect(await purgeExpiredJobs()).toEqual([id]);
    expect(h.state.rows.has(id)).toBe(false);
    expect(h.state.objects.has(`${id}/issue-01-desktop.png`)).toBe(false);
    expect(h.state.rows.has(live)).toBe(true);
    expect(h.state.objects.has(`${live}/issue-01-desktop.png`)).toBe(true);
  });
});

describe("screenshot route", () => {
  beforeEach(enableSupabase);

  it("serves only screenshots the report lists", async () => {
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);
    expect((await getShot(req(), ctx({ id: job.id, file: "issue-09-desktop.png" }))).status).toBe(404);
    expect((await getShot(req(), ctx({ id: job.id, file: "../secret.png" }))).status).toBe(404);
    expect((await getShot(req(), ctx({ id: "not-a-uuid", file: SHOTS[0] }))).status).toBe(404);
  });

  it("returns 404 when the object is missing and 503 when Storage fails", async () => {
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);
    h.state.objects.delete(`${job.id}/${SHOTS[0]}`);
    expect((await getShot(req(), ctx({ id: job.id, file: SHOTS[0] }))).status).toBe(404);
    h.state.fail.download = true;
    expect((await getShot(req(), ctx({ id: job.id, file: SHOTS[1] }))).status).toBe(503);
  });

  it("the Word report fails (and cleans up) when Storage fails", async () => {
    const { job, done } = await run();
    await done();
    forgetLocally(job.id);
    h.state.fail.download = true;
    const before = tmpShotDirs();
    expect((await getDocx(req(), ctx({ id: job.id }))).status).toBe(500);
    expect(docxProbe.calls).toHaveLength(0);
    expect(tmpShotDirs()).toEqual(before);
  });
});

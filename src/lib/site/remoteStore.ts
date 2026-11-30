/**
 * Supabase persistence for Full Website Testing (public.site_jobs + public.site_job_pages), used when SUPABASE_URL and
 * SUPABASE_SECRET_KEY are set. On a serverless host every request may reach a different instance, so the job state and
 * every finished page live in the database; the instance running a job ("owner") writes a heartbeat, and a job whose
 * owner stopped (function time limit, crash) is continued by the next instance that reads it.
 * Server-only; Supabase error details go to the server log only.
 */
import "server-only";
import type { AuditReport } from "../audit/types";
import { getSupabaseAdmin } from "../supabase/server";
import type { PageRecord, PersistedJob, Stage } from "./store";
import type { SitePage } from "./types";

export const SITE_TABLE = "site_jobs";
export const SITE_PAGES_TABLE = "site_job_pages";

export interface SiteSnapshot {
  doc: PersistedJob;
  owner: string | null;
  heartbeatAt: string | null;
  cancelRequested: boolean;
  /** Finished pages. `report` is only loaded when asked for (status polling needs the page rows only). */
  records: PageRecord[];
}

export interface RemoteLimits { mineActiveId?: string; active: number; recentStarts: number }

/** Everything Full Website Testing needs from the database. Injectable, so tests can use an in-memory fake. */
export interface RemoteSiteOps {
  insert(doc: PersistedJob, meta: { owner: string; active: boolean; expiresAt: string }): Promise<void>;
  /** Saves the job document. With `owner`, only while that instance still owns the job (a late write never re-claims it). */
  saveDoc(doc: PersistedJob, patch: { active: boolean; owner?: string; heartbeat?: boolean }): Promise<void>;
  savePage(jobId: string, stage: Stage, page: SitePage, report: AuditReport | null): Promise<void>;
  load(id: string, opts: { reports: boolean }): Promise<SiteSnapshot | null>;
  /** Atomically takes ownership when nobody owns the job or its owner's heartbeat is older than staleBefore. */
  claim(id: string, owner: string, staleBefore: string, opts?: { resetCancel?: boolean }): Promise<boolean>;
  /** Heartbeat with the latest state; returns whether a cancellation was requested from another instance. */
  heartbeat(doc: PersistedJob, owner: string, active: boolean): Promise<{ cancelRequested: boolean }>;
  /** Final save of a run: ownership is released so another instance may continue (or the job is finished). */
  release(doc: PersistedJob, owner: string, active: boolean): Promise<void>;
  requestCancel(id: string): Promise<void>;
  limits(client: { sid: string; ip?: string }, opts: { since: string; liveAfter: string }): Promise<RemoteLimits>;
  purgeExpired(): Promise<void>;
}

export class SiteStoreError extends Error {
  constructor(op: string, cause?: unknown) {
    super(`Website test storage failed: ${op}`);
    this.name = "SiteStoreError";
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

const fail = (op: string, cause: unknown): never => {
  console.error(`[site-store] ${op} failed:`, (cause as { message?: string })?.message || cause);
  throw new SiteStoreError(op, cause);
};

type Row = { doc: PersistedJob; owner: string | null; heartbeat_at: string | null; cancel_requested: boolean };
type PageRow = { stage: Stage; no: number; page: SitePage; report?: AuditReport | null; saved_at: string };

export function supabaseSiteOps(): RemoteSiteOps {
  const db = () => getSupabaseAdmin();
  return {
    async insert(doc, meta) {
      const { error } = await db().from(SITE_TABLE).insert({
        id: doc.id, doc, active: meta.active, owner: meta.owner, heartbeat_at: new Date().toISOString(), cancel_requested: false,
        client_sid: doc.client.sid, client_ip: doc.client.ip ?? null, created_at: new Date(doc.createdAt).toISOString(), expires_at: meta.expiresAt,
      });
      if (error) fail("insert website job", error);
    },
    async saveDoc(doc, patch) {
      let q = db().from(SITE_TABLE).update({ doc, active: patch.active, ...(patch.heartbeat ? { heartbeat_at: new Date().toISOString() } : {}) }).eq("id", doc.id);
      if (patch.owner) q = q.eq("owner", patch.owner);
      const { error } = await q;
      if (error) fail("save website job", error);
    },
    async savePage(jobId, stage, page, report) {
      const { error } = await db().from(SITE_PAGES_TABLE)
        .upsert({ job_id: jobId, stage, no: page.no, page, report, saved_at: new Date().toISOString() }, { onConflict: "job_id,stage,no" });
      if (error) fail("save website page", error);
    },
    async load(id, opts) {
      const { data, error } = await db().from(SITE_TABLE).select("doc,owner,heartbeat_at,cancel_requested").eq("id", id).maybeSingle();
      if (error) fail("read website job", error);
      if (!data) return null;
      const row = data as Row;
      const pages = await db().from(SITE_PAGES_TABLE).select(opts.reports ? "stage,no,page,report,saved_at" : "stage,no,page,saved_at")
        .eq("job_id", id).order("stage").order("no").limit(5000);
      if (pages.error) fail("read website pages", pages.error);
      const records: PageRecord[] = ((pages.data || []) as unknown as PageRow[]).map((p) => ({ stage: p.stage, page: p.page, report: p.report ?? null, savedAt: p.saved_at }));
      return { doc: row.doc, owner: row.owner, heartbeatAt: row.heartbeat_at, cancelRequested: !!row.cancel_requested, records };
    },
    async claim(id, owner, staleBefore, opts = {}) {
      const { data, error } = await db().from(SITE_TABLE)
        .update({ owner, heartbeat_at: new Date().toISOString(), ...(opts.resetCancel ? { cancel_requested: false } : {}) })
        .eq("id", id).or(`owner.is.null,heartbeat_at.is.null,heartbeat_at.lt.${staleBefore}`).select("id");
      if (error) fail("claim website job", error);
      return Array.isArray(data) && data.length > 0;
    },
    async heartbeat(doc, owner, active) {
      const { data, error } = await db().from(SITE_TABLE).update({ doc, active, heartbeat_at: new Date().toISOString() })
        .eq("id", doc.id).eq("owner", owner).select("cancel_requested");
      if (error) fail("website job heartbeat", error);
      return { cancelRequested: !!(data as { cancel_requested?: boolean }[] | null)?.[0]?.cancel_requested };
    },
    async release(doc, owner, active) {
      const { error } = await db().from(SITE_TABLE).update({ doc, active, owner: null, heartbeat_at: new Date().toISOString() })
        .eq("id", doc.id).eq("owner", owner);
      if (error) fail("release website job", error);
    },
    async requestCancel(id) {
      const { error } = await db().from(SITE_TABLE).update({ cancel_requested: true }).eq("id", id);
      if (error) fail("request cancellation", error);
    },
    async limits(client, opts) {
      const active = await db().from(SITE_TABLE).select("id,client_sid,owner,heartbeat_at,updated_at").eq("active", true).limit(200);
      if (active.error) fail("count active website jobs", active.error);
      // an active job counts while it is running or waiting to be continued (updated recently); abandoned rows do not block anyone
      const live = ((active.data || []) as { id: string; client_sid: string | null; updated_at: string }[]).filter((r) => r.updated_at > opts.liveAfter);
      const starts = await db().from(SITE_TABLE).select("id", { count: "exact", head: true }).gt("created_at", opts.since)
        .eq(client.ip ? "client_ip" : "client_sid", client.ip ?? client.sid);
      if (starts.error) fail("count recent website jobs", starts.error);
      return { mineActiveId: live.find((r) => r.client_sid === client.sid)?.id, active: live.length, recentStarts: starts.count ?? 0 };
    },
    async purgeExpired() {
      const { error } = await db().from(SITE_TABLE).delete().lt("expires_at", new Date().toISOString());
      if (error) fail("purge expired website jobs", error);
    },
  };
}

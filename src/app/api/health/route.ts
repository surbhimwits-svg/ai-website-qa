/**
 * Deployment self-check (no secrets): which build is live, whether the Supabase variables are set and the tables /
 * bucket exist, and the Browserless settings in use. Variable VALUES are never returned — only whether they are set.
 * ?browserless=1 also opens and closes one real Browserless session (uses Browserless units; at most once a minute).
 */
import { NextResponse } from "next/server";
import { config } from "@/lib/config";
import { connectBrowserless, redactSecrets, sessionLimitMs } from "@/lib/audit/browser";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Check = "ok" | "missing" | "error" | "not configured";
const g = globalThis as unknown as { __qaHealthBrowserlessAt?: number };

const missing = (e: { code?: string; message?: string } | null) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205" || /does not exist|could not find the table|not found/i.test(e.message || ""));

async function table(name: string, column: string): Promise<Check> {
  try {
    const { error } = await getSupabaseAdmin().from(name).select(column, { head: true, count: "exact" }).limit(1);
    if (!error) return "ok";
    console.error(`[health] table ${name}:`, error.message);
    return missing(error) ? "missing" : "error";
  } catch { return "error"; }
}

async function bucket(name: string): Promise<Check> {
  try {
    const { error } = await getSupabaseAdmin().storage.from(name).list("", { limit: 1 });
    if (!error) return "ok";
    console.error(`[health] bucket ${name}:`, error.message);
    return missing(error as { message?: string }) ? "missing" : "error";
  } catch { return "error"; }
}

export async function GET(req: Request) {
  const supabaseConfigured = isSupabaseConfigured();
  const supabase = supabaseConfigured
    ? {
      configured: true,
      // SUPABASE_URL and SUPABASE_SECRET_KEY are both set (their values are never shown)
      tables: { audit_jobs: await table("audit_jobs", "id"), site_jobs: await table("site_jobs", "id"), site_job_pages: await table("site_job_pages", "job_id") },
      buckets: { "audit-screenshots": await bucket("audit-screenshots") },
    }
    : { configured: false, missing: ["SUPABASE_URL", "SUPABASE_SECRET_KEY"].filter((k) => !(process.env[k] || "").trim()) };

  const browserless: Record<string, unknown> = {
    configured: !!config.browserlessToken,
    host: config.browserlessToken ? new URL(config.browserlessUrl).host : null,
    sessionLimitSeconds: Math.round(sessionLimitMs() / 1000),
  };
  if (new URL(req.url).searchParams.get("browserless") === "1" && config.browserlessToken) {
    if (Date.now() - (g.__qaHealthBrowserlessAt || 0) < 60_000) browserless.connection = "skipped (checked less than a minute ago)";
    else {
      g.__qaHealthBrowserlessAt = Date.now();
      try {
        const b = await connectBrowserless();
        browserless.connection = "ok";
        browserless.chromium = b.version();
        browserless.sessionLimitSeconds = Math.round(sessionLimitMs() / 1000); // 60 if the plan rejected the configured limit
        await b.close().catch(() => {});
      } catch (e) {
        browserless.connection = "error";
        browserless.error = redactSecrets((e as Error)?.message || String(e)).split("\n")[0].slice(0, 200);
      }
    }
  }

  const tablesOk = supabaseConfigured && Object.values((supabase as { tables: Record<string, Check> }).tables).every((c) => c === "ok")
    && Object.values((supabase as { buckets: Record<string, Check> }).buckets).every((c) => c === "ok");
  const serverless = !!process.env.VERCEL;
  return NextResponse.json({
    ok: (tablesOk || (!serverless && !supabaseConfigured)) && (browserless.connection === undefined || browserless.connection === "ok" || String(browserless.connection).startsWith("skipped")),
    deployment: {
      vercel: serverless,
      environment: process.env.VERCEL_ENV ?? null,
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
      region: process.env.VERCEL_REGION ?? null,
    },
    supabase,
    browserless,
    limits: { auditMaxDurationSeconds: 300, siteRunBudgetSeconds: Math.round(config.site.runBudgetMs / 1000) },
  }, { headers: { "Cache-Control": "no-store" } });
}

import { after, NextResponse } from "next/server";
import { config } from "@/lib/config";
import { clientFrom, SESSION_COOKIE, startSiteJob } from "@/lib/site/jobs";
import { validateTargetUrl } from "@/lib/security/url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// URL discovery and the first pages run after the 202 response (via after()); with Supabase the job is continued by
// the next status request when this invocation's time budget (SITE_RUN_BUDGET_SECONDS) is used up.
export const maxDuration = 300;

/** Public limits for the Full Website Testing form. */
export async function GET() {
  const s = config.site;
  return NextResponse.json({
    defaultMaxPages: s.defaultMaxPages, maxPagesLimit: s.maxPagesLimit, pageOptions: [25, 50, 100, 250].filter((n) => n < s.maxPagesLimit),
    deepMaxPages: s.deepMaxPages, batchSize: s.batchSize, delayMs: s.auditDelayMs, fastDelayMs: s.fastDelayMs, crawlDepth: s.crawlDepth,
  });
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const b = body as { url?: unknown; maxPages?: unknown; mode?: unknown };
  const v = await validateTargetUrl(b?.url);
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });
  const { client, newSid } = clientFrom(req);
  let res: NextResponse;
  try {
    const r = await startSiteJob(v.url, b?.maxPages, client, undefined, { mode: b?.mode });
    if (r.ok && r.work) after(r.work);
    res = r.ok
      ? NextResponse.json({ id: r.job.id, url: r.job.url, mode: r.job.mode, maxPages: r.job.requested }, { status: 202 })
      : NextResponse.json({ error: r.error, existingId: r.existingId }, { status: r.status });
  } catch {
    // the job could not be saved, so no other server instance could report on it: nothing was started
    res = NextResponse.json({ error: "The website test could not be started. Please try again." }, { status: 503 });
  }
  if (newSid) res.cookies.set(SESSION_COOKIE, newSid, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30, secure: new URL(req.url).protocol === "https:" });
  return res;
}

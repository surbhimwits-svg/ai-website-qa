import { after, NextResponse } from "next/server";
import { clientFrom, retrySitePages, runOnJob, SESSION_COOKIE, siteStatus } from "@/lib/site/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Tests pages again. Body: { pages?: number[] (default: every failed / not tested / cancelled page), level?: "fast" | "deep" }. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown = {};
  try {
    const text = await req.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { client, newSid } = clientFrom(req);
  const b = (body && typeof body === "object" ? body : {}) as { pages?: unknown; level?: unknown };
  let res: NextResponse;
  try {
    const r = await runOnJob(id, (job) => retrySitePages(job.id, { pages: b.pages, level: b.level }, client), client);
    if (r.ok && r.work) after(r.work);
    res = r.ok ? NextResponse.json({ status: siteStatus(r.job) }, { status: 202 }) : NextResponse.json({ error: r.error, existingId: r.existingId }, { status: r.status });
  } catch {
    res = NextResponse.json({ error: "The pages could not be retried. Please try again." }, { status: 503 });
  }
  if (newSid) res.cookies.set(SESSION_COOKIE, newSid, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30, secure: new URL(req.url).protocol === "https:" });
  return res;
}

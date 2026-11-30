import { after, NextResponse } from "next/server";
import { clientFrom, runOnJob, SESSION_COOKIE, siteStatus, startDeepTesting } from "@/lib/site/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Deep Testing runs after the 202 response (via after()); with Supabase it is continued by the next status request
export const maxDuration = 300;

/** Starts Deep Testing on pages the user selected from this website's discovered URLs. Body: { urls: string[] }. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { client, newSid } = clientFrom(req);
  let res: NextResponse;
  try {
    const r = await runOnJob(id, (job) => startDeepTesting(job.id, (body as { urls?: unknown })?.urls, client), client, { countStart: true });
    if (r.ok && r.work) after(r.work);
    res = r.ok ? NextResponse.json({ status: siteStatus(r.job) }, { status: 202 }) : NextResponse.json({ error: r.error, existingId: r.existingId }, { status: r.status });
  } catch {
    res = NextResponse.json({ error: "Deep Testing could not be started. Please try again." }, { status: 503 });
  }
  if (newSid) res.cookies.set(SESSION_COOKIE, newSid, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30, secure: new URL(req.url).protocol === "https:" });
  return res;
}

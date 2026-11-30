import { after, NextResponse } from "next/server";
import { AuditStorageNotConfiguredError, createJob, STORAGE_NOT_CONFIGURED_ERROR } from "@/lib/jobs";
import { validateTargetUrl } from "@/lib/security/url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The audit keeps running after the 202 response (via after()); on Vercel the function may live this long (seconds).
export const maxDuration = 300;

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const v = await validateTargetUrl((body as { url?: unknown })?.url);
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });
  try {
    // keep the serverless function alive until the audit (and its Browserless session) has finished
    const job = await createJob(v.url, { keepAlive: (task) => after(task) });
    return NextResponse.json({ id: job.id, url: job.url }, { status: 202 });
  } catch (e) {
    // the job could not be saved, so no other server instance could report on it: nothing was started
    if (e instanceof AuditStorageNotConfiguredError) {
      console.error("[audit] not started:", e.message); // names the missing variables, never their values
      return NextResponse.json({ error: STORAGE_NOT_CONFIGURED_ERROR }, { status: 503 });
    }
    return NextResponse.json({ error: "The audit could not be started. Please try again." }, { status: 503 });
  }
}

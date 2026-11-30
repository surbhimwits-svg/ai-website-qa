import { after, NextResponse } from "next/server";
import { isJobActive, loadSiteJob, siteReport, siteStatus } from "@/lib/site/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// with Supabase, a status request continues a job whose previous invocation used up its time budget (via after())
export const maxDuration = 300;

const STORE_ERROR = { error: "The website test status could not be read. Please try again." };

/**
 * Progress of a website job (reloaded from disk after a restart, or from Supabase on another instance). The website report
 * (built from the pages finished so far) is included once the job is no longer running, or on request with ?report=1 —
 * so results are visible while testing continues.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const want = new URL(req.url).searchParams.get("report") === "1";
  let loaded: Awaited<ReturnType<typeof loadSiteJob>>;
  try {
    loaded = await loadSiteJob(id, { reports: want });
    if (loaded?.continued) after(loaded.continued);
    // a finished job read from the database: load the page reports too, to build the website report
    if (loaded && !want && !isJobActive(loaded.job) && loaded.job.deps.remote && !loaded.job.owned) loaded = await loadSiteJob(id, { reports: true });
  } catch {
    return NextResponse.json(STORE_ERROR, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (!loaded) return NextResponse.json({ error: "Website test not found or expired." }, { status: 404 });
  const { job } = loaded;
  return NextResponse.json({ status: siteStatus(job), report: want || !isJobActive(job) ? siteReport(job) : null }, { headers: { "Cache-Control": "no-store" } });
}

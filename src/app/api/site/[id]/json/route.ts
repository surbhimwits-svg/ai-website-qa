import { loadSiteJob, reportReady, siteReport } from "@/lib/site/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Full JSON export: website summary plus every page's complete report (Fast Scan and, when run, Deep Testing). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let loaded: Awaited<ReturnType<typeof loadSiteJob>>;
  try {
    loaded = await loadSiteJob(id, { reports: true, readOnly: true });
  } catch {
    return new Response("The website test could not be read. Please try again.", { status: 503 });
  }
  if (!loaded) return new Response("Website test not found or expired.", { status: 404 });
  const { job } = loaded;
  if (!reportReady(job)) return new Response("The website report is not ready yet: URL discovery has not finished.", { status: 409 });
  const report = siteReport(job);
  const body = {
    ...report,
    pageReports: job.pages.map((p) => ({ no: p.no, url: p.url, outcome: p.outcome, testLevel: "fast", report: job.reports.get(p.no) ?? null })),
    deepPageReports: (job.deep?.pages || []).map((p) => ({ no: p.no, url: p.url, outcome: p.outcome, testLevel: "full", auditId: p.auditId, report: job.deep!.reports.get(p.no) ?? null })),
  };
  return new Response(JSON.stringify(body, null, 2), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="Website_QA_Full_Report_${report.startedAt.slice(0, 10)}.json"`, "Cache-Control": "no-store" },
  });
}

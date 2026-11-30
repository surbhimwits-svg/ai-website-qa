import { buildSiteDocx, siteReportFileName } from "@/lib/report/docx";
import { loadSiteJob, reportReady, siteReport } from "@/lib/site/jobs";
import { withAuditDirs } from "@/lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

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
  try {
    const report = siteReport(job);
    // screenshots exist only for Deep Testing pages (full audits): from this instance's disk, else from private Storage
    const ids = new Map((job.deep?.pages || []).filter((p) => p.auditId).map((p) => [p.no, p.auditId!]));
    const buf = await withAuditDirs(ids, (dirs) => buildSiteDocx(report, job.reports, new Map(), { reports: job.deep?.reports || new Map(), dirs }));
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": `attachment; filename="${siteReportFileName(report)}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    console.error("[site docx] generation failed", e);
    return new Response("The Word report could not be generated.", { status: 500 });
  }
}

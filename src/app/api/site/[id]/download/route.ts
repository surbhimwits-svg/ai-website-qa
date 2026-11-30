import { buildDownload } from "@/lib/site/downloads";
import { loadSiteJob } from "@/lib/site/jobs";
import { withAuditDirs } from "@/lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Page report downloads: ?pages=3 (one page) | ?pages=1,3,4 (selected pages, ZIP) | ?pages=all (every finished page + summary, ZIP);
 * &format=docx|json; &level=fast|deep. Pages can be downloaded as soon as they finish.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let loaded: Awaited<ReturnType<typeof loadSiteJob>>;
  try {
    loaded = await loadSiteJob(id, { reports: true, readOnly: true });
  } catch {
    return new Response("The website test could not be read. Please try again.", { status: 503 });
  }
  if (!loaded) return new Response("Website test not found or expired.", { status: 404 });
  const { job } = loaded;
  const q = new URL(req.url).searchParams;
  try {
    // Deep Testing page screenshots: from this instance's disk, else from private Storage (Word downloads only)
    const deepIds = q.get("level") === "deep" && (q.get("format") || "docx") === "docx"
      ? new Map((job.deep?.pages || []).filter((p) => p.auditId).map((p) => [p.no, p.auditId!])) : new Map<number, string>();
    const r = await withAuditDirs(deepIds, (deepDirs) => buildDownload(job, { pages: q.get("pages"), format: q.get("format"), level: q.get("level") }, { deepDirs }));
    if (!r.ok) return new Response(r.error, { status: r.status });
    return new Response(new Uint8Array(r.body), {
      headers: { "Content-Type": r.contentType, "Content-Disposition": `attachment; filename="${r.filename}"`, "Cache-Control": "no-store" },
    });
  } catch (e) {
    console.error("[site download] generation failed", e);
    return new Response("The report could not be generated.", { status: 500 });
  }
}

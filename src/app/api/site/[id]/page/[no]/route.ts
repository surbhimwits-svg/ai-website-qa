import { NextResponse } from "next/server";
import { loadSiteJob } from "@/lib/site/jobs";
import { pageView } from "@/lib/site/pageReport";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One page's report: the client-friendly view (12 categories, issues with evidence and fixes) plus the complete audit report.
 * ?level=deep for the page's Deep Testing result. Pages without a result still get a view that explains why.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string; no: string }> }) {
  const { id, no } = await params;
  let loaded: Awaited<ReturnType<typeof loadSiteJob>>;
  try {
    loaded = await loadSiteJob(id, { reports: true, readOnly: true });
  } catch {
    return NextResponse.json({ error: "The website test could not be read. Please try again." }, { status: 503 });
  }
  if (!loaded) return NextResponse.json({ error: "Website test not found or expired." }, { status: 404 });
  const { job } = loaded;
  const deep = new URL(req.url).searchParams.get("level") === "deep";
  const run = deep ? job.deep : job;
  if (!run) return NextResponse.json({ error: "This website test has no Deep Testing results." }, { status: 404 });
  const n = Number(no);
  const page = Number.isInteger(n) ? run.pages.find((p) => p.no === n) : undefined;
  if (!page) return NextResponse.json({ error: "Page not found in this website test." }, { status: 404 });
  const report = run.reports.get(n) ?? null;
  return NextResponse.json({ page, view: pageView(page, report, deep ? "full" : "fast"), report }, { headers: { "Cache-Control": "no-store" } });
}

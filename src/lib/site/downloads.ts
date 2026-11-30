/**
 * Page report downloads of a website test:
 *  - one page                → that page's Word (.docx) or JSON report only
 *  - several selected pages  → a ZIP with one report per page
 *  - all pages               → a ZIP with every finished page's report plus the website summary
 * A page's report can be downloaded as soon as that page has finished, while the rest of the website is still being tested.
 */
import path from "node:path";
import { getJob, JOB_ROOT } from "../jobs";
import { buildPageDocx, buildSiteDocx, pageReportFileName, siteReportFileName } from "../report/docx";
import { buildZip } from "../report/zip";
import { siteReport, type SiteJob } from "./jobs";
import { pageFileStem, pageJson, pageView } from "./pageReport";
import { TERMINAL_OUTCOMES, type SitePage } from "./types";

export type DownloadResult = { ok: true; body: Buffer; filename: string; contentType: string } | { ok: false; status: number; error: string };

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAX_PAGES_PER_ZIP = 500;

const hostOf = (u: string) => { try { return new URL(u).host.replace(/[^a-z0-9.-]/gi, "_"); } catch { return "website"; } };

/** pages: "all" or a comma-separated list of page numbers; format: docx | json; level: fast | deep. */
export async function buildDownload(job: SiteJob, q: { pages?: string | null; format?: string | null; level?: string | null }, opts: { deepDirs?: Map<number, string> } = {}): Promise<DownloadResult> {
  const format = q.format || "docx";
  if (format !== "docx" && format !== "json") return { ok: false, status: 400, error: 'The format must be "docx" (Word) or "json".' };
  const deep = q.level === "deep";
  if (q.level && q.level !== "fast" && q.level !== "deep") return { ok: false, status: 400, error: 'The testing level must be "fast" or "deep".' };
  const run = deep ? job.deep : job;
  if (!run) return { ok: false, status: 404, error: "This website test has no Deep Testing results." };
  const level = deep ? "full" : "fast";
  const finished = (p: SitePage) => TERMINAL_OUTCOMES.includes(p.outcome);

  let pages: SitePage[];
  const all = (q.pages || "all") === "all";
  if (all) {
    pages = run.pages.filter(finished);
    if (!pages.length) return { ok: false, status: 409, error: "No page has finished testing yet." };
  } else {
    const nos = String(q.pages).split(",").map((s) => s.trim()).filter(Boolean);
    if (!nos.length || nos.length > MAX_PAGES_PER_ZIP || !nos.every((n) => /^\d{1,6}$/.test(n))) return { ok: false, status: 400, error: "Select pages by their numbers, e.g. pages=1,3,4." };
    pages = [];
    for (const n of new Set(nos.map(Number))) {
      const p = run.pages.find((x) => x.no === n);
      if (!p) return { ok: false, status: 404, error: `Page ${n} is not part of this website test.` };
      if (!finished(p)) return { ok: false, status: 409, error: `${p.url} has not finished testing yet; its report can be downloaded when it has.` };
      pages.push(p);
    }
  }

  const dirOf = (p: SitePage) => (deep && p.auditId ? opts.deepDirs?.get(p.no) || getJob(p.auditId)?.dir || path.join(JOB_ROOT, p.auditId) : undefined);
  const fileFor = async (p: SitePage) => {
    const report = run.reports.get(p.no) ?? null;
    const view = pageView(p, report, level);
    if (format === "json") return { name: `Page_Report_${pageFileStem(p)}.json`, data: Buffer.from(JSON.stringify(pageJson(view, report), null, 2), "utf8") };
    return { name: pageReportFileName(view), data: await buildPageDocx(view, { website: job.url, screenshotsDir: dirOf(p), report }) };
  };

  if (pages.length === 1 && !all) {
    const f = await fileFor(pages[0]);
    return { ok: true, body: f.data, filename: f.name, contentType: format === "json" ? "application/json; charset=utf-8" : DOCX };
  }
  const files: { name: string; data: Buffer }[] = [];
  for (const p of pages) files.push(await fileFor(p));
  if (all) {
    // the website summary travels with "Download All"
    const summary = siteReport(job);
    if (format === "json") files.unshift({ name: "Website_Summary.json", data: Buffer.from(JSON.stringify(summary, null, 2), "utf8") });
    else files.unshift({ name: siteReportFileName(summary), data: await buildSiteDocx(summary, job.reports, new Map(), { reports: job.deep?.reports || new Map(), dirs: new Map() }) });
  }
  const date = new Date().toISOString().slice(0, 10);
  return {
    ok: true, body: buildZip(files), contentType: "application/zip",
    filename: `Website_QA_${all ? "All" : "Selected"}_Page_Reports_${hostOf(job.url)}_${date}.zip`,
  };
}

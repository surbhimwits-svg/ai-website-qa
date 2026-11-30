import fs from "node:fs";
import { config } from "../config";
import { launchBrowser, refreshBrowser } from "./browser";
import { collectDesktop, collectHttp, collectViewport, measureDesktopLoad, VIEWPORTS, type Raw, type ViewportResult } from "./collect";
import { makeCategory, notTested, trunc } from "./common";
import { detectChallenge, sourceDom } from "./sourceDom";
import { h1Category } from "./categories/h1";
import { imageCategory } from "./categories/images";
import { mobileCategory } from "./categories/mobile";
import { performanceCategory } from "./categories/performance";
import { phpCategory } from "./categories/php";
import { parseMeta, seoCategory } from "./categories/seo";
import { spellingCategory } from "./categories/spelling";
import { uiuxCategory } from "./categories/uiux";
import { buildRecommendations, computeScore } from "./scoring";
import type { AuditReport, Category, CategoryId, Progress, Severity } from "./types";

const ORDER: CategoryId[] = ["seo", "h1", "performance", "uiux", "mobile", "spelling", "images", "php"];

/** Runs one category builder; a failure in one category never stops the audit. */
async function safe(id: CategoryId, fn: () => Promise<Category> | Category): Promise<Category> {
  try {
    return await fn();
  } catch (e) {
    const msg = `Internal error while evaluating this category: ${trunc((e as Error).message, 150)}`;
    return makeCategory(id, [notTested("Category evaluation", msg)], "", msg);
  }
}

/**
 * Where H1, image alt text and spelling read the page content: the rendered page, or â€” when the browser could not
 * produce it â€” the page HTML already downloaded (only for a real HTML page: reachable, not an error or a bot-protection
 * page). Otherwise `raw` itself, and those checks stay NOT TESTED with the browser's reason.
 */
function contentSource(raw: Raw): Raw {
  if (raw.dom || !raw.html || !raw.fetch || raw.fetch.status >= 400 || raw.blocked || raw.challenge) return raw;
  const ct = raw.fetch.headers["content-type"] || "";
  if (ct && !/html/i.test(ct)) return raw;
  const dom = sourceDom(raw.html, raw.fetch.finalUrl);
  return detectChallenge(dom) ? raw : { ...raw, dom };
}

/**
 * The tool's HTTP request failed (timeout, connection error) or was answered with an error (e.g. a firewall refusing
 * non-browser clients with HTTP 403), but the browser received the page: the status, headers and HTML the browser got
 * from the server replace it, so SEO, PHP and Page Speed are not lost because of the HTTP client alone.
 * Returns the note for the report, or undefined when nothing was replaced. Never used after an SSRF block.
 */
function applyBrowserDoc(raw: Raw): string | undefined {
  const b = raw.browserDoc;
  if (raw.blocked || !b || b.status >= 400 || raw.guard.privateResponses.length) return undefined;
  if (raw.fetch && raw.fetch.status < 400) return undefined;
  const before = raw.fetch ? `was answered with HTTP ${raw.fetch.status}` : `failed (${trunc(raw.fetchError || "no response", 120)})`;
  const body = Buffer.from(b.html ?? "", "utf8");
  raw.fetch = { url: raw.submittedUrl, finalUrl: b.url, status: b.status, headers: b.headers, redirects: b.redirects, redirectHeaders: [], body, truncated: false, ttfbMs: b.ms, totalMs: b.ms };
  raw.html = b.html;
  raw.fetchError = undefined;
  return `The tool's direct HTTP request to the page ${before}, but the browser received the page (HTTP ${b.status}); the status, headers and page source the browser received were used for the HTTP-based checks.`;
}

export class AuditAbortedError extends Error {
  constructor() { super("The audit was stopped before it finished."); this.name = "AuditAbortedError"; }
}

/**
 * Audits exactly one URL. `opts.signal` (used by Full Website Testing for per-page timeouts and cancellation)
 * stops the audit at the next step and closes the browser; the audit then rejects with AuditAbortedError.
 */
export async function runAudit(url: string, jobDir: string, progress: Progress, opts: { signal?: AbortSignal } = {}): Promise<AuditReport> {
  const { signal } = opts;
  const stopIfAborted = () => { if (signal?.aborted) throw new AuditAbortedError(); };
  stopIfAborted();
  fs.mkdirSync(jobDir, { recursive: true });
  const startedAt = new Date();
  const raw: Raw = { submittedUrl: url, jobDir, net: [], consoleErrors: [], consoleWarnings: [], pageErrors: [], viewports: [], guard: { blocked: [], privateResponses: [] }, screenshots: [] };
  progress(`Audit started for ${url}. Only this exact URL will be tested.`);
  if (config.allowPrivateNetworkForTesting) progress("WARNING: private-network protection is disabled (ALLOW_PRIVATE_NETWORK_FOR_TESTING=true). Use only for local testing.");

  await collectHttp(raw, progress);
  stopIfAborted();
  const target = raw.fetch?.finalUrl || url;
  let desktop: ViewportResult = { name: "desktop-1366", label: "Desktop 1366 Ã— 768", w: 1366, h: 768, rendered: false, issues: [], passed: [] };

  if (raw.blocked) {
    progress(`Stopped: ${raw.blocked}`);
    // every screen size states the real reason (not "unknown error" / "no data")
    const why = `Not tested: ${raw.blocked}`;
    desktop = { ...desktop, error: why };
    for (const vp of VIEWPORTS.slice(0, 4)) raw.viewports.push({ name: vp.name, label: vp.label, w: vp.w, h: vp.h, rendered: false, issues: [], passed: [], error: why });
    raw.viewports.push(desktop);
  } else {
    let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;
    try {
      browser = await launchBrowser();
    } catch (e) {
      raw.domError = `Browser could not be started: ${trunc((e as Error).message, 200)}`;
      progress(raw.domError);
      // every screen size (and its load time) reports the real reason, not a blank "skipped"
      desktop = { ...desktop, error: raw.domError };
      for (const vp of VIEWPORTS.slice(0, 4)) raw.viewports.push({ name: vp.name, label: vp.label, w: vp.w, h: vp.h, rendered: false, issues: [], passed: [], error: raw.domError });
    }
    const closeOnAbort = () => { browser?.close().catch(() => {}); };
    if (browser) signal?.addEventListener("abort", closeOnAbort, { once: true });
    if (browser) {
      try {
        desktop = await collectDesktop(raw, browser, target, progress);
        if (raw.guard.privateResponses.length) {
          raw.domError = "The page loaded content from a private network address; browser results were discarded for security.";
          raw.dom = undefined;
          raw.brokenLinks = undefined;
          desktop = { ...desktop, rendered: false, issues: [], error: raw.domError };
        }
        // Each screen size is its own visit: a desktop render that only loaded too slowly does not stop the others.
        // They are skipped only when the page cannot be reached at all, or its browser results were discarded for security.
        if ((desktop.rendered || desktop.responded) && !raw.guard.privateResponses.length) {
          // a remote (Browserless) session close to its plan limit is replaced before each visit (local browsers: no-op)
          for (const vp of VIEWPORTS.slice(0, 4)) { stopIfAborted(); browser = await refreshBrowser(browser, progress); raw.viewports.push(await collectViewport(raw, browser, target, vp, progress)); }
          stopIfAborted();
          browser = await refreshBrowser(browser, progress);
          desktop.loadMs = await measureDesktopLoad(raw, browser, target, progress);
        } else {
          const why = `Not tested because the page could not be opened in the browser: ${desktop.error || "no response"}`;
          for (const vp of VIEWPORTS.slice(0, 4)) raw.viewports.push({ name: vp.name, label: vp.label, w: vp.w, h: vp.h, rendered: false, issues: [], passed: [], error: why });
        }
      } catch (e) {
        // the browser was closed because the audit was stopped: report the stop, not the browser error it caused
        if (signal?.aborted) throw new AuditAbortedError();
        throw e;
      } finally {
        signal?.removeEventListener("abort", closeOnAbort);
        await browser.close().catch(() => {});
      }
    }
    stopIfAborted();
    raw.viewports.push(desktop);
  }
  stopIfAborted();
  if (!raw.viewports.length) raw.viewports.push(desktop);

  progress("Evaluating results and building the reportâ€¦");
  const viaBrowser = applyBrowserDoc(raw);
  if (viaBrowser) progress(viaBrowser);
  const meta = parseMeta(raw);
  // H1, image alt text and spelling read the page content. When the browser could not finish loading the page, the
  // page HTML already downloaded is used instead (exactly as the Fast Website Scan does); nothing is guessed.
  const content = contentSource(raw);
  const noBrowser = /^Browser could not be started/.test(raw.domError || "");
  if (content !== raw) progress(`${noBrowser ? "The browser could not be started" : "The page did not finish loading in the browser"}; checking H1, image alt text and spelling in the page HTML instead.`);
  const img = imageCategory(content);
  const h1 = h1Category(content);
  let spellingRows: AuditReport["spellingRows"] = [];
  const cats = new Map<CategoryId, Category>();
  cats.set("seo", await safe("seo", () => seoCategory(raw, meta)));
  cats.set("h1", h1.cat);
  // load times of an error page, a bot-protection page or an unreachable page are not the page's speed
  const noSpeed = !raw.fetch ? `The page could not be opened: ${raw.blocked || raw.fetchError || "unreachable"}.`
    : raw.fetch.status >= 400 ? `The page returned an error (HTTP ${raw.fetch.status}).` : raw.challenge ? "The site showed a bot-protection page instead of the real page."
      : noBrowser ? raw.domError : undefined;
  cats.set("performance", await safe("performance", () => performanceCategory(raw.viewports, target, noSpeed)));
  cats.set("uiux", await safe("uiux", () => uiuxCategory(raw, desktop, raw.viewports)));
  cats.set("mobile", await safe("mobile", () => mobileCategory(raw.viewports)));
  cats.set("spelling", await safe("spelling", async () => { const r = await spellingCategory(content); spellingRows = r.rows; return r.cat; }));
  cats.set("images", img.cat);
  let php: AuditReport["php"];
  cats.set("php", await safe("php", async () => { const r = await phpCategory(raw, { signal }); php = r.php; return r.cat; }));
  const categories = ORDER.map((id) => cats.get(id)!);

  const all = categories.flatMap((c) => c.checks);
  const bySeverity: Record<Severity, number> = { Critical: 0, High: 0, Medium: 0, Low: 0, Informational: 0 };
  for (const c of all) if ((c.status === "FAIL" || c.status === "WARNING") && c.severity) bySeverity[c.severity]++;
  const counts = {
    total: all.filter((c) => c.status !== "NOT TESTED" && c.status !== "NOT APPLICABLE").length,
    pass: all.filter((c) => c.status === "PASS").length,
    fail: all.filter((c) => c.status === "FAIL").length,
    warning: all.filter((c) => c.status === "WARNING").length,
    notTested: all.filter((c) => c.status === "NOT TESTED").length,
    na: all.filter((c) => c.status === "NOT APPLICABLE").length,
    bySeverity,
  };
  const score = computeScore(categories);

  const reachable = !!raw.fetch && raw.fetch.status < 400;
  const rendered = !!raw.dom;
  const status: AuditReport["status"] = !reachable && !rendered ? "FAILED" : rendered && raw.viewports.every((v) => v.rendered) && !raw.challenge ? "COMPLETED" : "PARTIAL";
  const statusNote = status === "FAILED"
    ? `The page could not be tested: ${raw.blocked || raw.fetchError || (raw.fetch ? `HTTP ${raw.fetch.status}` : raw.domError) || "unreachable"}.`
    : status === "PARTIAL" ? "Some tests could not be completed; they are marked NOT TESTED. Results shown are only for completed tests." : "All supported automated tests were completed.";

  const dom = raw.dom;
  const words = dom ? (dom.bodyText.match(/\S+/g) || []).length : 0;
  const pageSummary = dom
    ? `Title "${trunc(dom.title, 90) || "(none)"}". ${dom.headings.filter((h) => h.level === 1).length} H1, ${dom.headings.length} headings, ~${words} visible words, ${dom.images.length} images, ${dom.links.length} links, ${dom.forms.length} form(s). Language: ${dom.lang || "not declared"}.`
    : raw.fetch ? `HTTP ${raw.fetch.status} received but the page could not be rendered in a browser.` : "The page could not be retrieved.";

  const tested: string[] = [], notTestedL: string[] = [], unavailable: string[] = [], restrictions: string[] = [];
  if (viaBrowser) tested.push(viaBrowser);
  else if (raw.fetch) tested.push(`HTTP request to the submitted URL (status ${raw.fetch.status}, ${raw.fetch.redirects.length} redirect(s)).`);
  if (rendered) tested.push("Rendered in headless Chromium at 1366Ã—768 (desktop) â€” DOM, form buttons, gallery images and layout.");
  if (content !== raw) tested.push(`H1, image alt text and spelling were checked in the page HTML, because ${noBrowser ? "the browser could not be started" : "the page did not finish loading in the browser"}.`);
  for (const v of raw.viewports) (v.rendered ? tested : notTestedL).push(`${v.label}: ${v.rendered ? "rendered and checked for layout issues" : `NOT rendered (${v.error || "skipped"})`}.`);
  if (rendered) tested.push("Page speed: load time measured in Chromium at mobile (375 Ã— 812), tablet (768 Ã— 1024) and desktop (1366 Ã— 768) size â€” from opening the page until it had fully loaded, fresh visit with an empty cache.");
  if (raw.fetch) tested.push("PHP version: response headers of the page, its redirects, its same-origin requests and the homepage; phpinfo() output, naturally occurring PHP error output and error pages; the WordPress REST API the site advertises; a phpinfo page only if the site links to it. A hidden version is informational, not an issue.");
  for (const c of all.filter((x) => x.status === "NOT TESTED")) notTestedL.push(`${c.name}: ${c.finding}`);
  if (raw.blocked) restrictions.push(raw.blocked);
  if (raw.challenge) restrictions.push(`Bot protection / challenge page detected ("${raw.challenge}").`);
  if (raw.fetch?.status === 401 || raw.fetch?.status === 403) restrictions.push(`The server refused access (HTTP ${raw.fetch.status}); the page may require login or block automated clients.`);
  if (raw.guard.blocked.length) restrictions.push(`${raw.guard.blocked.length} request(s) from the page to private/internal or unsupported addresses were blocked by the tool's SSRF protection.`);
  restrictions.push("Forms were not submitted and no buttons were clicked (no real-world actions were triggered). Pages behind login were not tested.");
  const tools = ["Node.js HTTP client with SSRF protection (status, headers, redirects, raw HTML)", "Cheerio (HTML source parsing)", "Playwright + Chromium (rendering, screenshots, layout checks)", "Hunspell dictionaries en-US + en-GB via nspell (spelling)"];

  progress(`Audit finished: ${status}.`);
  return {
    submittedUrl: url, finalUrl: raw.fetch?.finalUrl || dom?.url, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    timezone: process.env.REPORT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
    status, statusNote,
    access: { httpStatus: raw.fetch?.status, redirects: raw.fetch?.redirects || [], error: raw.fetchError, blocked: !!raw.blocked },
    pageSummary, categories, h1List: h1.list, headingOutline: (dom?.headings || []).filter((h) => h.text).slice(0, 60).map((h) => ({ level: h.level, text: h.text })),
    perf: [], imageRows: img.rows, imageCount: img.total, spellingRows, php, screenshots: raw.screenshots,
    recommendations: buildRecommendations(categories),
    limitations: { tested, notTested: notTestedL, tools, restrictions, unavailable },
    counts, score,
  };
}

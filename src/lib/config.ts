/** Server-side configuration. Read only on the server; never import from client components. */
import path from "node:path";

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const config = {
  chromiumPath: process.env.CHROMIUM_EXECUTABLE_PATH || "",
  chromiumSandbox: process.env.CHROMIUM_SANDBOX === "true",
  /**
   * Remote browser (Browserless). When BROWSERLESS_TOKEN is set, browser tests connect to Browserless over CDP instead
   * of launching a local Chromium. The token is a secret: it is used only here on the server, never logged or returned.
   */
  browserlessToken: (process.env.BROWSERLESS_TOKEN || "").trim(),
  browserlessUrl: (process.env.BROWSERLESS_URL || "").trim() || "wss://production-sfo.browserless.io",
  browserlessConnectTimeoutMs: num(process.env.BROWSERLESS_CONNECT_TIMEOUT_SECONDS, 30) * 1000,
  /**
   * Longest a Browserless session may live. Browserless ends a session after 60 s unless the `timeout` parameter asks
   * for more, which closed the browser in the middle of an audit (desktop + 4 screen sizes + load time). Capped by plan.
   */
  browserlessSessionTimeoutMs: num(process.env.BROWSERLESS_SESSION_TIMEOUT_SECONDS, 300) * 1000,
  maxConcurrentAudits: num(process.env.MAX_CONCURRENT_AUDITS, 1),
  fetchTimeoutMs: num(process.env.FETCH_TIMEOUT_MS, 20000),
  /**
   * Browser navigation, in two stages: the server must start sending the page within BROWSER_RESPONSE_SECONDS (else the
   * page is unreachable); the page must then be ready (DOMContentLoaded: its HTML parsed and render-blocking scripts
   * run) within BROWSER_PAGE_READY_SECONDS from the start. Every browser request passes the SSRF guard, which makes
   * render-blocking scripts load one after another: a slow but working site measured 26–39 s, hence the margin.
   */
  browserResponseTimeoutMs: num(process.env.BROWSER_RESPONSE_SECONDS, 30) * 1000,
  browserReadyTimeoutMs: num(process.env.BROWSER_PAGE_READY_SECONDS, 90) * 1000,
  maxHtmlBytes: num(process.env.MAX_HTML_BYTES, 5 * 1024 * 1024),
  spellingAllowlist: (process.env.SPELLING_ALLOWLIST || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  /**
   * DANGER: only for local development/testing against a fixture server on localhost.
   * Disables the private-network (SSRF) protection. Never enable in production.
   */
  allowPrivateNetworkForTesting: process.env.ALLOW_PRIVATE_NETWORK_FOR_TESTING === "true",
  jobTtlMs: num(process.env.JOB_TTL_MINUTES, 120) * 60 * 1000,
  /**
   * Single Page Audit jobs saved in Supabase: the running instance writes a heartbeat this often; a queued/running job
   * whose heartbeat is older than AUDIT_STALE_SECONDS (its function was frozen, timed out or crashed) is reported as failed.
   */
  auditHeartbeatMs: num(process.env.AUDIT_HEARTBEAT_SECONDS, 10) * 1000,
  auditStaleMs: num(process.env.AUDIT_STALE_SECONDS, 90) * 1000,
  /**
   * Full Website Testing limits. Fast Scan pages run SITE_CONCURRENCY at a time per job and do not use the browser audit
   * slots (no browser); Deep Testing pages share MAX_CONCURRENT_AUDITS with Single Page Testing.
   */
  site: {
    /** Pages tested at the same time per website job (1 when robots.txt sets a Crawl-delay). */
    concurrency: Math.min(num(process.env.SITE_CONCURRENCY, 3), 10),
    /** Server-wide cap on Fast Scan pages being tested at once, across all website jobs. */
    fastMaxConcurrentGlobal: num(process.env.SITE_FAST_MAX_CONCURRENT, 6),
    /** Automatic retries of a page after a temporary failure (network error, timeout, HTTP 5xx / 429), and the pause before each. */
    pageRetries: numOrZero(process.env.SITE_PAGE_RETRIES, 1),
    retryDelayMs: numOrZero(process.env.SITE_RETRY_DELAY_MS, 2000),
    /** Longest a page may wait for a free testing slot; waiting never counts towards the page's own time limit. */
    slotWaitMs: num(process.env.SITE_SLOT_WAIT_MINUTES, 30) * 60 * 1000,
    /** Default page selection: "all" (every discovered URL, up to the hard limit) or a number. */
    defaultMaxPages: pageCount(process.env.SITE_DEFAULT_MAX_PAGES),
    /** Hard safety limit: the most URLs one website job may test. Larger sites need another job. */
    maxPagesLimit: num(process.env.SITE_MAX_PAGES_LIMIT, 500),
    /** Deep Testing (Chromium): pause between pages. */
    auditDelayMs: numOrZero(process.env.SITE_AUDIT_DELAY_MS, 1000),
    /** Fast Website Scan: minimum gap between page starts (robots.txt Crawl-delay wins when larger), per-page time limit (counted from the moment testing starts). */
    fastDelayMs: numOrZero(process.env.SITE_FAST_DELAY_MS, 300),
    fastPageTimeoutMs: num(process.env.SITE_FAST_PAGE_TIMEOUT_SECONDS, 60) * 1000,
    /** Most pages one Deep Testing run may include. */
    deepMaxPages: num(process.env.SITE_DEEP_MAX_PAGES, 10),
    /** Page results are grouped in batches of this size for progress and recovery. */
    batchSize: num(process.env.SITE_BATCH_SIZE, 25),
    /** Website job state and page results are saved here (one folder per job); they survive a browser refresh and a server restart. */
    dataDir: process.env.SITE_DATA_DIR || path.join(process.cwd(), ".data", "site-jobs"),
    resultsTtlMs: num(process.env.SITE_RESULTS_TTL_HOURS, 48) * 3600 * 1000,
    requestDelayMs: numOrZero(process.env.SITE_DISCOVERY_DELAY_MS, 300),
    maxCrawlDelaySec: num(process.env.SITE_MAX_CRAWL_DELAY_SECONDS, 30),
    crawlDepth: num(process.env.SITE_CRAWL_DEPTH, 3),
    maxDiscoveryFetches: num(process.env.SITE_MAX_DISCOVERY_FETCHES, 50),
    maxSitemaps: num(process.env.SITE_MAX_SITEMAPS, 20),
    maxSitemapBytes: num(process.env.SITE_MAX_SITEMAP_BYTES, 10 * 1024 * 1024),
    maxSitemapUrls: num(process.env.SITE_MAX_SITEMAP_URLS, 10000),
    maxCandidates: num(process.env.SITE_MAX_CANDIDATES, 2000),
    pageTimeoutMs: num(process.env.SITE_PAGE_TIMEOUT_MINUTES, 10) * 60 * 1000,
    jobTimeoutMs: num(process.env.SITE_JOB_TIMEOUT_MINUTES, 360) * 60 * 1000,
    maxActiveJobs: num(process.env.SITE_MAX_ACTIVE_JOBS, 2),
    /**
     * With Supabase (serverless hosts): how long one server invocation may work on a website job before it saves its
     * progress and hands the job over to the next invocation. Must stay below the routes' maxDuration (300 s).
     */
    runBudgetMs: num(process.env.SITE_RUN_BUDGET_SECONDS, 270) * 1000,
    maxJobsPerClientPerHour: num(process.env.SITE_MAX_JOBS_PER_CLIENT_PER_HOUR, 5),
  },
};

function pageCount(v: string | undefined): number | "all" {
  if (!v || v.trim().toLowerCase() === "all") return "all";
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : "all";
}

function numOrZero(v: string | undefined, d: number) {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : d;
}

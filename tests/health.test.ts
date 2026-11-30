/** /api/health: shows whether production is configured correctly — never any secret value. */
import { afterEach, describe, expect, it, vi } from "vitest";

const SECRET = "sb_secret_value_never_shown";
const TOKEN = "browserless_token_never_shown";
const h = vi.hoisted(() => ({ missing: new Set<string>() }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (t: string) => ({ select: () => ({ limit: async () => ({ error: h.missing.has(t) ? { code: "PGRST205", message: `Could not find the table 'public.${t}'` } : null }) }) }),
    storage: { from: () => ({ list: async () => ({ data: [], error: null }) }) },
  }),
}));

const load = async (env: Record<string, string>) => {
  vi.resetModules();
  for (const k of ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "BROWSERLESS_TOKEN", "VERCEL", "VERCEL_GIT_COMMIT_SHA"]) delete process.env[k];
  Object.assign(process.env, env);
  return (await import("@/app/api/health/route")).GET;
};
const get = async (GET: Awaited<ReturnType<typeof load>>) => { const res = await GET(new Request("https://qa.example/api/health")); return { text: await res.clone().text(), body: await res.json() }; };

afterEach(() => { h.missing.clear(); vi.restoreAllMocks(); for (const k of ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "BROWSERLESS_TOKEN", "VERCEL", "VERCEL_GIT_COMMIT_SHA"]) delete process.env[k]; });

describe("/api/health", () => {
  it("on Vercel without Supabase variables: not ok, and names the missing variables", async () => {
    const { body } = await get(await load({ VERCEL: "1", VERCEL_GIT_COMMIT_SHA: "a6d91ec0123456789" }));
    expect(body.ok).toBe(false);
    expect(body.supabase).toEqual({ configured: false, missing: ["SUPABASE_URL", "SUPABASE_SECRET_KEY"] });
    expect(body.deployment).toMatchObject({ vercel: true, commit: "a6d91ec" }); // shows which build is live
  });

  it("reports a missing table (migration not run) without exposing any secret", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.missing.add("site_jobs");
    const { body, text } = await get(await load({ VERCEL: "1", SUPABASE_URL: "https://p.supabase.co", SUPABASE_SECRET_KEY: SECRET, BROWSERLESS_TOKEN: TOKEN }));
    expect(body.ok).toBe(false);
    expect(body.supabase.tables).toEqual({ audit_jobs: "ok", site_jobs: "missing", site_job_pages: "ok" });
    expect(body.browserless).toMatchObject({ configured: true, host: "production-sfo.browserless.io", sessionLimitSeconds: 300 });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(TOKEN);
  });

  it("is ok when everything is in place", async () => {
    const { body } = await get(await load({ VERCEL: "1", SUPABASE_URL: "https://p.supabase.co", SUPABASE_SECRET_KEY: SECRET }));
    expect(body.ok).toBe(true);
    expect(body.supabase.buckets).toEqual({ "audit-screenshots": "ok" });
  });
});

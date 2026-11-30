import { describe, it, expect, vi, beforeEach } from "vitest";

const TOKEN = "test-secret-token-123";
const pw = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  launch: vi.fn(),
  executablePath: vi.fn(() => ""),
}));
vi.mock("playwright-core", () => ({ chromium: pw }));

async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const k of ["BROWSERLESS_TOKEN", "BROWSERLESS_URL", "BROWSERLESS_SESSION_TIMEOUT_SECONDS", "CHROMIUM_EXECUTABLE_PATH"]) delete process.env[k];
  delete (globalThis as { __qaBrowserlessSessionMs?: number }).__qaBrowserlessSessionMs; // a 60 s fallback from an earlier test
  Object.assign(process.env, env);
  return import("@/lib/audit/browser");
}

/** A connected remote browser as Playwright returns it. */
const remote = (connected = true) => ({ version: () => "131.0", on: vi.fn(), isConnected: vi.fn(() => connected), close: vi.fn(async () => {}) });

describe("Browserless connection", () => {
  beforeEach(() => { pw.connectOverCDP.mockReset(); pw.launch.mockReset(); });

  it("connects over CDP with the token as a query parameter when BROWSERLESS_TOKEN is set", async () => {
    const fake = { version: () => "131.0", on: vi.fn() };
    pw.connectOverCDP.mockResolvedValue(fake);
    const { launchBrowser } = await load({ BROWSERLESS_TOKEN: TOKEN });
    await expect(launchBrowser()).resolves.toBe(fake);
    // the session timeout must cover a whole audit (Browserless's 60 s default closed the browser mid-audit)
    expect(pw.connectOverCDP.mock.calls[0][0]).toBe(`wss://production-sfo.browserless.io/?token=${TOKEN}&timeout=300000`);
    expect(fake.on).toHaveBeenCalledWith("disconnected", expect.any(Function));
    expect(pw.launch).not.toHaveBeenCalled();
  });

  it("launches local Chromium when no token is set", async () => {
    const fake = {};
    pw.launch.mockResolvedValue(fake);
    const { launchBrowser } = await load({});
    await expect(launchBrowser()).resolves.toBe(fake);
    expect(pw.connectOverCDP).not.toHaveBeenCalled();
  });

  it("falls back to local Chromium when Browserless is unreachable", async () => {
    const fake = {};
    pw.connectOverCDP.mockRejectedValue(new Error("connect failed"));
    pw.launch.mockResolvedValue(fake);
    const { launchBrowser } = await load({ BROWSERLESS_TOKEN: TOKEN });
    await expect(launchBrowser()).resolves.toBe(fake);
  });

  it("never exposes the token in errors or logs", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    pw.connectOverCDP.mockRejectedValue(new Error(`WebSocket error: wss://production-sfo.browserless.io/?token=${TOKEN} 401 Unauthorized`));
    pw.launch.mockRejectedValue(new Error("no browser"));
    const { launchBrowser } = await load({ BROWSERLESS_TOKEN: TOKEN });
    const e = await launchBrowser().catch((x: Error) => x);
    expect((e as Error).message).toMatch(/Browserless/);
    expect((e as Error).message).toMatch(/401 Unauthorized/);
    expect((e as Error).message).not.toContain(TOKEN);
    expect(JSON.stringify(err.mock.calls)).not.toContain(TOKEN);
    err.mockRestore();
  });
});

/**
 * Production log: "connectOverCDP: WebSocket error: wss://production-sfo.browserless.io/ 400 Bad Request".
 * Browserless answers an invalid or missing key with 401 (checked first); 400 means the request itself was rejected,
 * and the only request parameter besides the key is the session timeout (Free plan limit: 2 minutes).
 */
describe("Browserless session limit (plan)", () => {
  beforeEach(() => { pw.connectOverCDP.mockReset(); pw.launch.mockReset(); });

  it("retries once with Browserless's default 60 s session when the configured session length is rejected (HTTP 400)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = remote();
    pw.connectOverCDP.mockRejectedValueOnce(new Error(`browserType.connectOverCDP: WebSocket error: wss://production-sfo.browserless.io/?token=${TOKEN}&timeout=300000 400 Bad Request`)).mockResolvedValue(ok);
    const b = await load({ BROWSERLESS_TOKEN: TOKEN });
    await expect(b.launchBrowser()).resolves.toBe(ok);
    expect(pw.connectOverCDP.mock.calls.map((c) => new URL(c[0]).searchParams.get("timeout"))).toEqual(["300000", "60000"]);
    expect(b.sessionLimitMs()).toBe(60_000); // later sessions use the accepted length directly
    await b.launchBrowser();
    expect(new URL(pw.connectOverCDP.mock.calls[2][0]).searchParams.get("timeout")).toBe("60000");
    expect(JSON.stringify(err.mock.calls)).toMatch(/BROWSERLESS_SESSION_TIMEOUT_SECONDS/);
    expect(JSON.stringify(err.mock.calls)).not.toContain(TOKEN);
    expect(pw.launch).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("does not retry other errors (an invalid key is 401)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    pw.connectOverCDP.mockRejectedValue(new Error("WebSocket error: wss://production-sfo.browserless.io/ 401 Unauthorized"));
    pw.launch.mockRejectedValue(new Error("no browser"));
    const b = await load({ BROWSERLESS_TOKEN: TOKEN });
    await expect(b.launchBrowser()).rejects.toThrow(/401 Unauthorized/);
    expect(pw.connectOverCDP).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it("uses a session length the Free plan accepts when configured below 2 minutes", async () => {
    pw.connectOverCDP.mockResolvedValue(remote());
    const b = await load({ BROWSERLESS_TOKEN: TOKEN, BROWSERLESS_SESSION_TIMEOUT_SECONDS: "110" });
    await b.launchBrowser();
    expect(new URL(pw.connectOverCDP.mock.calls[0][0]).searchParams.get("timeout")).toBe("110000");
  });
});

describe("refreshBrowser (a new session before the plan limit cuts a visit short)", () => {
  beforeEach(() => { pw.connectOverCDP.mockReset(); pw.launch.mockReset(); vi.restoreAllMocks(); });

  it("keeps a session that has enough time left, replaces one close to its limit and closes the old one", async () => {
    const first = remote(), second = remote();
    pw.connectOverCDP.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const b = await load({ BROWSERLESS_TOKEN: TOKEN, BROWSERLESS_SESSION_TIMEOUT_SECONDS: "110" });
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    const browser = await b.launchBrowser();
    clock.mockReturnValue(t0 + 30_000); // 80 s left of 110 s
    expect(await b.refreshBrowser(browser as never)).toBe(first);
    clock.mockReturnValue(t0 + 70_000); // 40 s left: less than one visit needs
    const progress = vi.fn();
    expect(await b.refreshBrowser(browser as never, progress)).toBe(second);
    expect(first.close).toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith(expect.stringMatching(/new remote browser session/));
  });

  it("replaces a session Browserless already ended", async () => {
    const first = remote(), second = remote();
    pw.connectOverCDP.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const b = await load({ BROWSERLESS_TOKEN: TOKEN });
    const browser = await b.launchBrowser();
    first.isConnected.mockReturnValue(false);
    expect(await b.refreshBrowser(browser as never)).toBe(second);
  });

  it("keeps the current browser when a new session cannot be opened (the audit continues)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = remote();
    pw.connectOverCDP.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const b = await load({ BROWSERLESS_TOKEN: TOKEN });
    const browser = await b.launchBrowser();
    first.isConnected.mockReturnValue(false);
    expect(await b.refreshBrowser(browser as never)).toBe(first);
    err.mockRestore();
  });

  it("never touches a local browser", async () => {
    const local = { close: vi.fn() };
    pw.launch.mockResolvedValue(local);
    const b = await load({});
    const browser = await b.launchBrowser();
    expect(await b.refreshBrowser(browser as never)).toBe(local);
    expect(pw.connectOverCDP).not.toHaveBeenCalled();
  });
});

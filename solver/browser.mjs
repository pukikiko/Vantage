// Headless Chromium session manager for the DaddyLive solver service.
// Handles challenge-aware page solves (FlareSolverr-style `request.get`) and
// keeps per-origin browser contexts alive so dembed tickets/cookies persist.
import { chromium } from "playwright";

export const VERSION = "1.0.0";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

const STEALTH_INIT_SCRIPT = `(() => {
  try { Object.defineProperty(navigator, "webdriver", { get: () => undefined }); } catch {}
  try {
    if (!window.chrome) Object.defineProperty(window, "chrome", { value: { runtime: {} } });
  } catch {}
  try { Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] }); } catch {}
  try { Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] }); } catch {}
  try {
    const query = window.navigator.permissions && window.navigator.permissions.query;
    if (query) {
      window.navigator.permissions.query = (parameters) =>
        parameters && parameters.name === "notifications"
          ? Promise.resolve({ state: typeof Notification !== "undefined" ? Notification.permission : "default" })
          : query(parameters);
    }
  } catch {}
  try { Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 8 }); } catch {}
})();`;

const CHALLENGE_TITLE_RE = /just a moment|attention required|checking your browser/i;
const CHALLENGE_TEXT_RE =
  /just a moment|checking your browser|verify you are human|enable javascript and cookies|cf-chl|challenge-platform|cf-turnstile/i;
const WIDGET_SELECTOR = ".cf-turnstile, #challenge-form, iframe[src*='challenges.cloudflare.com']";
const SKIP_EXTRA_HEADERS = new Set(["cookie", "content-length", "host", "connection", "accept-encoding"]);

export function filterExtraHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== "string") continue;
    const lower = key.toLowerCase();
    if (SKIP_EXTRA_HEADERS.has(lower)) continue;
    if (/[\r\n]/.test(value)) continue;
    out[lower] = value.slice(0, 2000);
  }
  return out;
}

export function parseCookieHeader(header, url) {
  const cookieHeader = typeof header === "string" ? header.trim() : "";
  if (!cookieHeader) return [];
  const out = [];
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return [];
  }
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    out.push({ name, value, url: `${origin}/` });
  }
  return out;
}

export function simplifyCookie(cookie) {
  const out = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
  };
  if (typeof cookie.expires === "number" && Number.isFinite(cookie.expires)) out.expires = cookie.expires;
  if (typeof cookie.httpOnly === "boolean") out.httpOnly = cookie.httpOnly;
  if (typeof cookie.secure === "boolean") out.secure = cookie.secure;
  if (typeof cookie.sameSite === "string") out.sameSite = cookie.sameSite;
  return out;
}

export function dedupeCookies(cookies) {
  const seen = new Set();
  const out = [];
  for (const cookie of cookies ?? []) {
    const key = `${cookie.name}|${cookie.domain ?? ""}|${cookie.path ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(simplifyCookie(cookie));
  }
  return out;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function isChallengeState(state, status, widgetCount = 0) {
  if (status === 403 || status === 429 || status === 503) return true;
  if (widgetCount > 0) return true;
  if (!state) return false;
  return CHALLENGE_TITLE_RE.test(state.title || "") || CHALLENGE_TEXT_RE.test(state.text || "");
}

export class BrowserManager {
  constructor(options = {}) {
    this.headless = options.headless !== false;
    this.executablePath = options.executablePath || undefined;
    this.sessionTtlMs = options.sessionTtlMs ?? 20 * 60 * 1000;
    this.noSandbox = options.noSandbox !== false;
    this.browser = null;
    this.launchPromise = null;
    this.contexts = new Map();
    this.pendingContexts = new Map();
    this.closed = false;
    this.cleanupTimer = setInterval(() => {
      void this.closeIdleSessions();
    }, 60_000);
    this.cleanupTimer.unref?.();
  }

  status() {
    if (this.closed) return "closed";
    if (this.browser?.isConnected()) return "ready";
    return this.launchPromise ? "starting" : "idle";
  }

  async ensureBrowser() {
    if (this.closed) throw new Error("browser manager is closed");
    if (this.browser?.isConnected()) return this.browser;
    if (this.launchPromise) return await this.launchPromise;
    const args = [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      "--window-size=1280,800",
    ];
    if (this.noSandbox) args.push("--no-sandbox");
    const launchOptions = { headless: this.headless, args };
    if (this.executablePath) launchOptions.executablePath = this.executablePath;
    this.launchPromise = chromium
      .launch(launchOptions)
      .then((browser) => {
        this.browser = browser;
        browser.on("disconnected", () => {
          if (this.browser === browser) this.browser = null;
          this.contexts.clear();
          this.pendingContexts.clear();
        });
        return browser;
      })
      .finally(() => {
        this.launchPromise = null;
      });
    return await this.launchPromise;
  }

  async newStealthContext() {
    const browser = await this.ensureBrowser();
    const options = {
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      timezoneId: "America/New_York",
    };
    // Headless Chromium advertises "HeadlessChrome" in its UA; override it for
    // non-browser fetch work. Headed mode keeps the real UA/fingerprint and no
    // init-script tampering, which is what lets Turnstile verification succeed.
    if (this.headless) {
      options.userAgent = DEFAULT_UA;
      options.extraHTTPHeaders = { "accept-language": "en-US,en;q=0.9" };
    }
    const context = await browser.newContext(options);
    if (this.headless) await context.addInitScript(STEALTH_INIT_SCRIPT);
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(45_000);
    return context;
  }

  async getSessionContext(key) {
    const existing = this.contexts.get(key);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing.context;
    }
    const pending = this.pendingContexts.get(key);
    if (pending) return await pending;
    const promise = (async () => {
      const context = await this.newStealthContext();
      const entry = { context, lastUsed: Date.now() };
      this.contexts.set(key, entry);
      context.on("close", () => {
        if (this.contexts.get(key) === entry) this.contexts.delete(key);
      });
      return context;
    })().finally(() => {
      this.pendingContexts.delete(key);
    });
    this.pendingContexts.set(key, promise);
    return await promise;
  }

  async closeIdleSessions() {
    const now = Date.now();
    for (const [key, entry] of [...this.contexts.entries()]) {
      if (now - entry.lastUsed <= this.sessionTtlMs) continue;
      this.contexts.delete(key);
      await entry.context.close().catch(() => undefined);
    }
  }

  async attachCookies(context, targetUrl, cookies) {
    let list = [];
    if (typeof cookies === "string") {
      list = parseCookieHeader(cookies, targetUrl);
    } else if (Array.isArray(cookies)) {
      for (const raw of cookies) {
        if (!raw || typeof raw !== "object" || typeof raw.name !== "string") continue;
        const cookie = {
          name: raw.name,
          value: typeof raw.value === "string" ? raw.value : String(raw.value ?? ""),
          url: typeof raw.url === "string" ? raw.url : `${new URL(targetUrl).origin}/`,
        };
        if (typeof raw.domain === "string" && raw.domain) {
          delete cookie.url;
          cookie.domain = raw.domain;
          cookie.path = typeof raw.path === "string" && raw.path ? raw.path : "/";
        }
        list.push(cookie);
      }
    }
    if (list.length) await context.addCookies(list).catch(() => undefined);
  }

  /**
   * FlareSolverr-style `request.get`: navigate a fresh browser context to the
   * URL, wait for a Cloudflare/Turnstile interstitial to clear, then return the
   * response body, headers, cookies and user agent.
   */
  async solvePageRequest({ url, headers, cookies, timeoutMs = 30_000, signal }) {
    if (signal?.aborted) throw new Error("request aborted");
    const context = await this.newStealthContext();
    const onAbort = () => {
      void context.close().catch(() => undefined);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.attachCookies(context, url, cookies);
      const headerCookie = headers && typeof headers === "object" ? headers.cookie || headers.Cookie : "";
      if (typeof headerCookie === "string" && headerCookie) {
        await this.attachCookies(context, url, headerCookie);
      }
      const page = await context.newPage();
      const extra = filterExtraHeaders(headers);
      delete extra.cookie;
      if (Object.keys(extra).length) await page.setExtraHTTPHeaders(extra).catch(() => undefined);

      let mainResponse = null;
      page.on("response", (response) => {
        try {
          if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
            mainResponse = response;
          }
        } catch {
          /* ignore */
        }
      });

      const startedAt = Date.now();
      let navError = null;
      let navResponse = null;
      try {
        navResponse = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      } catch (error) {
        if (signal?.aborted) throw new Error("request aborted");
        navError = error;
      }
      if (signal?.aborted) throw new Error("request aborted");
      if (!mainResponse) mainResponse = navResponse;

      const deadline = startedAt + timeoutMs;
      let sawChallenge = false;
      for (;;) {
        if (signal?.aborted) throw new Error("request aborted");
        const status = mainResponse ? mainResponse.status() : 0;
        const state = await page
          .evaluate(() => ({
            title: document.title || "",
            text: (document.body?.innerText || document.body?.textContent || "").slice(0, 800),
          }))
          .catch(() => null);
        const widgets = await page.locator(WIDGET_SELECTOR).count().catch(() => 0);
        const challenging = isChallengeState(state, status, widgets);
        if (challenging) sawChallenge = true;
        if (!challenging && (sawChallenge || Date.now() - startedAt >= 1200)) break;
        if (Date.now() >= deadline) break;
        await page.waitForTimeout(challenging ? 1000 : 400);
      }
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);

      const finalResponse = mainResponse;
      let status = finalResponse ? finalResponse.status() : navResponse ? navResponse.status() : 0;
      let responseHeaders = {};
      let body = Buffer.alloc(0);
      if (finalResponse) {
        try {
          responseHeaders = await finalResponse.allHeaders();
        } catch {
          /* ignore */
        }
        const contentType = String(responseHeaders["content-type"] || "").toLowerCase();
        if (!contentType.includes("mpegurl") && !contentType.includes("octet-stream")) {
          try {
            body = await withTimeout(finalResponse.body(), 4000);
          } catch {
            body = Buffer.alloc(0);
          }
        }
      }
      if (!body.length) {
        // Read the raw response via a same-origin fetch inside the page; this
        // avoids navigation quirks for downloads / playlist content types.
        try {
          const fetched = await withTimeout(
            page.evaluate(async (targetUrl) => {
              const response = await fetch(targetUrl, { credentials: "include", cache: "no-store" });
              const bytes = new Uint8Array(await response.arrayBuffer());
              let binary = "";
              const chunk = 0x8000;
              for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
              }
              const headers = {};
              for (const [key, value] of response.headers.entries()) headers[key] = value;
              return { url: response.url || targetUrl, status: response.status, headers, bodyBase64: btoa(binary) };
            }, page.url() || url),
            8000,
          );
          body = Buffer.from(fetched.bodyBase64, "base64");
          if (!status) status = fetched.status;
          responseHeaders = { ...fetched.headers, ...responseHeaders };
          if (fetched.url) url = fetched.url;
        } catch {
          /* fall through to DOM content */
        }
      }
      if (!body.length) {
        const html = await page.content().catch(() => "");
        if (html) {
          body = Buffer.from(html, "utf8");
          if (!responseHeaders["content-type"]) responseHeaders["content-type"] = "text/html; charset=utf-8";
        }
      }
      if (!body.length && navError) throw navError;
      if (!status) {
        // Navigation failed before headers but DOM content exists.
        const html = await page.content().catch(() => "");
        if (html) body = Buffer.from(html, "utf8");
      }
      const finalUrl = page.url() || url;
      const cookiesOut = dedupeCookies(await context.cookies().catch(() => []));
      const userAgent = await page
        .evaluate(() => navigator.userAgent)
        .catch(() => DEFAULT_UA);
      return {
        url: finalUrl,
        status: status || 200,
        headers: responseHeaders,
        bytes: body,
        cookies: cookiesOut,
        userAgent: userAgent || DEFAULT_UA,
      };
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      await context.close().catch(() => undefined);
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.cleanupTimer);
    const contexts = [...this.contexts.values()];
    this.contexts.clear();
    await Promise.all(contexts.map((entry) => entry.context.close().catch(() => undefined)));
    if (this.browser) {
      const browser = this.browser;
      this.browser = null;
      await browser.close().catch(() => undefined);
    }
  }
}

export { DEFAULT_UA };

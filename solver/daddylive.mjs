// DaddyLive-specific browser workflows:
// - solveDaddylivePlaylistToken: load the dembed embed page, wait for Turnstile
//   and capture the page's own /api/playlist-token response (token + TTL + key).
// - browserFetch: relay a manifest/segment through the same per-origin browser
//   session so the edge sees the solver's IP, TLS fingerprint and cookies.
import { DEFAULT_UA, dedupeCookies, filterExtraHeaders } from "./browser.mjs";

const PLAYER_PLAY_SELECTORS = [
  "button[aria-label*='play' i]",
  ".jw-icon-display",
  ".jw-display-icon-container",
  "button[aria-label*='Play' i]",
  "[data-player]",
  ".player-wrapper",
  "#player",
  "video",
];

const FETCH_SAFE_HEADERS = new Set(["accept", "accept-language", "cache-control", "pragma"]);

function validateHttpUrl(value, field) {
  let parsed;
  try {
    parsed = new URL(String(value || ""));
  } catch {
    throw new Error(`${field} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${field} must be http:// or https://`);
  }
  return parsed;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out waiting for token response")), Math.max(1, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function abortError() {
  const error = new Error("request aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Close a page as soon as the Worker request that started it is aborted. */
function closePageOnAbort(signal, page) {
  if (!signal) return () => {};
  const onAbort = () => {
    void page.close().catch(() => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function isPlaylistTokenUrl(responseUrl, targetUrl) {
  let response;
  try {
    response = new URL(responseUrl);
  } catch {
    return false;
  }
  if (response.pathname.includes("/api/playlist-token")) return true;
  try {
    const target = new URL(targetUrl);
    return response.hostname === target.hostname && response.pathname.includes("playlist-token");
  } catch {
    return false;
  }
}

function contextKeyFor(pageUrl) {
  return `dlhd:${new URL(pageUrl).origin}`;
}

// Runs in every frame of the solver's DaddyLive browser context (including the
// dembed iframe) and records what the page's own Turnstile widget reports.
function installTurnstileObserver() {
  if (window.__vantageTurnstile) return;
  const state = { error: null, token: null };
  window.__vantageTurnstile = state;
  const hook = () => {
    const turnstile = window.turnstile;
    if (!turnstile || turnstile.__vantageHooked) return;
    try {
      turnstile.__vantageHooked = true;
      const originalRender = turnstile.render.bind(turnstile);
      turnstile.render = (container, params) => {
        const patched = { ...(params || {}) };
        const errorCallback = patched["error-callback"];
        patched["error-callback"] = (code) => {
          state.error = String(code);
          return typeof errorCallback === "function" ? errorCallback(code) : undefined;
        };
        const callback = patched.callback;
        patched.callback = (token) => {
          state.token = String(token || "");
          return typeof callback === "function" ? callback(token) : undefined;
        };
        return originalRender(container, patched);
      };
    } catch {
      /* ignore */
    }
  };
  const timer = setInterval(hook, 20);
  setTimeout(() => clearInterval(timer), 60_000);
}

async function triggerPlayback(page) {
  for (const selector of PLAYER_PLAY_SELECTORS) {
    try {
      const locator = page.locator(selector).first();
      if ((await locator.count()) > 0) {
        await locator.click({ timeout: 1500, force: true }).catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
  }
  await page
    .evaluate(() => {
      try {
        const video = document.querySelector("video");
        if (video && typeof video.play === "function") void video.play().catch(() => undefined);
      } catch {
        /* ignore */
      }
      try {
        window.dispatchEvent(new Event("click"));
      } catch {
        /* ignore */
      }
    })
    .catch(() => undefined);
  try {
    const viewport = page.viewportSize();
    if (viewport) await page.mouse.click(Math.floor(viewport.width / 2), Math.floor(viewport.height / 2));
  } catch {
    /* ignore */
  }
}

/**
 * Load the DaddyLive player page (which embeds dembed.st in an iframe, as the
 * embed requires) and capture the JSON response of the /api/playlist-token
 * request made by the embedded player. The browser's Turnstile/proof scripts
 * run untouched; only the resulting token is captured. If a pageUrl pointing
 * directly at the embed page is given, it is loaded as-is (older behavior).
 */
export async function solveDaddylivePlaylistToken(manager, params) {
  const pageUrl = validateHttpUrl(params.pageUrl, "pageUrl").toString();
  const targetUrl = validateHttpUrl(params.targetUrl, "targetUrl").toString();
  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 35_000, 3_000), 90_000);
  const signal = params.signal;
  throwIfAborted(signal);

  const context = await manager.getSessionContext(contextKeyFor(pageUrl));
  throwIfAborted(signal);
  await context.addInitScript(installTurnstileObserver).catch(() => undefined);
  const page = await context.newPage();
  const releaseAbort = closePageOnAbort(signal, page);
  let resolveToken;
  const tokenPromise = new Promise((resolve) => {
    resolveToken = resolve;
  });
  let captured = null;
  const onResponse = (response) => {
    if (captured) return;
    try {
      if (!isPlaylistTokenUrl(response.url(), targetUrl)) return;
      const status = response.status();
      if (status < 200 || status >= 300) return;
      response
        .json()
        .then((data) => {
          if (captured || !data || typeof data !== "object") return;
          if (typeof data.token !== "string" || !data.token.trim()) return;
          captured = { data, url: response.url() };
          resolveToken(captured);
        })
        .catch(() => undefined);
    } catch {
      /* ignore */
    }
  };
  page.on("response", onResponse);

  try {
    const startedAt = Date.now();
    let navError = null;
    try {
      await withAbort(
        page.goto(pageUrl, {
          waitUntil: "domcontentloaded",
          timeout: Math.min(timeoutMs, 25_000),
        }),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) throw abortError();
      navError = error;
    }

    const waitForToken = async (ms) => {
      const until = Date.now() + Math.max(0, ms);
      while (!captured && Date.now() < until) {
        const left = Math.max(50, Math.min(1_000, until - Date.now()));
        try {
          await withAbort(withTimeout(tokenPromise, left), signal);
        } catch (error) {
          if (signal?.aborted) throw abortError();
        }
        if (captured) break;
        // The widget usually lives in the dembed iframe, so inspect every
        // frame's observer state rather than only the top document.
        for (const frame of page.frames()) {
          const code = await frame
            .evaluate(() => (window.__vantageTurnstile && window.__vantageTurnstile.error) || "")
            .catch(() => "");
          if (code) {
            throw new Error(`Turnstile challenge failed in the solver browser (error ${code})`);
          }
        }
      }
      return captured;
    };

    let result = null;
    if (!captured) {
      try {
        await waitForToken(Math.max(2_000, timeoutMs - (Date.now() - startedAt)));
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Turnstile challenge failed")) throw error;
        if (signal?.aborted) throw abortError();
      }
    }
    if (!captured) {
      await withAbort(triggerPlayback(page), signal).catch(() => undefined);
      throwIfAborted(signal);
      try {
        await waitForToken(Math.min(12_000, Math.max(2_000, timeoutMs - (Date.now() - startedAt))));
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Turnstile challenge failed")) throw error;
        if (signal?.aborted) throw abortError();
        /* report the failure below */
      }
    }
    result = captured;
    if (!result) {
      throwIfAborted(signal);
      const title = await page.title().catch(() => "");
      const snippet = await page
        .evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 220))
        .catch(() => "");
      const detail = [title ? `page title "${title}"` : "", snippet ? `body: ${snippet}` : ""].filter(Boolean).join("; ");
      const navDetail = navError instanceof Error ? `; navigation: ${navError.message}` : "";
      throw new Error(
        `timed out waiting for the player page to mint a playlist token${detail ? ` (${detail})` : ""}${navDetail}`,
      );
    }

    const data = result.data;
    const token = String(data.token).trim();
    const ttl = Math.max(20, Number(data.ttl) || 120);
    const rawKey =
      typeof data.k === "string" && data.k.trim()
        ? data.k.trim()
        : typeof data.segment_key === "string" && data.segment_key.trim()
          ? data.segment_key.trim()
          : undefined;
    let cookies = [];
    try {
      cookies = await context.cookies([targetUrl, pageUrl]);
    } catch {
      cookies = await context.cookies().catch(() => []);
    }
    const userAgent = await page
      .evaluate(() => navigator.userAgent)
      .catch(() => undefined);
    return {
      token,
      ttl,
      ...(rawKey ? { k: rawKey } : {}),
      url: result.url,
      pageUrl,
      targetUrl,
      cookies: dedupeCookies(cookies),
      userAgent,
      solvedAt: new Date().toISOString(),
    };
  } finally {
    releaseAbort();
    page.off("response", onResponse);
    await page.close().catch(() => undefined);
  }
}

async function fetchViaPageScript(page, url, headers, timeoutMs, anchorOrigin, referer) {
  const target = new URL(url);
  // Land on a synthetic document so fetch() uses Chrome's network stack,
  // cookies and TLS fingerprint without executing or redirecting through the
  // target site's root page. Anchoring on the embed/referer origin makes the
  // target fetch cross-origin exactly like the player's own JS (browser adds
  // the matching Origin header and CORS applies).
  let anchorBase = target.origin;
  if (anchorOrigin) {
    try {
      anchorBase = new URL(anchorOrigin).origin;
    } catch {
      anchorBase = target.origin;
    }
  }
  const anchorUrl = `${anchorBase}/__vantage_solver_anchor__`;
  await page
    .route(anchorUrl, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html><body></body></html>",
      }),
    )
    .catch(() => undefined);
  try {
    await page
      .goto(anchorUrl, { waitUntil: "domcontentloaded", timeout: Math.min(timeoutMs, 10_000) })
      .catch(() => undefined);
  } finally {
    await page.unroute(anchorUrl).catch(() => undefined);
  }
  if (referer) await page.setExtraHTTPHeaders({ referer }).catch(() => undefined);
  const safeHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (FETCH_SAFE_HEADERS.has(key.toLowerCase()) && typeof value === "string") safeHeaders[key] = value;
  }
  let crossOrigin = false;
  try {
    crossOrigin = new URL(anchorBase).origin !== target.origin;
  } catch {
    crossOrigin = false;
  }
  // Cross-origin embeds/edges typically allow the embed Origin but not
  // credentials; "include" first would throw on CORS before retrying.
  const credentialsModes = crossOrigin ? ["omit", "include"] : ["include"];
  const result = await page.evaluate(
    async ({ url, headers, timeoutMs, credentialsModes }) => {
      let response = null;
      let lastError = null;
      for (const credentials of credentialsModes) {
        try {
          const init = { credentials, headers, cache: "no-store" };
          try {
            if (AbortSignal && typeof AbortSignal.timeout === "function") {
              init.signal = AbortSignal.timeout(timeoutMs);
            }
          } catch {
            /* ignore */
          }
          const candidate = await fetch(url, init);
          // Force body read inside the try so CORS/opaque failures reject here.
          const buffer = await candidate.arrayBuffer();
          response = { candidate, bytes: new Uint8Array(buffer) };
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!response) throw lastError || new Error("fetch failed");
      const { candidate, bytes } = response;
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const respHeaders = {};
      for (const [key, value] of candidate.headers.entries()) respHeaders[key] = value;
      return { url: candidate.url || url, status: candidate.status, headers: respHeaders, bodyBase64: btoa(binary) };
    },
    { url, headers: safeHeaders, timeoutMs, credentialsModes },
  );
  return {
    url: result.url,
    status: result.status,
    headers: result.headers,
    body: Buffer.from(result.bodyBase64, "base64"),
  };
}

/**
 * Fetch a URL through the browser session associated with `pageUrl` (or the
 * target origin). Uses a same-origin scripted fetch so it works for playlists,
 * binary segments and 404/challenge roots alike (navigating directly to media
 * can trigger downloads and hang Playwright's response body reader).
 */
export async function browserFetch(manager, params) {
  const url = validateHttpUrl(params.url, "url").toString();
  const pageUrl = params.pageUrl ? validateHttpUrl(params.pageUrl, "pageUrl").toString() : url;
  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 20_000, 2_000), 60_000);
  const deadline = Date.now() + timeoutMs;
  const signal = params.signal;
  throwIfAborted(signal);
  const context = await manager.getSessionContext(contextKeyFor(pageUrl));
  throwIfAborted(signal);

  // 1) HTTP request from the solver host using the browser context's cookies
  //    and the supplied headers (browser UA/Referer/Origin). This is fastest
  //    and avoids CORS/top-level redirect issues. Note: it uses Node's TLS
  //    stack, so a blocked/failed response falls back to the browser below.
  const requestHeaders = filterExtraHeaders(params.headers);
  if (typeof params.referer === "string" && params.referer) requestHeaders.referer = params.referer;
  try {
    const remaining = Math.max(500, Math.min(timeoutMs, deadline - Date.now()));
    const response = await withAbort(
      context.request.get(url, {
        headers: requestHeaders,
        timeout: remaining,
        failOnStatusCode: false,
        maxRedirects: 5,
      }),
      signal,
    );
    const body = await withAbort(response.body(), signal);
    if (signal?.aborted) throw abortError();
    const status = response.status();
    if (status >= 200 && status < 400) {
      const headers = await response.headers();
      const cookies = await context.cookies(url).catch(() => []);
      return {
        url: response.url() || url,
        status,
        headers,
        body,
        userAgent: requestHeaders["user-agent"] || DEFAULT_UA,
        cookies: dedupeCookies(cookies),
      };
    }
    // 4xx/5xx: give the real browser network stack a chance (TLS/JS checks).
  } catch (error) {
    if (signal?.aborted) throw abortError();
    /* fall through to the browser page fetch */
  }

  throwIfAborted(signal);
  // Keep the second strategy inside the same overall time budget rather than
  // granting it a fresh full timeout.
  const pageTimeoutMs = deadline - Date.now();
  if (pageTimeoutMs < 500) throw new Error(`timed out after ${timeoutMs}ms`);
  const page = await context.newPage();
  const releaseAbort = closePageOnAbort(signal, page);
  try {
    const extra = filterExtraHeaders(params.headers);
    delete extra.cookie;
    delete extra["user-agent"];
    // Setting Origin manually breaks fetch() (ERR_INVALID_ARGUMENT when it
    // does not match the anchor); let the browser add the correct Origin via
    // the anchor origin instead.
    delete extra.origin;
    if (Object.keys(extra).length) await page.setExtraHTTPHeaders(extra).catch(() => undefined);

    const anchorOrigin = params.anchor === "referer" ? params.referer : url;
    const result = await withAbort(
      fetchViaPageScript(page, url, params.headers, pageTimeoutMs, anchorOrigin, params.referer),
      signal,
    );
    const userAgent = await page
      .evaluate(() => navigator.userAgent)
      .catch(() => undefined);
    const cookies = await context.cookies(url).catch(() => []);
    return {
      url: result.url || url,
      status: result.status,
      headers: result.headers || {},
      body: result.body,
      userAgent,
      cookies: dedupeCookies(cookies),
    };
  } finally {
    releaseAbort();
    await page.close().catch(() => undefined);
  }
}

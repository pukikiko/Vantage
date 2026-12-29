import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { bytesToBase64 } from "../src/plugins/daddylive/crypto";
import { decryptPremiumPlaylist } from "../src/plugins/daddylive/premium";
import {
  clearanceFor,
  cookieHeaderFromSolver,
  isCloudflareChallenge,
  isSolverFetchRequired,
  markSolverFetchRequired,
  normalizeSolverHeaders,
  rememberClearance,
  resetSolverCache,
  solverEndpoint,
} from "../src/plugins/daddylive/solver";

function envWith(values: Record<string, unknown>): Env {
  return values as unknown as Env;
}

function base64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function encryptUri(url: string, seq: number, keyBytes: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, "AES-CTR", false, ["encrypt"]);
  const counter = new Uint8Array(16);
  new DataView(counter.buffer).setBigUint64(8, BigInt(seq), false);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-CTR", counter: counter as BufferSource, length: 128 },
    key,
    new TextEncoder().encode(url),
  );
  return base64Url(new Uint8Array(encrypted));
}

describe("DaddyLive solver client helpers", () => {
  it("resolves solver endpoints from env and enforces private-host rules", () => {
    expect(solverEndpoint(envWith({}), true)).toBeNull();
    expect(solverEndpoint(envWith({ DADDYLIVE_SOLVER_URL: "ftp://solver.example" }), true)).toBeNull();
    expect(solverEndpoint(envWith({ DADDYLIVE_SOLVER_URL: "http://127.0.0.1:8191/" }), false)).toBeNull();
    expect(solverEndpoint(envWith({ DADDYLIVE_SOLVER_URL: "http://127.0.0.1:8191/" }), true)).toEqual({
      url: "http://127.0.0.1:8191",
      token: null,
    });
    expect(
      solverEndpoint(envWith({ FLARESOLVERR_URL: "https://solver.example/base/", FLARESOLVERR_TOKEN: " secret " }), false),
    ).toEqual({ url: "https://solver.example/base", token: "secret" });
    expect(
      solverEndpoint(
        envWith({
          DADDYLIVE_SOLVER_URL: "https://primary.example/",
          DADDYLIVE_SOLVER_TOKEN: "primary-token",
          FLARESOLVERR_URL: "https://alias.example/",
        }),
        false,
      ),
    ).toEqual({ url: "https://primary.example", token: "primary-token" });
  });

  it("detects Cloudflare challenge responses without flagging normal pages", () => {
    expect(isCloudflareChallenge(403, new Headers({ "cf-mitigated": "challenge" }), "")).toBe(true);
    expect(isCloudflareChallenge(403, { server: "cloudflare" }, "<title>Just a moment...</title>")).toBe(true);
    expect(isCloudflareChallenge(503, {}, "Checking your browser before accessing the site")).toBe(true);
    expect(isCloudflareChallenge(403, {}, '{"error":"forbidden"}')).toBe(false);
    expect(isCloudflareChallenge(404, {}, "<title>Just a moment...</title>")).toBe(false);
    // Normal pages that embed a Turnstile widget (like dembed embeds) are not challenges.
    expect(
      isCloudflareChallenge(200, { "content-type": "text/html" }, '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'),
    ).toBe(false);
  });

  it("builds cookie headers filtered by host, path and expiry", () => {
    const now = Math.floor(Date.now() / 1000);
    const cookies = [
      { name: "cf_clearance", value: "ok", domain: ".edge.example", path: "/", expires: now + 600 },
      { name: "other", value: "no", domain: ".other.example", path: "/" },
      { name: "scoped", value: "yes", domain: "edge.example", path: "/premium" },
      { name: "wrongpath", value: "no", domain: "edge.example", path: "/admin" },
      { name: "expired", value: "no", domain: "edge.example", path: "/", expires: now - 10 },
      { name: "session", value: "yes", domain: "edge.example", path: "/", expires: -1 },
      { name: "bad name", value: "no", domain: "edge.example", path: "/" },
      { name: "missing" },
    ];
    expect(cookieHeaderFromSolver(cookies, "https://edge.example/premium1/index.m3u8")).toBe(
      "cf_clearance=ok; scoped=yes; session=yes",
    );
    expect(cookieHeaderFromSolver("a=1; b=2", "https://edge.example/")).toBe("a=1; b=2");
    expect(cookieHeaderFromSolver(null, "https://edge.example/")).toBe("");
  });

  it("normalizes solver response headers and caches clearance / solver-required edges", () => {
    expect(normalizeSolverHeaders({ "Content-Type": "text/html", "CF-RAY": "abc" })).toEqual({
      "content-type": "text/html",
      "cf-ray": "abc",
    });
    expect(
      normalizeSolverHeaders([
        ["content-type", "application/vnd.apple.mpegurl"],
        ["cf-ray", "xyz"],
      ]),
    ).toEqual({ "content-type": "application/vnd.apple.mpegurl", "cf-ray": "xyz" });

    resetSolverCache();
    rememberClearance(
      "https://edge.example/premium1/index.m3u8",
      [{ name: "cf_clearance", value: "clear", domain: ".edge.example", path: "/" }],
      "SolverUA/1.0",
    );
    expect(clearanceFor("https://edge.example/other")).toEqual({ cookie: "cf_clearance=clear", userAgent: "SolverUA/1.0" });
    expect(clearanceFor("https://other.example/")).toBeNull();

    markSolverFetchRequired("https://edge.example/premium1/");
    expect(isSolverFetchRequired("https://edge.example/premium1/index.m3u8")).toBe(true);
    expect(isSolverFetchRequired("https://other.example/")).toBe(false);
    resetSolverCache();
    expect(isSolverFetchRequired("https://edge.example/")).toBe(false);
    expect(clearanceFor("https://edge.example/")).toBeNull();
  });

  it("decrypts premium AES-CTR segment URIs by media sequence", async () => {
    const keyBytes = new Uint8Array(16).fill(7);
    const keyB64 = bytesToBase64(keyBytes);
    const playlist = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:6",
      "#EXT-X-MEDIA-SEQUENCE:42",
      "#EXTINF:6.0,",
      await encryptUri("https://cdn.example/seg42.ts", 42, keyBytes),
      "#EXTINF:6.0,",
      await encryptUri("https://cdn.example/seg43.ts", 43, keyBytes),
      "#EXTINF:6.0,",
      "plain.ts",
      "",
    ].join("\n");
    const decrypted = await decryptPremiumPlaylist(playlist, keyB64);
    expect(decrypted).toContain("https://cdn.example/seg42.ts");
    expect(decrypted).toContain("https://cdn.example/seg43.ts");
    expect(decrypted).toContain("\nplain.ts\n");
    expect(decrypted).toContain("#EXT-X-MEDIA-SEQUENCE:42");
    // Missing or invalid keys leave the playlist intact.
    expect(await decryptPremiumPlaylist(playlist, "")).toBe(playlist);
    expect(await decryptPremiumPlaylist(playlist, "not-a-valid-key")).toBe(playlist);
    expect(await decryptPremiumPlaylist(playlist, bytesToBase64(new Uint8Array(16).fill(1)))).not.toContain(
      "https://cdn.example/seg42.ts",
    );
  });
});

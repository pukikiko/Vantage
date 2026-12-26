import type { Env } from "./env";
import { SESSION_TTL_SECONDS } from "./env";
import {
  fromBase64Url,
  textResponse,
  timingSafeEqualString,
  toBase64Url,
} from "./http";

export const SESSION_COOKIE_NAME = "vantage_session";

const keyCache = new Map<string, Promise<CryptoKey>>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isAuthConfigured(env: Env): boolean {
  return typeof env.ADMIN_PASSWORD === "string" && env.ADMIN_PASSWORD.length > 0;
}

function getSessionSecret(env: Env): string {
  return env.SESSION_SECRET || env.SIGNING_SECRET || env.ADMIN_PASSWORD || "";
}

function getSessionKey(env: Env): Promise<CryptoKey> {
  const secret = getSessionSecret(env);
  const cacheKey = `session:${secret}`;
  let pending = keyCache.get(cacheKey);
  if (!pending) {
    pending = crypto.subtle.importKey(
      "raw",
      encoder.encode(`vantage-session-v1:${secret}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keyCache.set(cacheKey, pending);
  }
  return pending;
}

export function passwordMatches(env: Env, candidate: unknown): boolean {
  if (!isAuthConfigured(env) || typeof candidate !== "string") return false;
  if (candidate.length > 512) return false;
  return timingSafeEqualString(candidate, env.ADMIN_PASSWORD!);
}

interface SessionPayload {
  sub: "admin";
  iat: number;
  exp: number;
}

export async function createSessionToken(env: Env, nowMs = Date.now()): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  const payload: SessionPayload = { sub: "admin", iat: now, exp: now + SESSION_TTL_SECONDS };
  const payloadPart = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await getSessionKey(env);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadPart) as BufferSource);
  const signaturePart = toBase64Url(new Uint8Array(signature));
  return `v1.${payloadPart}.${signaturePart}`;
}

export async function verifySessionToken(env: Env, token: string, nowMs = Date.now()): Promise<boolean> {
  if (!isAuthConfigured(env) || !token) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, payloadPart, signaturePart] = parts as [string, string, string];
  const signatureBytes = fromBase64Url(signaturePart);
  if (!signatureBytes || signatureBytes.byteLength !== 32) return false;
  try {
    const key = await getSessionKey(env);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBytes as BufferSource,
      encoder.encode(payloadPart) as BufferSource,
    );
    if (!valid) return false;
    const payloadBytes = fromBase64Url(payloadPart);
    if (!payloadBytes) return false;
    const payload = JSON.parse(decoder.decode(payloadBytes)) as Partial<SessionPayload>;
    if (payload.sub !== "admin" || typeof payload.exp !== "number") return false;
    return payload.exp > Math.floor(nowMs / 1000);
  } catch {
    return false;
  }
}

function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      cookies.set(name, decodeURIComponent(value));
    } catch {
      cookies.set(name, value);
    }
  }
  return cookies;
}

export function readSessionCookie(request: Request): string | null {
  return parseCookies(request.headers.get("cookie")).get(SESSION_COOKIE_NAME) ?? null;
}

export async function isAdminAuthenticated(request: Request, env: Env): Promise<boolean> {
  const token = readSessionCookie(request);
  if (!token) return false;
  return await verifySessionToken(env, token);
}

function isLocalHttp(request: Request): boolean {
  const url = new URL(request.url);
  if (url.protocol !== "http:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1";
}

export function buildSessionCookie(request: Request, token: string): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (!isLocalHttp(request)) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(request: Request): string {
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (!isLocalHttp(request)) parts.push("Secure");
  return parts.join("; ");
}

/** Admin-gate for browser pages and assets. */
export async function requireAdminPage(request: Request, env: Env): Promise<Response | null> {
  if (await isAdminAuthenticated(request, env)) return null;
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/login",
      "cache-control": "no-store",
    },
  });
}

export function unauthorizedApiResponse(): Response {
  return new Response(JSON.stringify({ error: "Authentication required. Sign in at /login." }), {
    status: 401,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Feed endpoints are authenticated by their unguessable per-playlist key, never by the admin cookie alone. */
export function feedNotFound(): Response {
  return textResponse("Not found", 404, { "x-robots-tag": "noindex" }, true);
}

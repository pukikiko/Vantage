// Small HTTP / URL security helpers shared by the Worker routes.

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, If-Range, Authorization, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Proxy-Region, X-Egress-Cola, X-Stream-Kind",
  "Access-Control-Max-Age": "86400",
};

export function applyCors(headers: Headers): Headers {
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return headers;
}

export function preflightResponse(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function apiError(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: message, ...extra }, { status });
}

export function textResponse(
  message: string,
  status: number,
  extraHeaders: Record<string, string> = {},
  cors = false,
): Response {
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  if (cors) applyCors(headers);
  return new Response(message, { status, headers });
}

export function nowIso(): string {
  return new Date().toISOString();
}

export class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Response body exceeds the ${Math.round(limit / 1024)} KB limit`);
    this.name = "BodyTooLargeError";
  }
}

/** Read a response body while enforcing a hard byte cap. */
export async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new BodyTooLargeError(maxBytes);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

// ---------------------------------------------------------------------------
// Constant-time string comparison (passwords, secrets)
// ---------------------------------------------------------------------------

export function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  // Walk the longest input, mixing both sides and XOR-ing bytes, so the work
  // done does not depend on where the first mismatch occurs.
  let diff = left.length ^ right.length;
  let hashA = 2166136261;
  let hashB = 2166136261;
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i++) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    diff |= x ^ y;
    hashA = Math.imul(hashA ^ x, 16777619);
    hashB = Math.imul(hashB ^ y, 16777619);
  }
  return diff === 0 && hashA === hashB;
}

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

function isPrivateIpv4(host: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  const parts = host.split(".").map(Number);
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(":")) return false;
  const normalized = host.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
  if (/^fe[89ab]/.test(normalized)) return true; // link-local
  if (normalized.startsWith("ff")) return true; // multicast
  if (normalized.startsWith("::ffff:")) return isPrivateIpv4(normalized.slice(7));
  if (normalized.startsWith("64:ff9b:")) return true;
  return false;
}

export function isPrivateHost(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, "");
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.endsWith(".home.arpa")) return true;
  if (host.endsWith(".lan") || host.endsWith(".home")) return true;
  if (host.includes(":")) return isPrivateIpv6(host);
  if (isPrivateIpv4(host)) return true;
  // Single-label hosts are always intranet / local names.
  if (!host.includes(".")) return true;
  return false;
}

export interface UrlCheck {
  ok: boolean;
  url?: URL;
  error?: string;
}

export function checkHttpUrl(raw: string, allowPrivate: boolean): UrlCheck {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, error: "Not a valid URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// and https:// URLs are supported" };
  }
  if (!parsed.hostname) return { ok: false, error: "URL is missing a hostname" };
  if (parsed.username || parsed.password) {
    // Credentials in URLs are common for IPTV providers and are allowed.
  }
  if (!allowPrivate && isPrivateHost(parsed.hostname)) {
    return { ok: false, error: "Private, loopback and local-network hosts are not allowed" };
  }
  return { ok: true, url: parsed };
}

export function isUrlAllowed(raw: string, allowPrivate: boolean): boolean {
  return checkHttpUrl(raw, allowPrivate).ok;
}

// ---------------------------------------------------------------------------
// base64url helpers
// ---------------------------------------------------------------------------

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(value).length <= maxBytes) return value;
  let result = "";
  for (const char of value) {
    if (enc.encode(result + char).length > maxBytes) break;
    result += char;
  }
  return result;
}

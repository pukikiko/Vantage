import type { Env } from "./env";
import { fromBase64Url, toBase64Url } from "./http";
import type { RegionId } from "./regions";

// Stream segment / key / sub-playlist URLs are HMAC-signed. Only URLs that were
// discovered inside a manifest fetched through the relay can be requested via
// /r/..., which keeps the Worker from becoming an open forward proxy.

const secretCache = new WeakMap<D1Database, Promise<string>>();
const keyCache = new Map<string, Promise<CryptoKey>>();

async function loadOrCreateSecret(db: D1Database): Promise<string> {
  const existing = await db
    .prepare("SELECT value FROM settings WHERE key = 'signing_secret'")
    .first<{ value: string }>();
  if (existing?.value) return existing.value;

  const generated = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  await db
    .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('signing_secret', ?)")
    .bind(generated)
    .run();
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'signing_secret'")
    .first<{ value: string }>();
  return row?.value ?? generated;
}

export function getSigningSecret(env: Env): Promise<string> {
  if (env.SIGNING_SECRET) return Promise.resolve(env.SIGNING_SECRET);
  let pending = secretCache.get(env.DB);
  if (!pending) {
    pending = loadOrCreateSecret(env.DB);
    secretCache.set(env.DB, pending);
  }
  return pending;
}

function getHmacKey(secret: string): Promise<CryptoKey> {
  let pending = keyCache.get(secret);
  if (!pending) {
    pending = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keyCache.set(secret, pending);
  }
  return pending;
}

function signaturePayload(playlistId: string, channelId: string, region: RegionId, targetUrl: string): Uint8Array {
  return new TextEncoder().encode(`${playlistId}\n${channelId}\n${region}\n${targetUrl}`);
}

export async function createResourceSignature(
  env: Env,
  playlistId: string,
  channelId: string,
  region: RegionId,
  targetUrl: string,
): Promise<string> {
  const secret = await getSigningSecret(env);
  const key = await getHmacKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, signaturePayload(playlistId, channelId, region, targetUrl));
  return toBase64Url(new Uint8Array(signature));
}

export async function verifyResourceSignature(
  env: Env,
  playlistId: string,
  channelId: string,
  region: RegionId,
  targetUrl: string,
  signature: string,
): Promise<boolean> {
  const signatureBytes = fromBase64Url(signature);
  if (!signatureBytes || signatureBytes.byteLength !== 32) return false;
  try {
    const secret = await getSigningSecret(env);
    const key = await getHmacKey(secret);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBytes as BufferSource,
      signaturePayload(playlistId, channelId, region, targetUrl) as BufferSource,
    );
  } catch {
    return false;
  }
}

export interface ResourceUrlOptions {
  origin: string;
  /** Per-playlist feed key used as the capability in player-facing URLs. */
  feedKey: string;
  playlistId: string;
  channelId: string;
  region: RegionId;
  targetUrl: string;
}

export async function buildSignedResourceUrl(env: Env, options: ResourceUrlOptions): Promise<string> {
  const signature = await createResourceSignature(
    env,
    options.playlistId,
    options.channelId,
    options.region,
    options.targetUrl,
  );

  const encodedTarget = toBase64Url(new TextEncoder().encode(options.targetUrl));
  const params = new URLSearchParams();
  params.set("r", options.region);
  params.set("u", encodedTarget);
  params.set("sig", signature);
  return `${options.origin}/f/${encodeURIComponent(options.feedKey)}/r/${encodeURIComponent(options.channelId)}?${params.toString()}`;
}

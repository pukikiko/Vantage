#!/usr/bin/env node
// Live stability check for player M3U feeds.
//
// Usage:
//   node scripts/stability-check.mjs <m3u-url> [<m3u-url> ...] \
//     [--concurrency 4] [--soak-iterations 0] [--interval-ms 5000] [--json out.json]
//
// For every channel in the feeds it fetches the primary stream URL, follows a
// master playlist to its first variant, and fetches the newest segment (and
// key/map, if any). With --soak-iterations it then reloads each passing
// channel's media playlist and newest segment repeatedly to check continuity
// and media-sequence advancement over time. Exit code is 1 if any channel or
// soak iteration failed.
import { writeFile } from "node:fs/promises";

const argv = process.argv.slice(2);
const feeds = [];
let concurrency = 4;
let soakIterations = 0;
let intervalMs = 5000;
let jsonOut = null;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--concurrency") concurrency = Math.max(1, Number(argv[++i]) || concurrency);
  else if (arg === "--soak-iterations") soakIterations = Math.max(0, Number(argv[++i]) || 0);
  else if (arg === "--interval-ms") intervalMs = Math.max(500, Number(argv[++i]) || intervalMs);
  else if (arg === "--json") jsonOut = argv[++i];
  else if (!arg.startsWith("--")) feeds.push(arg);
}
if (feeds.length === 0) {
  console.error("usage: node scripts/stability-check.mjs <m3u-url> [...] [--concurrency N] [--soak-iterations N] [--json out.json]");
  process.exit(2);
}

const PRIMARY_TIMEOUT_MS = 45_000;
const SEGMENT_TIMEOUT_MS = 30_000;

function parseM3u(text, source) {
  const channels = [];
  let pending = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF")) {
      const name = line.slice(line.lastIndexOf(",") + 1).trim();
      const tvgId = /tvg-id="([^"]*)"/.exec(line)?.[1] || "";
      pending = { name: name || tvgId || "unnamed", tvgId, source };
    } else if (!line.startsWith("#") && pending) {
      if (/^https?:\/\//i.test(line)) channels.push({ ...pending, url: line });
      pending = null;
    }
  }
  return channels;
}

function parseManifest(text) {
  const lines = text.split(/\r?\n/);
  const info = { master: /#EXT-X-STREAM-INF/i.test(text), segments: [], variants: [], aux: [] };
  let expectVariant = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF")) expectVariant = true;
    else if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-MAP")) {
      const uri = /URI="([^"]+)"/.exec(line)?.[1];
      if (uri) info.aux.push({ tag: line.split(":")[0], uri });
    } else if (!line.startsWith("#")) {
      if (expectVariant) {
        info.variants.push(line);
        expectVariant = false;
      } else info.segments.push(line);
    }
  }
  return info;
}

async function fetchBytes(url, timeoutMs) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "VantageStabilityCheck/1.0", accept: "*/*" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      ok: res.ok && bytes.byteLength > 0,
      status: res.status,
      ms: Math.round(performance.now() - t0),
      bytes,
      contentType: res.headers.get("content-type") || "",
      kind: res.headers.get("x-stream-kind") || "",
      region: res.headers.get("x-proxy-region") || "",
      colo: res.headers.get("x-egress-cola") || "",
    };
  } catch (error) {
    return { ok: false, status: 0, ms: Math.round(performance.now() - t0), bytes: new Uint8Array(0), error: String(error?.message || error) };
  }
}

function classify(bytes) {
  if (!bytes.length) return "empty";
  const head = new TextDecoder().decode(bytes.subarray(0, 32)).trimStart();
  if (head.startsWith("#EXTM3U")) return "manifest";
  if (bytes[0] === 0x47) return "mpegts";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (head.toLowerCase().startsWith("<")) return "html/xml";
  return "binary";
}

async function inspectChannel(channel) {
  const result = { ...channel, ok: false, stage: "primary" };
  const primary = await fetchBytes(channel.url, PRIMARY_TIMEOUT_MS);
  result.primary = { status: primary.status, ms: primary.ms, contentType: primary.contentType, kind: primary.kind, region: primary.region, colo: primary.colo };
  if (!primary.ok) {
    result.error = primary.error || new TextDecoder().decode(primary.bytes.slice(0, 300)) || `HTTP ${primary.status}`;
    return result;
  }
  if (classify(primary.bytes) !== "manifest") {
    result.ok = true;
    result.stage = "binary";
    result.media = { bytes: primary.bytes.byteLength, kind: primary.kind || classify(primary.bytes) };
    return result;
  }
  let text = new TextDecoder().decode(primary.bytes);
  let manifest = parseManifest(text);
  let playlistUrl = channel.url;
  if (manifest.master) {
    result.stage = "variant";
    if (!manifest.variants.length) {
      result.error = "master playlist has no variants";
      return result;
    }
    playlistUrl = new URL(manifest.variants[0], channel.url).toString();
    const variant = await fetchBytes(playlistUrl, PRIMARY_TIMEOUT_MS);
    text = new TextDecoder().decode(variant.bytes);
    if (!variant.ok || classify(variant.bytes) !== "manifest") {
      result.error = variant.error || new TextDecoder().decode(variant.bytes.slice(0, 300)) || `variant HTTP ${variant.status}`;
      return result;
    }
    result.variant = { status: variant.status, ms: variant.ms, region: variant.region };
    manifest = parseManifest(text);
  }
  result.stage = "manifest";
  result.manifest = {
    segments: manifest.segments.length,
    encrypted: /#EXT-X-KEY/i.test(text),
    hasMap: /#EXT-X-MAP/i.test(text),
  };
  result.playlistUrl = playlistUrl;
  if (!manifest.segments.length) {
    result.error = "media playlist has no segments";
    return result;
  }
  result.stage = "segment";
  const segUrl = new URL(manifest.segments[manifest.segments.length - 1], playlistUrl).toString();
  const seg = await fetchBytes(segUrl, SEGMENT_TIMEOUT_MS);
  result.segment = { ok: seg.ok, status: seg.status, ms: seg.ms, bytes: seg.bytes.byteLength, kind: seg.kind, first: classify(seg.bytes) };
  if (!seg.ok) {
    result.error = seg.error || new TextDecoder().decode(seg.bytes.slice(0, 300)) || `segment HTTP ${seg.status}`;
    return result;
  }
  result.ok = true;
  result.stage = "ok";
  if (seg.kind !== "mpegts" && seg.kind !== "mpegurl") result.media = { bytes: seg.bytes.byteLength, kind: seg.kind || classify(seg.bytes) };
  return result;
}

async function soakChannel(initial) {
  const out = { name: initial.name, source: initial.source, provider: initial.source, playlistUrl: initial.playlistUrl, iterations: [] };
  let lastSeq = null;
  for (let i = 0; i < soakIterations; i++) {
    const start = Date.now();
    const pl = await fetchBytes(out.playlistUrl, SEGMENT_TIMEOUT_MS);
    const iteration = { i, playlist: { ok: pl.ok, status: pl.status, ms: pl.ms } };
    if (pl.ok && classify(pl.bytes) === "manifest") {
      const manifest = parseManifest(new TextDecoder().decode(pl.bytes));
      const seq = Number((new TextDecoder().decode(pl.bytes).match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] ?? NaN);
      if (lastSeq !== null && Number.isFinite(seq)) iteration.seqDelta = seq - lastSeq;
      lastSeq = Number.isFinite(seq) ? seq : lastSeq;
      const last = manifest.segments[manifest.segments.length - 1];
      if (last) {
        const segUrl = new URL(last, out.playlistUrl).toString();
        const seg = await fetchBytes(segUrl, SEGMENT_TIMEOUT_MS);
        iteration.segment = { ok: seg.ok, status: seg.status, ms: seg.ms, bytes: seg.bytes.byteLength };
      } else iteration.segment = { ok: false, error: "no segments" };
    } else {
      iteration.segment = { ok: false, error: "playlist fetch failed" };
    }
    out.iterations.push(iteration);
    const elapsed = Date.now() - start;
    if (i < soakIterations - 1) await new Promise((r) => setTimeout(r, Math.max(500, intervalMs - elapsed)));
  }
  out.ok = out.iterations.every((it) => it.playlist.ok && it.segment?.ok);
  out.advancing = out.iterations.filter((it) => it.seqDelta > 0).length;
  return out;
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;
  async function run() {
    for (;;) {
      const i = index++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

const channels = [];
for (const feed of feeds) {
  const res = await fetch(feed, { signal: AbortSignal.timeout(30_000) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
  const text = await res.text();
  if (!res.ok) {
    console.error(`Could not fetch feed ${feed}: HTTP ${res.status}`);
    process.exitCode = 1;
    continue;
  }
  channels.push(...parseM3u(text, feed));
}
console.log(`Checking ${channels.length} channels from ${feeds.length} feed(s)...`);
const results = await pool(channels, concurrency, inspectChannel);
const bySource = new Map();
for (const r of results) {
  const s = bySource.get(r.source) || { total: 0, ok: 0, stages: {}, errors: [] };
  s.total++;
  if (r.ok) s.ok++;
  else {
    s.stages[r.stage] = (s.stages[r.stage] || 0) + 1;
    s.errors.push(`${r.name}: ${r.stage} ${r.primary.status || ""} ${String(r.error || "").replace(/\s+/g, " ").slice(0, 140)}`);
  }
  bySource.set(r.source, s);
}
for (const [source, s] of bySource) {
  console.log(`\n${source}: ${s.ok}/${s.total} ok (${Math.round((s.ok / s.total) * 100)}%)`);
  for (const e of s.errors) console.log(`  FAIL ${e}`);
}
let soak = [];
if (soakIterations > 0) {
  const passing = results.filter((r) => r.ok && r.playlistUrl);
  console.log(`\nSoaking ${passing.length} channels for ${soakIterations} iterations @ ${intervalMs}ms...`);
  soak = await pool(passing, concurrency, soakChannel);
  for (const s of soak) {
    const plOk = s.iterations.filter((it) => it.playlist.ok).length;
    const segOk = s.iterations.filter((it) => it.segment?.ok).length;
    console.log(`  ${s.ok ? "OK  " : "FAIL"} ${s.name}: playlist ${plOk}/${s.iterations.length}, segments ${segOk}/${s.iterations.length}, advancing ${s.advancing}`);
  }
}
const failed = results.some((r) => !r.ok) || soak.some((s) => !s.ok);
if (failed) process.exitCode = 1;
if (jsonOut) await writeFile(jsonOut, JSON.stringify({ generatedAt: new Date().toISOString(), results, soak }, null, 1));

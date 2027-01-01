// Local fake IPTV origin used by the integration tests. It runs in Node on a
// loopback port so Durable Objects can make real HTTP requests to it from the
// workerd test runtime (including regional relay behavior and range requests).
import { createCipheriv } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TEST_SOLVER_TOKEN, UPSTREAM_ORIGIN, UPSTREAM_PORT } from "./constants";

let requestLog: Array<{ method: string; url: string; path: string; headers: Record<string, string | string[] | undefined> }> = [];
const counters = new Map<string, number>();
let dembedTokens = new Set<string>();
let solverCalls: Array<{
  cmd: string;
  body: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}> = [];
let solverTokens = new Set<string>();
const PREMIUM_KEY = Buffer.alloc(16, 9);
const SOLVER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SolverTest";

function encryptPremiumUri(url: string, seq: number): string {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(seq, 12);
  const cipher = createCipheriv("aes-128-ctr", PREMIUM_KEY, iv);
  return Buffer.concat([cipher.update(url, "utf8"), cipher.final()]).toString("base64url");
}

async function readRequestBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limit) throw new Error("request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function encodeEconfig(json: string): string {
  const inner = Buffer.from(json, "utf8").toString("base64");
  const part = inner.length / 4;
  const q = [0, 1, 2, 3].map((i) => inner.slice(i * part, (i + 1) * part));
  const order = [2, 0, 3, 1] as const;
  const pieces = order.map((idx) => Buffer.from(q[idx]!, "ascii").toString("base64"));
  const chunks = pieces.map((piece) => piece.slice(0, 3) + "x" + piece.slice(3));
  return Buffer.from(chunks.join(""), "ascii").toString("base64");
}

function dlhdEconfigHtml(streamUrl: string): string {
  const econfig = encodeEconfig(
    JSON.stringify({ stream_url: streamUrl, stream_url_nop2p: streamUrl, p2p: false, url_nop2p: true }),
  );
  return `<html><body><script>window._econfig = '${econfig}';</script></body></html>`;
}

function tsPackets(label: string, packets = 4): Buffer {
  const data = Buffer.alloc(188 * packets, 0x47);
  data.write(label, 4, "utf8");
  return data;
}

function webpWithExifTs(ts: Buffer): Buffer {
  const payload = ts;
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0);
  riff.writeUInt32LE(4 + 8 + payload.length + (payload.length % 2), 4);
  riff.write("WEBP", 8);
  const chunk = Buffer.alloc(8);
  chunk.write("EXIF", 0);
  chunk.writeUInt32LE(payload.length, 4);
  const pad = payload.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([riff, chunk, payload, pad]);
}

function pngWithIendTs(ts: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const crc = Buffer.alloc(4);
  const iendLen = Buffer.alloc(4);
  const iendType = Buffer.from("IEND");
  return Buffer.concat([signature, ihdrLen, ihdrType, ihdrData, crc, iendLen, iendType, crc, ts]);
}

function encryptHubConfig(config: unknown): { cipher: string; key: string; iv: string } {
  const key = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(16, 3);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(config), "utf8"), cipher.final()]);
  return { cipher: encrypted.toString("base64"), key: key.toString("base64"), iv: iv.toString("base64") };
}

function bump(key: string): number {
  const next = (counters.get(key) ?? 0) + 1;
  counters.set(key, next);
  return next;
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Record<string, string> = {},
): void {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  res.writeHead(status, {
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value), { "content-type": "application/json" });
}

function tsBytes(label: string, packets = 4): Buffer {
  const data = Buffer.alloc(188 * packets, 0x47);
  data.write(label, 4, "utf8");
  return data;
}

function parseRange(header: string | undefined, total: number): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  let start: number;
  let end: number;
  if (startRaw === "" && endRaw === "") return null;
  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === "" ? total - 1 : Number(endRaw);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) return null;
  return { start, end: Math.min(end, total - 1) };
}

function sendMedia(req: IncomingMessage, res: ServerResponse, body: Buffer, contentType: string): void {
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
  const range = parseRange(rangeHeader, body.byteLength);
  const baseHeaders: Record<string, string> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
  };
  if (rangeHeader && !range) {
    res.writeHead(416, { ...baseHeaders, "content-range": `bytes */${body.byteLength}` });
    res.end();
    return;
  }
  if (range) {
    const slice = body.subarray(range.start, range.end + 1);
    res.writeHead(206, {
      ...baseHeaders,
      "content-length": String(slice.byteLength),
      "content-range": `bytes ${range.start}-${range.end}/${body.byteLength}`,
    });
    if (req.method === "HEAD") res.end();
    else res.end(slice);
    return;
  }
  res.writeHead(200, { ...baseHeaders, "content-length": String(body.byteLength) });
  if (req.method === "HEAD") res.end();
  else res.end(body);
}

function xmltvDate(ms: number): string {
  const d = new Date(ms);
  const pad = (value: number, size = 2) => String(value).padStart(size, "0");
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
}

function epgGuideXml(): string {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const items = [
    `<channel id="news"><display-name>News Source</display-name></channel>`,
    `<channel id="sports"><display-name>Sports Source</display-name></channel>`,
    `<channel id="newstwo"><display-name>News Two</display-name></channel>`,
    `<channel id="radio"><display-name>Radio Live</display-name></channel>`,
    `<channel id="unrelated"><display-name>Unrelated Channel</display-name></channel>`,
    `<programme start="${xmltvDate(now - hour)}" stop="${xmltvDate(now + hour)}" channel="news"><title>Evening News</title><desc>Daily headlines</desc></programme>`,
    `<programme start="${xmltvDate(now - 10 * hour)}" stop="${xmltvDate(now - 9 * hour)}" channel="news"><title>Old News</title></programme>`,
    `<programme start="${xmltvDate(now + hour)}" stop="${xmltvDate(now + 2 * hour)}" channel="sports"><title>Live Match</title></programme>`,
    `<programme start="${xmltvDate(now - hour)}" stop="${xmltvDate(now + hour)}" channel="newstwo"><title>Late News</title></programme>`,
    `<programme start="${xmltvDate(now + 2 * hour)}" stop="${xmltvDate(now + 3 * hour)}" channel="radio"><title>Radio Show</title></programme>`,
    `<programme start="${xmltvDate(now - hour)}" stop="${xmltvDate(now + hour)}" channel="unrelated"><title>Should Not Appear</title></programme>`,
  ];
  return `<?xml version="1.0" encoding="UTF-8"?><tv>${items.join("")}</tv>`;
}

function dlhdEpgXml(): string {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  return `<?xml version="1.0" encoding="UTF-8"?><tv>
    <channel id="alpha.source"><display-name>Alpha Sports HD</display-name></channel>
    <channel id="beta.source"><display-name>Beta News</display-name></channel>
    <programme start="${xmltvDate(now - hour)}" stop="${xmltvDate(now + hour)}" channel="alpha.source"><title>Alpha Live</title></programme>
    <programme start="${xmltvDate(now + hour)}" stop="${xmltvDate(now + 2 * hour)}" channel="beta.source"><title>Beta Bulletin</title></programme>
  </tv>`;
}

const PLAYLIST = `#EXTM3U
#EXTINF:-1 tvg-id="news" tvg-name="News One" tvg-logo="${UPSTREAM_ORIGIN}/logo.png" group-title="News",News One
/live/master.m3u8?token=abc
#EXTINF:-1 tvg-id="sports" group-title="Sports",Sports Center
#EXTVLCOPT:http-user-agent=ChannelUA/2.0
#EXTVLCOPT:http-referrer=https://channel.example/ref
/live/stream.ts
#EXTINF:-1 group-title="News",News Two
/live/redirect
#EXTINF:-1 group-title="Radio",Radio Live
/audio/track.mp3
#EXTINF:-1 group-title="News",No Ext Live
/live/noext
#EXTINF:-1 group-title="News",Raw HLS
/live/raw
`;

const MASTER_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720,AUDIO="aud"
chunks/720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=640000
${UPSTREAM_ORIGIN}/live/chunks/480p.m3u8?x=1&y=2
`;

const MEDIA_720 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:42
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="/keys/k.bin",IV=0x01
#EXT-X-KEY:METHOD=NONE
#EXTINF:6.0,
seg000.ts
#EXTINF:6.0,
seg001.ts?token=xyz
#EXT-X-ENDLIST
`;

const MEDIA_480 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg480.ts
#EXT-X-ENDLIST
`;

const AUDIO_PLAYLIST = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXTINF:10.0,
https://example.com/audio/seg.mp3
#EXT-X-ENDLIST
`;

async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const path = url.pathname;
  const method = req.method ?? "GET";

  // ---- Test admin endpoints ----
  if (path === "/__reset") {
    requestLog = [];
    counters.clear();
    dembedTokens = new Set();
    solverCalls = [];
    solverTokens = new Set();
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === "/__requests") {
    const filter = url.searchParams.get("path");
    const items = filter ? requestLog.filter((entry) => entry.path === filter) : requestLog;
    sendJson(res, 200, items);
    return;
  }
  if (path === "/__solver_calls") {
    sendJson(res, 200, solverCalls);
    return;
  }
  if (path === "/__solver/v1") {
    if (method !== "POST") {
      sendJson(res, 405, { status: "error", message: "Method not allowed" });
      return;
    }
    if (req.headers.authorization !== `Bearer ${TEST_SOLVER_TOKEN}`) {
      sendJson(res, 401, { status: "error", message: "Unauthorized" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(await readRequestBody(req)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad body");
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { status: "error", message: "Invalid JSON body" });
      return;
    }
    const cmd = typeof body.cmd === "string" ? body.cmd : "";
    solverCalls.push({ cmd, body, headers: { ...req.headers } });
    if (cmd === "daddylive.playlistToken") {
      const targetUrl = String(body.targetUrl || "");
      const pageUrl = String(body.pageUrl || "");
      if (!targetUrl.includes("/api/playlist-token") || !/\/(stream|embed)\//.test(pageUrl)) {
        sendJson(res, 200, { status: "error", message: "Missing pageUrl/targetUrl" });
        return;
      }
      const token = `solver-tok-${bump("solver-token")}`;
      solverTokens.add(token);
      sendJson(res, 200, {
        status: "ok",
        message: "Solved",
        solution: {
          token,
          ttl: 120,
          k: PREMIUM_KEY.toString("base64url"),
          url: targetUrl,
          cookies: [
            { name: "cf_clearance", value: "solved-clearance", domain: "127.0.0.1", path: "/" },
            { name: "__cf_bm", value: "solved-bm", domain: "127.0.0.1", path: "/" },
          ],
          userAgent: SOLVER_UA,
        },
      });
      return;
    }
    if (cmd === "daddylive.fetch") {
      const target = String(body.url || "");
      if (target.includes("/cdn/retry/")) {
        sendJson(res, 200, { status: "error", message: "simulated solver failure" });
        return;
      }
      const headers: Record<string, string> = {};
      if (typeof body.referer === "string" && body.referer) headers.referer = body.referer;
      if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
        for (const [key, value] of Object.entries(body.headers as Record<string, unknown>)) {
          const lower = key.toLowerCase();
          if (typeof value !== "string") continue;
          if (["cookie", "user-agent", "referer", "origin", "host", "accept-encoding"].includes(lower)) continue;
          headers[lower] = value;
        }
      }
      headers["x-solver-fetch"] = "1";
      headers["user-agent"] = SOLVER_UA;
      try {
        const upstream = await fetch(target, { headers });
        const buf = Buffer.from(await upstream.arrayBuffer());
        sendJson(res, 200, {
          status: "ok",
          message: "Fetched",
          solution: {
            url: upstream.url || target,
            status: upstream.status,
            headers: Object.fromEntries(upstream.headers.entries()),
            bodyBase64: buf.toString("base64"),
            userAgent: SOLVER_UA,
          },
        });
      } catch (error) {
        sendJson(res, 200, { status: "error", message: String(error) });
      }
      return;
    }
    if (cmd === "request.get") {
      const target = String(body.url || "");
      const headers: Record<string, string> = { "x-solver-fetch": "1", "user-agent": SOLVER_UA };
      if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
        for (const [key, value] of Object.entries(body.headers as Record<string, unknown>)) {
          const lower = key.toLowerCase();
          if (typeof value !== "string") continue;
          if (["cookie", "user-agent", "host", "accept-encoding", "content-length"].includes(lower)) continue;
          headers[lower] = value;
        }
      }
      try {
        const upstream = await fetch(target, { headers });
        const buf = Buffer.from(await upstream.arrayBuffer());
        sendJson(res, 200, {
          status: "ok",
          message: "Success",
          solution: {
            url: upstream.url || target,
            status: upstream.status,
            headers: Object.fromEntries(upstream.headers.entries()),
            responseBase64: buf.toString("base64"),
            cookies: [{ name: "cf_clearance", value: "page-clearance", domain: "127.0.0.1", path: "/" }],
            userAgent: SOLVER_UA,
          },
        });
      } catch (error) {
        sendJson(res, 200, { status: "error", message: String(error) });
      }
      return;
    }
    sendJson(res, 200, { status: "error", message: `Unknown command: ${cmd}` });
    return;
  }
  requestLog.push({ method, url: req.url ?? path, path, headers: req.headers });

  if (path === "/logo.png") {
    send(res, 200, Buffer.from([0x89, 0x50, 0x4e, 0x47]), { "content-type": "image/png" });
    return;
  }

  // ---- EPG fixtures ----
  if (path === "/epg/guide.xml") {
    send(res, 200, epgGuideXml(), { "content-type": "application/xml" });
    return;
  }
  if (path === "/epg/guide.xml.gz" || path === "/epg/dlhd.xml.gz") {
    const xml = path === "/epg/guide.xml.gz" ? epgGuideXml() : dlhdEpgXml();
    send(res, 200, gzipSync(Buffer.from(xml, "utf8")), { "content-type": "application/gzip" });
    return;
  }
  if (path === "/epg/dlhd.xml") {
    send(res, 200, dlhdEpgXml(), { "content-type": "application/xml" });
    return;
  }
  if (path === "/epg/base.xml") {
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    send(
      res,
      200,
      `<?xml version="1.0" encoding="UTF-8"?><tv>
        <channel id="news.jp"><display-name>Completely Different</display-name></channel>
        <programme start="${xmltvDate(now - hour)}" stop="${xmltvDate(now + hour)}" channel="news.jp"><title>Base Id Show</title></programme>
      </tv>`,
      { "content-type": "application/xml" },
    );
    return;
  }

  // ---- Trace endpoint (for the Egress Lab) ----
  if (path === "/trace") {
    const target = url.searchParams.get("_vantage_target") ?? "";
    const node = url.searchParams.get("_vantage_node") ?? "";
    let colo = "AMS";
    let loc = "NL";
    if (target === "jp") {
      colo = "NRT";
      loc = "JP";
    } else if (target === "kr") {
      const shardMatch = /:(\d+)$/.exec(node);
      const shard = shardMatch ? Number(shardMatch[1]) : -1;
      if (shard >= 2) {
        colo = "ICN";
        loc = "KR";
      } else {
        colo = "NRT";
        loc = "JP";
      }
    } else if (target === "apac-ne") {
      colo = "ICN";
      loc = "KR";
    }
    send(
      res,
      200,
      `fl=test\nh=www.cloudflare.com\nip=203.0.113.10\nts=${Math.floor(Date.now() / 1000)}\ncolo=${colo}\nloc=${loc}\n`,
      { "content-type": "text/plain" },
    );
    return;
  }

  // ---- DaddyLive plugin fake upstream ----
  if (path === "/24-7-channels.php") {
    send(
      res,
      200,
      `<!doctype html><html><body>
        <a class="card" href="/watch.php?id=101"><div class="card__title">Alpha Sports</div></a>
        <a class="card" href="/watch.php?id=102"><div class="card__title">Beta News</div></a>
        <a class="card" href="/watch.php?id=103"><div class="card__title">Cast Sports</div></a>
        <a class="card" href="/watch.php?id=104"><div class="card__title">Offline Channel</div></a>
        <a class="card" href="/watch.php?id=106"><div class="card__title">Retry News</div></a>
        <a class="card" href="/watch.php?id=108"><div class="card__title">Clappr Sports</div></a>
        <a class="card" href="/watch.php?id=107"><div class="card__title">Big Brother Live</div></a>
        <a class="card" href="/watch.php?id=109"><div class="card__title">Solver Sports</div></a>
        <a class="card" href="/watch.php?id=110"><div class="card__title">Challenge Sports</div></a>
        <a class="card" href="/watch.php?id=111"><div class="card__title">Relay Sports</div></a>
      </body></html>`,
      { "content-type": "text/html; charset=utf-8" },
    );
    return;
  }
  if (path === "/api/playlist-token") {
    const slug = url.searchParams.get("slug") ?? "";
    if (!slug) {
      send(res, 400, "slug required", { "content-type": "text/plain" });
      return;
    }
    const token = `dembed-tok-${bump("dembed-token")}`;
    dembedTokens.add(token);
    sendJson(res, 200, { token, ttl: 120 });
    return;
  }
  if (path === "/cdn/dembed/index.m3u8" || path === "/cdn/dembed/variant.m3u8") {
    const token = url.searchParams.get("t") ?? "";
    if (!dembedTokens.has(token)) {
      send(res, 403, "token required", { "content-type": "text/plain" });
      return;
    }
    if (path.endsWith("index.m3u8")) {
      send(
        res,
        200,
        `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nvariant.m3u8\n`,
        { "content-type": "application/vnd.apple.mpegurl" },
      );
    } else {
      send(
        res,
        200,
        `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:6\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n#EXTINF:6.0,\nseg1.ts\n#EXTINF:6.0,\nseg2.ts\n#EXTINF:6.0,\nseg3.ts\n`,
        { "content-type": "application/vnd.apple.mpegurl" },
      );
    }
    return;
  }
  {
    const seg = /^\/cdn\/dembed\/(seg[123])\.ts$/.exec(path);
    if (seg) {
      sendMedia(req, res, tsPackets(`DEMB${seg[1]!.slice(3)}`), "video/mp2t");
      return;
    }
  }
  {
    const player = /^\/(stream|cast|watch|plus|casting|player|hub)\/stream-(\d+)\.php$/.exec(path);
    if (player) {
      const server = player[1]!;
      const id = Number(player[2]);
      const origin = UPSTREAM_ORIGIN;
      if (id === 101 && server === "stream") {
        if (req.headers.referer !== `${origin}/watch.php?id=101`) {
          send(res, 403, "bad referer", { "content-type": "text/plain" });
          return;
        }
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/dembed-101.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 102 && server === "stream") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/tiestep-102.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 103 && server === "cast") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/cast-103.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 106 && server === "stream") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/retry-106.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 107 && server === "hub") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/hub-107.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 108 && server === "casting") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/ldclive-108.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 109 && server === "stream") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/solver-109.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 110 && server === "stream") {
        if (req.headers["x-solver-fetch"] !== "1") {
          send(
            res,
            403,
            `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser before accessing. Enable JavaScript and cookies to continue.</body></html>`,
            {
              "content-type": "text/html; charset=utf-8",
              "cf-mitigated": "challenge",
              server: "cloudflare",
            },
          );
          return;
        }
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/tiestep-110.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      if (id === 111 && server === "stream") {
        send(res, 200, `<html><body><iframe id="thatframe" src="${origin}/embed/relay-111.html"></iframe></body></html>`, {
          "content-type": "text/html",
        });
        return;
      }
      send(res, 200, "<html><body>no embed here</body></html>", { "content-type": "text/html" });
      return;
    }
  }
  if (path === "/embed/ldclive-108.html") {
    send(res, 200, `<html><body><iframe src="${UPSTREAM_ORIGIN}/embed/clappr-108.html"></iframe></body></html>`, {
      "content-type": "text/html",
    });
    return;
  }
  if (path === "/embed/clappr-108.html") {
    send(
      res,
      200,
      `<html><body><script>const CONFIG={"urls":["${UPSTREAM_ORIGIN}/cdn/clappr/index.m3u8?e=1893456000"],"channel":"C108","expires":1893456000};</script></body></html>`,
      { "content-type": "text/html" },
    );
    return;
  }
  if (path === "/cdn/clappr/index.m3u8") {
    const segments = Array.from({ length: 6 }, (_, i) => `#EXTINF:3.0,\n108-seg-${i + 1}.js`).join("\n");
    send(res, 200, `#EXTM3U\n#EXT-X-TARGETDURATION:3\n${segments}\n`, {
      "content-type": "application/vnd.apple.mpegurl",
    });
    return;
  }
  {
    const seg = /^\/cdn\/clappr\/108-seg-(\d+)\.js$/.exec(path);
    if (seg) {
      sendMedia(req, res, tsPackets(`CLAP${seg[1]!}`), "application/octet-stream");
      return;
    }
  }
  if (path === "/embed/dembed-101.html") {
    send(
      res,
      200,
      `<html><body><script>const SRC = "${UPSTREAM_ORIGIN}/cdn/dembed/index.m3u8";\nconst EDGE = "${UPSTREAM_ORIGIN}";\nconst CHANNEL = "slug101";</script></body></html>`,
      { "content-type": "text/html" },
    );
    return;
  }
  if (path === "/embed/tiestep-102.html") {
    send(res, 200, dlhdEconfigHtml(`${UPSTREAM_ORIGIN}/cdn/tiestep/stream.m3u8`), { "content-type": "text/html" });
    return;
  }
  if (path === "/embed/cast-103.html") {
    send(res, 200, dlhdEconfigHtml(`${UPSTREAM_ORIGIN}/cdn/cast103/master.m3u8`), { "content-type": "text/html" });
    return;
  }
  if (path === "/embed/retry-106.html") {
    bump("retry-embed");
    send(res, 200, dlhdEconfigHtml(`${UPSTREAM_ORIGIN}/cdn/retry/stream.m3u8`), { "content-type": "text/html" });
    return;
  }
  if (path === "/embed/hub-107.html") {
    const encrypted = encryptHubConfig({
      apiUrl: `${UPSTREAM_ORIGIN}/api/hub`,
      baseUrl: `${UPSTREAM_ORIGIN}/cdn/webm`,
      streamId: "webm-stream",
      initialToken: "tok",
      initialCode: "code",
      initialVideoUrl: `${UPSTREAM_ORIGIN}/cdn/webm/stream.webm`,
    });
    send(
      res,
      200,
      `<html><body><script>const ENCRYPTED_CONFIG = { cipher: '${encrypted.cipher}', key: '${encrypted.key}', iv: '${encrypted.iv}' };</script></body></html>`,
      { "content-type": "text/html" },
    );
    return;
  }
  if (path === "/cdn/tiestep/stream.m3u8") {
    if (bump("tiestep-playlist") === 1) {
      send(res, 200, `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-plain.ts\n`, {
        "content-type": "application/vnd.apple.mpegurl",
      });
    } else {
      send(
        res,
        200,
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-plain.ts\n#EXTINF:6.0,\nseg-webp.ts\n#EXTINF:6.0,\nseg-png.ts\n`,
        { "content-type": "application/vnd.apple.mpegurl" },
      );
    }
    return;
  }
  if (path === "/cdn/tiestep/seg-plain.ts") {
    sendMedia(req, res, tsPackets("PLAIN"), "video/mp2t");
    return;
  }
  if (path === "/cdn/tiestep/seg-webp.ts") {
    sendMedia(req, res, webpWithExifTs(tsPackets("WEBP1")), "image/webp");
    return;
  }
  if (path === "/cdn/tiestep/seg-png.ts") {
    sendMedia(req, res, pngWithIendTs(tsPackets("PNGIX")), "image/png");
    return;
  }
  if (path === "/cdn/cast103/master.m3u8") {
    send(res, 200, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nvariant.m3u8\n`, {
      "content-type": "application/vnd.apple.mpegurl",
    });
    return;
  }
  if (path === "/cdn/cast103/variant.m3u8") {
    send(res, 200, `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-a.ts\n#EXTINF:6.0,\nseg-b.ts\n`, {
      "content-type": "application/vnd.apple.mpegurl",
    });
    return;
  }
  if (path === "/cdn/cast103/seg-a.ts") {
    sendMedia(req, res, tsPackets("CASTA"), "video/mp2t");
    return;
  }
  if (path === "/cdn/cast103/seg-b.ts") {
    sendMedia(req, res, tsPackets("CASTB"), "video/mp2t");
    return;
  }
  if (path === "/cdn/retry/stream.m3u8") {
    // Reject until the embed page has been loaded a second time (the session
    // refresh path). The initial rejection is tried on every auto-route relay
    // candidate before the plugin refreshes the session.
    if ((counters.get("retry-embed") ?? 0) < 2) {
      send(res, 403, "forbidden", { "content-type": "text/plain" });
      return;
    }
    const segments = Array.from({ length: 6 }, (_, i) => `#EXTINF:6.0,\nseg.ts?i=${i + 1}`).join("\n");
    send(res, 200, `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${segments}\n`, {
      "content-type": "application/vnd.apple.mpegurl",
    });
    return;
  }
  if (path === "/cdn/retry/seg.ts") {
    sendMedia(req, res, tsPackets("RETRY"), "video/mp2t");
    return;
  }
  if (path === "/cdn/webm/stream.webm") {
    send(res, 200, Buffer.from("WEBM-DATA-" + "x".repeat(512)), { "content-type": "video/webm" });
    return;
  }

  // ---- Solver-backed DaddyLive fixtures ----
  if (path === "/embed/solver-109.html") {
    send(
      res,
      200,
      `<html><body><script>const SRC = "${UPSTREAM_ORIGIN}/gated/cdn/dembed/index.m3u8";\nconst EDGE = "${UPSTREAM_ORIGIN}/gated";\nconst CHANNEL = "slug109";</script></body></html>`,
      { "content-type": "text/html" },
    );
    return;
  }
  if (path === "/gated/api/playlist-token") {
    send(
      res,
      403,
      `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Verify you are human. cf-turnstile</body></html>`,
      { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", server: "cloudflare" },
    );
    return;
  }
  if (path === "/gated/cdn/dembed/index.m3u8" || path === "/gated/cdn/dembed/variant.m3u8") {
    const token = url.searchParams.get("t") ?? "";
    if (req.headers["x-solver-fetch"] !== "1" || !solverTokens.has(token)) {
      send(res, 403, "solver token required", { "content-type": "text/plain" });
      return;
    }
    if (path.endsWith("index.m3u8")) {
      send(res, 200, `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nvariant.m3u8\n`, {
        "content-type": "application/vnd.apple.mpegurl",
      });
    } else {
      const seqStart = 7;
      const segments = [1, 2, 3]
        .map(
          (i) =>
            `#EXTINF:6.0,\n${encryptPremiumUri(`${UPSTREAM_ORIGIN}/gated/cdn/dembed/seg${i}.ts`, seqStart + i - 1)}`,
        )
        .join("\n");
      send(
        res,
        200,
        `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:${seqStart}\n${segments}\n`,
        { "content-type": "application/vnd.apple.mpegurl" },
      );
    }
    return;
  }
  {
    const seg = /^\/gated\/cdn\/dembed\/(seg[123])\.ts$/.exec(path);
    if (seg) {
      if (req.headers["x-solver-fetch"] !== "1") {
        send(res, 403, "solver fetch required", { "content-type": "text/plain" });
        return;
      }
      sendMedia(req, res, tsPackets(`SOLV${seg[1]!.slice(3)}`), "video/mp2t");
      return;
    }
  }
  if (path === "/embed/tiestep-110.html") {
    send(res, 200, dlhdEconfigHtml(`${UPSTREAM_ORIGIN}/cdn/challenge/stream.m3u8`), { "content-type": "text/html" });
    return;
  }
  if (path === "/cdn/challenge/stream.m3u8") {
    const segments = Array.from({ length: 6 }, (_, i) => `#EXTINF:6.0,\nseg.ts?i=${i + 1}`).join("\n");
    send(res, 200, `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${segments}\n`, {
      "content-type": "application/vnd.apple.mpegurl",
    });
    return;
  }
  if (path === "/cdn/challenge/seg.ts") {
    sendMedia(req, res, tsPackets("CHAL"), "video/mp2t");
    return;
  }
  if (path === "/embed/relay-111.html") {
    if (req.headers["x-solver-fetch"] !== "1") {
      send(res, 403, "embed blocked for worker egress", { "content-type": "text/plain" });
      return;
    }
    send(res, 200, dlhdEconfigHtml(`${UPSTREAM_ORIGIN}/cdn/relay111/stream.m3u8`), { "content-type": "text/html" });
    return;
  }
  if (path === "/cdn/relay111/stream.m3u8") {
    if (req.headers["x-solver-fetch"] !== "1") {
      send(res, 403, "stream blocked for worker egress", { "content-type": "text/plain" });
      return;
    }
    const segments = Array.from({ length: 6 }, (_, i) => `#EXTINF:6.0,\nseg.ts?i=${i + 1}`).join("\n");
    send(res, 200, `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${segments}\n`, {
      "content-type": "application/vnd.apple.mpegurl",
    });
    return;
  }
  if (path === "/cdn/relay111/seg.ts") {
    if (req.headers["x-solver-fetch"] !== "1") {
      send(res, 403, "segment blocked for worker egress", { "content-type": "text/plain" });
      return;
    }
    sendMedia(req, res, tsPackets("RELAY"), "video/mp2t");
    return;
  }

  // ---- Playlists ----
  if (path === "/playlist.m3u" || path === "/playlist-ua.m3u") {
    send(res, 200, PLAYLIST, { "content-type": "audio/x-mpegurl" });
    return;
  }
  if (path === "/playlist-epg.m3u") {
    send(res, 200, `#EXTM3U url-tvg="/epg/guide.xml"\n${PLAYLIST.split("\n").slice(1).join("\n")}`, {
      "content-type": "audio/x-mpegurl",
    });
    return;
  }
  if (path === "/playlist-base-id.m3u") {
    send(
      res,
      200,
      `#EXTM3U\n#EXTINF:-1 tvg-id="news.jp@SD" group-title="News",News One\n${UPSTREAM_ORIGIN}/live/master.m3u8\n`,
      { "content-type": "audio/x-mpegurl" },
    );
    return;
  }
  if (path === "/flaky/playlist.m3u") {
    if (bump("flaky-playlist") === 1) {
      send(res, 503, "try again later", { "content-type": "text/plain" });
    } else {
      send(
        res,
        200,
        `#EXTM3U\n#EXTINF:-1 group-title="Flaky",Flaky One\n${UPSTREAM_ORIGIN}/live/master.m3u8\n`,
        { "content-type": "audio/x-mpegurl" },
      );
    }
    return;
  }
  if (path === "/flaky-html/playlist.m3u") {
    if (bump("flaky-html") === 1) {
      send(res, 200, "<!doctype html><html><body>Blocked</body></html>", { "content-type": "text/html" });
    } else {
      send(res, 200, `#EXTM3U\n#EXTINF:-1,Flaky HTML OK\n${UPSTREAM_ORIGIN}/live/stream.ts\n`, {
        "content-type": "audio/x-mpegurl",
      });
    }
    return;
  }
  if (path === "/switch/playlist.m3u") {
    if (bump("switch-playlist") === 1) {
      send(
        res,
        200,
        `#EXTM3U\n#EXTINF:-1 group-title="Switch",Switch One\n${UPSTREAM_ORIGIN}/live/stream.ts\n`,
        { "content-type": "audio/x-mpegurl" },
      );
    } else {
      send(res, 503, "upstream is down", { "content-type": "text/plain" });
    }
    return;
  }
  // Segments that answer 503 twice before succeeding exercise the core relay's
  // transient retry behavior on signed resource requests.
  if (path === "/resilient/master.m3u8") {
    send(
      res,
      200,
      `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n${UPSTREAM_ORIGIN}/resilient/seg.ts\n`,
      { "content-type": "application/vnd.apple.mpegurl" },
    );
    return;
  }
  if (path === "/resilient/seg.ts") {
    if (bump("resilient-seg") <= 2) {
      send(res, 503, "temporary upstream error", { "content-type": "text/plain" });
    } else {
      sendMedia(req, res, tsBytes("RTSEG"), "video/mp2t");
    }
    return;
  }
  if (path === "/always-fail.m3u") {
    send(res, 503, "always down", { "content-type": "text/plain" });
    return;
  }
  // Binary responses that lie about being playable media on the first attempt.
  if (path === "/bad-binary/stream.ts") {
    if (bump("bad-binary") === 1) {
      send(res, 200, "<!doctype html><html><body>Blocked</body></html>", { "content-type": "text/html" });
    } else {
      sendMedia(req, res, tsBytes("GOODBIN"), "video/mp2t");
    }
    return;
  }
  if (path === "/empty-binary/stream.ts") {
    if (bump("empty-binary") === 1) {
      res.writeHead(200, { "content-type": "video/mp2t", "content-length": "0" });
      res.end();
    } else {
      sendMedia(req, res, tsBytes("EMPTYBIN"), "video/mp2t");
    }
    return;
  }
  if (path === "/forbidden-then-ok/stream.ts") {
    if (bump("forbidden-then-ok") <= 2) {
      send(res, 403, "blocked", { "content-type": "text/plain" });
    } else {
      sendMedia(req, res, tsBytes("AUTOOK"), "video/mp2t");
    }
    return;
  }
  if (path === "/empty.m3u") {
    send(res, 200, "#EXTM3U\n", { "content-type": "audio/x-mpegurl" });
    return;
  }
  if (path === "/html-playlist.m3u") {
    send(res, 200, "<!doctype html><html><body>This is a web page</body></html>", { "content-type": "text/html" });
    return;
  }

  // ---- HLS ----
  if (path === "/live/master.m3u8") {
    send(res, 200, MASTER_PLAYLIST, { "content-type": "application/vnd.apple.mpegurl" });
    return;
  }
  if (path === "/live/audio/en.m3u8") {
    send(res, 200, AUDIO_PLAYLIST, { "content-type": "application/vnd.apple.mpegurl" });
    return;
  }
  if (path === "/live/chunks/720p.m3u8") {
    send(res, 200, MEDIA_720, { "content-type": "application/vnd.apple.mpegurl" });
    return;
  }
  if (path === "/live/chunks/480p.m3u8") {
    send(res, 200, MEDIA_480, { "content-type": "application/vnd.apple.mpegurl" });
    return;
  }
  if (path === "/live/raw") {
    send(res, 200, "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg-raw.ts\n#EXT-X-ENDLIST\n", {
      "content-type": "text/plain",
    });
    return;
  }
  if (path === "/live/chunks/seg000.ts") return sendMedia(req, res, tsBytes("SEG000"), "video/mp2t");
  if (path === "/live/chunks/seg001.ts") return sendMedia(req, res, tsBytes("SEG001"), "video/mp2t");
  if (path === "/live/chunks/seg480.ts") return sendMedia(req, res, tsBytes("SEG480"), "video/mp2t");
  if (path === "/live/seg-raw.ts") return sendMedia(req, res, tsBytes("SEGRAW"), "video/mp2t");
  if (path === "/live/chunks/init.mp4") return sendMedia(req, res, Buffer.from("INITMAP-0123456789"), "video/mp4");
  if (path === "/keys/k.bin") return sendMedia(req, res, Buffer.from("0123456789abcdef"), "application/octet-stream");
  if (path === "/live/stream.ts") return sendMedia(req, res, tsBytes("LIVETS"), "video/mp2t");
  if (path === "/live/noext") return sendMedia(req, res, tsBytes("NOEXT"), "application/octet-stream");
  if (path === "/audio/track.mp3") return sendMedia(req, res, Buffer.alloc(512, 0x41), "audio/mpeg");
  if (path === "/live/redirect") {
    res.writeHead(302, { Location: "/live/master.m3u8" });
    res.end();
    return;
  }

  // A manifest URL whose first response is a 200 HTML error page and second is valid HLS.
  if (path === "/flaky-master.m3u8") {
    if (bump("flaky-master") === 1) {
      send(res, 200, "<html><body>Geo blocked</body></html>", { "content-type": "text/html" });
    } else {
      send(
        res,
        200,
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n${UPSTREAM_ORIGIN}/live/chunks/seg480.ts\n#EXT-X-ENDLIST\n`,
        { "content-type": "application/vnd.apple.mpegurl" },
      );
    }
    return;
  }

  send(res, 404, "not found", { "content-type": "text/plain" });
}

export default async function setup() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", UPSTREAM_ORIGIN);
    route(req, res, url).catch((error) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(error));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(UPSTREAM_PORT, "127.0.0.1", () => resolve());
  });

  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

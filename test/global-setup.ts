// Local fake IPTV origin used by the integration tests. It runs in Node on a
// loopback port so Durable Objects can make real HTTP requests to it from the
// workerd test runtime (including regional relay behavior and range requests).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { UPSTREAM_ORIGIN, UPSTREAM_PORT } from "./constants";

let requestLog: Array<{ method: string; url: string; path: string; headers: Record<string, string | string[] | undefined> }> = [];
const counters = new Map<string, number>();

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
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === "/__requests") {
    const filter = url.searchParams.get("path");
    const items = filter ? requestLog.filter((entry) => entry.path === filter) : requestLog;
    sendJson(res, 200, items);
    return;
  }
  if (path === "/logo.png") {
    send(res, 200, Buffer.from([0x89, 0x50, 0x4e, 0x47]), { "content-type": "image/png" });
    return;
  }

  requestLog.push({ method, url: req.url ?? path, path, headers: req.headers });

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

  // ---- Playlists ----
  if (path === "/playlist.m3u" || path === "/playlist-ua.m3u") {
    send(res, 200, PLAYLIST, { "content-type": "audio/x-mpegurl" });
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
  if (path === "/always-fail.m3u") {
    send(res, 503, "always down", { "content-type": "text/plain" });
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

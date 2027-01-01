import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureSchema } from "../src/db";
import type { Env } from "../src/env";
import { toBase64Url } from "../src/http";
import { resetDaddyliveSessionCache } from "../src/plugins/daddylive/session";
import { resetSolverCache } from "../src/plugins/daddylive/solver";
import { resetDaddyliveTokenCache } from "../src/plugins/daddylive/tokens";
import { resetEpgCache } from "../src/epg";
import { TEST_PASSWORD, TEST_SOLVER_TOKEN, UPSTREAM_ORIGIN } from "./constants";

const testEnv = env as unknown as Env;
const ORIGIN = "https://vantage.test";
const DEFAULT_UA = "VLC/3.0.20 LibVLC/3.0.20";

let cookie = "";

function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, init);
}

async function loginAsAdmin(password = TEST_PASSWORD): Promise<string> {
  const res = await workerFetch("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

interface ApiResult<T = any> {
  res: Response;
  data: T;
  text: string;
}

async function apiJson<T = any>(path: string, init: RequestInit = {}, useCookie = true): Promise<ApiResult<T>> {
  const headers = new Headers(init.headers);
  if (useCookie && cookie) headers.set("cookie", cookie);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await workerFetch(path, { ...init, headers });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { res, data, text };
}

async function upstreamLog(path: string): Promise<Array<{ method: string; url: string; path: string; headers: Record<string, string> }>> {
  const res = await fetch(`${UPSTREAM_ORIGIN}/__requests?path=${encodeURIComponent(path)}`);
  return (await res.json()) as Array<{ method: string; url: string; path: string; headers: Record<string, string> }>;
}

async function resetUpstream(): Promise<void> {
  await fetch(`${UPSTREAM_ORIGIN}/__reset`, { method: "POST" });
}

async function solverLog(): Promise<
  Array<{ cmd: string; body: Record<string, any>; headers: Record<string, string> }>
> {
  const res = await fetch(`${UPSTREAM_ORIGIN}/__solver_calls`);
  return (await res.json()) as Array<{ cmd: string; body: Record<string, any>; headers: Record<string, string> }>;
}

async function createUrlPlaylist(
  url: string,
  region: string,
  extra: Record<string, unknown> = {},
): Promise<ApiResult> {
  return await apiJson("/api/playlists", {
    method: "POST",
    body: JSON.stringify({ url, region, ...extra }),
  });
}

async function createTextPlaylist(
  content: string,
  region: string,
  extra: Record<string, unknown> = {},
): Promise<ApiResult> {
  return await apiJson("/api/playlists", {
    method: "POST",
    body: JSON.stringify({ content, region, ...extra }),
  });
}

async function getChannels(playlistId: string, query = ""): Promise<ApiResult> {
  return await apiJson(`/api/playlists/${playlistId}/channels?limit=200&offset=0${query}`);
}

function decodeTarget(proxyUrl: string): string {
  const encoded = new URL(proxyUrl).searchParams.get("u")!;
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function extractProxyUrls(text: string): string[] {
  return Array.from(text.matchAll(/https:\/\/vantage\.test\/f\/[^\s"]+/g), (match) => match[0]);
}

async function fetchFeed(pathAndQuery: string, init: RequestInit = {}): Promise<Response> {
  // Accept either a worker-relative path or an absolute https://vantage.test URL
  // extracted from a rewritten manifest.
  const target = pathAndQuery.startsWith(`${ORIGIN}/`) ? pathAndQuery : `${ORIGIN}${pathAndQuery}`;
  return await SELF.fetch(target, init);
}

beforeEach(async () => {
  await ensureSchema(testEnv.DB);
  await testEnv.DB.batch([
    testEnv.DB.prepare("DELETE FROM channels"),
    testEnv.DB.prepare("DELETE FROM playlists"),
    testEnv.DB.prepare("DELETE FROM settings WHERE key LIKE 'plugin:%'"),
  ]);
  resetDaddyliveSessionCache();
  resetDaddyliveTokenCache();
  resetEpgCache();
  await resetUpstream();
  cookie = await loginAsAdmin();
});

describe("authentication gate", () => {
  it("hides dashboard, assets and API behind the admin session", async () => {
    const root = await workerFetch("/", { redirect: "manual" });
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/login");

    const asset = await workerFetch("/app.js", { redirect: "manual" });
    expect(asset.status).toBe(302);
    expect(asset.headers.get("location")).toBe("/login");

    const loginPage = await workerFetch("/login");
    expect(loginPage.status).toBe(200);
    const loginHtml = await loginPage.text();
    expect(loginHtml).toContain("<h1>Sign in</h1>");
    expect(loginHtml).toContain('id="login-form"');
    // The public sign-in page must not reveal what the application is for.
    expect(loginHtml).not.toMatch(/iptv|relay|stream|playlist|m3u|proxy/i);

    const configUnauthorized = await apiJson("/api/config", {}, false);
    expect(configUnauthorized.res.status).toBe(401);
    expect(configUnauthorized.data.error).toMatch(/Authentication required/i);

    const playlistsUnauthorized = await apiJson("/api/playlists", {}, false);
    expect(playlistsUnauthorized.res.status).toBe(401);

    const badLogin = await apiJson(
      "/api/auth/login",
      { method: "POST", body: JSON.stringify({ password: "wrong-password" }) },
      false,
    );
    expect(badLogin.res.status).toBe(401);
    expect(badLogin.data.error).toBe("Incorrect password.");
    expect(badLogin.res.headers.get("set-cookie")).toBeNull();

    // With the session cookie, assets/API work and /login redirects home.
    const index = await apiJson("/", {}, true);
    expect(index.res.status).toBe(200);
    expect(index.text).toContain("<title>Vantage</title>");
    expect(index.text).not.toContain("IPTV RELAY");

    const appJs = await apiJson("/app.js", {}, true);
    expect(appJs.res.status).toBe(200);
    expect(appJs.text).toContain("startPlayback");

    const config = await apiJson("/api/config");
    expect(config.res.status).toBe(200);
    const regionIds = config.data.regions.map((region: any) => region.id);
    expect(regionIds).toEqual(expect.arrayContaining(["jp", "kr", "apac-ne", "weur", "auto"]));
    expect(config.data.presets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "jp", region: "jp", url: "https://iptv-org.github.io/iptv/countries/jp.m3u" }),
        expect.objectContaining({ id: "kr", region: "kr", url: "https://iptv-org.github.io/iptv/countries/kr.m3u" }),
      ]),
    );

    const loginWhileAuthed = await workerFetch("/login", { headers: { cookie }, redirect: "manual" });
    expect(loginWhileAuthed.status).toBe(302);
    expect(loginWhileAuthed.headers.get("location")).toBe("/");

    const session = await apiJson("/api/auth/session");
    expect(session.data).toEqual({ configured: true, authenticated: true });

    const tampered = cookie.slice(0, -2) + (cookie.endsWith("AA") ? "BB" : "AA");
    const tamperedConfig = await apiJson("/api/config", { headers: { cookie: tampered } }, false);
    expect(tamperedConfig.res.status).toBe(401);
  });

  it("clears the session cookie on logout", async () => {
    const res = await workerFetch("/api/auth/logout", { method: "POST", headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

describe("playlist ingestion + targeted regions", () => {
  it("ingests the Japanese test playlist through the JP pool and exposes parsed channels", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Japan Test" });
    expect(created.res.status).toBe(201);
    expect(created.data.imported).toBe(6);
    expect(created.data.skipped).toBe(0);
    expect(created.data.egress.region).toBe("jp");
    expect(created.data.egress.colo).toBe("NRT");
    expect(created.data.playlist.feedKey).toMatch(/^fk_[A-Za-z0-9_-]{40,}$/);
    expect(created.data.playlist.lastEgressRegion).toBe("jp");
    expect(created.data.playlist.channelCount).toBe(6);
    expect(created.data.attempts).toEqual([expect.objectContaining({ region: "jp", ok: true })]);

    const feedKey = created.data.playlist.feedKey as string;
    const id = created.data.playlist.id as string;

    const playlistReq = await upstreamLog("/playlist.m3u");
    expect(playlistReq).toHaveLength(1);
    expect(playlistReq[0]!.headers["user-agent"]).toBe(DEFAULT_UA);

    const list = await apiJson("/api/playlists");
    expect(list.data.playlists).toHaveLength(1);
    expect(list.data.playlists[0].feedKey).toBe(feedKey);

    const detail = await apiJson(`/api/playlists/${id}`);
    expect(detail.res.status).toBe(200);
    expect(detail.data.groups).toEqual([
      { name: "News", count: 4 },
      { name: "Radio", count: 1 },
      { name: "Sports", count: 1 },
    ]);

    const all = await getChannels(id);
    expect(all.res.status).toBe(200);
    expect(all.data.total).toBe(6);
    expect(all.data.items.map((c: any) => c.name)).toEqual([
      "News One",
      "Sports Center",
      "News Two",
      "Radio Live",
      "No Ext Live",
      "Raw HLS",
    ]);
    expect(all.data.items[0]).toMatchObject({
      groupTitle: "News",
      tvgId: "news",
      tvgName: "News One",
      effectiveRegion: "jp",
      regionOverride: null,
    });

    const search = await getChannels(id, "&search=news");
    expect(search.data.total).toBe(2);
    expect(search.data.items.map((c: any) => c.name)).toEqual(["News One", "News Two"]);

    const grouped = await getChannels(id, `&group=${encodeURIComponent("Sports")}`);
    expect(grouped.data.total).toBe(1);
    expect(grouped.data.items[0].name).toBe("Sports Center");

    const paged = await apiJson(`/api/playlists/${id}/channels?limit=2&offset=2`);
    expect(paged.data.items.map((c: any) => c.name)).toEqual(["News Two", "Radio Live"]);
    expect(paged.data.total).toBe(6);
    expect(paged.data.limit).toBe(2);
    expect(paged.data.offset).toBe(2);
  });

  it("probes all relay types and builds a verified South Korean relay from the apac-ne pool", async () => {
    const jp = await apiJson("/api/regions/probe?region=jp");
    expect(jp.res.status).toBe(200);
    expect(jp.data).toMatchObject({ ok: true, region: "jp", colo: "NRT", country: "JP", hint: "apac-ne" });
    expect(jp.data.node).toMatch(/^vantage-egress:pool:apac-ne:\d+$/);
    expect(jp.data.poolSize).toBeGreaterThanOrEqual(1);

    // The fake trace places the first two apac-ne shards in Japan (NRT); KR
    // must skip those and keep creating shards until shard 2 lands in ICN.
    const kr = await apiJson("/api/regions/probe?region=kr");
    expect(kr.res.status).toBe(200);
    expect(kr.data).toMatchObject({ ok: true, region: "kr", colo: "ICN", country: "KR", hint: "apac-ne" });
    expect(kr.data.node).toMatch(/:2$/);
    expect(kr.data.poolSize).toBeGreaterThanOrEqual(3);

    const auto = await apiJson("/api/regions/probe?region=auto");
    expect(auto.data).toMatchObject({ region: "auto", colo: "AMS", country: "NL", node: "edge", hint: null });

    const weur = await apiJson("/api/regions/probe?region=weur");
    expect(weur.data).toMatchObject({ region: "weur", colo: "AMS", country: "NL", node: "vantage-egress:v1:weur" });

    const apacNe = await apiJson("/api/regions/probe?region=apac-ne");
    expect(apacNe.data).toMatchObject({ region: "apac-ne", colo: "ICN", country: "KR" });

    const invalid = await apiJson("/api/regions/probe?region=mars");
    expect(invalid.res.status).toBe(400);

    // Creating a playlist in KR reuses the verified ICN node.
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "kr", { name: "Korea Test" });
    expect(created.res.status).toBe(201);
    expect(created.data.egress).toMatchObject({ region: "kr", colo: "ICN" });
    const feedKey = created.data.playlist.feedKey as string;
    const channels = await getChannels(created.data.playlist.id);
    const news = channels.data.items[0];
    const stream = await fetchFeed(`/f/${feedKey}/s/${news.id}?region=kr`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("x-proxy-region")).toBe("kr");
    expect(stream.headers.get("x-egress-cola")).toBe("ICN");
    const body = await stream.text();
    expect(body).toContain(`/f/${feedKey}/r/${news.id}?`);
    expect(body).toContain("r=kr");
    expect(body).not.toContain("r=jp");
  });
});

describe("player feed + relay security", () => {
  it("publishes a protected M3U feed that works without the admin cookie and fails closed on bad keys", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Feed Test" });
    const { feedKey, id } = created.data.playlist;
    expect(typeof feedKey).toBe("string");

    // No admin cookie: feed URL is authenticated by its unguessable key.
    const feed = await fetchFeed(`/f/${feedKey}/playlist.m3u`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("access-control-allow-origin")).toBe("*");
    expect(feed.headers.get("cache-control")).toBe("no-store");
    expect(feed.headers.get("content-type")).toContain("mpegurl");
    const body = await feed.text();
    expect(body.split("\n")[0]).toBe(`#EXTM3U url-tvg="${ORIGIN}/f/${feedKey}/epg.xml"`);
    expect(body).toContain("News One");
    expect(body).toContain(`https://vantage.test/f/${feedKey}/s/`);
    expect(body).toContain("?region=jp");
    const streamLines = body.split("\n").filter((line) => line.startsWith("http"));
    expect(streamLines).toHaveLength(6);
    for (const line of streamLines) {
      expect(line.startsWith(`${ORIGIN}/f/${feedKey}/s/`)).toBe(true);
      expect(line).not.toContain(UPSTREAM_ORIGIN);
    }
    expect(body).not.toContain("/api/");

    const channels = await getChannels(id);
    for (const channel of channels.data.items) {
      expect(body).toContain(`/f/${feedKey}/s/${channel.id}?region=jp`);
    }

    // Region override forces every stream through the chosen region.
    const forced = await fetchFeed(`/f/${feedKey}/playlist.m3u?region=kr`);
    expect(forced.status).toBe(200);
    const forcedBody = await forced.text();
    for (const channel of channels.data.items) {
      expect(forcedBody).toContain(`/f/${feedKey}/s/${channel.id}?region=kr`);
    }

    // Extensionless feed path and HEAD both work.
    const noExt = await fetchFeed(`/f/${feedKey}/playlist`);
    expect(noExt.status).toBe(200);
    const head = await fetchFeed(`/f/${feedKey}/playlist.m3u`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("x-channel-count")).toBe("6");
    expect(await head.text()).toBe("");

    const badRegion = await fetchFeed(`/f/${feedKey}/playlist.m3u?region=mars`);
    expect(badRegion.status).toBe(400);

    const wrongKey = await fetchFeed(`/f/fk_${"A".repeat(43)}/playlist.m3u`);
    expect(wrongKey.status).toBe(404);
    expect(await wrongKey.text()).toBe("Not found");
    expect(wrongKey.headers.get("access-control-allow-origin")).toBe("*");
    const missing = await fetchFeed("/f/nope/playlist.m3u");
    expect(missing.status).toBe(404);

    // A feed key never unlocks the admin API.
    const apiWithFeed = await apiJson("/api/playlists", { headers: { authorization: `Bearer ${feedKey}` } }, false);
    expect(apiWithFeed.res.status).toBe(401);
  });

  it("rewrites HLS master/media playlists, proxies signed keys and segments, and enforces signatures", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Relay Test" });
    const { feedKey, id } = created.data.playlist;
    const channels = (await getChannels(id)).data.items as any[];
    const byName = (name: string) => channels.find((channel) => channel.name === name);
    const news = byName("News One");

    // ---- Master playlist ----
    const masterRes = await fetchFeed(`/f/${feedKey}/s/${news.id}?region=jp`);
    expect(masterRes.status).toBe(200);
    expect(masterRes.headers.get("content-type")).toContain("mpegurl");
    expect(masterRes.headers.get("cache-control")).toBe("no-store");
    expect(masterRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(masterRes.headers.get("x-proxy-region")).toBe("jp");
    expect(masterRes.headers.get("x-stream-kind")).toBe("hls");
    const master = await masterRes.text();
    expect(master).toContain("#EXT-X-MEDIA:TYPE=AUDIO");
    expect(master).not.toContain("chunks/720p.m3u8");
    expect(master).not.toContain(UPSTREAM_ORIGIN);
    const masterUrls = extractProxyUrls(master);
    expect(masterUrls).toHaveLength(3);
    expect(masterUrls.map(decodeTarget)).toEqual([
      `${UPSTREAM_ORIGIN}/live/audio/en.m3u8`,
      `${UPSTREAM_ORIGIN}/live/chunks/720p.m3u8`,
      `${UPSTREAM_ORIGIN}/live/chunks/480p.m3u8?x=1&y=2`,
    ]);
    for (const url of masterUrls) {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe(`/f/${feedKey}/r/${news.id}`);
      expect(parsed.searchParams.get("r")).toBe("jp");
      expect(parsed.searchParams.get("sig")).toBeTruthy();
    }

    // ---- Media playlist via signed variant URL ----
    const variantRes = await fetchFeed(masterUrls[1]!);
    expect(variantRes.status).toBe(200);
    expect(variantRes.headers.get("x-proxy-region")).toBe("jp");
    const variant = await variantRes.text();
    expect(variant).toContain("#EXT-X-KEY:METHOD=NONE");
    expect(variant).not.toContain('URI="init.mp4"');
    const variantUrls = extractProxyUrls(variant);
    expect(variantUrls).toHaveLength(4);
    expect(variantUrls.map(decodeTarget)).toEqual([
      `${UPSTREAM_ORIGIN}/live/chunks/init.mp4`,
      `${UPSTREAM_ORIGIN}/keys/k.bin`,
      `${UPSTREAM_ORIGIN}/live/chunks/seg000.ts`,
      `${UPSTREAM_ORIGIN}/live/chunks/seg001.ts?token=xyz`,
    ]);
    const [initUrl, keyUrl, seg0Url, seg1Url] = variantUrls as [string, string, string, string];

    // ---- Key, init map, full segment, range segment ----
    const keyRes = await fetchFeed(keyUrl);
    expect(keyRes.status).toBe(200);
    expect(await keyRes.text()).toBe("0123456789abcdef");
    expect(keyRes.headers.get("access-control-allow-origin")).toBe("*");

    const initRes = await fetchFeed(initUrl);
    expect(initRes.status).toBe(200);
    expect(await initRes.text()).toBe("INITMAP-0123456789");

    const segRes = await fetchFeed(seg0Url);
    expect(segRes.status).toBe(200);
    expect(segRes.headers.get("content-type")).toBe("video/mp2t");
    expect(segRes.headers.get("x-stream-kind")).toBe("mpegts");
    const segBytes = new Uint8Array(await segRes.arrayBuffer());
    expect(segBytes.byteLength).toBe(188 * 4);
    expect(new TextDecoder().decode(segBytes.slice(4, 10))).toBe("SEG000");

    const rangeRes = await fetchFeed(seg1Url, { headers: { Range: "bytes=0-187" } });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 0-187/752");
    expect(rangeRes.headers.get("content-length")).toBe("188");
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(188);
    const segLog = await upstreamLog("/live/chunks/seg001.ts");
    expect(segLog[0]!.headers["range"]).toBe("bytes=0-187");
    expect(segLog[0]!.headers["user-agent"]).toBe(DEFAULT_UA);
    expect(segLog[0]!.headers["referer"]).toBeUndefined();

    // ---- Signature / feed key / target enforcement ----
    const tamperedSig = seg0Url.replace(
      /sig=([^&]+)/,
      (_m, sig: string) => `sig=${sig.slice(0, 8)}${sig[8] === "A" ? "B" : "A"}${sig.slice(9)}`,
    );
    expect((await fetchFeed(tamperedSig)).status).toBe(403);
    const parsedSeg = new URL(seg0Url);
    const realTarget = parsedSeg.searchParams.get("u")!;
    const otherTarget = toBase64Url(new TextEncoder().encode(`${UPSTREAM_ORIGIN}/live/chunks/seg480.ts`));
    parsedSeg.searchParams.set("u", otherTarget);
    const swappedTarget = `${parsedSeg.pathname}?${parsedSeg.searchParams.toString()}`;
    expect((await fetchFeed(swappedTarget)).status).toBe(403);
    expect(otherTarget).not.toBe(realTarget);
    const noSig = `${parsedSeg.pathname}?r=jp&u=${realTarget}`;
    expect((await fetchFeed(noSig)).status).toBe(400);
    const wrongFeed = seg0Url.replace(feedKey, `fk_${"B".repeat(43)}`);
    expect((await fetchFeed(wrongFeed)).status).toBe(404);
    const badRegion = seg0Url.replace("r=jp", "r=mars");
    expect((await fetchFeed(badRegion)).status).toBe(400);

    // OPTIONS preflight is open and CORS-friendly.
    const preflight = await workerFetch(`/f/${feedKey}/s/${news.id}`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("forwards channel/playlist headers, range requests and sniffs ambiguous streams", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Headers Test" });
    const { feedKey, id } = created.data.playlist;
    const channels = (await getChannels(id)).data.items as any[];
    const byName = (name: string) => channels.find((channel) => channel.name === name);

    // Channel-level #EXTVLCOPT headers override playlist defaults.
    const sports = byName("Sports Center");
    const sportsRes = await fetchFeed(`/f/${feedKey}/s/${sports.id}?region=jp`);
    expect(sportsRes.status).toBe(200);
    expect(sportsRes.headers.get("content-type")).toBe("video/mp2t");
    expect(sportsRes.headers.get("x-stream-kind")).toBe("mpegts");
    expect(new TextDecoder().decode(await sportsRes.arrayBuffer())).toContain("LIVETS");
    const streamLog = await upstreamLog("/live/stream.ts");
    expect(streamLog[0]!.headers["user-agent"]).toBe("ChannelUA/2.0");
    expect(streamLog[0]!.headers["referer"]).toBe("https://channel.example/ref");

    const sportsRange = await fetchFeed(`/f/${feedKey}/s/${sports.id}?region=jp`, { headers: { Range: "bytes=4-9" } });
    expect(sportsRange.status).toBe(206);
    expect(sportsRange.headers.get("content-range")).toBe("bytes 4-9/752");
    expect(await sportsRange.text()).toBe("LIVETS");

    // Playlist-level headers apply when the channel has none.
    const withHeaders = await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1,Plain Stream\n${UPSTREAM_ORIGIN}/live/stream.ts\n`,
      "weur",
      { name: "Playlist Headers", userAgent: "PlaylistUA/9.0", referer: "https://playlist.example/ref" },
    );
    expect(withHeaders.res.status).toBe(201);
    await resetUpstream();
    const hc = (await getChannels(withHeaders.data.playlist.id)).data.items[0];
    const hRes = await fetchFeed(`/f/${withHeaders.data.playlist.feedKey}/s/${hc.id}?region=weur`);
    expect(hRes.status).toBe(200);
    const hLog = await upstreamLog("/live/stream.ts");
    expect(hLog).toHaveLength(1);
    expect(hLog[0]!.headers["user-agent"]).toBe("PlaylistUA/9.0");
    expect(hLog[0]!.headers["referer"]).toBe("https://playlist.example/ref");

    // Ambiguous content-type + no extension: binary TS stream is sniffed and passed through.
    const noExt = byName("No Ext Live");
    const noExtRes = await fetchFeed(`/f/${feedKey}/s/${noExt.id}?region=jp`);
    expect(noExtRes.status).toBe(200);
    // Octet-stream with no extension and no manifest prefix is ambiguous; the
    // web player tries MPEG-TS then native playback for "unknown" streams.
    expect(noExtRes.headers.get("x-stream-kind")).toBe("unknown");
    const noExtBytes = new Uint8Array(await noExtRes.arrayBuffer());
    expect(noExtBytes.byteLength).toBe(752);
    expect(new TextDecoder().decode(noExtBytes.slice(4, 9))).toBe("NOEXT");

    // Ambiguous content-type + no extension: HLS manifest body is sniffed and rewritten.
    const rawHls = byName("Raw HLS");
    const rawRes = await fetchFeed(`/f/${feedKey}/s/${rawHls.id}?region=jp`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("x-stream-kind")).toBe("hls");
    const rawBody = await rawRes.text();
    const rawUrls = extractProxyUrls(rawBody);
    expect(rawUrls).toHaveLength(1);
    expect(decodeTarget(rawUrls[0]!)).toBe(`${UPSTREAM_ORIGIN}/live/seg-raw.ts`);
    const rawSegRes = await fetchFeed(rawUrls[0]!);
    expect(rawSegRes.status).toBe(200);
    expect(new TextDecoder().decode((await rawSegRes.arrayBuffer()).slice(4, 10))).toBe("SEGRAW");

    // Redirected channel: relative manifest URLs resolve against the final URL.
    const newsTwo = byName("News Two");
    const redirectRes = await fetchFeed(`/f/${feedKey}/s/${newsTwo.id}?region=jp`);
    expect(redirectRes.status).toBe(200);
    const redirectUrls = extractProxyUrls(await redirectRes.text());
    expect(redirectUrls.map(decodeTarget)).toEqual([
      `${UPSTREAM_ORIGIN}/live/audio/en.m3u8`,
      `${UPSTREAM_ORIGIN}/live/chunks/720p.m3u8`,
      `${UPSTREAM_ORIGIN}/live/chunks/480p.m3u8?x=1&y=2`,
    ]);
    expect((await upstreamLog("/live/redirect")).length).toBe(1);
    expect((await upstreamLog("/live/master.m3u8")).length).toBe(1);

    // Direct audio stream + probe metadata used by the built-in player.
    const radio = byName("Radio Live");
    const radioProbe = await apiJson(`/api/playlists/${id}/channels/${radio.id}/probe?region=jp`);
    expect(radioProbe.res.status).toBe(200);
    expect(radioProbe.data).toMatchObject({ ok: true, kind: "audio", region: "jp", colo: "NRT" });
    const radioRes = await fetchFeed(`/f/${feedKey}/s/${radio.id}?region=jp`);
    expect(radioRes.status).toBe(200);
    expect(radioRes.headers.get("x-stream-kind")).toBe("audio");
    expect(radioRes.headers.get("content-type")).toBe("audio/mpeg");
    expect((await radioRes.arrayBuffer()).byteLength).toBe(512);

    // HLS probe metadata.
    const newsProbe = await apiJson(`/api/playlists/${id}/channels/${newsTwo.id}/probe?region=jp`);
    expect(newsProbe.data).toMatchObject({ ok: true, kind: "hls", region: "jp" });
  });
});

describe("failover, refresh and playlist lifecycle", () => {
  it("fails over to the next region when a playlist URL errors or returns HTML", async () => {
    const flaky = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/flaky/playlist.m3u`, "weur", {
      fallbackRegions: ["apac"],
      name: "Flaky URL",
    });
    expect(flaky.res.status).toBe(201);
    expect(flaky.data.egress.region).toBe("apac");
    expect(flaky.data.playlist.lastEgressRegion).toBe("apac");
    expect(flaky.data.attempts.map((attempt: any) => attempt.region)).toEqual(["weur", "apac"]);
    expect((await upstreamLog("/flaky/playlist.m3u")).length).toBe(2);

    await resetUpstream();
    const htmlFlaky = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/flaky-html/playlist.m3u`, "weur", {
      fallbackRegions: ["jp"],
      name: "HTML Flaky",
    });
    expect(htmlFlaky.res.status).toBe(201);
    expect(htmlFlaky.data.egress.region).toBe("jp");
    expect(htmlFlaky.data.imported).toBe(1);
    const htmlLog = await upstreamLog("/flaky-html/playlist.m3u");
    expect(htmlLog.length).toBe(2);
  });

  it("retries a transiently failing signed segment and prefers a nearby relay for auto", async () => {
    const created = await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1,Resilient\n${UPSTREAM_ORIGIN}/resilient/master.m3u8\n`,
      "auto",
      { name: "Resilient" },
    );
    expect(created.res.status).toBe(201);
    const { feedKey, id } = created.data.playlist;
    const channel = (await getChannels(id)).data.items[0];

    const manifestRes = await fetchFeed(`/f/${feedKey}/s/${channel.id}`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("x-proxy-region")).toBe("auto");
    const segUrl = extractProxyUrls(await manifestRes.text())[0]!;
    const segRes = await fetchFeed(segUrl);
    expect(segRes.status).toBe(200);
    const bytes = new Uint8Array(await segRes.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(4, 9))).toBe("RTSEG");
    expect(await upstreamLog("/resilient/seg.ts")).toHaveLength(3);

    // Auto routing persists the host's relay candidates for other isolates.
    const routeRow = await testEnv.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(`auto:route:v1:127.0.0.1:${new URL(UPSTREAM_ORIGIN).port}`)
      .first<{ value: string }>();
    expect(routeRow?.value).toBeTruthy();
    const route = JSON.parse(routeRow!.value) as { candidates: string[]; expiresAt: number };
    expect(route.candidates.length).toBeGreaterThan(0);
    expect(route.expiresAt).toBeGreaterThan(Date.now());
  });

  it("fails over mid-stream when the primary region returns a non-HLS 200 response", async () => {
    const created = await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1,Geo Flip\n${UPSTREAM_ORIGIN}/flaky-master.m3u8\n`,
      "weur",
      { fallbackRegions: ["apac"], name: "Stream Failover" },
    );
    expect(created.res.status).toBe(201);
    const { feedKey, id } = created.data.playlist;
    const channel = (await getChannels(id)).data.items[0];

    await resetUpstream();
    const res = await fetchFeed(`/f/${feedKey}/s/${channel.id}?region=weur`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-proxy-region")).toBe("apac");
    const body = await res.text();
    const urls = extractProxyUrls(body);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("r=apac");
    expect(decodeTarget(urls[0]!)).toBe(`${UPSTREAM_ORIGIN}/live/chunks/seg480.ts`);
    expect((await upstreamLog("/flaky-master.m3u8")).length).toBe(2);

    // Segment URLs stay pinned to the region that actually served the manifest.
    const segRes = await fetchFeed(urls[0]!);
    expect(segRes.status).toBe(200);
    expect(segRes.headers.get("x-proxy-region")).toBe("apac");

    // Probe reports the winning fallback region.
    await resetUpstream();
    const probe = await apiJson(`/api/playlists/${id}/channels/${channel.id}/probe?region=weur`);
    expect(probe.res.status).toBe(200);
    expect(probe.data).toMatchObject({ ok: true, kind: "hls", region: "apac" });
  });

  it("rejects HTML and zero-byte 200 media responses and fails over regions", async () => {
    for (const [path, label] of [
      ["/bad-binary/stream.ts", "GOODBIN"],
      ["/empty-binary/stream.ts", "EMPTYBIN"],
    ] as const) {
      const created = await createTextPlaylist(
        `#EXTM3U\n#EXTINF:-1,Bad Binary\n${UPSTREAM_ORIGIN}${path}\n`,
        "weur",
        { fallbackRegions: ["apac"], name: `Bad Binary ${label}` },
      );
      expect(created.res.status).toBe(201);
      const { feedKey, id } = created.data.playlist;
      const channel = (await getChannels(id)).data.items[0];
      await resetUpstream();
      const res = await fetchFeed(`/f/${feedKey}/s/${channel.id}?region=weur`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-proxy-region")).toBe("apac");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(new TextDecoder().decode(bytes.slice(4, 4 + label.length))).toBe(label);
      expect(await upstreamLog(path)).toHaveLength(2);
    }
  });

  it("fails over across auto-route relay candidates when an edge answers 403", async () => {
    const created = await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1,Auto 403\n${UPSTREAM_ORIGIN}/forbidden-then-ok/stream.ts\n`,
      "auto",
      { name: "Auto 403" },
    );
    expect(created.res.status).toBe(201);
    const { feedKey, id } = created.data.playlist;
    const channel = (await getChannels(id)).data.items[0];
    await resetUpstream();
    const res = await fetchFeed(`/f/${feedKey}/s/${channel.id}?region=auto`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-proxy-region")).toBe("auto");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(4, 10))).toBe("AUTOOK");
    // Three relay candidates: two rejected with 403, the third succeeded.
    expect(await upstreamLog("/forbidden-then-ok/stream.ts")).toHaveLength(3);
  });

  it("updates settings, channel overrides, feed keys, refreshes and deletes playlists", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/switch/playlist.m3u`, "weur", {
      fallbackRegions: ["apac"],
      name: "Ops Playlist",
    });
    expect(created.res.status).toBe(201);
    expect(created.data.imported).toBe(1);
    const id = created.data.playlist.id as string;
    const oldFeed = created.data.playlist.feedKey as string;

    // PATCH settings
    const patched = await apiJson(`/api/playlists/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Ops Renamed", region: "jp", fallbackRegions: ["weur", "weur", "apac"] }),
    });
    expect(patched.res.status).toBe(200);
    expect(patched.data.playlist).toMatchObject({
      name: "Ops Renamed",
      region: "jp",
      fallbackRegions: ["weur", "apac"],
      lastEgressRegion: null,
    });
    // Existing fallback config survives a PATCH that doesn't mention it.
    const nameOnly = await apiJson(`/api/playlists/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Ops Final" }),
    });
    expect(nameOnly.data.playlist.name).toBe("Ops Final");
    expect(nameOnly.data.playlist.fallbackRegions).toEqual(["weur", "apac"]);

    // Channel-level override changes only that channel's feed region.
    const channel = (await getChannels(id)).data.items[0];
    const pinned = await apiJson(`/api/channels/${channel.id}`, {
      method: "PATCH",
      body: JSON.stringify({ region: "kr" }),
    });
    expect(pinned.res.status).toBe(200);
    expect(pinned.data.channel).toMatchObject({ regionOverride: "kr", effectiveRegion: "kr" });
    const feedPinned = await (await fetchFeed(`/f/${oldFeed}/playlist.m3u`)).text();
    expect(feedPinned).toContain(`/f/${oldFeed}/s/${channel.id}?region=kr`);
    const cleared = await apiJson(`/api/channels/${channel.id}`, {
      method: "PATCH",
      body: JSON.stringify({ region: null }),
    });
    expect(cleared.data.channel).toMatchObject({ regionOverride: null, effectiveRegion: "jp" });

    // Rotate feed key: old feed + signed links die immediately, new feed works.
    const probe = await apiJson(`/api/playlists/${id}/channels/${channel.id}/probe?region=jp`);
    expect(probe.data.ok).toBe(true);
    const rotated = await apiJson(`/api/playlists/${id}/rotate-feed`, { method: "POST" });
    expect(rotated.res.status).toBe(200);
    const newFeed = rotated.data.playlist.feedKey as string;
    expect(newFeed).not.toBe(oldFeed);
    expect((await fetchFeed(`/f/${oldFeed}/playlist.m3u`)).status).toBe(404);
    expect((await fetchFeed(`/f/${newFeed}/playlist.m3u`)).status).toBe(200);

    // Refresh: the upstream now fails (second hit to /switch). Channels survive and lastError is recorded.
    const failedRefresh = await apiJson(`/api/playlists/${id}/refresh`, { method: "POST" });
    expect(failedRefresh.res.status).toBe(502);
    expect(failedRefresh.data.playlist.lastError).toBeTruthy();
    const detailAfterFail = await apiJson(`/api/playlists/${id}`);
    expect(detailAfterFail.data.playlist.lastError).toBeTruthy();
    const channelsAfterFail = await getChannels(id);
    expect(channelsAfterFail.data.total).toBe(1);

    // Refresh success on a healthy URL playlist replaces channels and clears lastError.
    await resetUpstream();
    const healthy = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Healthy" });
    expect(healthy.res.status).toBe(201);
    const refreshed = await apiJson(`/api/playlists/${healthy.data.playlist.id}/refresh`, { method: "POST" });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.data.imported).toBe(6);
    expect(refreshed.data.egress.region).toBe("jp");
    expect(refreshed.data.playlist.lastError).toBeNull();

    // Text playlist refresh re-parses stored content.
    const text = await createTextPlaylist(`#EXTM3U\n#EXTINF:-1,Only One\n${UPSTREAM_ORIGIN}/live/stream.ts\n`, "auto", {
      name: "Text Refresh",
    });
    const textRefresh = await apiJson(`/api/playlists/${text.data.playlist.id}/refresh`, { method: "POST" });
    expect(textRefresh.res.status).toBe(200);
    expect(textRefresh.data.imported).toBe(1);

    // Delete removes the playlist and its feed.
    const feedBeforeDelete = text.data.playlist.feedKey as string;
    const deleted = await apiJson(`/api/playlists/${text.data.playlist.id}`, { method: "DELETE" });
    expect(deleted.res.status).toBe(200);
    expect((await fetchFeed(`/f/${feedBeforeDelete}/playlist.m3u`)).status).toBe(404);
    expect((await apiJson(`/api/playlists/${text.data.playlist.id}`)).res.status).toBe(404);
  });

  it("rejects invalid input with clear 4xx errors", async () => {
    const both = await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({ url: `${UPSTREAM_ORIGIN}/playlist.m3u`, content: "#EXTM3U", region: "jp" }),
    });
    expect(both.res.status).toBe(400);

    const badRegion = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "mars");
    expect(badRegion.res.status).toBe(400);
    expect(badRegion.data.error).toContain("Invalid region");

    const badFallback = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", {
      fallbackRegions: ["weur", "nope"],
    });
    expect(badFallback.res.status).toBe(400);

    const badReferer = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { referer: "not-a-url" });
    expect(badReferer.res.status).toBe(400);

    const htmlText = await createTextPlaylist("<!doctype html><html>nope</html>", "jp");
    expect(htmlText.res.status).toBe(422);

    const emptyText = await createTextPlaylist("#EXTM3U\n#EXTINF:-1,No URL\nrtmp://nope.example/live\n", "jp");
    expect(emptyText.res.status).toBe(422);

    const htmlUrl = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/html-playlist.m3u`, "jp");
    expect(htmlUrl.res.status).toBe(502);
    expect(htmlUrl.data.error).toMatch(/HTML/i);

    const emptyUrl = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/empty.m3u`, "jp");
    expect(emptyUrl.res.status).toBe(502);
    expect(emptyUrl.data.error).toMatch(/No playable channels/i);

    const missing = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/always-fail.m3u`, "jp");
    expect(missing.res.status).toBe(502);
    expect(missing.data.attempts).toEqual([expect.objectContaining({ region: "jp", ok: false, status: 503 })]);

    const noChanges = await apiJson("/api/playlists/does-not-exist", { method: "PATCH", body: "{}" });
    expect(noChanges.res.status).toBe(404);

    const badJson = await apiJson("/api/playlists", { method: "POST", body: "{not json" });
    expect(badJson.res.status).toBe(400);
  });
});

describe("combined all-playlists feed + channel enable/disable", () => {
  it("serves one M3U across all playlists, excludes disabled channels and blocks their relays", async () => {
    const jp = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Alpha Japan" });
    expect(jp.res.status).toBe(201);
    const local = await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1 group-title="Local",Local One\n${UPSTREAM_ORIGIN}/live/stream.ts\n#EXTINF:-1 group-title="Local",Local Two\n${UPSTREAM_ORIGIN}/live/stream.ts\n`,
      "weur",
      { name: "Zeta Local" },
    );
    expect(local.res.status).toBe(201);
    const jpP = jp.data.playlist;
    const localP = local.data.playlist;

    const jpChannels = (await getChannels(jpP.id)).data.items as any[];
    // Channels are enabled by default.
    expect(jpChannels.every((channel) => channel.enabled === true)).toBe(true);
    const news = jpChannels.find((channel) => channel.name === "News One");
    const sports = jpChannels.find((channel) => channel.name === "Sports Center");
    const localChannels = (await getChannels(localP.id)).data.items as any[];
    const localOne = localChannels[0];
    const localTwo = localChannels[1];

    // Admin API for the combined feed requires the admin session.
    expect((await apiJson("/api/all-feed", {}, false)).res.status).toBe(401);
    expect((await apiJson("/api/all-feed/rotate", { method: "POST" }, false)).res.status).toBe(401);

    const summary = await apiJson("/api/all-feed");
    expect(summary.res.status).toBe(200);
    expect(summary.data.feedKey).toMatch(/^fk_/);
    expect(summary.data).toMatchObject({ enabledChannels: 8, totalChannels: 8, playlists: 2 });
    expect(summary.data.path).toBe(`/all/${summary.data.feedKey}.m3u`);

    // Public combined playlist works without the admin cookie.
    const allFeed = await fetchFeed(summary.data.path);
    expect(allFeed.status).toBe(200);
    expect(allFeed.headers.get("access-control-allow-origin")).toBe("*");
    expect(allFeed.headers.get("cache-control")).toBe("no-store");
    expect(allFeed.headers.get("x-channel-count")).toBe("8");
    const body = await allFeed.text();
    expect(body.split("\n")[0]).toBe(`#EXTM3U url-tvg="${ORIGIN}/all/${summary.data.feedKey}.xml"`);
    const displayNames = body
      .split("\n")
      .filter((line) => line.startsWith("#EXTINF"))
      .map((line) => line.slice(line.indexOf(",") + 1));
    // Playlists are ordered by name: Alpha Japan then Zeta Local.
    expect(displayNames).toEqual([
      "News One",
      "Sports Center",
      "News Two",
      "Radio Live",
      "No Ext Live",
      "Raw HLS",
      "Local One",
      "Local Two",
    ]);
    expect(body).toContain(`${ORIGIN}/f/${jpP.feedKey}/s/${news.id}?region=jp`);
    expect(body).toContain(`${ORIGIN}/f/${localP.feedKey}/s/${localOne.id}?region=weur`);
    expect(body).toContain(`${ORIGIN}/f/${localP.feedKey}/s/${localTwo.id}?region=weur`);

    // A stream URL taken from the combined feed plays without the admin cookie.
    const streamFromAll = await fetchFeed(`/f/${jpP.feedKey}/s/${news.id}?region=jp`);
    expect(streamFromAll.status).toBe(200);
    const master = await streamFromAll.text();
    const variantUrls = extractProxyUrls(master);
    expect(variantUrls).toHaveLength(3);
    const signedVariantBeforeDisable = variantUrls[1]!;

    // Force every channel through one region, HEAD, invalid region and bad keys.
    const forced = await (await fetchFeed(`${summary.data.path}?region=kr`)).text();
    const forcedStreamLines = forced.split("\n").filter((line) => line.startsWith("http"));
    expect(forcedStreamLines).toHaveLength(8);
    expect(forcedStreamLines.every((line) => line.endsWith("?region=kr"))).toBe(true);
    const head = await fetchFeed(summary.data.path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("x-channel-count")).toBe("8");
    expect(await head.text()).toBe("");
    expect((await fetchFeed(`${summary.data.path}?region=mars`)).status).toBe(400);
    const wrongKey = await fetchFeed(`/all/fk_${"A".repeat(43)}.m3u`);
    expect(wrongKey.status).toBe(404);
    expect(await wrongKey.text()).toBe("Not found");
    expect((await fetchFeed("/all/not-a-key.m3u")).status).toBe(404);

    // Disable "News One".
    const disabled = await apiJson(`/api/channels/${news.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(disabled.res.status).toBe(200);
    expect(disabled.data.channel).toMatchObject({ enabled: false, effectiveRegion: "jp" });

    const summaryAfter = await apiJson("/api/all-feed");
    expect(summaryAfter.data).toMatchObject({ enabledChannels: 7, totalChannels: 8, playlists: 2 });
    const allAfter = await fetchFeed(summaryAfter.data.path);
    expect(allAfter.headers.get("x-channel-count")).toBe("7");
    const bodyAfter = await allAfter.text();
    expect(bodyAfter).not.toContain(`/s/${news.id}?`);
    expect(bodyAfter).toContain(`/s/${sports.id}?region=jp`);

    // Disabled channels are omitted from their own playlist feed too.
    const jpFeedAfter = await fetchFeed(`/f/${jpP.feedKey}/playlist.m3u`);
    expect(jpFeedAfter.headers.get("x-channel-count")).toBe("5");
    expect(await jpFeedAfter.text()).not.toContain(`/s/${news.id}?`);

    // Relay + previously signed manifest child both stop while disabled.
    const blockedStream = await fetchFeed(`/f/${jpP.feedKey}/s/${news.id}?region=jp`);
    expect(blockedStream.status).toBe(404);
    expect(await blockedStream.text()).toBe("Not found");
    expect((await fetchFeed(signedVariantBeforeDisable)).status).toBe(404);

    // Admin listing keeps the channel visible so it can be re-enabled.
    const adminChannels = (await getChannels(jpP.id)).data.items as any[];
    expect(adminChannels.find((channel) => channel.id === news.id)).toMatchObject({ enabled: false, effectiveRegion: "jp" });

    // Validation + re-enable with a simultaneous region override.
    expect(
      (await apiJson(`/api/channels/${news.id}`, { method: "PATCH", body: JSON.stringify({ enabled: "yes" }) })).res.status,
    ).toBe(400);
    expect((await apiJson(`/api/channels/${news.id}`, { method: "PATCH", body: "{}" })).res.status).toBe(400);
    const enabled = await apiJson(`/api/channels/${news.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true, region: "weur" }),
    });
    expect(enabled.res.status).toBe(200);
    expect(enabled.data.channel).toMatchObject({ enabled: true, regionOverride: "weur", effectiveRegion: "weur" });

    const summaryEnabled = await apiJson("/api/all-feed");
    expect(summaryEnabled.data.enabledChannels).toBe(8);
    const bodyEnabled = await (await fetchFeed(summaryEnabled.data.path)).text();
    expect(bodyEnabled).toContain(`/f/${jpP.feedKey}/s/${news.id}?region=weur`);
    // A forced region query still overrides the channel's override.
    expect((await fetchFeed(`/f/${jpP.feedKey}/s/${news.id}?region=jp`)).status).toBe(200);

    // Rotate the combined-feed key: old combined URL dies, new one works.
    const rotated = await apiJson("/api/all-feed/rotate", { method: "POST" });
    expect(rotated.res.status).toBe(200);
    expect(rotated.data).toMatchObject({ rotated: true, enabledChannels: 8 });
    expect(rotated.data.feedKey).not.toBe(summary.data.feedKey);
    expect((await fetchFeed(summary.data.path)).status).toBe(404);
    const newFeed = await fetchFeed(rotated.data.path);
    expect(newFeed.status).toBe(200);
    expect(newFeed.headers.get("x-channel-count")).toBe("8");
    expect(await newFeed.text()).toContain(`/f/${jpP.feedKey}/s/${news.id}?region=weur`);
  });

  it("bulk enables and disables every channel matching the search or group filter", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Bulk Filter" });
    expect(created.res.status).toBe(201);
    const p = created.data.playlist;
    const initial = (await getChannels(p.id)).data.items as any[];
    expect(initial).toHaveLength(6);

    const bulkUrl = `/api/playlists/${p.id}/channels/bulk`;
    // Validation: auth, method, body and playlist existence.
    expect((await apiJson(bulkUrl, { method: "POST", body: JSON.stringify({ enabled: false }) }, false)).res.status).toBe(401);
    expect((await apiJson(bulkUrl, {}, true)).res.status).toBe(405);
    expect((await apiJson(bulkUrl, { method: "POST", body: JSON.stringify({ enabled: "no" }) })).res.status).toBe(400);
    expect((await apiJson(bulkUrl, { method: "POST", body: JSON.stringify({ enabled: false, group: 5 }) })).res.status).toBe(400);
    expect((await apiJson("/api/playlists/missing/channels/bulk", { method: "POST", body: JSON.stringify({ enabled: false }) })).res.status).toBe(404);

    // Disable the whole "News" category (4 of 6 channels).
    const disabledNews = await apiJson(bulkUrl, {
      method: "POST",
      body: JSON.stringify({ enabled: false, group: "News" }),
    });
    expect(disabledNews.res.status).toBe(200);
    expect(disabledNews.data).toMatchObject({ updated: 4, enabled: false, filter: { search: null, group: "News" } });
    const afterNews = (await getChannels(p.id)).data.items as any[];
    for (const channel of afterNews) {
      expect(channel.enabled).toBe(channel.groupTitle === "News" ? false : true);
    }
    expect((await apiJson("/api/all-feed")).data).toMatchObject({ enabledChannels: 2, totalChannels: 6 });
    expect((await fetchFeed(`/f/${p.feedKey}/playlist.m3u`)).headers.get("x-channel-count")).toBe("2");

    // Enable channels whose name matches "news" (2 channels), leaving the others off.
    const enabledSearch = await apiJson(bulkUrl, {
      method: "POST",
      body: JSON.stringify({ enabled: true, search: "news" }),
    });
    expect(enabledSearch.res.status).toBe(200);
    expect(enabledSearch.data).toMatchObject({ updated: 2, enabled: true, filter: { search: "news", group: null } });
    const afterSearch = (await getChannels(p.id)).data.items as any[];
    expect(afterSearch.filter((channel) => channel.enabled).map((channel) => channel.name).sort()).toEqual([
      "News One",
      "News Two",
      "Radio Live",
      "Sports Center",
    ]);

    // Combined search + group is an intersection: no News One in the Sports group.
    const combo = await apiJson(bulkUrl, {
      method: "POST",
      body: JSON.stringify({ enabled: false, search: "news", group: "Sports" }),
    });
    expect(combo.res.status).toBe(200);
    expect(combo.data.updated).toBe(0);
    expect((await apiJson("/api/all-feed")).data.enabledChannels).toBe(4);

    // Bulk enable everything (no filter).
    const enabledAll = await apiJson(bulkUrl, { method: "POST", body: JSON.stringify({ enabled: true }) });
    expect(enabledAll.res.status).toBe(200);
    expect(enabledAll.data).toMatchObject({ updated: 6, enabled: true, filter: { search: null, group: null } });
    expect((await apiJson("/api/all-feed")).data.enabledChannels).toBe(6);
    expect((await fetchFeed(`/f/${p.feedKey}/playlist.m3u`)).headers.get("x-channel-count")).toBe("6");
  });

  it("keeps channel ids, enabled state and region overrides across a refresh; new channels default enabled", async () => {
    const created = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "Refresh State" });
    expect(created.res.status).toBe(201);
    const p = created.data.playlist;
    const before = (await getChannels(p.id)).data.items as any[];
    const news = before.find((channel) => channel.name === "News One");
    const radio = before.find((channel) => channel.name === "Radio Live");
    const sports = before.find((channel) => channel.name === "Sports Center");

    await apiJson(`/api/channels/${news.id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    await apiJson(`/api/channels/${radio.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false, region: "kr" }),
    });

    const refreshed = await apiJson(`/api/playlists/${p.id}/refresh`, { method: "POST" });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.data.imported).toBe(6);
    const after = (await getChannels(p.id)).data.items as any[];
    expect(after).toHaveLength(6);
    expect(after.find((channel) => channel.name === "News One")).toMatchObject({ id: news.id, enabled: false });
    expect(after.find((channel) => channel.name === "Radio Live")).toMatchObject({
      id: radio.id,
      enabled: false,
      regionOverride: "kr",
      effectiveRegion: "kr",
    });
    expect(after.find((channel) => channel.name === "Sports Center")).toMatchObject({ id: sports.id, enabled: true });

    // Disabled state and preserved ids are reflected in the player feed.
    const feed = await fetchFeed(`/f/${p.feedKey}/playlist.m3u`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("x-channel-count")).toBe("4");
    const feedBody = await feed.text();
    expect(feedBody).toContain(`/s/${sports.id}?region=jp`);
    expect(feedBody).not.toContain(`/s/${news.id}?`);
    expect(feedBody).not.toContain(`/s/${radio.id}?`);
    // Existing stream URL for a still-enabled channel keeps working after refresh.
    expect((await fetchFeed(`/f/${p.feedKey}/s/${sports.id}?region=jp`)).status).toBe(200);
  });
});

describe("EPG proxy", () => {
  async function createEpgPlaylist(extra: Record<string, unknown> = {}): Promise<ApiResult> {
    return await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({
        url: `${UPSTREAM_ORIGIN}/playlist.m3u`,
        region: "jp",
        name: "EPG Test",
        epgUrls: [`${UPSTREAM_ORIGIN}/epg/guide.xml.gz`],
        ...extra,
      }),
    });
  }

  async function gunzipText(response: Response): Promise<string> {
    const stream = response.body!.pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  }

  it("serves a filtered, rewritten XMLTV guide with caching, gzip and disabled-channel handling", async () => {
    const created = await createEpgPlaylist();
    expect(created.res.status).toBe(201);
    const playlist = created.data.playlist;
    expect(playlist.epgUrls).toEqual([`${UPSTREAM_ORIGIN}/epg/guide.xml.gz`]);
    const { feedKey, id } = playlist;
    const channels = (await getChannels(id)).data.items as any[];
    const byName = (name: string) => channels.find((channel) => channel.name === name);
    const news = byName("News One");
    const sports = byName("Sports Center");
    const newsTwo = byName("News Two");
    const radio = byName("Radio Live");
    const noExt = byName("No Ext Live");

    // The M3U advertises the capability-keyed XMLTV guide.
    const m3u = await (await fetchFeed(`/f/${feedKey}/playlist.m3u`)).text();
    expect(m3u.split("\n")[0]).toBe(`#EXTM3U url-tvg="${ORIGIN}/f/${feedKey}/epg.xml"`);
    // Channels without a source tvg-id get their stable Vantage id as tvg-id.
    expect(m3u).toContain(`tvg-id="${newsTwo.id}"`);
    expect(m3u).toContain(`tvg-id="${noExt.id}"`);

    // Guide works without the admin cookie.
    const guideRes = await fetchFeed(`/f/${feedKey}/epg.xml`);
    expect(guideRes.status).toBe(200);
    expect(guideRes.headers.get("content-type")).toContain("application/xml");
    expect(guideRes.headers.get("cache-control")).toContain("private");
    expect(guideRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(guideRes.headers.get("x-epg-cache")).toBe("MISS");
    expect(guideRes.headers.get("x-epg-channels")).toBe("6");
    expect(guideRes.headers.get("x-epg-matched")).toBe("4");
    expect(guideRes.headers.get("x-epg-programmes")).toBe("4");
    const xml = await guideRes.text();
    expect(xml).toContain(`<tv generator-info-name="Vantage IPTV Proxy"`);
    // Every enabled channel appears, even channels without listings.
    for (const channel of channels) {
      expect(xml).toContain(`<channel id="${channel.tvgId || channel.id}">`);
    }
    expect(xml).toContain("<display-name>News One</display-name>");
    expect(xml).toContain('<programme start="');
    expect(xml).toContain('<title>Evening News</title>');
    expect(xml).toContain('channel="news"');
    expect(xml).toContain('<title>Live Match</title>');
    expect(xml).toContain('channel="sports"');
    expect(xml).toContain('<title>Late News</title>');
    expect(xml).toContain(`channel="${newsTwo.id}"`);
    expect(xml).toContain('<title>Radio Show</title>');
    expect(xml).toContain(`channel="${radio.id}"`);
    // Old programmes outside the guide window and unrelated source channels are dropped.
    expect(xml).not.toContain("Old News");
    expect(xml).not.toContain("Should Not Appear");
    expect(xml).not.toContain('id="unrelated"');
    expect(xml).toContain(`<channel id="${sports.tvgId}">`);
    expect(xml).toContain(`<channel id="${news.tvgId}">`);

    // Second request is served from the guide cache and does not refetch upstream.
    const cached = await fetchFeed(`/f/${feedKey}/epg.xml`);
    expect(cached.headers.get("x-epg-cache")).toBe("HIT");
    expect(await cached.text()).toBe(xml);
    expect(await upstreamLog("/epg/guide.xml.gz")).toHaveLength(1);

    // Raw gzip guide route and Accept-Encoding negotiation.
    const gzRes = await fetchFeed(`/f/${feedKey}/epg.xml.gz`);
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-type")).toBe("application/gzip");
    expect(gzRes.headers.get("content-encoding")).toBeNull();
    const gzBytes = new Uint8Array(await gzRes.arrayBuffer());
    expect(gzBytes[0]).toBe(0x1f);
    expect(gzBytes[1]).toBe(0x8b);
    expect(await gunzipText(new Response(gzBytes))).toBe(xml);

    // `.xml` always returns an uncompressed XML body (the edge may compress it
    // for clients that accept gzip); `.xml.gz` is the explicit compressed form.
    const withAccept = await fetchFeed(`/f/${feedKey}/epg.xml`, { headers: { "accept-encoding": "gzip" } });
    expect(withAccept.status).toBe(200);
    expect(withAccept.headers.get("vary")).toBe("Accept-Encoding");
    expect(await withAccept.text()).toBe(xml);

    const head = await fetchFeed(`/f/${feedKey}/epg.xml`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("x-epg-channels")).toBe("6");
    expect(await head.text()).toBe("");

    const preflight = await workerFetch(`/f/${feedKey}/epg.xml`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

    // Invalid keys are 404, wrong methods 405.
    expect((await fetchFeed(`/f/fk_${"A".repeat(43)}/epg.xml`)).status).toBe(404);
    expect((await fetchFeed(`/f/${feedKey}/epg.xml`, { method: "POST" })).status).toBe(405);

    // Disabling a channel updates the guide (channel entry and programmes removed).
    const disabled = await apiJson(`/api/channels/${news.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(disabled.res.status).toBe(200);
    const afterDisable = await fetchFeed(`/f/${feedKey}/epg.xml`);
    expect(afterDisable.headers.get("x-epg-cache")).toBe("MISS");
    expect(afterDisable.headers.get("x-epg-channels")).toBe("5");
    const afterXml = await afterDisable.text();
    expect(afterXml).not.toContain('<channel id="news">');
    expect(afterXml).not.toContain("Evening News");
    expect(afterXml).not.toContain('channel="news"');
    expect(afterXml).toContain("Late News");
    expect(await upstreamLog("/epg/guide.xml.gz")).toHaveLength(2);
  });

  it("validates EPG settings, discovers url-tvg from M3U headers and exposes status + refresh APIs", async () => {
    // Invalid EPG source settings are rejected at creation.
    const notArray = await createEpgPlaylist({ epgUrls: "https://example.com/epg.xml" });
    expect(notArray.res.status).toBe(400);
    expect(notArray.data.error).toContain("epgUrls");
    const badProtocol = await createEpgPlaylist({ epgUrls: ["ftp://example.com/epg.xml"] });
    expect(badProtocol.res.status).toBe(400);
    expect(badProtocol.data.error).toContain("Invalid EPG source URL");
    const tooMany = await createEpgPlaylist({
      epgUrls: Array.from({ length: 9 }, (_, i) => `https://example.com/epg-${i}.xml`),
    });
    expect(tooMany.res.status).toBe(400);
    expect(tooMany.data.error).toContain("at most 8");

    // A custom playlist without EPG sources still serves an empty guide.
    const plain = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", { name: "No Guide Yet" });
    expect(plain.res.status).toBe(201);
    const plainId = plain.data.playlist.id as string;
    expect(plain.data.playlist.epgUrls).toEqual([]);
    expect((await apiJson(`/api/playlists/${plainId}/epg`, {}, false)).res.status).toBe(401);
    expect((await apiJson(`/api/playlists/${plainId}/epg/refresh`, { method: "POST" }, false)).res.status).toBe(401);

    const statusBefore = await apiJson(`/api/playlists/${plainId}/epg`);
    expect(statusBefore.res.status).toBe(200);
    expect(statusBefore.data).toMatchObject({
      playlistId: plainId,
      path: `/f/${plain.data.playlist.feedKey}/epg.xml`,
      gzipPath: `/f/${plain.data.playlist.feedKey}/epg.xml.gz`,
      sources: [],
      status: null,
    });

    const emptyRefresh = await apiJson(`/api/playlists/${plainId}/epg/refresh`, { method: "POST" });
    expect(emptyRefresh.res.status).toBe(200);
    expect(emptyRefresh.data.ok).toBe(true);
    expect(emptyRefresh.data.status).toMatchObject({
      totalChannels: 6,
      mappedChannels: 0,
      matchedChannels: 0,
      programmes: 0,
      sources: [],
    });
    const statusAfter = await apiJson(`/api/playlists/${plainId}/epg`);
    expect(statusAfter.data.status).toMatchObject({ totalChannels: 6, programmes: 0 });
    const emptyGuide = await fetchFeed(`/f/${plain.data.playlist.feedKey}/epg.xml`);
    expect(emptyGuide.status).toBe(200);
    expect(await emptyGuide.text()).not.toContain("<programme ");

    // PATCH sets EPG sources (and clears the old status until refreshed).
    const sourceUrl = `${UPSTREAM_ORIGIN}/epg/guide.xml`;
    const patched = await apiJson(`/api/playlists/${plainId}`, {
      method: "PATCH",
      body: JSON.stringify({ epgUrls: [sourceUrl, `${sourceUrl}?ignored=1`, sourceUrl] }),
    });
    expect(patched.res.status).toBe(200);
    expect(patched.data.playlist.epgUrls).toEqual([sourceUrl, `${sourceUrl}?ignored=1`]);
    const statusPatched = await apiJson(`/api/playlists/${plainId}/epg`);
    expect(statusPatched.data.sources).toEqual([sourceUrl, `${sourceUrl}?ignored=1`]);
    expect(statusPatched.data.status).toBeNull();

    const refreshed = await apiJson(`/api/playlists/${plainId}/epg/refresh`, { method: "POST" });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.data.status).toMatchObject({
      totalChannels: 6,
      mappedChannels: 4,
      matchedChannels: 4,
      programmes: 4,
    });
    expect(refreshed.data.status.sources[0]).toMatchObject({
      url: sourceUrl,
      ok: true,
      channels: 5,
      matchedChannels: 4,
      programmes: 4,
    });
    const statusNow = await apiJson(`/api/playlists/${plainId}/epg`);
    expect(statusNow.data.status).toMatchObject({ version: refreshed.data.version, matchedChannels: 4 });

    // PATCH can clear custom sources, returning to auto selection.
    const cleared = await apiJson(`/api/playlists/${plainId}`, {
      method: "PATCH",
      body: JSON.stringify({ epgUrls: [] }),
    });
    expect(cleared.res.status).toBe(200);
    expect(cleared.data.playlist.epgUrls).toEqual([]);

    // M3U header `url-tvg` is discovered and stored as the playlist's EPG source.
    const discovered = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist-epg.m3u`, "jp", { name: "Header EPG" });
    expect(discovered.res.status).toBe(201);
    expect(discovered.data.playlist.epgUrls).toEqual([`${UPSTREAM_ORIGIN}/epg/guide.xml`]);
    const discoveredGuide = await fetchFeed(`/f/${discovered.data.playlist.feedKey}/epg.xml`);
    expect(discoveredGuide.status).toBe(200);
    expect(await discoveredGuide.text()).toContain("Evening News");

    // Pasted M3U content also discovers url-tvg.
    const text = await createTextPlaylist(
      `#EXTM3U url-tvg="${UPSTREAM_ORIGIN}/epg/guide.xml"\n#EXTINF:-1 tvg-id="news",News One\n${UPSTREAM_ORIGIN}/live/master.m3u8\n`,
      "jp",
      { name: "Text EPG" },
    );
    expect(text.res.status).toBe(201);
    expect(text.data.playlist.epgUrls).toEqual([`${UPSTREAM_ORIGIN}/epg/guide.xml`]);

    // Base tvg-id (before `@feed`) matches source channels.
    const baseId = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist-base-id.m3u`, "jp", {
      name: "Base Id",
      epgUrls: [`${UPSTREAM_ORIGIN}/epg/base.xml`],
    });
    expect(baseId.res.status).toBe(201);
    const baseGuide = await fetchFeed(`/f/${baseId.data.playlist.feedKey}/epg.xml`);
    expect(baseGuide.headers.get("x-epg-matched")).toBe("1");
    const baseXml = await baseGuide.text();
    expect(baseXml).toContain('<channel id="news.jp@SD">');
    expect(baseXml).toContain('channel="news.jp@SD"');
    expect(baseXml).toContain("<title>Base Id Show</title>");
  });

  it("merges EPG into the combined feed and matches DaddyLive channels by name", async () => {
    const jp = await createEpgPlaylist({ name: "Alpha EPG" });
    expect(jp.res.status).toBe(201);
    const dlhd = await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({
        plugin: "daddylive",
        name: "DLHD EPG",
        region: "auto",
        options: { baseUrl: UPSTREAM_ORIGIN, server: "stream" },
        epgUrls: [`${UPSTREAM_ORIGIN}/epg/dlhd.xml`],
      }),
    });
    expect(dlhd.res.status).toBe(201);
    expect(dlhd.data.playlist.epgUrls).toEqual([`${UPSTREAM_ORIGIN}/epg/dlhd.xml`]);
    const jpChannels = (await getChannels(jp.data.playlist.id)).data.items as any[];
    const dlhdChannels = (await getChannels(dlhd.data.playlist.id)).data.items as any[];
    const alphaSports = dlhdChannels.find((channel) => channel.name === "Alpha Sports");

    const list = await apiJson("/api/all-feed");
    expect(list.res.status).toBe(200);
    const all = list.data;
    expect(all.epgPath).toBe(`/all/${all.feedKey}.xml`);
    expect(all.epgGzipPath).toBe(`/all/${all.feedKey}.xml.gz`);
    expect(all.epg).toBeNull();
    expect((await apiJson("/api/all-feed/epg/refresh", { method: "POST" }, false)).res.status).toBe(401);

    const allM3u = await (await fetchFeed(all.path)).text();
    expect(allM3u.split("\n")[0]).toBe(`#EXTM3U url-tvg="${ORIGIN}${all.epgPath}"`);

    const guideRes = await fetchFeed(all.epgPath);
    expect(guideRes.status).toBe(200);
    expect(guideRes.headers.get("x-epg-channels")).toBe(String(jpChannels.length + dlhdChannels.length));
    expect(guideRes.headers.get("x-epg-matched")).toBe("6");
    expect(guideRes.headers.get("x-epg-programmes")).toBe("6");
    const xml = await guideRes.text();
    expect(xml).toContain("<title>Evening News</title>");
    expect(xml).toContain("<title>Alpha Live</title>");
    expect(xml).toContain('channel="101"');
    expect(xml).toContain("<title>Beta Bulletin</title>");
    expect(xml).toContain('channel="102"');
    expect(xml).toContain(`<channel id="${alphaSports.tvgId}">`);
    // Header check on the DaddyLive feed as well.
    const dlhdM3u = await (await fetchFeed(`/f/${dlhd.data.playlist.feedKey}/playlist.m3u`)).text();
    expect(dlhdM3u.split("\n")[0]).toBe(
      `#EXTM3U url-tvg="${ORIGIN}/f/${dlhd.data.playlist.feedKey}/epg.xml"`,
    );

    const refreshed = await apiJson("/api/all-feed/epg/refresh", { method: "POST" });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.data).toMatchObject({
      ok: true,
      path: all.epgPath,
      gzipPath: all.epgGzipPath,
      status: { totalChannels: jpChannels.length + dlhdChannels.length, matchedChannels: 6, programmes: 6 },
    });
    const listAfterRefresh = await apiJson("/api/all-feed");
    expect(listAfterRefresh.data.epg).toMatchObject({ matchedChannels: 6, version: refreshed.data.version });

    // Disabling a channel removes it from the combined guide.
    await apiJson(`/api/channels/${alphaSports.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    const afterDisable = await fetchFeed(all.epgPath);
    expect(afterDisable.headers.get("x-epg-channels")).toBe(String(jpChannels.length + dlhdChannels.length - 1));
    expect(afterDisable.headers.get("x-epg-matched")).toBe("5");
    const afterXml = await afterDisable.text();
    expect(afterXml).not.toContain('channel="101"');
    expect(afterXml).not.toContain("Alpha Live");
    expect(afterXml).toContain("Beta Bulletin");

    // Rotating the combined key invalidates the old guide URL and serves the new one.
    const rotated = await apiJson("/api/all-feed/rotate", { method: "POST" });
    expect(rotated.res.status).toBe(200);
    expect((await fetchFeed(all.epgPath)).status).toBe(404);
    expect((await fetchFeed(rotated.data.epgPath)).status).toBe(200);
    expect((await fetchFeed(all.epgGzipPath)).status).toBe(404);
    expect((await fetchFeed(rotated.data.epgGzipPath)).status).toBe(200);
  });
});

describe("instance config export/import", () => {
  it("exports a portable snapshot and restores playlists, channels, state, keys and EPG sources", async () => {
    const urlP = await createUrlPlaylist(`${UPSTREAM_ORIGIN}/playlist.m3u`, "jp", {
      name: "Export URL",
      epgUrls: [`${UPSTREAM_ORIGIN}/epg/guide.xml`],
    });
    expect(urlP.res.status).toBe(201);
    const textP = await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1 tvg-id="txt" group-title="Local",Text Channel\n${UPSTREAM_ORIGIN}/live/stream.ts\n`,
      "weur",
      { name: "Export Text" },
    );
    expect(textP.res.status).toBe(201);
    const pluginP = await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({
        plugin: "daddylive",
        name: "Export Plugin",
        region: "auto",
        options: { baseUrl: UPSTREAM_ORIGIN, server: "stream" },
      }),
    });
    expect(pluginP.res.status).toBe(201);

    const urlChannels = (await getChannels(urlP.data.playlist.id)).data.items as any[];
    const news = urlChannels.find((channel) => channel.name === "News One");
    const custom = await apiJson(`/api/channels/${news.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false, region: "kr" }),
    });
    expect(custom.res.status).toBe(200);

    const allBefore = await apiJson("/api/all-feed");
    expect(allBefore.res.status).toBe(200);

    // Export requires admin authentication.
    expect((await apiJson("/api/config/export", {}, false)).res.status).toBe(401);
    const exported = await apiJson("/api/config/export");
    expect(exported.res.status).toBe(200);
    expect(exported.res.headers.get("content-disposition")).toMatch(/attachment; filename="vantage-config-\d{4}-\d{2}-\d{2}\.json"/);
    const config = exported.data;
    expect(config).toMatchObject({
      format: "vantage-instance-config",
      version: 1,
    });
    expect(config.playlists).toHaveLength(3);
    expect(config.settings).toEqual({ allFeedKey: allBefore.data.feedKey });
    const exportedUrl = config.playlists.find((p: any) => p.id === urlP.data.playlist.id);
    const exportedText = config.playlists.find((p: any) => p.id === textP.data.playlist.id);
    const exportedPlugin = config.playlists.find((p: any) => p.id === pluginP.data.playlist.id);
    expect(exportedUrl).toMatchObject({
      name: "Export URL",
      sourceType: "url",
      sourceUrl: `${UPSTREAM_ORIGIN}/playlist.m3u`,
      feedKey: urlP.data.playlist.feedKey,
      region: "jp",
      epgUrls: [`${UPSTREAM_ORIGIN}/epg/guide.xml`],
    });
    expect(exportedUrl.channels).toHaveLength(6);
    expect(exportedUrl.channels.find((c: any) => c.id === news.id)).toMatchObject({
      enabled: false,
      regionOverride: "kr",
    });
    expect(exportedText).toMatchObject({
      sourceType: "text",
      sourceUrl: null,
      region: "weur",
    });
    expect(exportedText.sourceText).toContain("Text Channel");
    expect(exportedPlugin).toMatchObject({
      sourceType: "plugin",
      pluginId: "daddylive",
      pluginOptions: { baseUrl: UPSTREAM_ORIGIN, server: "stream" },
    });
    expect(exportedPlugin.channels).toHaveLength(10);
    // Deployment/env secrets are never part of the export.
    expect(exported.text).not.toMatch(/signing_secret|ADMIN_PASSWORD|SESSION_SECRET|DADDYLIVE_SOLVER_TOKEN/i);

    // Wipe/mutate the instance before importing.
    await apiJson(`/api/playlists/${urlP.data.playlist.id}`, { method: "DELETE" });
    await createTextPlaylist(
      `#EXTM3U\n#EXTINF:-1,Extra Channel\n${UPSTREAM_ORIGIN}/live/stream.ts\n`,
      "auto",
      { name: "Extra Temporary" },
    );
    const rotated = await apiJson("/api/all-feed/rotate", { method: "POST" });
    expect(rotated.data.feedKey).not.toBe(allBefore.data.feedKey);

    // Validation errors leave the current instance untouched.
    expect((await apiJson("/api/config/import", { method: "POST", body: JSON.stringify(config) }, false)).res.status).toBe(401);
    const wrongFormat = await apiJson("/api/config/import", {
      method: "POST",
      body: JSON.stringify({ ...config, format: "not-vantage" }),
    });
    expect(wrongFormat.res.status).toBe(400);
    expect((await apiJson("/api/playlists")).data.playlists).toHaveLength(3);

    const badChannel = JSON.parse(JSON.stringify(config));
    badChannel.playlists[0].channels[0].sourceUrl = "ftp://not-allowed.example/live.ts";
    const badImport = await apiJson("/api/config/import", { method: "POST", body: JSON.stringify(badChannel) });
    expect(badImport.res.status).toBe(400);
    expect(badImport.data.error).toMatch(/sourceUrl/i);
    const stillThere = (await apiJson("/api/playlists")).data.playlists as any[];
    expect(stillThere.map((p) => p.name)).toContain("Extra Temporary");

    // Import replaces the instance with the exported snapshot.
    const imported = await apiJson("/api/config/import", { method: "POST", body: JSON.stringify(config) });
    expect(imported.res.status).toBe(200);
    expect(imported.data).toMatchObject({
      ok: true,
      imported: {
        playlists: 3,
        channels: 17,
        allFeedKey: allBefore.data.feedKey,
      },
    });

    const restored = (await apiJson("/api/playlists")).data.playlists as any[];
    expect(restored).toHaveLength(3);
    expect(restored.map((p) => p.name).sort()).toEqual(["Export Plugin", "Export Text", "Export URL"]);
    const restoredUrl = restored.find((p) => p.id === urlP.data.playlist.id);
    expect(restoredUrl).toMatchObject({
      feedKey: urlP.data.playlist.feedKey,
      region: "jp",
      epgUrls: [`${UPSTREAM_ORIGIN}/epg/guide.xml`],
      channelCount: 6,
    });
    const restoredChannels = (await getChannels(restoredUrl.id)).data.items as any[];
    expect(restoredChannels.find((c) => c.id === news.id)).toMatchObject({
      enabled: false,
      regionOverride: "kr",
      sourceUrl: `${UPSTREAM_ORIGIN}/live/master.m3u8?token=abc`,
    });
    const restoredText = restored.find((p) => p.name === "Export Text");
    expect(restoredText).toMatchObject({ sourceType: "text", region: "weur", channelCount: 1 });
    const restoredPlugin = restored.find((p) => p.name === "Export Plugin");
    expect(restoredPlugin).toMatchObject({
      sourceType: "plugin",
      pluginId: "daddylive",
      pluginOptions: { baseUrl: UPSTREAM_ORIGIN, server: "stream" },
      channelCount: 10,
    });

    // Feed keys and channel state are live after import.
    const feed = await fetchFeed(`/f/${restoredUrl.feedKey}/playlist.m3u`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("x-channel-count")).toBe("5");
    expect(await (await fetchFeed(`/f/${restoredUrl.feedKey}/s/${news.id}?region=jp`)).status).toBe(404);
    const allAfter = await apiJson("/api/all-feed");
    expect(allAfter.data).toMatchObject({
      feedKey: allBefore.data.feedKey,
      enabledChannels: 16,
      totalChannels: 17,
      playlists: 3,
    });
    // The invalidated combined key from before the import no longer works.
    expect((await fetchFeed(rotated.data.path)).status).toBe(404);
  });

  it("rejects malformed config snapshots with clear 400 errors", async () => {
    const base = {
      format: "vantage-instance-config",
      version: 1,
      settings: { allFeedKey: null },
      playlists: [
        {
          id: "p_test",
          name: "Test",
          feedKey: "fk_" + "A".repeat(43),
          sourceType: "url",
          sourceUrl: `${UPSTREAM_ORIGIN}/playlist.m3u`,
          sourceText: null,
          pluginId: null,
          pluginOptions: {},
          region: "jp",
          fallbackRegions: [],
          userAgent: null,
          referer: null,
          epgUrls: [],
          channels: [],
        },
      ],
    };
    const cases: Array<[unknown, RegExp]> = [
      [{ ...base, version: 99 }, /version/i],
      [{ ...base, playlists: "nope" }, /playlists/i],
      [{ ...base, playlists: [{ ...base.playlists[0], sourceType: "text" }] }, /sourceText/i],
      [{ ...base, playlists: [{ ...base.playlists[0], pluginId: "missing" }] }, /unknown plugin/i],
      [{ ...base, playlists: [{ ...base.playlists[0], region: "mars" }] }, /region/i],
      [
        {
          ...base,
          playlists: [
            { ...base.playlists[0], id: "p_dup" },
            { ...base.playlists[0], id: "p_dup", feedKey: "fk_" + "B".repeat(43) },
          ],
        },
        /Duplicate playlist id/i,
      ],
      [
        {
          ...base,
          playlists: [
            {
              ...base.playlists[0],
              channels: [
                {
                  id: "c_1",
                  name: "One",
                  groupTitle: "",
                  sourceUrl: `${UPSTREAM_ORIGIN}/live/stream.ts`,
                },
                {
                  id: "c_1",
                  name: "Two",
                  groupTitle: "",
                  sourceUrl: `${UPSTREAM_ORIGIN}/live/stream.ts`,
                },
              ],
            },
          ],
        },
        /Duplicate channel id/i,
      ],
    ];
    for (const [body, pattern] of cases) {
      const res = await apiJson("/api/config/import", { method: "POST", body: JSON.stringify(body) });
      expect(res.res.status).toBe(400);
      expect(res.data.error).toMatch(pattern);
    }
  });
});

describe("plugins (DaddyLive)", () => {
  async function createDaddyPlaylist(extra: Record<string, unknown> = {}): Promise<ApiResult> {
    return await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({
        plugin: "daddylive",
        name: "DaddyLive Test",
        region: "auto",
        options: { baseUrl: UPSTREAM_ORIGIN, server: "stream" },
        ...extra,
      }),
    });
  }

  function byName(items: any[], name: string): any {
    const channel = items.find((item) => item.name === name);
    expect(channel, `channel ${name}`).toBeTruthy();
    return channel;
  }

  async function setupPlaylist(): Promise<{ playlist: any; items: any[] }> {
    const created = await createDaddyPlaylist();
    expect(created.res.status).toBe(201);
    const items = (await getChannels(created.data.playlist.id)).data.items as any[];
    return { playlist: created.data.playlist, items };
  }

  it("exposes installed plugins and creates a validated plugin playlist", async () => {
    const list = await apiJson("/api/plugins");
    expect(list.res.status).toBe(200);
    const plugin = list.data.plugins.find((item: any) => item.id === "daddylive");
    expect(plugin).toMatchObject({
      id: "daddylive",
      name: "DaddyLive",
      providesChannels: true,
      handlesStreams: true,
    });
    expect(plugin.options.map((option: any) => option.key)).toEqual(["server", "baseUrl"]);
    expect((await apiJson("/api/plugins", {}, false)).res.status).toBe(401);

    const created = await createDaddyPlaylist();
    expect(created.res.status).toBe(201);
    expect(created.data.imported).toBe(10);
    expect(created.data.egress).toMatchObject({ region: "auto" });
    expect(created.data.playlist).toMatchObject({
      name: "DaddyLive Test",
      sourceType: "plugin",
      sourceUrl: null,
      pluginId: "daddylive",
      pluginOptions: { baseUrl: UPSTREAM_ORIGIN, server: "stream" },
      channelCount: 10,
      region: "auto",
    });

    const p = created.data.playlist;
    const items = (await getChannels(p.id)).data.items as any[];
    expect(items.map((item) => item.name)).toEqual([
      "Offline Channel",
      "Alpha Sports",
      "Cast Sports",
      "Challenge Sports",
      "Clappr Sports",
      "Relay Sports",
      "Solver Sports",
      "Beta News",
      "Retry News",
      "Big Brother Live",
    ]);
    expect(items.map((item) => item.groupTitle)).toEqual([
      "Entertainment - USA Cable",
      "Sports - International",
      "Sports - International",
      "Sports - International",
      "Sports - International",
      "Sports - International",
      "Sports - International",
      "News & Weather",
      "News & Weather",
      "Live Cams - Big Brother",
    ]);
    const alpha = byName(items, "Alpha Sports");
    expect(alpha.sourceUrl).toBe("plugin://daddylive/channel/101?server=stream");
    expect(alpha.enabled).toBe(true);
    expect(alpha.effectiveRegion).toBe("auto");
    expect(await upstreamLog("/24-7-channels.php")).toHaveLength(1);

    // Feed and combined feed expose plugin channels through the normal relay URLs.
    const feed = await fetchFeed(`/f/${p.feedKey}/playlist.m3u`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("x-channel-count")).toBe("10");
    expect(await feed.text()).toContain(`/f/${p.feedKey}/s/${alpha.id}?region=auto`);
    const allFeed = await apiJson("/api/all-feed");
    expect(allFeed.data).toMatchObject({ enabledChannels: 10, totalChannels: 10, playlists: 1 });
    expect(await (await fetchFeed(allFeed.data.path)).text()).toContain(`/f/${p.feedKey}/s/${alpha.id}?region=auto`);

    // Validation failures.
    const unknown = await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({ plugin: "missing" }),
    });
    expect(unknown.res.status).toBe(400);
    expect(unknown.data.error).toMatch(/Unknown plugin/);
    const badServer = await createDaddyPlaylist({ options: { baseUrl: UPSTREAM_ORIGIN, server: "bogus" } });
    expect(badServer.res.status).toBe(400);
    expect(badServer.data.error).toMatch(/Invalid value/);
    const badUrl = await createDaddyPlaylist({ options: { baseUrl: "ftp://example.com" } });
    expect(badUrl.res.status).toBe(400);
    const mixed = await apiJson("/api/playlists", {
      method: "POST",
      body: JSON.stringify({ plugin: "daddylive", url: `${UPSTREAM_ORIGIN}/playlist.m3u` }),
    });
    expect(mixed.res.status).toBe(400);
    const optionsPatch = await apiJson(`/api/playlists/${p.id}`, {
      method: "PATCH",
      body: JSON.stringify({ pluginOptions: { server: "cast" } }),
    });
    expect(optionsPatch.res.status).toBe(400);

    // Plugin playlist settings (name/region) still update normally.
    const renamed = await apiJson(`/api/playlists/${p.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed DLHD", region: "weur" }),
    });
    expect(renamed.res.status).toBe(200);
    expect(renamed.data.playlist).toMatchObject({ name: "Renamed DLHD", region: "weur", sourceType: "plugin" });
  });

  it("relays a dembed HLS stream, minting playlist tokens and signing children", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const alpha = byName(items, "Alpha Sports");

    const head = await fetchFeed(`/f/${p.feedKey}/s/${alpha.id}?region=auto`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("mpegurl");
    expect(head.headers.get("x-stream-kind")).toBe("hls");
    expect(await head.text()).toBe("");

    const masterRes = await fetchFeed(`/f/${p.feedKey}/s/${alpha.id}?region=auto`);
    expect(masterRes.status).toBe(200);
    expect(masterRes.headers.get("content-type")).toContain("mpegurl");
    expect(masterRes.headers.get("x-stream-kind")).toBe("hls");
    expect(masterRes.headers.get("x-proxy-region")).toBe("auto");
    expect(masterRes.headers.get("access-control-allow-origin")).toBe("*");
    const master = await masterRes.text();
    expect(master).toContain("#EXT-X-STREAM-INF");
    const variantUrls = extractProxyUrls(master);
    expect(variantUrls).toHaveLength(1);
    expect(decodeTarget(variantUrls[0]!)).toBe(`${UPSTREAM_ORIGIN}/cdn/dembed/variant.m3u8`);

    const variantRes = await fetchFeed(variantUrls[0]!);
    expect(variantRes.status).toBe(200);
    const variant = await variantRes.text();
    expect(variant).not.toContain("#EXT-X-PROGRAM-DATE-TIME");
    const segUrls = extractProxyUrls(variant);
    expect(segUrls).toHaveLength(3);
    expect(segUrls.map((url) => decodeTarget(url))).toEqual([
      `${UPSTREAM_ORIGIN}/cdn/dembed/seg1.ts`,
      `${UPSTREAM_ORIGIN}/cdn/dembed/seg2.ts`,
      `${UPSTREAM_ORIGIN}/cdn/dembed/seg3.ts`,
    ]);

    const segRes = await fetchFeed(segUrls[0]!);
    expect(segRes.status).toBe(200);
    expect(segRes.headers.get("content-type")).toBe("video/mp2t");
    expect(segRes.headers.get("x-stream-kind")).toBe("mpegts");
    expect(segRes.headers.get("access-control-allow-origin")).toBe("*");
    const segBytes = new Uint8Array(await segRes.arrayBuffer());
    expect(segBytes[0]).toBe(0x47);
    expect(new TextDecoder().decode(segBytes.slice(4, 9))).toBe("DEMB1");

    // Resolution fetched the player page and embed exactly once and used the
    // right referers; upstream rule headers are applied on playlist fetches.
    const playerLogs = await upstreamLog("/stream/stream-101.php");
    expect(playerLogs).toHaveLength(1);
    expect(playerLogs[0]!.headers["referer"]).toBe(`${UPSTREAM_ORIGIN}/watch.php?id=101`);
    expect(playerLogs[0]!.headers["user-agent"]).toMatch(/Chrome/);
    const embedLogs = await upstreamLog("/embed/dembed-101.html");
    expect(embedLogs).toHaveLength(1);
    expect(embedLogs[0]!.headers["referer"]).toBe(`${UPSTREAM_ORIGIN}/stream/stream-101.php`);

    const tokenLogs = await upstreamLog("/api/playlist-token");
    expect(tokenLogs.length).toBeGreaterThanOrEqual(1);
    expect(tokenLogs[0]!.url).toContain("slug=slug101");
    expect(String(tokenLogs[0]!.headers["origin"])).toBe(UPSTREAM_ORIGIN);
    expect(String(tokenLogs[0]!.headers["referer"])).toBe(`${UPSTREAM_ORIGIN}/embed/dembed-101.html`);

    const variantLogs = await upstreamLog("/cdn/dembed/variant.m3u8");
    expect(variantLogs.length).toBeGreaterThanOrEqual(1);
    expect(variantLogs[0]!.url).toMatch(/[?&]t=dembed-tok-/);
    expect(String(variantLogs[0]!.headers["referer"])).toBe(`${UPSTREAM_ORIGIN}/embed/dembed-101.html`);
    expect(String(variantLogs[0]!.headers["origin"])).toBe(UPSTREAM_ORIGIN);
  });

  it("refetches stub playlists and unwraps WebP / PNG polyglot segments", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const beta = byName(items, "Beta News");

    const res = await fetchFeed(`/f/${p.feedKey}/s/${beta.id}?region=auto`);
    expect(res.status).toBe(200);
    const playlist = await res.text();
    const segUrls = extractProxyUrls(playlist);
    expect(segUrls.map((url) => decodeTarget(url))).toEqual([
      `${UPSTREAM_ORIGIN}/cdn/tiestep/seg-plain.ts`,
      `${UPSTREAM_ORIGIN}/cdn/tiestep/seg-webp.ts`,
      `${UPSTREAM_ORIGIN}/cdn/tiestep/seg-png.ts`,
    ]);
    // First playlist response was a one-entry stub; the plugin refetched once.
    expect(await upstreamLog("/cdn/tiestep/stream.m3u8")).toHaveLength(2);

    const fetchSeg = async (index: number, expectedLabel: string) => {
      const segRes = await fetchFeed(segUrls[index]!);
      expect(segRes.status).toBe(200);
      expect(segRes.headers.get("content-type")).toBe("video/mp2t");
      expect(segRes.headers.get("x-stream-kind")).toBe("mpegts");
      const bytes = new Uint8Array(await segRes.arrayBuffer());
      expect(bytes[0]).toBe(0x47);
      expect(new TextDecoder().decode(bytes.slice(4, 9))).toBe(expectedLabel);
    };
    await fetchSeg(0, "PLAIN");
    await fetchSeg(1, "WEBP1");
    await fetchSeg(2, "PNGIX");

    const webpLogs = await upstreamLog("/cdn/tiestep/seg-webp.ts");
    expect(webpLogs).toHaveLength(1);
    const pngLogs = await upstreamLog("/cdn/tiestep/seg-png.ts");
    expect(pngLogs).toHaveLength(1);
  });

  it("falls back through player servers when the preferred one fails and reuses the promoted session", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const castSports = byName(items, "Cast Sports");

    const res = await fetchFeed(`/f/${p.feedKey}/s/${castSports.id}?region=auto`);
    expect(res.status).toBe(200);
    const master = await res.text();
    expect(master).toContain("#EXT-X-STREAM-INF");
    const variantUrls = extractProxyUrls(master);
    expect(variantUrls).toHaveLength(1);
    expect(decodeTarget(variantUrls[0]!)).toBe(`${UPSTREAM_ORIGIN}/cdn/cast103/variant.m3u8`);

    const variantRes = await fetchFeed(variantUrls[0]!);
    expect(variantRes.status).toBe(200);
    const segUrls = extractProxyUrls(await variantRes.text());
    expect(segUrls.map((url) => decodeTarget(url))).toEqual([
      `${UPSTREAM_ORIGIN}/cdn/cast103/seg-a.ts`,
      `${UPSTREAM_ORIGIN}/cdn/cast103/seg-b.ts`,
    ]);
    const segA = await fetchFeed(segUrls[0]!);
    expect(segA.status).toBe(200);
    const segBytes = new Uint8Array(await segA.arrayBuffer());
    expect(new TextDecoder().decode(segBytes.slice(4, 9))).toBe("CASTA");

    // stream page (no iframe) failed, cast player page + embed succeeded.
    expect(await upstreamLog("/stream/stream-103.php")).toHaveLength(1);
    expect(await upstreamLog("/cast/stream-103.php")).toHaveLength(1);
    expect(await upstreamLog("/embed/cast-103.html")).toHaveLength(1);
    const masterLogs = await upstreamLog("/cdn/cast103/master.m3u8");
    expect(masterLogs).toHaveLength(1);
    expect(String(masterLogs[0]!.headers["referer"])).toBe(`${UPSTREAM_ORIGIN}/embed/cast-103.html`);
    expect(String(masterLogs[0]!.headers["origin"])).toBe(UPSTREAM_ORIGIN);

    // Second primary request reuses the promoted session stored under the
    // preferred player key: no extra player/embed fetches.
    const again = await fetchFeed(`/f/${p.feedKey}/s/${castSports.id}?region=auto`);
    expect(again.status).toBe(200);
    expect(await upstreamLog("/stream/stream-103.php")).toHaveLength(1);
    expect(await upstreamLog("/cast/stream-103.php")).toHaveLength(1);
    expect(await upstreamLog("/embed/cast-103.html")).toHaveLength(1);
    expect(await upstreamLog("/cdn/cast103/master.m3u8")).toHaveLength(2);
  });

  it("refreshes the session and retries once when the upstream rejects a playlist", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const retry = byName(items, "Retry News");

    const res = await fetchFeed(`/f/${p.feedKey}/s/${retry.id}?region=auto`);
    expect(res.status).toBe(200);
    const segUrls = extractProxyUrls(await res.text());
    expect(segUrls).toHaveLength(6);
    const playlistLogs = await upstreamLog("/cdn/retry/stream.m3u8");
    // One rejection per auto-route relay candidate, then one success after the
    // session refresh re-resolves the cached embed.
    expect(playlistLogs).toHaveLength(4);
    // Initial full resolve + cached-embed refresh after the 403.
    expect(await upstreamLog("/stream/stream-106.php")).toHaveLength(1);
    expect(await upstreamLog("/embed/retry-106.html")).toHaveLength(2);

    const seg = await fetchFeed(segUrls[0]!);
    expect(seg.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await seg.arrayBuffer()).slice(4, 9))).toBe("RETRY");
  });

  it("decrypts hub configs and streams WebM sessions directly", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const bb = byName(items, "Big Brother Live");

    const res = await fetchFeed(`/f/${p.feedKey}/s/${bb.id}?region=auto`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/webm");
    expect(res.headers.get("x-stream-kind")).toBe("video");
    expect(res.headers.get("x-proxy-region")).toBe("auto");
    const body = await res.text();
    expect(body.startsWith("WEBM-DATA-")).toBe(true);
    expect(body.length).toBeGreaterThan(512);

    const head = await fetchFeed(`/f/${p.feedKey}/s/${bb.id}?region=auto`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("video/webm");
    expect(await head.text()).toBe("");

    for (const server of ["stream", "cast", "watch", "plus", "casting", "player", "hub"]) {
      expect(await upstreamLog(`/${server}/stream-107.php`)).toHaveLength(1);
    }
    expect(await upstreamLog("/embed/hub-107.html")).toHaveLength(1);
  });

  it("follows nested iframes into a Clappr JSON config and relays .js-named TS segments", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const clappr = byName(items, "Clappr Sports");

    const res = await fetchFeed(`/f/${p.feedKey}/s/${clappr.id}?region=auto`);
    expect(res.status).toBe(200);
    const segUrls = extractProxyUrls(await res.text());
    expect(segUrls).toHaveLength(6);
    expect(segUrls.map((url) => decodeTarget(url))).toEqual(
      Array.from({ length: 6 }, (_, i) => `${UPSTREAM_ORIGIN}/cdn/clappr/108-seg-${i + 1}.js`),
    );

    // stream + cast + plus pages have no embed; casting leads through two
    // iframes (ldclive -> clappr CONFIG) to the stream.
    expect(await upstreamLog("/stream/stream-108.php")).toHaveLength(1);
    expect(await upstreamLog("/cast/stream-108.php")).toHaveLength(1);
    expect(await upstreamLog("/plus/stream-108.php")).toHaveLength(1);
    expect(await upstreamLog("/casting/stream-108.php")).toHaveLength(1);
    expect(await upstreamLog("/embed/ldclive-108.html")).toHaveLength(1);
    expect(await upstreamLog("/embed/clappr-108.html")).toHaveLength(1);
    const playlistLogs = await upstreamLog("/cdn/clappr/index.m3u8");
    expect(playlistLogs).toHaveLength(1);
    expect(String(playlistLogs[0]!.headers["referer"])).toBe(`${UPSTREAM_ORIGIN}/embed/clappr-108.html`);

    const seg = await fetchFeed(segUrls[0]!);
    expect(seg.status).toBe(200);
    expect(seg.headers.get("content-type")).toBe("video/mp2t");
    expect(seg.headers.get("x-stream-kind")).toBe("mpegts");
    const segBytes = new Uint8Array(await seg.arrayBuffer());
    expect(segBytes[0]).toBe(0x47);
    expect(new TextDecoder().decode(segBytes.slice(4, 9))).toBe("CLAP1");
  });

  it("uses the browser solver for Turnstile-gated dembed tokens, encrypted playlists and challenged pages", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const solverSports = byName(items, "Solver Sports");
    const challengeSports = byName(items, "Challenge Sports");

    const res = await fetchFeed(`/f/${p.feedKey}/s/${solverSports.id}?region=auto`);
    expect(res.status).toBe(200);
    const master = await res.text();
    expect(master).toContain("#EXT-X-STREAM-INF");
    const variantUrls = extractProxyUrls(master);
    expect(variantUrls).toHaveLength(1);
    expect(decodeTarget(variantUrls[0]!)).toBe(`${UPSTREAM_ORIGIN}/gated/cdn/dembed/variant.m3u8`);

    const variantRes = await fetchFeed(variantUrls[0]!);
    expect(variantRes.status).toBe(200);
    const segUrls = extractProxyUrls(await variantRes.text());
    expect(segUrls.map((url) => decodeTarget(url))).toEqual([
      `${UPSTREAM_ORIGIN}/gated/cdn/dembed/seg1.ts`,
      `${UPSTREAM_ORIGIN}/gated/cdn/dembed/seg2.ts`,
      `${UPSTREAM_ORIGIN}/gated/cdn/dembed/seg3.ts`,
    ]);

    const segRes = await fetchFeed(segUrls[0]!);
    expect(segRes.status).toBe(200);
    expect(segRes.headers.get("content-type")).toBe("video/mp2t");
    const segBytes = new Uint8Array(await segRes.arrayBuffer());
    expect(segBytes[0]).toBe(0x47);
    expect(new TextDecoder().decode(segBytes.slice(4, 9))).toBe("SOLV1");

    // Direct token mint was attempted through each auto-route relay candidate
    // (all rejected by the Turnstile gate), then the solver minted a cached
    // token carrying the segment key; master, variant and segment all relayed.
    expect(await upstreamLog("/gated/api/playlist-token")).toHaveLength(3);
    const calls = await solverLog();
    const tokenCalls = calls.filter((call) => call.cmd === "daddylive.playlistToken");
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]!.body).toMatchObject({
      pageUrl: `${UPSTREAM_ORIGIN}/stream/stream-109.php`,
      targetUrl: `${UPSTREAM_ORIGIN}/gated/api/playlist-token?slug=slug109`,
    });
    expect(tokenCalls[0]!.headers.authorization).toBe(`Bearer ${TEST_SOLVER_TOKEN}`);
    const fetchCalls = calls.filter((call) => call.cmd === "daddylive.fetch");
    expect(fetchCalls.length).toBeGreaterThanOrEqual(3);
    expect(
      fetchCalls.some(
        (call) =>
          String(call.body.url).includes("/gated/cdn/dembed/index.m3u8") &&
          String(call.body.url).includes("t=solver-tok-"),
      ),
    ).toBe(true);
    expect(fetchCalls[0]!.body.pageUrl).toBe(`${UPSTREAM_ORIGIN}/stream/stream-109.php`);
    expect(fetchCalls.every((call) => call.headers.authorization === `Bearer ${TEST_SOLVER_TOKEN}`)).toBe(true);

    // Reset the per-origin solver-required cache so the next channel's direct
    // 403 is attempted first (separate real origins would not share it).
    resetSolverCache();
    const challengeRes = await fetchFeed(`/f/${p.feedKey}/s/${challengeSports.id}?region=auto`);
    expect(challengeRes.status).toBe(200);
    const challengeText = await challengeRes.text();
    expect(challengeText).toContain("#EXTM3U");
    expect(challengeText).toContain("#EXT-X-TARGETDURATION");
    const playerLogs = await upstreamLog("/stream/stream-110.php");
    // Three direct auto-route relay candidates were rejected, then the solver
    // raw fetch succeeded.
    expect(playerLogs).toHaveLength(4);
    expect(playerLogs.filter((entry) => entry.headers["x-solver-fetch"] === "1")).toHaveLength(1);
    const afterCalls = await solverLog();
    const rawPageCalls = afterCalls.filter(
      (call) => call.cmd === "daddylive.fetch" && call.body.url === `${UPSTREAM_ORIGIN}/stream/stream-110.php`,
    );
    expect(rawPageCalls).toHaveLength(1);
    expect(rawPageCalls[0]!.body.pageUrl).toBe(`${UPSTREAM_ORIGIN}/stream/stream-110.php`);
    expect(rawPageCalls[0]!.headers.authorization).toBe(`Bearer ${TEST_SOLVER_TOKEN}`);
  });

  it("relays blocked embeds, playlists and segments through the solver for non-dembed players", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const relay = byName(items, "Relay Sports");
    resetSolverCache();

    const res = await fetchFeed(`/f/${p.feedKey}/s/${relay.id}?region=auto`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("mpegurl");
    const playlist = await res.text();
    const segUrls = extractProxyUrls(playlist);
    expect(segUrls).toHaveLength(6);
    expect(segUrls.map((url) => decodeTarget(url))).toEqual(
      Array.from({ length: 6 }, (_, i) => `${UPSTREAM_ORIGIN}/cdn/relay111/seg.ts?i=${i + 1}`),
    );

    const seg = await fetchFeed(segUrls[0]!);
    expect(seg.status).toBe(200);
    expect(seg.headers.get("content-type")).toBe("video/mp2t");
    const segBytes = new Uint8Array(await seg.arrayBuffer());
    expect(segBytes[0]).toBe(0x47);
    expect(new TextDecoder().decode(segBytes.slice(4, 9))).toBe("RELAY");

    const embedLogs = await upstreamLog("/embed/relay-111.html");
    // Three direct auto-route relay candidates were rejected, then the solver
    // raw fetch succeeded.
    expect(embedLogs).toHaveLength(4);
    expect(embedLogs.filter((entry) => entry.headers["x-solver-fetch"] === "1")).toHaveLength(1);

    const calls = (await solverLog()).filter((call) => call.cmd === "daddylive.fetch");
    const embedCall = calls.find((call) => call.body.url === `${UPSTREAM_ORIGIN}/embed/relay-111.html`);
    expect(embedCall).toBeTruthy();
    expect(embedCall!.body.pageUrl).toBe(`${UPSTREAM_ORIGIN}/embed/relay-111.html`);
    const playlistCall = calls.find((call) =>
      String(call.body.url).startsWith(`${UPSTREAM_ORIGIN}/cdn/relay111/stream.m3u8`),
    );
    expect(playlistCall).toBeTruthy();
    expect(playlistCall!.body.pageUrl).toBe(`${UPSTREAM_ORIGIN}/stream/stream-111.php`);
    const segCall = calls.find((call) =>
      String(call.body.url).startsWith(`${UPSTREAM_ORIGIN}/cdn/relay111/seg.ts`),
    );
    expect(segCall).toBeTruthy();
    expect(segCall!.body.pageUrl).toBe(`${UPSTREAM_ORIGIN}/stream/stream-111.php`);
    expect(calls.every((call) => call.headers.authorization === `Bearer ${TEST_SOLVER_TOKEN}`)).toBe(true);
  });

  it("reports failures cleanly when every player fails, probes, disables and refreshes", async () => {
    const { playlist: p, items } = await setupPlaylist();
    const offline = byName(items, "Offline Channel");
    const alpha = byName(items, "Alpha Sports");

    const failed = await fetchFeed(`/f/${p.feedKey}/s/${offline.id}?region=auto`);
    expect(failed.status).toBe(502);
    const failedText = await failed.text();
    expect(failedText).toMatch(/No DaddyLive player could start channel 104/);
    expect(failedText).toMatch(/PLAYER 1 \(stream\)/);
    expect(failedText).toMatch(/PLAYER 2 \(cast\)/);
    expect(failedText).toMatch(/no embed iframe on .* page/);
    const failedProbe = await apiJson(`/api/playlists/${p.id}/channels/${offline.id}/probe?region=auto`);
    expect(failedProbe.res.status).toBe(502);
    expect(failedProbe.data.error).toMatch(/No DaddyLive player could start channel 104/);

    const probe = await apiJson(`/api/playlists/${p.id}/channels/${alpha.id}/probe?region=auto`);
    expect(probe.res.status).toBe(200);
    expect(probe.data).toMatchObject({ ok: true, kind: "hls", region: "auto" });

    // Disable: hidden from the feed, stream returns 404.
    const disabled = await apiJson(`/api/channels/${alpha.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(disabled.res.status).toBe(200);
    expect(disabled.data.channel.enabled).toBe(false);
    expect((await fetchFeed(`/f/${p.feedKey}/s/${alpha.id}?region=auto`)).status).toBe(404);
    expect((await fetchFeed(`/f/${p.feedKey}/playlist.m3u`)).headers.get("x-channel-count")).toBe("9");

    // Refresh keeps channel ids and the disabled state.
    const refreshed = await apiJson(`/api/playlists/${p.id}/refresh`, { method: "POST" });
    expect(refreshed.res.status).toBe(200);
    expect(refreshed.data.imported).toBe(10);
    const afterRefresh = (await getChannels(p.id)).data.items as any[];
    expect(byName(afterRefresh, "Alpha Sports")).toMatchObject({ id: alpha.id, enabled: false });

    // Re-enable with a region override and relay through that region.
    await apiJson(`/api/channels/${alpha.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true, region: "weur" }),
    });
    const regionRes = await fetchFeed(`/f/${p.feedKey}/s/${alpha.id}?region=weur`);
    expect(regionRes.status).toBe(200);
    expect(regionRes.headers.get("x-proxy-region")).toBe("weur");
    expect(regionRes.headers.get("x-stream-kind")).toBe("hls");
  });
});

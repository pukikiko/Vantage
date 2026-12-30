import { describe, expect, it } from "vitest";
import { rewriteManifest, resolveHlsReference } from "../src/hls";
import {
  checkHttpUrl,
  fromBase64Url,
  timingSafeEqualString,
  toBase64Url,
  truncateUtf8,
  isPrivateHost,
} from "../src/http";
import {
  buildCombinedOutputM3U,
  buildOutputM3U,
  looksLikeHtml,
  parseM3U,
  suggestPlaylistName,
  type ParsedChannel,
} from "../src/m3u";
import { renderLoginPage } from "../src/login";
import {
  READ_AHEAD_DEFAULT_BYTES,
  READ_AHEAD_MAX_BYTES,
  READ_AHEAD_MIN_BYTES,
  readAheadLimitFor,
  readAheadStream,
} from "../src/streamBuffer";
import {
  buildRegionOrder,
  isRegionId,
  normalizeFallbackRegions,
  parseStoredFallbacks,
  REGIONS,
} from "../src/regions";

describe("parseM3U", () => {
  const base = "https://provider.example/lists/main.m3u";
  const sample = `\uFEFF#EXTM3U
#EXTINF:-1 tvg-id="news.jp" tvg-name="News JP" tvg-logo="https://img.example/news.png" group-title="News, Live",News One, Tokyo
https://cdn.example/live/news.m3u8?token=abc
#EXTVLCOPT:http-user-agent=CustomUA/1.0
#EXTINF:-1 group-title='Sports',Sports "Center"
#EXTVLCOPT:http-referrer=https://ref.example/watch
/relative/sports.ts
#EXTGRP:Radio
#EXTHTTP:{"User-Agent":"JsonUA/3.0","Referer":"https://json.example/"}
#EXTINF:-1,Radio One
streams/radio.m3u8
#EXTINF:-1,Unsupported Scheme
rtmp://unsupported.example/live
#EXTINF:-1,Bad URL
http://[invalid
#EXTINF:-1,Bare
https://cdn.example/bare.ts
`;
  const { channels, skipped } = parseM3U(sample, { baseUrl: base, allowPrivateHosts: false });

  it("parses extended attributes, display names with commas and relative URLs", () => {
    expect(channels).toHaveLength(4);
    expect(channels[0]).toMatchObject({
      name: "News One, Tokyo",
      groupTitle: "News, Live",
      tvgId: "news.jp",
      tvgName: "News JP",
      tvgLogo: "https://img.example/news.png",
      url: "https://cdn.example/live/news.m3u8?token=abc",
      userAgent: null,
      referer: null,
    });
    expect(channels[1]).toMatchObject({
      name: 'Sports "Center"',
      groupTitle: "Sports",
      url: "https://provider.example/relative/sports.ts",
      userAgent: "CustomUA/1.0",
      referer: "https://ref.example/watch",
    });
    expect(channels[2]).toMatchObject({
      name: "Radio One",
      groupTitle: "Radio",
      url: "https://provider.example/lists/streams/radio.m3u8",
      userAgent: "JsonUA/3.0",
      referer: "https://json.example/",
    });
    expect(channels[3]).toMatchObject({
      name: "Bare",
      groupTitle: "",
      url: "https://cdn.example/bare.ts",
      userAgent: null,
      referer: null,
    });
    expect(skipped).toBe(2);
  });

  it("reads http-referrer / http-user-agent attributes from #EXTINF (iptv-org style)", () => {
    const parsed = parseM3U(`#EXTM3U
#EXTINF:-1 tvg-id="CGNTVJapan.jp@SD" tvg-logo="https://i.imgur.com/5LNZeVq.png" http-referrer="http://japan.cgntv.net/HD_player_jp.html" group-title="Religious",CGNTV Japan (1080p)
#EXTVLCOPT:http-referrer=http://override.example/player
https://d2p4mrcwl6ly4.cloudfront.net/out/v1/live.m3u8
#EXTINF:-1 http-user-agent="Agent/2.0" http-referrer="https://ref.example/a",Attr Only
#EXTGRP:News
https://cdn.example/b.m3u8
`, { allowPrivateHosts: false });
    expect(parsed.channels[0]).toMatchObject({
      name: "CGNTV Japan (1080p)",
      groupTitle: "Religious",
      tvgId: "CGNTVJapan.jp@SD",
      referer: "http://override.example/player",
      userAgent: null,
    });
    expect(parsed.channels[1]).toMatchObject({
      name: "Attr Only",
      groupTitle: "News",
      referer: "https://ref.example/a",
      userAgent: "Agent/2.0",
    });
  });

  it("handles minimal lists, missing names and rejects unsupported schemes", () => {
    const parsed = parseM3U(`#EXTM3U
#EXTINF:-1,Channel A
rtsp://cam.example/stream
#EXTINF:-1 tvg-name="Fallback Name"
https://ok.example/live
https://bare.example/other.ts
`, { allowPrivateHosts: true });
    expect(parsed.skipped).toBe(1);
    expect(parsed.channels).toHaveLength(2);
    expect(parsed.channels[0]?.name).toBe("Fallback Name");
    expect(parsed.channels[0]?.url).toBe("https://ok.example/live");
    expect(parsed.channels[1]?.name).toBe("other.ts");
  });

  it("rejects private channel hosts unless explicitly allowed", () => {
    const text = `#EXTM3U\n#EXTINF:-1,Local\nhttp://192.168.1.50/live.m3u8\n`;
    expect(parseM3U(text).channels).toHaveLength(0);
    expect(parseM3U(text, { allowPrivateHosts: true }).channels).toHaveLength(1);
  });

  it("detects HTML and suggests names", () => {
    expect(looksLikeHtml(" <!DOCTYPE html><html>")).toBe(true);
    expect(looksLikeHtml("#EXTM3U\n")).toBe(false);
    expect(suggestPlaylistName("https://iptv-org.github.io/iptv/countries/jp.m3u")).toBe("Jp");
    expect(suggestPlaylistName("https://provider.example/get.php?user=x")).toBe("provider.example");
    expect(suggestPlaylistName("https://provider.example/lists/japan-tv.m3u8")).toBe("Japan Tv");
  });
});

describe("buildOutputM3U", () => {
  const channels: ParsedChannel[] = [
    {
      name: 'News "One"\nLine',
      groupTitle: 'News "Live"',
      tvgId: "news.jp",
      tvgName: "News JP",
      tvgLogo: "https://img.example/a.png",
      url: "https://upstream.example/a.m3u8",
      userAgent: null,
      referer: null,
    },
    {
      name: "Sports",
      groupTitle: "",
      tvgId: null,
      tvgName: null,
      tvgLogo: null,
      url: "https://upstream.example/b.ts",
      userAgent: null,
      referer: null,
    },
  ];
  const mapped = channels.map((channel, index) => ({
    id: `c_${index}`,
    name: channel.name,
    groupTitle: channel.groupTitle,
    tvgId: channel.tvgId,
    tvgName: channel.tvgName,
    tvgLogo: channel.tvgLogo,
    regionOverride: index === 1 ? "kr" : null,
  }));

  it("builds a player-ready playlist with feed-key stream URLs and forced region override", () => {
    const output = buildOutputM3U({
      origin: "https://relay.example",
      feedKey: "fk_testkey1234567890",
      playlistRegion: "jp",
      channels: mapped,
    });
    const lines = output.trim().split("\n");
    expect(lines[0]).toBe("#EXTM3U");
    expect(lines[1]).toContain('tvg-id="news.jp"');
    expect(lines[1]).toContain('tvg-name="News JP"');
    expect(lines[1]).toContain('group-title="News \'Live\'"');
    expect(lines[1]).not.toContain("\n");
    expect(lines[1]!.endsWith(",News \"One\" Line")).toBe(true);
    expect(lines[2]).toBe("https://relay.example/f/fk_testkey1234567890/s/c_0?region=jp");
    expect(lines[4]).toBe("https://relay.example/f/fk_testkey1234567890/s/c_1?region=kr");

    const forced = buildOutputM3U({
      origin: "https://relay.example",
      feedKey: "fk_testkey1234567890",
      playlistRegion: "jp",
      channels: mapped,
      regionOverride: "auto",
    });
    expect(forced).toContain("/s/c_0?region=auto");
    expect(forced).toContain("/s/c_1?region=auto");
  });
});

describe("buildCombinedOutputM3U", () => {
  it("mixes channels from multiple playlists using each playlist's feed key and region", () => {
    const combined = buildCombinedOutputM3U({
      origin: "https://relay.example",
      channels: [
        {
          id: "c_jp",
          name: "Japan One",
          groupTitle: "News",
          tvgId: "jp.one",
          tvgName: "Japan One",
          tvgLogo: "https://img.example/jp.png",
          regionOverride: null,
          playlistFeedKey: "fk_japan",
          playlistRegion: "jp",
        },
        {
          id: "c_kr",
          name: "Korea One",
          groupTitle: "Sports",
          tvgId: null,
          tvgName: null,
          tvgLogo: null,
          regionOverride: "weur",
          playlistFeedKey: "fk_korea",
          playlistRegion: "kr",
        },
        {
          id: "c_kr2",
          name: "Korea Two",
          groupTitle: "",
          tvgId: null,
          tvgName: "Korea Two Alt",
          tvgLogo: null,
          regionOverride: null,
          playlistFeedKey: "fk_korea",
          playlistRegion: "kr",
        },
      ],
    });
    const lines = combined.trim().split("\n");
    expect(lines[0]).toBe("#EXTM3U");
    expect(lines[1]).toContain('tvg-id="jp.one"');
    expect(lines[1]!.endsWith(",Japan One")).toBe(true);
    expect(lines[2]).toBe("https://relay.example/f/fk_japan/s/c_jp?region=jp");
    expect(lines[3]).toContain('group-title="Sports"');
    expect(lines[4]).toBe("https://relay.example/f/fk_korea/s/c_kr?region=weur");
    expect(lines[5]).toContain('tvg-name="Korea Two Alt"');
    expect(lines[6]).toBe("https://relay.example/f/fk_korea/s/c_kr2?region=kr");

    const forced = buildCombinedOutputM3U({
      origin: "https://relay.example",
      channels: [
        {
          id: "c_jp",
          name: "Japan One",
          groupTitle: "News",
          tvgId: null,
          tvgName: null,
          tvgLogo: null,
          regionOverride: null,
          playlistFeedKey: "fk_japan",
          playlistRegion: "jp",
        },
      ],
      regionOverride: "auto",
    });
    expect(forced).toContain("/f/fk_japan/s/c_jp?region=auto");

    const empty = buildCombinedOutputM3U({ origin: "https://relay.example", channels: [] });
    expect(empty).toBe("#EXTM3U\n");
  });
});

describe("rewriteManifest", () => {
  it("rewrites segments, variants and URI attributes while preserving other tags", async () => {
    const base = "https://cdn.example/live/master/index.m3u8?token=1";
    const manifest = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="../audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1280000,AUDIO="aud"
chunks/720p.m3u8?x=1&y=2
#EXT-X-KEY:METHOD=AES-128,URI="/keys/k.bin",IV=0x01
#EXT-X-KEY:METHOD=NONE
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay"
#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,URI="data:text/plain,hello"
https://other.example/seg.ts
`;
    const seen: string[] = [];
    const rewritten = await rewriteManifest(manifest, base, async (absolute) => {
      seen.push(absolute);
      return `https://relay.example/r?u=${encodeURIComponent(absolute)}`;
    });
    expect(seen).toEqual([
      "https://cdn.example/live/audio/en.m3u8",
      "https://cdn.example/live/master/chunks/720p.m3u8?x=1&y=2",
      "https://cdn.example/keys/k.bin",
      "https://cdn.example/live/master/init.mp4",
      "https://other.example/seg.ts",
    ]);
    expect(rewritten).toContain('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="https://relay.example/r?u=');
    expect(rewritten).toContain('#EXT-X-KEY:METHOD=AES-128,URI="https://relay.example/r?u=');
    expect(rewritten).toContain("#EXT-X-KEY:METHOD=NONE");
    expect(rewritten).toContain('#EXT-X-MAP:URI="https://relay.example/r?u=');
    expect(rewritten).toContain('URI="skd://fairplay"');
    expect(rewritten).toContain('URI="data:text/plain,hello"');
    expect(rewritten).toContain("https://relay.example/r?u=https%3A%2F%2Fother.example%2Fseg.ts");
    expect(rewritten.endsWith("\n")).toBe(true);
    expect(rewritten).not.toContain("https://cdn.example/live/master/index.m3u8");
  });

  it("resolves references safely", () => {
    expect(resolveHlsReference("seg.ts", "https://a.example/x/y.m3u8")).toBe("https://a.example/x/seg.ts");
    expect(resolveHlsReference("data:text/plain,abc", "https://a.example/x.m3u8")).toBeNull();
    expect(resolveHlsReference("skd://key", "https://a.example/x.m3u8")).toBeNull();
    expect(resolveHlsReference("http://127.0.0.1/a.ts", "https://a.example/x.m3u8", false)).toBeNull();
    expect(resolveHlsReference("http://127.0.0.1/a.ts", "https://a.example/x.m3u8", true)).toBe("http://127.0.0.1/a.ts");
  });
});

describe("public sign-in page", () => {
  it("never describes what the application does, configured or not", () => {
    for (const configured of [true, false]) {
      const html = renderLoginPage({ configured });
      expect(html).toContain("Vantage");
      expect(html).not.toMatch(/iptv|relay|stream|playlist|\bm3u\b|proxy|television|\btv\b/i);
    }
    const configuredPage = renderLoginPage({ configured: true });
    expect(configuredPage).toContain("<h1>Sign in</h1>");
    expect(configuredPage).not.toContain("ADMIN_PASSWORD");
    const unconfiguredPage = renderLoginPage({ configured: false });
    expect(unconfiguredPage).toContain("ADMIN_PASSWORD");
    expect(unconfiguredPage).not.toContain("login-form");
  });
});

describe("URL + region validation", () => {
  it("recognizes private and local hosts", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "router.local",
      "metadata.google.internal",
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.0.10",
      "169.254.169.254",
      "[::1]",
      "fd00::1",
      "fe80::1",
      "intranet",
    ]) {
      expect(isPrivateHost(host), host).toBe(true);
    }
    for (const host of ["example.com", "iptv-org.github.io", "8.8.8.8", "2001:4860:4860::8888"]) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });

  it("validates HTTP URLs with the private-host policy", () => {
    expect(checkHttpUrl("https://example.com/a.m3u", false).ok).toBe(true);
    expect(checkHttpUrl("rtmp://example.com/live", false).ok).toBe(false);
    expect(checkHttpUrl("not a url", false).ok).toBe(false);
    expect(checkHttpUrl("http://127.0.0.1:8080/a.m3u", false).ok).toBe(false);
    expect(checkHttpUrl("http://127.0.0.1:8080/a.m3u", true).ok).toBe(true);
  });

  it("validates regions, fallbacks and country-targeted profiles", () => {
    expect(isRegionId("jp")).toBe(true);
    expect(isRegionId("kr")).toBe(true);
    expect(isRegionId("apac-ne")).toBe(true);
    expect(isRegionId("mars")).toBe(false);
    expect(REGIONS.find((region) => region.id === "jp")?.targetCountry).toBe("JP");
    expect(REGIONS.find((region) => region.id === "kr")?.hint).toBe("apac-ne");
    expect(normalizeFallbackRegions(["apac", "apac", "jp"], "jp")).toEqual(["apac"]);
    expect(normalizeFallbackRegions(["nope"], "jp")).toBeNull();
    expect(buildRegionOrder("kr", ["weur", "kr", "apac"])).toEqual(["kr", "weur", "apac"]);
    expect(parseStoredFallbacks('["apac","bogus"]', "jp")).toEqual(["apac"]);
    expect(parseStoredFallbacks("not json", "jp")).toEqual([]);
  });

  it("handles base64url, constant-time compare and UTF-8 truncation", () => {
    const bytes = new TextEncoder().encode("hello world / + ?");
    expect(new TextDecoder().decode(fromBase64Url(toBase64Url(bytes))!)).toBe("hello world / + ?");
    expect(fromBase64Url("not valid!")).toBeNull();
    expect(timingSafeEqualString("secret", "secret")).toBe(true);
    expect(timingSafeEqualString("secret", "secrex")).toBe(false);
    expect(timingSafeEqualString("secret", "secret-longer")).toBe(false);
    expect(truncateUtf8("abcdefghij", 5)).toBe("abcde");
    expect(truncateUtf8("日本語テスト", 7)).toBe("日本");
  });
});

describe("stream read-ahead buffer", () => {
  it("sizes its buffer from the response length within safe bounds", () => {
    expect(readAheadLimitFor(null)).toBe(READ_AHEAD_DEFAULT_BYTES);
    expect(readAheadLimitFor("")).toBe(READ_AHEAD_DEFAULT_BYTES);
    expect(readAheadLimitFor("1024")).toBe(READ_AHEAD_MIN_BYTES);
    expect(readAheadLimitFor(String(1024 * 1024))).toBe(1024 * 1024);
    expect(readAheadLimitFor(String(64 * 1024 * 1024))).toBe(READ_AHEAD_MAX_BYTES);
  });

  it("prefetches ahead and preserves every chunk in order", async () => {
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls <= 4) {
          const chunk = new Uint8Array(1024);
          chunk[0] = pulls;
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
    });
    const buffered = readAheadStream(source, { limitBytes: 2048 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The pump should have read ahead up to its 2 KB budget before any read.
    expect(pulls).toBeGreaterThanOrEqual(2);

    const reader = buffered.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      if (step.value) chunks.push(step.value);
    }
    expect(chunks).toHaveLength(4);
    expect(chunks.map((chunk) => chunk[0])).toEqual([1, 2, 3, 4]);
    expect(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)).toBe(4096);
  });
});

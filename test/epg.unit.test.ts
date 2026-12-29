import { describe, expect, it } from "vitest";
import {
  buildEpgTasks,
  computeEpgVersion,
  DADDYLIVE_EPG_SOURCES,
  extractM3uEpgUrls,
  parseStoredEpgUrls,
  resolvePlaylistEpgSources,
  sanitizeEpgUrls,
  type EpgChannel,
} from "../src/epg";

function channel(epgId: string, name: string): EpgChannel {
  return { epgId, name };
}

describe("EPG helpers", () => {
  it("extracts url-tvg / x-tvg-url headers and resolves relative URLs", () => {
    expect(
      extractM3uEpgUrls(
        `#EXTM3U x-tvg-url="https://epg.example/one.xml, https://epg.example/two.xml" url-tvg="/guides/main.xml.gz"\n#EXTINF:-1,Test\nhttps://stream.example/live.m3u8`,
        "https://upstream.example/lists/jp.m3u",
      ),
    ).toEqual([
      "https://epg.example/one.xml",
      "https://epg.example/two.xml",
      "https://upstream.example/guides/main.xml.gz",
    ]);
    expect(extractM3uEpgUrls("#EXTM3U\n#EXTINF:-1,No Guide\nhttps://x.example/a.m3u8")).toEqual([]);
    expect(extractM3uEpgUrls("#EXTM3U url-tvg='single.xml'", "https://host.example/a/b.m3u")).toEqual([
      "https://host.example/a/single.xml",
    ]);
    // Only the header region is inspected, not channel titles/comments later in the file.
    expect(
      extractM3uEpgUrls(`#EXTM3U\n#EXTINF:-1 url-tvg="https://ignored.example/epg.xml",Later\nhttps://x.example/a`),
    ).toEqual([]);
  });

  it("validates and dedupes admin-supplied EPG URLs", () => {
    expect(sanitizeEpgUrls(undefined, false)).toEqual({ ok: true, urls: [] });
    expect(sanitizeEpgUrls([], false)).toEqual({ ok: true, urls: [] });
    expect(sanitizeEpgUrls("https://epg.example/a.xml", false)).toMatchObject({ ok: false });
    expect(sanitizeEpgUrls(["ftp://epg.example/a.xml"], false)).toMatchObject({ ok: false });
    expect(sanitizeEpgUrls(["http://127.0.0.1:9000/epg.xml"], false)).toMatchObject({ ok: false });
    expect(sanitizeEpgUrls(["http://127.0.0.1:9000/epg.xml"], true)).toEqual({
      ok: true,
      urls: ["http://127.0.0.1:9000/epg.xml"],
    });
    expect(
      sanitizeEpgUrls(
        [" https://epg.example/a.xml ", "https://epg.example/a.xml", "https://epg.example/b.xml"],
        false,
      ),
    ).toEqual({
      ok: true,
      urls: ["https://epg.example/a.xml", "https://epg.example/b.xml"],
    });
    expect(
      sanitizeEpgUrls(
        Array.from({ length: 9 }, (_, i) => `https://epg.example/${i}.xml`),
        false,
      ),
    ).toMatchObject({ ok: false });
  });

  it("parses stored EPG URL JSON defensively", () => {
    expect(parseStoredEpgUrls(null)).toEqual([]);
    expect(parseStoredEpgUrls("not json")).toEqual([]);
    expect(parseStoredEpgUrls('{"url":"x"}')).toEqual([]);
    expect(parseStoredEpgUrls('[" https://a.example/epg.xml ", 5, "", "https://b.example/epg.xml"]')).toEqual([
      "https://a.example/epg.xml",
      "https://b.example/epg.xml",
    ]);
  });

  it("selects explicit, DaddyLive or country auto EPG sources", () => {
    const jp = [channel("NHKGeneralTV.jp@JOJGDTV", "NHK General TV")];
    const kr = [channel("YTN.kr@SD", "YTN")];

    expect(
      resolvePlaylistEpgSources(
        { pluginId: null, sourceUrl: null, epgUrls: ["https://custom.example/epg.xml"] },
        jp,
      ),
    ).toEqual(["https://custom.example/epg.xml"]);

    expect(resolvePlaylistEpgSources({ pluginId: "daddylive", sourceUrl: null, epgUrls: [] }, [channel("337", "TLC")])).toEqual(
      DADDYLIVE_EPG_SOURCES,
    );
    expect(DADDYLIVE_EPG_SOURCES.length).toBeGreaterThan(1);

    const jpSources = resolvePlaylistEpgSources({ pluginId: null, sourceUrl: null, epgUrls: [] }, jp);
    expect(jpSources).toEqual(
      expect.arrayContaining([
        "https://www.open-epg.com/files/japan.xml.gz",
        "https://epg.lat/files/jp.xml.gz",
      ]),
    );

    const krSources = resolvePlaylistEpgSources(
      { pluginId: null, sourceUrl: "https://iptv-org.github.io/iptv/countries/kr.m3u", epgUrls: [] },
      kr,
    );
    expect(krSources).toEqual(
      expect.arrayContaining([
        "https://www.open-epg.com/files/korea.xml.gz",
        "https://epg.lat/files/kr.xml.gz",
      ]),
    );

    expect(
      resolvePlaylistEpgSources({ pluginId: null, sourceUrl: null, epgUrls: [] }, [channel("Some.us@SD", "Some")]),
    ).toEqual([]);
  });

  it("groups channels into source tasks and builds a version that changes with sources/channels", () => {
    const a = channel("news.jp@SD", "News");
    const b = channel("YTN.kr@SD", "YTN");
    const tasks = buildEpgTasks([
      {
        config: { pluginId: null, sourceUrl: null, epgUrls: ["https://custom.example/epg.xml"] },
        channels: [a],
      },
      {
        config: { pluginId: null, sourceUrl: null, epgUrls: ["https://custom.example/epg.xml"] },
        channels: [a, b],
      },
    ]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.url).toBe("https://custom.example/epg.xml");
    expect(tasks[0]!.channels.map((c) => c.epgId)).toEqual(["news.jp@SD", "YTN.kr@SD"]);

    const v1 = computeEpgVersion(tasks, [a, b]);
    const v2 = computeEpgVersion(tasks, [a, b, channel("extra", "Extra")]);
    expect(v1).not.toBe(v2);
    const v3 = computeEpgVersion(
      [{ url: "https://other.example/epg.xml", channels: [a, b] }],
      [a, b],
    );
    expect(computeEpgVersion(tasks, [a, b])).toBe(v1);
    expect(v3).not.toBe(v1);
  });
});

import { describe, expect, it } from "vitest";
import { getPlugin, parsePluginUrl, pluginSummaries, validatePluginOptions, PluginConfigError } from "../src/plugins";
import { classifyAndSort, classifyChannel, parseChannelList } from "../src/plugins/daddylive/channels";
import { base64ToText, bytesToBase64 } from "../src/plugins/daddylive/crypto";
import {
  decryptEconfig,
  decodeEhgembxeScript,
  extractCdnLiveTvM3u8,
  extractDaddy3M3u8,
  extractEpiembedsM3u8,
  extractIgniteShipM3u8,
  extractLivelive24Webm,
  extractMatchoraPlayable,
  extractPlayableFromHtml,
  extractWideiptvM3u8,
  htmlMayContainPlayable,
  resolveFromHtml,
  type ResolveNetwork,
} from "../src/plugins/daddylive/decrypt";
import { unwrapWebpMpegTs } from "../src/plugins/daddylive/unwrap";

function b64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

function encodeEconfig(json: string): string {
  const inner = b64(json);
  const part = inner.length / 4;
  const q = [0, 1, 2, 3].map((i) => inner.slice(i * part, (i + 1) * part));
  const order = [2, 0, 3, 1] as const;
  const pieces = order.map((idx) => b64(q[idx]!));
  const chunks = pieces.map((piece) => piece.slice(0, 3) + "x" + piece.slice(3));
  return b64(chunks.join(""));
}

function tsPackets(label: string, packets = 4): Uint8Array {
  const data = new Uint8Array(188 * packets).fill(0x47);
  data.set(new TextEncoder().encode(label), 4);
  return data;
}

function labelOf(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes.slice(4, 9));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function u32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  return concat([u32be(data.length), new TextEncoder().encode(type), data, new Uint8Array(4)]);
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function webpExif(ts: Uint8Array): Uint8Array {
  const header = concat([new TextEncoder().encode("RIFF"), u32le(4 + 8 + ts.length + (ts.length % 2)), new TextEncoder().encode("WEBP")]);
  const chunk = concat([new TextEncoder().encode("EXIF"), u32le(ts.length)]);
  return concat([header, chunk, ts, ts.length % 2 ? new Uint8Array(1) : new Uint8Array(0)]);
}

function pngWithIend(ts: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("IEND", new Uint8Array(0)), ts]);
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function u16le(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
}

async function gifWithTs(ts: Uint8Array): Promise<Uint8Array> {
  const marker = new TextEncoder().encode("TIKTIKGF");
  const compressed = await gzip(ts);
  const payload = concat([marker, u32be(compressed.length), compressed]);
  const escaped: number[] = [];
  for (const byte of payload) {
    if (byte === 0xff) escaped.push(0xff, 0x01);
    else if (byte === 0x31) escaped.push(0xff, 0x02);
    else escaped.push(byte);
  }
  const width = 64;
  const height = Math.ceil(escaped.length / width);
  const pixels = new Uint8Array(width * height);
  pixels.set(escaped);
  // Emit a clear code before every literal (valid but simple GIF LZW).
  const codes: number[] = [];
  for (const pixel of pixels) codes.push(256, pixel);
  codes.push(257);
  const lzwBytes: number[] = [];
  let bitBuf = 0;
  let bitCnt = 0;
  for (const code of codes) {
    bitBuf |= code << bitCnt;
    bitCnt += 9;
    while (bitCnt >= 8) {
      lzwBytes.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCnt -= 8;
    }
  }
  if (bitCnt > 0) lzwBytes.push(bitBuf & 0xff);
  const lzw: number[] = [8];
  for (let i = 0; i < lzwBytes.length; i += 255) {
    const chunk = lzwBytes.slice(i, i + 255);
    lzw.push(chunk.length, ...chunk);
  }
  lzw.push(0);
  const header = concat([
    new TextEncoder().encode("GIF89a"),
    u16le(width),
    u16le(height),
    new Uint8Array([0x87, 0, 0]),
  ]);
  const table = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    table[i * 3] = i;
    table[i * 3 + 1] = i;
    table[i * 3 + 2] = i;
  }
  const image = concat([
    new Uint8Array([0x2c]),
    u16le(0),
    u16le(0),
    u16le(width),
    u16le(height),
    new Uint8Array([0]),
  ]);
  return concat([header, table, image, new Uint8Array(lzw), new Uint8Array([0x3b])]);
}

async function pngKwp1(ts: Uint8Array): Promise<Uint8Array> {
  const payload = concat([new TextEncoder().encode("KWP1"), u32be(ts.length), ts]);
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, payload.length, false);
  new DataView(ihdr.buffer).setUint32(4, 1, false);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = concat([new Uint8Array([0]), payload]);
  const idat = await deflate(raw);
  return concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("kwLn", u32be(payload.length)),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

function pngMatchora(ts: Uint8Array): Uint8Array {
  const encoded = bytesToBase64(ts);
  const mid = Math.floor(encoded.length / 2);
  const makePart = (index: number, text: string) =>
    concat([
      new TextEncoder().encode(`payload-${index}`),
      new Uint8Array([0, 0, 0, 0, 0]),
      new TextEncoder().encode(text),
    ]);
  return concat([
    PNG_SIG,
    pngChunk("iTXt", makePart(1, encoded.slice(mid))),
    pngChunk("iTXt", makePart(0, encoded.slice(0, mid))),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

const origin = "https://fake.example";

function mockNet(routes: {
  text?: Record<string, string>;
  json?: Record<string, unknown>;
  bytes?: Record<string, Uint8Array>;
}): ResolveNetwork {
  return {
    async getText(url) {
      const value = routes.text?.[url];
      if (value === undefined) throw new Error(`fetch failed (HTTP 404): ${url}`);
      return { text: value, url, status: 200 };
    },
    async getJson<T>(url: string): Promise<T> {
      const value = routes.json?.[url];
      if (value === undefined) throw new Error(`fetch failed (HTTP 404): ${url}`);
      return value as T;
    },
    async getBytes(url) {
      const value = routes.bytes?.[url];
      if (value === undefined) throw new Error(`fetch failed (HTTP 404): ${url}`);
      return { bytes: value, status: 200 };
    },
  };
}

describe("plugin registry", () => {
  it("lists installed plugins and parses plugin:// locators", () => {
    const summaries = pluginSummaries();
    const dlhd = summaries.find((plugin) => plugin.id === "daddylive");
    expect(dlhd).toMatchObject({
      id: "daddylive",
      name: "DaddyLive",
      providesChannels: true,
      handlesStreams: true,
    });
    expect(dlhd!.options.map((option) => option.key)).toEqual(["server", "baseUrl"]);

    expect(parsePluginUrl("plugin://daddylive/channel/44?server=cast")).toMatchObject({
      pluginId: "daddylive",
      path: "channel/44",
      segments: ["channel", "44"],
    });
    expect(parsePluginUrl("plugin://daddylive/channel/44?server=cast")!.params.get("server")).toBe("cast");
    expect(parsePluginUrl("plugin://DaddyLive")?.path).toBe("");
    expect(parsePluginUrl("https://example.com/x")).toBeNull();
    expect(parsePluginUrl("plugin://bad id/x")).toBeNull();
    expect(parsePluginUrl("plugin://")).toBeNull();
  });

  it("validates plugin options against the plugin schema", () => {
    const plugin = getPlugin("daddylive")!;
    expect(validatePluginOptions(plugin, undefined, false)).toEqual({});
    expect(validatePluginOptions(plugin, { server: "cast", baseUrl: "https://example.com/" }, false)).toEqual({
      server: "cast",
      baseUrl: "https://example.com/",
    });
    expect(() => validatePluginOptions(plugin, { server: "bogus" }, false)).toThrow(PluginConfigError);
    expect(() => validatePluginOptions(plugin, { extra: "x" }, false)).toThrow(/Unknown option/);
    expect(() => validatePluginOptions(plugin, { baseUrl: "ftp://example.com" }, false)).toThrow(/valid http/);
    expect(() => validatePluginOptions(plugin, { baseUrl: "http://127.0.0.1:8080" }, false)).toThrow(/valid http/);
    expect(validatePluginOptions(plugin, { baseUrl: "http://127.0.0.1:8080" }, true).baseUrl).toBe(
      "http://127.0.0.1:8080",
    );
  });
});

describe("DaddyLive channels", () => {
  const html = `<html><body>
    <a class="card" href="/watch.php?id=51"><div class="card__title">ABC USA</div></a>
    <a class="card" href="/watch.php?id=206"><div class="card__title">AHC (American Heroes Channel)</div></a>
    <a class="card" href="/watch.php?id=77"><div class="card__title">Sky Sports Golf DE</div></a>
    <a class="card" href="/watch.php?id=78"><div class="card__title">Willow Cricket</div></a>
    <a class="card" href="/watch.php?id=79"><div class="card__title">Big Brother Live</div></a>
    <a class="card" href="/watch.php?id=80"><div class="card__title">Unknown</div></a>
  </body></html>`;

  it("parses card links and classifies groups", () => {
    const channels = parseChannelList(html);
    expect(channels.map((channel) => channel.id).sort((a, b) => a - b)).toEqual([51, 77, 78, 79, 206]);
    expect(channels.find((channel) => channel.id === 51)?.name).toBe("ABC USA");
    expect(classifyChannel("ABC USA")).toBe("Entertainment - USA Broadcast");
    expect(classifyChannel("Sky Sports Golf DE")).toBe("Sports - Golf");
    expect(classifyChannel("Willow Cricket")).toBe("Sports - Cricket");
    expect(classifyChannel("Big Brother Live")).toBe("Live Cams - Big Brother");
    expect(classifyChannel("Beta News")).toBe("News & Weather");
  });

  it("sorts channels like the upstream playlist generator", () => {
    const entries = classifyAndSort(parseChannelList(html));
    expect(entries.map((entry) => entry.channel.name)).toEqual([
      "ABC USA",
      "Willow Cricket",
      "Sky Sports Golf DE",
      "AHC (American Heroes Channel)",
      "Big Brother Live",
    ]);
    expect(entries.map((entry) => entry.group)).toEqual([
      "Entertainment - USA Broadcast",
      "Sports - Cricket",
      "Sports - Golf",
      "Documentary & Lifestyle",
      "Live Cams - Big Brother",
    ]);
  });
});

describe("DaddyLive decrypt layer", () => {
  it("decrypts _econfig payloads", () => {
    const url = "https://cdn.example/live/stream.m3u8?e=1893456000";
    const encoded = encodeEconfig(
      JSON.stringify({ stream_url: url, stream_url_nop2p: url, p2p: false, url_nop2p: true }),
    );
    const config = decryptEconfig(encoded);
    expect(config).toMatchObject({ stream_url: url, p2p: false, url_nop2p: true });
    expect(config!.stream_url).toBe(url);
  });

  it("extracts playable streams from embed HTML for each known family", async () => {
    const dembed = await extractPlayableFromHtml(
      `<script>const SRC = "https://edge.example/premium7/index.m3u8"; const EDGE = "https://edge.example"; const CHANNEL = "slug7";</script>`,
    );
    expect(dembed).toMatchObject({
      playableUrl: "https://edge.example/premium7/index.m3u8",
      mimeType: "application/x-mpegURL",
      meta: { family: "dembed", edge: "https://edge.example", slug: "slug7" },
    });

    const tiestepUrl = `${origin}/three/secure/0123456789abcdef0123456789abcdef/12/premium7/index.m3u8?e=1893456000`;
    const tiestepHtml = `<script>window._econfig = '${encodeEconfig(
      JSON.stringify({ stream_url: tiestepUrl, p2p: true, swarm_id: "sw1" }),
    )}';</script>`;
    const tiestep = await extractPlayableFromHtml(tiestepHtml);
    expect(tiestep).toMatchObject({
      playableUrl: tiestepUrl,
      meta: { family: "tiestep", swarmId: "sw1", expiresAt: "1893456000" },
    });

    const epiSource = `SIGNED_URL = "https://cdn.example/live/epi.m3u8?token=abc"; token: "tok";`;
    const nums = [...epiSource].map((ch) => ((ch.charCodeAt(0) + 3) & 255) ^ 7);
    const epiHtml = `<script>var _grAbc=[${nums.join(",")}],_mz1=7,_mz2=3;</script>`;
    expect(extractEpiembedsM3u8(epiHtml)).toBe("https://cdn.example/live/epi.m3u8?token=abc");
    const epi = await extractPlayableFromHtml(`${epiHtml}<div data-id="55"></div>`);
    expect(epi).toMatchObject({
      playableUrl: "https://cdn.example/live/epi.m3u8?token=abc",
      meta: { family: "epiembeds", channelId: "55", token: "tok" },
    });

    const wideHtml = `<script>channelSlug: "wide7", streamUrl: "https:\\/\\/cdn.example\\/live\\/wide.m3u8?token=abc", tokenExpiresIn: 60</script>`;
    expect(extractWideiptvM3u8(wideHtml)).toBe("https://cdn.example/live/wide.m3u8?token=abc");
    const wide = await extractPlayableFromHtml(wideHtml);
    expect(wide).toMatchObject({
      playableUrl: "https://cdn.example/live/wide.m3u8?token=abc",
      meta: { family: "wideiptv", slug: "wide7", refreshMs: "60000" },
    });

    const live24Html = `<source src="https://cdn.example/live/webm/" type="video/webm"><script>var streamId = "12"; var baseUrl = "https:\\/\\/cdn.example"; var apiUrl = "https:\\/\\/api.example"; REFRESH_MS = 30000;</script>`;
    expect(extractLivelive24Webm(live24Html)).toBe("https://cdn.example/live/webm/");
    const live24 = await extractPlayableFromHtml(live24Html);
    expect(live24).toMatchObject({
      playableUrl: "https://cdn.example/live/webm/",
      mimeType: "video/webm",
      meta: { family: "livelive24", streamId: "12", baseUrl: "https://cdn.example", apiUrl: "https://api.example", refreshMs: "30000" },
    });

    const daddyUrl = "https://cdn.example/three/secure/0123456789abcdef0123456789abcdef/9/premium3/index.m3u8";
    const daddyHtml = `<script>atob('${b64(daddyUrl)}'); token: "t1"; channelId: "c1";</script>`;
    expect(extractDaddy3M3u8(daddyHtml)).toBe(daddyUrl);
    const daddy = await extractPlayableFromHtml(daddyHtml);
    expect(daddy).toMatchObject({
      playableUrl: daddyUrl,
      meta: { family: "daddy3", token: "t1", channelId: "c1" },
    });

    const igniteUrl = "https://cdn.example/live/ignite.m3u8";
    const igniteHtml = `<span id="s1">.m3u8</span><script>player.load({source: getSrc()});\nfunction getSrc() {\nvar t = document.getElementById("s1").innerHTML;\nreturn(["https://cdn.example/live/ignite"]);\n}\n</script>`;
    expect(extractIgniteShipM3u8(igniteHtml)).toBe(igniteUrl);
    const ignite = await extractPlayableFromHtml(igniteHtml);
    expect(ignite).toMatchObject({ playableUrl: igniteUrl, meta: { family: "ignite" } });

    const cdnToken = btoa("abc:1893456000000");
    const cdnPart1 = b64("https://cdn.example/live/");
    const cdnPart2 = b64(`cdnlive.m3u8?token=${cdnToken}`);
    const cdnHtml = `<script>var a='${cdnPart1}'; var b='${cdnPart2}'; function d(s){return atob(s)} var _url=d(a)+d(b); var _p2pMode=0;</script>`;
    expect(extractCdnLiveTvM3u8(cdnHtml)).toBe(`https://cdn.example/live/cdnlive.m3u8?token=${cdnToken}`);
    const cdn = await extractPlayableFromHtml(cdnHtml);
    expect(cdn).toMatchObject({
      playableUrl: `https://cdn.example/live/cdnlive.m3u8?token=${cdnToken}`,
      meta: { family: "cdnlivetv", expiresAt: "1893456000" },
    });
    // Newer cdnlivetv pages use a try/catch-wrapped atob helper and concatenate
    // several small base64 vars (no _p2pMode suffix on the assignment line).
    const cdnNewHtml = `<script>function tBV(s){s=s.replace(/-/g,'+');while(s.length%4)s+='=';try{return decodeURIComponent(escape(atob(s)))}catch(e){return atob(s)}};var P1='${cdnPart1}';var P2='${cdnPart2}';var FULL=tBV(P1)+tBV(P2);var _p2pMode="off";</script>`;
    expect(extractCdnLiveTvM3u8(cdnNewHtml)).toBe(`https://cdn.example/live/cdnlive.m3u8?token=${cdnToken}`);

    const clapprUrl = `${origin}/live/clappr.m3u8?st=abc&e=1893456000`;
    const clapprHtml = `<script>const CONFIG={"urls":["${clapprUrl}"],"channel":"C1","expires":1893456000};</script>`;
    const clappr = await extractPlayableFromHtml(clapprHtml);
    expect(clappr).toMatchObject({
      playableUrl: clapprUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "clappr", expiresAt: "1893456000" },
    });
    expect(htmlMayContainPlayable(clapprHtml)).toBe(true);

    expect(htmlMayContainPlayable(tiestepHtml)).toBe(true);
    expect(htmlMayContainPlayable("<html><body>nothing</body></html>")).toBe(false);
    // Generic obfuscated JS arrays must not stop the iframe chain early.
    expect(htmlMayContainPlayable("<script>var _0x4a6f9b=[]; if (x) { var _a = []; }</script>")).toBe(false);
  });

  it("decrypts AES-CBC hub configs", async () => {
    const keyBytes = new Uint8Array(32).fill(7);
    const iv = new Uint8Array(16).fill(3);
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
    const config = {
      apiUrl: `${origin}/api`,
      baseUrl: `${origin}/webm`,
      streamId: "sid",
      initialToken: "tok",
      initialCode: "code",
    };
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-CBC", iv },
      key,
      new TextEncoder().encode(JSON.stringify(config)),
    );
    const html = `<script>const ENCRYPTED_CONFIG = { cipher: '${bytesToBase64(new Uint8Array(encrypted))}', key: '${bytesToBase64(keyBytes)}', iv: '${bytesToBase64(iv)}' };</script>`;
    const resolved = await extractPlayableFromHtml(html);
    expect(resolved).toMatchObject({
      playableUrl: `${origin}/webm/tok/code/sid/webm/`,
      mimeType: "video/webm",
      meta: { family: "hub", streamId: "sid", baseUrl: `${origin}/webm` },
    });
  });

  it("resolves async extractors (matchora and ehgembxe) through the network helper", async () => {
    const matchoraEmbed = `<script>PP = "pass1"; CH = "ch9";</script>`;
    const matchoraNet = mockNet({
      json: {
        "https://matchora.to/api/play/ch9?pp=pass1": {
          ready: true,
          url: "https://cdn.example/matchora.m3u8",
          expires_in: 300,
          pp: "pass2",
        },
      },
    });
    const matchora = await extractMatchoraPlayable(
      matchoraEmbed,
      "https://matchora.st/embed/channel/ch9",
      matchoraNet,
    );
    expect(matchora).toMatchObject({
      playableUrl: "https://cdn.example/matchora.m3u8",
      meta: { family: "matchora", channel: "ch9", nextPp: "pass2" },
    });

    // matchora.st returns a usable URL even while ready=false (warming/capacity).
    const warmingNet = mockNet({
      json: {
        "https://matchora.st/api/play/ch9?pp=pass1": {
          ready: false,
          reason: "warming",
          url: "https://cdn.example/warming.m3u8",
          expires_in: 600,
          pp: "pass3",
        },
      },
    });
    const warming = await extractMatchoraPlayable(
      matchoraEmbed,
      "https://matchora.st/embed/channel/ch9",
      warmingNet,
    );
    expect(warming).toMatchObject({
      playableUrl: "https://cdn.example/warming.m3u8",
      meta: { family: "matchora", channel: "ch9", nextPp: "pass3" },
    });

    const ticketUrl = "https://ehgembxe.cfd/ticket/abc";
    const streamUrl = "https://cdn.example/secure/1893456000/live.m3u8";
    const tk = "abc";
    const seed = 42;
    const ticket = new Uint8Array(streamUrl.length + 1);
    ticket[0] = seed;
    for (let i = 1; i <= streamUrl.length; i++) {
      ticket[i] = streamUrl.charCodeAt(i - 1) ^ tk.charCodeAt((i - 1) % tk.length) ^ ((seed + i - 1) & 255);
    }
    const decodedScript = JSON.stringify({ ticketUrl, pad: "x".repeat(520) });
    const nums = [...decodedScript].map((ch) => {
      const code = ch.charCodeAt(0);
      return ((code + 5) & 255) ^ 9;
    });
    const ehgHtml = `<script>var _a=[${nums.join(",")}],_b=9,_c=5,</script>`;
    expect(decodeEhgembxeScript(ehgHtml)).toBe(decodedScript);
    const ehgNet = mockNet({ bytes: { [ticketUrl]: ticket } });
    const resolved = await resolveFromHtml(
      ehgHtml,
      { channelId: 7, server: "plus", embedUrl: "https://ehgembxe.cfd/embed/7" },
      ehgNet,
    );
    expect(resolved).toMatchObject({
      channelId: 7,
      server: "plus",
      playableUrl: streamUrl,
      meta: { family: "ehgembxe", expiresAt: "1893456000" },
    });
  });
});

describe("DaddyLive segment unwrapping", () => {
  it("passes plain MPEG-TS segments through", async () => {
    const ts = tsPackets("PLAIN");
    const result = await unwrapWebpMpegTs(ts);
    expect(result).not.toBeNull();
    expect(labelOf(result!)).toBe("PLAIN");
  });

  it("unwraps WebP EXIF, PNG IEND, PNG iTXt (matchora), and KWP1 PNG segments", async () => {
    const webp = await unwrapWebpMpegTs(webpExif(tsPackets("WEBP1")));
    expect(webp).not.toBeNull();
    expect(labelOf(webp!)).toBe("WEBP1");

    const pngIend = await unwrapWebpMpegTs(pngWithIend(tsPackets("PNGIX")));
    expect(pngIend).not.toBeNull();
    expect(labelOf(pngIend!)).toBe("PNGIX");

    const matchora = await unwrapWebpMpegTs(pngMatchora(tsPackets("MATC1")));
    expect(matchora).not.toBeNull();
    expect(labelOf(matchora!)).toBe("MATC1");

    const kwp1 = await unwrapWebpMpegTs(await pngKwp1(tsPackets("KWP11")));
    expect(kwp1).not.toBeNull();
    expect(labelOf(kwp1!)).toBe("KWP11");

    const gif = await unwrapWebpMpegTs(await gifWithTs(tsPackets("GIFT1")));
    expect(gif).not.toBeNull();
    expect(gif![0]).toBe(0x47);
    expect(labelOf(gif!)).toBe("GIFT1");

    // A plain PNG that is not a polyglot stays a PNG (null).
    const plainPng = concat([PNG_SIG, pngChunk("IHDR", new Uint8Array(13)), pngChunk("IEND", new Uint8Array(0))]);
    expect(await unwrapWebpMpegTs(plainPng)).toBeNull();
  });

  it("decodes base64 text helper", () => {
    expect(base64ToText(b64("hello"))).toBe("hello");
  });
});

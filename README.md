<p align="center">
  <img src="docs/readme-banner.svg" alt="Vantage — Every stream. Right region. Region-aware IPTV proxy for Cloudflare Workers." width="100%">
</p>

# Vantage

**Region-aware IPTV proxy for Cloudflare Workers.** Give Vantage M3U playlists and an egress region for each one; it fetches the playlists and relays every channel, HLS variant, segment, init map and encryption key through that region. It ships with a web dashboard, a built-in HLS / MPEG-TS player, EPG support and protected M3U URLs you can paste into VLC, TiviMate, IPTV Smarters, Kodi or any M3U-compatible player.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-FA8072?style=flat-square&logo=cloudflare&logoColor=1B0B08)](https://workers.cloudflare.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-69%20passing-8FA98A?style=flat-square)](#tests)
[![Design system](https://img.shields.io/badge/design-MFC%20v1.2%20Salmon%20Standard-FA8072?style=flat-square)](https://github.com/pukikiko/mfc-design-system)

## Why Vantage?

- **Geo-aware relaying.** Each playlist gets an egress profile. Cloudflare Durable Objects pinned with location hints fetch upstream playlists and streams from that region, with country-targeted pools for Japan (`jp`) and South Korea (`kr`).
- **Private by default.** The dashboard and API sit behind an admin session. Player URLs use 256-bit capability keys you can rotate independently.
- **Everything a player needs.** Per-playlist and combined M3U feeds, proxy-rewritten HLS, signed segment URLs, XMLTV EPG guides and per-channel enable/disable controls.
- **Extensible.** A first-class plugin system powers a built-in DaddyLive resolver, with an optional Playwright solver for its Turnstile-gated players.
- **Small and self-contained.** Vanilla dashboard with no build step, zero runtime dependencies beyond Cloudflare, and vendored browser players and fonts so no third-party CDN is needed at runtime.

Everything is private by default:

- **Dashboard + API** require an admin session (`ADMIN_PASSWORD`, signed HttpOnly cookie).
- **Player feed URLs** use a 256-bit per-playlist feed key embedded in the URL. They work without the admin cookie and can be rotated independently.
- **One combined M3U** (`/all/<allFeedKey>.m3u`) contains every enabled channel from every ingested playlist and has its own rotatable key.
- **Per-channel enable/disable** controls which channels appear in client playlists and whether their relays respond. Channels start enabled, and state survives playlist refreshes. The dashboard also offers **bulk enable/disable** for every channel matching the current search or category filter.
- **Plugins** extend Vantage with new channel sources and stream resolvers. A built-in [DaddyLive plugin](#daddylive-plugin) resolves dlive/DLHD channels to playable HLS without leaving Vantage.
- **EPG (XMLTV guide)**: every player M3U advertises a proxied XMLTV guide covering all enabled channels. Guide data is fetched from free public XMLTV sources, matched by `tvg-id` / channel name, filtered and remapped to Vantage channel IDs, and served from a capability URL with caching and gzip.
- **Instance config export/import**: download a JSON snapshot of playlists, channels, enabled/region state, EPG sources and feed keys, and import it to restore or migrate an instance.
- **Segment/key relays** are HMAC-signed URLs minted only while rewriting a manifest, so the Worker is not an open proxy.
- **Public pages** (sign-in) contain no description of what the application does.

## Contents

- [Quick start](#quick-start)
- [Preset playlists](#preset-playlists)
- [Regions](#regions)
- [Player M3U URL](#player-m3u-url)
- [EPG (XMLTV guide)](#epg-xmltv-guide)
- [Export / import instance config](#export--import-instance-config)
- [Player authentication](#player-authentication)
- [Relay behavior](#relay-behavior)
- [Plugins](#plugins)
- [DaddyLive plugin](#daddylive-plugin)
- [Requirements](#requirements)
- [Local development](#local-development)
- [Tests](#tests)
- [Deploy](#deploy)
- [API overview](#api-overview)
- [Project layout](#project-layout)
- [Limitations](#limitations)
- [Credits](#credits)

## Quick start

```bash
npm install
cp .dev.vars.example .dev.vars    # set ADMIN_PASSWORD, optionally ALLOW_PRIVATE_HOSTS=true
npm run dev                       # http://localhost:8787
```

Wrangler creates a local D1 database automatically. Tables are also created lazily by the Worker on first use. Open `/login`, sign in with the password from `.dev.vars`, then add a playlist.

Deploying to your own Cloudflare account takes a few commands:

```bash
npx wrangler login
npx wrangler d1 create vantage-iptv-proxy   # paste the database_id into wrangler.jsonc
npm run deploy
npx wrangler secret put ADMIN_PASSWORD
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
openssl rand -base64 32 | npx wrangler secret put SIGNING_SECRET
```

See [Deploy](#deploy) for the non-interactive, solver and Workers Builds workflows.

## Preset playlists

The empty dashboard offers one-click presets for the two geo-locked lists this project was built around:

| Playlist | Preset region | URL |
| --- | --- | --- |
| Japan | `jp` (targeted) | `https://iptv-org.github.io/iptv/countries/jp.m3u` |
| South Korea | `kr` (targeted) | `https://iptv-org.github.io/iptv/countries/kr.m3u` |

See [Japan and South Korea targeting](#japan-and-south-korea-targeting) for how those regions work and what to expect.

## Regions

| ID | Name | Mechanism |
| --- | --- | --- |
| `auto` | Auto (nearest origin) | Probes regional relays and routes each upstream host through the relay closest to the stream server (falls back to the request edge if probes fail) |
| `jp` | Japan (targeted) | Country-targeted pool of `apac-ne` relays, verified in Japan (KIX/NRT) before use |
| `kr` | South Korea (targeted) | Country-targeted pool of `apac-ne` relays, verified in South Korea (ICN) before use |
| `apac-ne` | Northeast Asia-Pacific | Single `apac-ne` relay (best effort; may land in Japan or South Korea) |
| `apac` | Asia-Pacific | Single `apac` relay |
| `apac-se` | Southeast Asia-Pacific | Single `apac-se` relay |
| `oc` | Oceania | Single `oc` relay |
| `wnam` | Western North America | Single `wnam` relay |
| `enam` | Eastern North America | Single `enam` relay |
| `sam` | South America | Single `sam` relay (best effort) |
| `weur` | Western Europe | Single `weur` relay |
| `eeur` | Eastern Europe | Single `eeur` relay |
| `me` | Middle East | Single `me` relay (best effort) |
| `afr` | Africa | Single `afr` relay (best effort) |

Each non-`auto` region is a Durable Object placed with a [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/). The Durable Object makes the upstream `fetch()`, so traffic leaves Cloudflare from the data center where that object runs. Objects are pinned once created.

The **Regions** modal in the dashboard probes every relay by fetching `https://www.cloudflare.com/cdn-cgi/trace` through it and shows the actual Cloudflare colo and latency.

`auto` is origin-aware: for each upstream hostname it races lightweight `HEAD /` probes through the fixed regional relay objects, picks the fastest (plus the next two as failover candidates), and sends the actual request through that relay instead of the Cloudflare edge nearest the viewer. The result is cached for 30 minutes in memory and shared isolates through D1 (`settings` key `auto:route:v1:<host>`). First use of a new host pays a short probe cost; if probes fail, `auto` falls back to a direct edge fetch.

### Japan and South Korea targeting

Cloudflare does not offer country-level location hints. `apac-ne` objects can spawn in KIX/NRT (Japan) or ICN (South Korea). To improve the odds of getting the right country for geo-locked streams, `jp` and `kr` use a shared pool of `apac-ne` Durable Objects:

1. Look for an existing pool node whose recorded colo is in the target country's accepted list (`KIX`, `NRT`, `FUK`, `OKA`, `CTS` for Japan; `ICN` for South Korea) and reuse it.
2. If none exists, create the next `apac-ne` shard, read its actual colo from a trace request made inside the object, and record the result in D1 (`egress_nodes`).
3. Repeat until a node lands in the target country (up to 32 pool nodes total), then cache and pin it for that profile.

Selection deliberately uses the **colo code**, not the trace `loc` field. In a real deployment, relays in KIX/NRT/ICN reported `loc=AU` (the registration country of Cloudflare's shared egress IP range) while the colo codes correctly identified the Japanese and South Korean data centers. Pool nodes that land elsewhere remain in `egress_nodes` and can still be reused by the other target profile.

Pool placement is still **best effort**. The Regions panel shows the actual result. If none of the pool nodes land in the target country, the API returns a clear error; the built-in test suite simulates the pool landing in KIX/NRT before ICN to verify the retry logic.

Useful fallbacks: for `jp` you can add `apac-ne` or `apac-se` as failover regions, and for `kr` `apac-ne` or `apac`. If none of your pool nodes land in the target country, using a VPS/proxy in that country as an upstream origin is the only guaranteed alternative — this Worker intentionally relies on Cloudflare egress only.

## Player M3U URL

For every playlist the dashboard shows a URL shaped like:

```
https://<your-worker>/f/<feedKey>/playlist.m3u
```

- `?region=jp` forces every channel through that region (otherwise each channel uses its own override or the playlist default).
- Paste it into VLC (`Open Network Stream`), TiviMate, IPTV Smarters, Kodi (PVR IPTV Simple Client), etc.
- Stream URLs inside the M3U look like `https://<your-worker>/f/<feedKey>/s/<channelId>?region=jp`.
- Manifest children are rewritten to signed URLs under `https://<your-worker>/f/<feedKey>/r/<channelId>?r=...&u=...&sig=...`.
- **Rotate key** invalidates the M3U and every signed stream URL for that playlist immediately.

### All playlists (combined M3U)

The dashboard also shows a combined URL for every ingested playlist:

```
https://<your-worker>/all/<allFeedKey>.m3u
```

- It contains every **enabled** channel across all playlists, ordered by playlist name, then channel position.
- Stream URLs inside use each channel's own playlist feed key, region override and playlist region.
- `?region=jp` forces every channel in the combined playlist through that region.
- **Rotate key** on the All playlists panel replaces `<allFeedKey>`, invalidating the combined URL. Per-playlist URLs and already-issued stream URLs are unaffected (use each playlist's Rotate key to revoke those). The combined M3U is rebuilt on every request, so it immediately picks up new playlists, channel edits and per-playlist key rotations.
- Disabled channels are omitted from both per-playlist and combined M3Us.

### Enable / disable channels

Channels are **enabled by default**. Each channel row has a toggle:

- Disabling a channel removes it from the per-playlist M3U and the combined M3U.
- Its `/s/...` stream URL and signed `/r/...` manifest children return `404 Not found` while disabled, so existing players lose access too.
- Disabled channels remain visible (dimmed) in the dashboard so they can be re-enabled.
- Refreshing a playlist preserves `enabled`, region overrides and channel IDs for channels that still exist; newly discovered channels start enabled.
- **Bulk actions**: the channel panel shows **Enable all / Disable all** buttons that apply to every channel currently matching the search and group filters (or the whole playlist when no filter is active). Disabling asks for confirmation; both actions update all matching channels server-side, not just the loaded page, so they work with large filtered playlists too.
- API: `PATCH /api/channels/:id` with `{"enabled": false}` or `{"enabled": true}` (optionally combined with `"region": "kr"` / `"region": null`).
- Bulk API: `POST /api/playlists/:id/channels/bulk` with `{"enabled": false, "search": "...", "group": "..."}`. `search` and `group` are optional; when both are given they intersect, matching the channel list filters. Returns `{"updated": N, "enabled": ..., "filter": {...}, "playlist": {...}}`.

## EPG (XMLTV guide)

Every per-playlist player M3U starts with a `url-tvg` header pointing at Vantage's proxied guide:

```
#EXTM3U url-tvg="https://<your-worker>/f/<feedKey>/epg.xml"
```

The combined feed advertises `https://<your-worker>/all/<allFeedKey>.xml`. Both guides use the same capability key as the M3U (no admin cookie needed), support `HEAD` and `OPTIONS`, and offer raw `.xml.gz` variants (`Content-Type: application/gzip`). `.xml` returns plain XML to clients without compression support, while Cloudflare automatically compresses it (gzip / brotli / zstd) for clients that accept it. Disabled channels are omitted just like in the M3U.

- **Channel entries for every enabled channel**: the generated XMLTV always includes a `<channel>` entry whose `id` matches the M3U `tvg-id` (channels without a source `tvg-id` use their stable Vantage channel ID as a fallback `tvg-id`). Channels with matching listings get `<programme>` entries; unmatched channels remain present with no schedule instead of disappearing.
- **Source matching**: source channels are matched by exact XMLTV ID, base ID before an iptv-org `@feed` suffix (`CNNj.jp@SD` → `CNNj.jp`), and normalized display name (case/punctuation/bracketed tags/country and quality suffixes). Programmes are rewritten to the Vantage `tvg-id` and limited to the window from 6 hours ago through 72 hours ahead.
- **Sources**: the guide URL is derived from:
  1. Per-playlist custom EPG source URLs (`epgUrls`, max 8, editable in **Settings → EPG sources** or via the API). Custom sources override auto selection.
  2. `url-tvg` / `x-tvg-url` headers discovered when an M3U is ingested from a URL or pasted content.
  3. Built-in automatic sources when no custom source is set:
     - **DaddyLive** plugin playlists use [Mikoshi-nyudo/dlhd](https://github.com/Mikoshi-nyudo/dlhd)'s DaddyLive guide (regenerated upstream), with [epgshare01](https://epgshare01.online/epgshare01/) UK and Ireland ripper files filling gaps for channels missing from that guide. Larger country sources can be added as custom `epgUrls` if needed.
     - **Japan** and **South Korea** country playlists use [Open-EPG](https://www.open-epg.com/) and [epg.lat](https://epg.lat/) country guides.
     - Other regions/playlists need custom EPG URLs (one XMLTV URL per line in Settings).
- **Caching**: generated guides are cached for 30 minutes in the Worker isolate and Cloudflare Cache API, so players reuse one build. `POST /api/playlists/:id/epg/refresh` (or **Refresh guide** in the dashboard) rebuilds immediately and records per-source stats. Response headers include `X-EPG-Cache: HIT|MISS`, `X-EPG-Channels`, `X-EPG-Mapped`, `X-EPG-Matched` and `X-EPG-Programmes`.
- **Dashboard**: the Player M3U and All playlists panels show the guide URL with **Copy guide** and **Refresh guide** actions plus the matched-channel/programme counts and last update.

EPG upstreams are public third-party services and can change or rate-limit; coverage depends on which channels each source covers. All guide source URLs go through the same URL-safety checks as playlists (private hosts are blocked unless `ALLOW_PRIVATE_HOSTS=true`).

## Export / import instance config

The top bar has **Export** and **Import** actions (APIs: `GET /api/config/export`, `POST /api/config/import`; admin session required).

- **Export** downloads `vantage-config-YYYY-MM-DD.json` containing every playlist (URL source, pasted M3U text, plugin id/options), its per-playlist settings and EPG sources, every channel with `enabled` / region override / metadata, and the combined-feed key. Deployment secrets (`ADMIN_PASSWORD`, `SESSION_SECRET`, solver token) and the signing secret are **not** exported.
- **Import** validates the entire snapshot before changing anything, then replaces all playlists/channels and the combined-feed key (plus clears cached plugin sessions and EPG statuses). The dashboard asks for confirmation and reloads after import. Feed keys, channel ids and combined-feed key are preserved from the file, so existing player/EPG URLs keep working after migrating an instance.
- Limits: import body up to 20 MB, 200 playlists and 20,000 channels overall; each channel's source URL (http/https or valid `plugin://`) and playlist source/EPG/plugin options are validated with the same rules as normal creation.
- The exported file contains capability keys (feed URLs) and pasted source credentials if any — treat it as sensitive.

## Player authentication

Feed URLs are capability URLs: anyone with the key can fetch that M3U and relay its streams. The same key unlocks that playlist's EPG guide. They cannot access the dashboard or admin API. Rotate the feed key if a player URL leaks (this also rotates the guide URL).

For an extra layer, put Cloudflare Access in front of the Worker and configure a service token on your player (VLC supports custom HTTP headers).

## Relay behavior

- **HLS**: master/media playlists are rewritten (`#EXT-X-STREAM-INF`, `#EXT-X-MEDIA`, `#EXT-X-KEY`, `#EXT-X-MAP`, segments, parts, etc.). Relative URLs resolve against the final URL after redirects. Multiple `URI="..."` attributes per line are handled.
- **Sniffing**: playlists, streams and sub-resources are classified by extension and content type. Trusted media types (video/audio, known media extensions, and `application/json` which some packagers use for fMP4/TS segments) are relayed straight through with no sniffing. Ambiguous responses (e.g. no extension, `application/octet-stream` / `text/plain`) are peeked byte-by-byte: `#EXTM3U` bodies are rewritten, anything else is streamed onward without buffering the whole body. Plain MPEG-TS / wrapped-segment detection uses native `Uint8Array.indexOf` scans, so multi-megabyte segments no longer burn Worker CPU time.
- **MPEG-TS / MP4 / audio**: streamed through natively with `Range` / `If-Range` forwarded, without per-chunk JavaScript stream wrappers in the Worker or the Durable Object relay. Wrapping multi-megabyte segments in several `ReadableStream` layers burned 10–35 ms of Worker CPU per segment, intermittently hitting the Workers CPU limit mid-stream (frozen first frame, periodic glitch/buffer every few segments in TiviMate). Native pass-through keeps segment relay CPU around 1 ms.
- **Transient retries**: a single-region stream/resource fetch retries transient transport failures and HTTP `408/425/429/500/502/503/504` with short backoff (twice on signed child resources, once on primary streams) before returning `502`. Retries are skipped when the previous attempt already spent most of the connect timeout, so a dead origin fails fast instead of multiplying the wait.
- **Stall and bad-response protection**: signed child resources (HLS segments, maps, keys, variants) get a 45 s total transfer deadline enforced natively via the fetch abort signal, so a stalled body is cancelled without any per-chunk JavaScript timeout wrappers. Long-lived primary streams keep an idle-body guard (8–30 s) so half-open origins can't hold a player in buffering forever. Binary responses claiming `text/html` and zero `Content-Length` 200s are rejected rather than handed to the player. `auto` routes fail over across their relay candidates on non-2xx responses (including geo-blocked 403/404s), and `jp`/`kr` relays fail over across the other verified pool nodes in the same country when a node errors.
- **Headers**: playlist-level `User-Agent` and `Referer` can be set per playlist. Per-channel `#EXTVLCOPT:http-user-agent`, `#EXTVLCOPT:http-referrer`, `#EXTHTTP:{...}` and `#EXTINF` attributes `http-user-agent` / `http-referrer` (used by iptv-org lists) override them.
- **Failover**: each playlist can list fallback regions. A region only wins if it returns a 2xx response that passes validation (an HLS manifest must start with `#EXTM3U`; media must be non-empty and not HTML), so geo-blocked 200 HTML pages fail over too. Once a manifest is served, its signed child URLs stay pinned to the region that served it.
- **Security**: only `http(s)` URLs; loopback/private/local hosts are blocked in production (`ALLOW_PRIVATE_HOSTS=true` opts in for local dev). Request bodies and playlists are capped at 5 MB, channels at 20,000 per playlist. `Set-Cookie` from upstreams is stripped and CORS headers are normalized.
- **Refresh**: refreshes preserve the old channel list if upstream fails and surface the error in the dashboard. On success, channels that still exist keep their ID, enabled state and region override; new channels get fresh IDs and start enabled. Player M3U feeds always reflect the latest channel data.

### Poor-bandwidth playback reliability

- **Player buffers adapt to measured throughput**: the built-in hls.js player starts with a 4-segment live cushion, larger forward/back buffers (`maxBufferLength` 45 s, `maxMaxBufferLength` 240 s, `maxBufferSize` 140 MB) and retry policies that keep trying transient fragment/playlist failures (up to 10 fragment error retries and 5 timeout retries with backoff) before showing `fragLoadError`. When measured fragment throughput falls below ~1.4× the stream bitrate it grows the live cushion to 5 segments and `maxBufferLength` to 120 s; after a consistent healthy streak it shrinks back toward 3 segments / 45 s.
- **Stall recovery**: a watchdog skips to the live sync position / calls `startLoad()` after 7 s without playback progress, and a fatal network error or prolonged stall reconnects the HLS pipeline twice before showing the error UI. MPEG-TS channels use `mpegts.js`'s adaptive stash buffer (`enableStashBuffer: true`, 512 KB initial, auto-expanding during slow stretches) and reconnect the engine on network errors or after 12 s of no progress.
- **Worker-side retries** keep flaky origins from surfacing as player errors: transient 5xx/429 responses are retried with backoff, and media bodies stream through the relay natively without JS stream wrappers so playback CPU stays far below the Workers per-request limit. DaddyLive segment/manifest bodies are read natively after the egress relay's body deadline (35 s media / 15 s manifests) instead of per-chunk JavaScript timers, cutting plugin relay CPU from 10–30 ms to a few milliseconds per segment.

## Plugins

Plugins are trusted TypeScript modules bundled with the Worker and registered in `src/plugins/index.ts`. They cannot be uploaded at runtime; installing a plugin means adding code under `src/plugins/` and deploying. A plugin can contribute:

- **A channel source** (`listChannels`): returns channels to store as a plugin-backed playlist. The playlist then behaves like any other playlist — player M3U URL, combined M3U, channel search/groups, enable/disable, region overrides, refresh with state preservation, and `?region=` forcing all work unchanged.
- **A stream handler** (`stream.handle`): relays channels whose `source_url` is `plugin://<pluginId>/...`. It receives region-aware fetch helpers, the requested egress region order, and a `signResourceUrl(target, region)` helper for minting Vantage `/r/` child relay URLs, so plugin streams keep Vantage's regional egress, HMAC-signed child URLs, CORS and disable semantics.

```ts
// src/plugins/types.ts (simplified)
interface VantagePlugin {
  meta: { id: string; name: string; version: string; description: string; options: PluginOptionField[] };
  listChannels?(ctx: PluginListContext): Promise<PluginListResult>;
  stream?: { handle(ctx: PluginStreamContext): Promise<Response> };
}
```

`listChannels` returns `{ key, name, groupTitle, tvgId?, tvgLogo?, url }` entries. `url` is either an ordinary `http(s)` stream URL or a `plugin://<id>/...` locator handled by the plugin. Option fields are declared in `meta.options` (`text`, `url` with http/https validation, or `select` with fixed choices), validated server-side on playlist creation, and shown automatically in the dashboard's **Add playlist → Plugin** tab. Plugin options are fixed at creation; create a new playlist to change them.

`src/plugins/kit.ts` provides shared helpers: `fetchBuffered` (region-chain fetch with failover and per-region attempt diagnostics), `pluginProxyHeaders` (CORS, `X-Proxy-Region`, `X-Egress-Cola`, `X-Stream-Kind`, `X-Proxy-Duration-Ms`), and `pluginTextResponse`. The stream handler should emit those headers so probes and the dashboard player can read the stream kind and actual relay region.

## DaddyLive plugin

The built-in `daddylive` plugin ports [Lunatic16/daddylive-stream-resolver](https://github.com/Lunatic16/daddylive-stream-resolver) into the Worker runtime:

- **Channels**: `GET <base>/24-7-channels.php` is parsed into channels (id, name) and grouped/sorted with the upstream project's classifier (Sports/News/Entertainment/Movies/Kids/Documentary/Music/Live Cams/18+ groups, English-speaking regions first).
- **Resolve**: player-server page → embed iframe chain (including wikisport/blogger hops) → pure-TypeScript extractors for all known embed families (dembed, tiestep `_econfig`, epiembeds, hub AES-CBC config, livelive24/WebM, wideiptv, cdnlivetv, igniteandship, daddy3, Clappr JSON config, matchora, ehgembxe). Base64 and AES-CBC use Web APIs, and zlib/gzip decompression uses `DecompressionStream` instead of Node APIs. Intermediate pages only stop the iframe chain on specific playable markers, so generic obfuscated scripts don't cut a chain short.
- **Fallback**: each channel stores a preferred player (`PLAYER 1`–`PLAYER 7`, default `stream`). If resolving or fetching the playlist fails, the plugin cascades through the remaining players (distinct embed families first, dembed duplicates last) and promotes the working session under the preferred key. If a resolved playlist fetch gets `401`/`403`, the dembed token is invalidated, the session is refreshed once (from the cached embed, then the player page) and the request is retried.
- **Upstream Turnstile + optional solver**: PLAYER 1, 3 and 7 use the dembed edge, which protects its playlist token endpoint with a Cloudflare Turnstile challenge intended for browsers. The Worker cannot run a browser, so without a solver it reports `dembed token required (Turnstile verification required)` for those players and relies on the other players (matchora/Clappr/cdnlivetv/wideiptv/…). When a **FlareSolverr-style solver** is configured (`DADDYLIVE_SOLVER_URL` + optional `DADDYLIVE_SOLVER_TOKEN`, see [DaddyLive solver](#daddylive-solver)), the plugin:
  - asks the solver to open the dembed embed page, let its own Turnstile/player scripts mint `/api/playlist-token`, and capture the token (`token`, `ttl`, optional segment key `k`);
  - caches the solved token like a direct token (background renewal at half TTL) and sends the solver's cookies/User-Agent clearance on subsequent fetches;
  - relays dembed manifests and media through the solver's browser session when the edge rejects direct Worker fetches (the edge fingerprints TLS and ties tokens to the caller's address), remembering that decision per edge for 10 minutes;
  - decrypts premium playlists whose segment URIs are AES-CTR encrypted with the token's `k` field and media sequence;
  - falls back to the solver's generic `request.get` when other player/embed pages hit a Cloudflare challenge.
  When every player fails, the `502` response groups each player's failure reason (for example `PLAYER 1 (stream), PLAYER 3 (watch), PLAYER 7 (hub): dembed token solver failed (…)` or `dembed token required (Turnstile verification required)` when no solver is configured; `PLAYER 2 (cast): cast embed blocked by CDN (HTTP 403); …`) so it is clear whether the preferred player is blocked or the alternatives are unavailable too. Upstream availability changes frequently; some channels have no working player at a given time.
- **Sessions**: resolved sessions (playable URL, referer, family metadata, expiry, actual player) are cached in memory and in D1 `settings` under `plugin:daddylive:session:<channel>:<player>`, so Worker isolates share them. Wideiptv sessions refresh their token before re-resolving. Cached matchora (`plus`) sessions are automatically upgraded to the `cast` player when it is available, because matchora often serves a low-frame-rate (~15 fps) re-encode with irregular timestamps; the upgrade is attempted at most once per 10 minutes and falls back to the cached matchora session if cast fails.
- **Relay**: HLS manifests are fetched through the channel's egress region and rewritten into Vantage signed `/r/` URLs; `#EXT-X-PROGRAM-DATE-TIME` lines are removed. Dembed edges get a freshly minted playlist `t=` token per fetch, stub media playlists are refetched once, and WebP/PNG polyglot segments (`EXIF`, `IEND`, `iTXt` payloads, `KWP1`/`kwLn` pixel-packed, `TIKTIKPX` pixel payloads, raw markers, and TIKTIKGF GIFs) are unwrapped to MPEG-TS. Plain MPEG-TS segments use a fast path with no scan; GIF unwrapping runs in a small embedded WebAssembly LZW kernel (`src/plugins/daddylive/gifKernel.ts`, rebuilt from `scripts/gif-kernel/gif_kernel.c` with `npm run gif-kernel`) with a JS fallback for interlaced/odd GIFs, keeping large segments within Worker CPU limits (the old pure-JS decoder intermittently tripped Cloudflare error 1102 / 503). Hub/livelive24 WebM sessions stream through directly.
- **Fast failover**: first tune is bounded to roughly 45 s across the whole player cascade. When the solver reports a Turnstile rejection (for example error `600010`), the token attempt fails immediately instead of waiting out its timeout, a shared cooldown is recorded in D1 so fresh isolates skip the doomed solve, and non-dembed player servers are tried first until the cooldown expires. When a session refresh fails for a `/r/` segment/playlist, the plugin cascades through the other player servers instead of failing the request. Cached sessions that start answering `404` to their manifest or returning empty stub segments (tiny PAT/PMT-only MPEG-TS payloads with no media) are refreshed once and then dropped from memory + D1 so the next reload cascades to a working player instead of buffering forever. Degenerate playlists with no segments or only zero-duration fragments are rejected so a broken upstream player server fails over instead of making the client buffer indefinitely. Solver requests cancelled by a closed player connection are dropped from the browser queue, and busy-queue waits fail fast rather than piling up abandoned work.
- **Resilient media fetch**: segment/manifest downloads enforce connect and total body deadlines natively in the egress relay (35 s media, 15 s manifests), retry transient statuses and transport errors up to 3 times with backoff, and consume response bodies natively (`arrayBuffer`) rather than through a per-chunk JavaScript reader/timer loop so multi-MB segments stay far below the Worker CPU limit.
- **Options**:
  - `server` — preferred player: `stream` (default), `cast`, `watch`, `plus`, `casting`, `player`, `hub`.
  - `baseUrl` — optional upstream origin override (default `https://thedaddy.li`; the site redirects to its current mirror). Private/localhost bases are rejected in production.
- **Behaviour**: first tune of a channel can take a few seconds while failing players cascade before a working one is found; subsequent requests reuse the cached session. Player streams still respect playlist/channel region overrides and `?region=`. Disabled plugin channels return `404` from `/s/` and `/r/` and disappear from all M3Us like any other channel.

DaddyLive upstream pages, embed encryption and CDN rules are third-party and can change without notice. If player pages move, set the playlist's **Upstream base URL** option when creating the plugin playlist. Use this plugin only in accordance with the laws and terms of service that apply to you.

### DaddyLive solver

The optional solver is a standalone FlareSolverr-style headless-browser service bundled in [`solver/`](solver/README.md). It uses Playwright Chromium to solve Turnstile on the dembed embed page and relay manifests/segments from the same browser session (same address, TLS fingerprint and cookies).

Run it with Docker:

```bash
cd solver
# edit SOLVER_TOKEN in docker-compose.yml (use a long random value)
docker compose up -d --build
```

Then point the Worker at it:

```bash
npx wrangler secret put DADDYLIVE_SOLVER_TOKEN   # same value as SOLVER_TOKEN
# Variable: DADDYLIVE_SOLVER_URL=https://solver.example.com (or a private/tunnel URL)
```

For local development put both in `.dev.vars`:

```dotenv
DADDYLIVE_SOLVER_URL=http://127.0.0.1:8191
DADDYLIVE_SOLVER_TOKEN=local-solver-token
```

`FLARESOLVERR_URL` / `FLARESOLVERR_TOKEN` are accepted as aliases. The solver URL must pass the same URL-safety checks as other upstreams (private hosts require `ALLOW_PRIVATE_HOSTS=true`, so use HTTPS for a remote solver in production). Without `DADDYLIVE_SOLVER_URL`, behaviour is unchanged. See [`solver/README.md`](solver/README.md) for the HTTP API, environment variables, headed-mode fallback and security notes. Keep the solver private (token, VPN/tunnel/firewall) — it drives a real browser.

## Requirements

- Cloudflare account with Workers and D1 (the free plan works; Durable Objects on SQLite are available on the free plan).
- Node.js 20+ and Wrangler 4.45+ (for automatic D1 provisioning) for local development/deployment.
- Optional, for the DaddyLive Turnstile solver: Docker (or Node.js 20+ with Playwright Chromium) on a host that can run a headless browser.
- Optional, only to regenerate the embedded GIF unwrap kernel: `clang` with a `wasm32` target (`npm run gif-kernel`). The generated `src/plugins/daddylive/gifKernel.ts` is committed, so normal builds and deploys do not need it.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars    # set ADMIN_PASSWORD, optionally ALLOW_PRIVATE_HOSTS=true
npm run dev                       # http://localhost:8787
```

Wrangler creates a local D1 database automatically. Tables are also created lazily by the Worker on first use. Open `/login`, sign in with the password from `.dev.vars`, then add a playlist.

Local Wrangler has no real Cloudflare colos, so region hints and `jp`/`kr` pools cannot be verified locally. Use `wrangler dev --remote` or a deployed Worker to see real placements in the Regions modal. Note: `--remote` uses real Cloudflare resources; use a separate D1/preview setup if you don't want to touch production data.

## Tests

```bash
npm run check   # tsc --noEmit + vitest (unit + integration in workerd)
```

For a live check against deployed player feeds (primary manifest → newest segment, plus optional repeated playlist/segment soak), run:

```bash
node scripts/stability-check.mjs "https://<your-worker>/all/<allFeedKey>.m3u" --concurrency 4 --soak-iterations 6
```

Integration tests run the Worker in workerd with real D1 + Durable Objects, and a loopback fake IPTV origin (`test/global-setup.ts`) serving HLS playlists, keys, segments with ranges, redirects, header-gated channels, flaky regions, a deterministic trace endpoint that simulates `apac-ne` pool placement (NRT/JP misses before ICN/KR), and a fake DaddyLive upstream (channel list, player/embed pages, dembed token minting, `_econfig`/hub fixtures, WebP/PNG-wrapped segments, 401/403 retry, player-server fallback) plus a fake solver endpoint (Turnstile-gated dembed tokens, AES-CTR encrypted playlists, solver-relayed fetches, challenged pages and bearer auth). Plugin unit tests cover the decrypt extractors, base64/AES helpers, every segment unwrapper (including the WASM GIF kernel path), solver helpers (challenge detection, cookie/clearance handling) and premium playlist decryption. Integration coverage also exercises origin-aware auto routing with persisted host candidates, auto-route candidate failover on 403, rejection/failover of HTML and zero-byte media responses, and transient signed-segment retries.

## Deploy

### One-time setup

```bash
# Authenticate (or export CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID)
npx wrangler login

# Optional if you want an explicit database id; Wrangler 4.45+ can also
# auto-provision D1 on first deploy when database_id is omitted.
npx wrangler d1 create vantage-iptv-proxy
# Paste the returned database_id into wrangler.jsonc.

# 1. Deploy the Worker.
npm run deploy

# 2. Set the admin password and recommended stable secrets.
npx wrangler secret put ADMIN_PASSWORD
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
openssl rand -base64 32 | npx wrangler secret put SIGNING_SECRET

# 3. Optional DaddyLive solver (see solver/README.md).
npx wrangler secret put DADDYLIVE_SOLVER_TOKEN
# Also set the variable DADDYLIVE_SOLVER_URL to the solver's HTTPS URL.
```

The Worker fails closed if `ADMIN_PASSWORD` is missing: the sign-in page shows that access is not configured, and no API or asset is reachable.

Tables are created lazily by the Worker, so no migration step is required. The optional SQL files in `migrations/` mirror that schema if you prefer applying them explicitly (`npm run db:migrate:local` / `db:migrate:remote`).

### Non-interactive deploy

Copy `.env.example` to `.env.deploy` (gitignored) and fill in:

```bash
CLOUDFLARE_API_TOKEN=...     # Account: Workers Scripts Edit, D1 Edit, Account Settings Read
CLOUDFLARE_ACCOUNT_ID=...
```

Then:

```bash
set -a; source .env.deploy; set +a; npm run deploy
```

The token needs **Workers Scripts: Edit** and **D1: Edit**. `Account Settings: Read` avoids a membership warning from Wrangler.

### GitHub Workers Builds

Connect the GitHub repository in **Workers & Pages → Create → Workers → Connect to Git**. Use:

- **Build command**: leave empty (or `npm ci`)
- **Deploy command**: `npm run deploy` (runs `wrangler deploy`; the Worker creates tables lazily, so no separate migration command is required)
- **Root directory**: repository root (or `cf-iptv-proxy` if the project lives in a subfolder)

Environment/secrets to configure on the Worker: `ADMIN_PASSWORD` (required), `SESSION_SECRET`, `SIGNING_SECRET` (recommended). `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` are provided by the Workers Builds integration; don't hardcode them.

## API overview

All admin endpoints require the session cookie from `POST /api/auth/login` (`{"password":"..."}`).

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/login` | Sign in; sets HttpOnly session cookie (7 days) |
| `POST` | `/api/auth/logout` | Clear session cookie |
| `GET` | `/api/auth/session` | `{configured, authenticated}` |
| `GET` | `/api/config` | Regions, presets, limits, defaults |
| `GET` | `/api/config/export` | Download a JSON snapshot of playlists, channels, EPG sources, state and feed keys |
| `POST` | `/api/config/import` | Validate and replace the instance from an exported snapshot |
| `GET` | `/api/plugins` | Installed plugins with metadata, option schema and capabilities |
| `GET` | `/api/all-feed` | Combined-feed key, path, enabled/total channel counts and playlist count |
| `POST` | `/api/all-feed/rotate` | Issue a new combined-feed key |
| `GET` | `/api/regions/probe?region=jp` | Probe actual relay colo/country/latency |
| `GET` / `POST` | `/api/playlists` | List / create playlists. Provide exactly one source: `url`, `content`, or `plugin` (plus optional `options` object for plugin playlists); also accepts `region`, `fallbackRegions`, `userAgent`, `referer`, `name`, `epgUrls` (array of XMLTV URLs) |
| `GET` / `PATCH` / `DELETE` | `/api/playlists/:id` | Detail+groups / update settings including `epgUrls` (`pluginOptions` are fixed at creation) / delete |
| `POST` | `/api/playlists/:id/refresh` | Re-fetch and re-parse |
| `POST` | `/api/playlists/:id/rotate-feed` | Issue a new feed key |
| `GET` | `/api/playlists/:id/epg` | EPG guide paths, resolved source URLs and stored last-refresh status |
| `POST` | `/api/playlists/:id/epg/refresh` | Rebuild the playlist guide and return per-source match stats |
| `POST` | `/api/all-feed/epg/refresh` | Rebuild the combined guide for every enabled channel |
| `GET` | `/api/playlists/:id/channels?search=&group=&limit=&offset=` | Paged channel list |
| `POST` | `/api/playlists/:id/channels/bulk` | Enable/disable all channels matching optional `search` / `group` filters (`{"enabled": false, "search": "...", "group": "..."}`) |
| `GET` | `/api/playlists/:id/channels/:channelId/probe?region=` | Stream kind/region metadata for the player |
| `PATCH` | `/api/channels/:id` | Set/clear per-channel `region` override and/or `enabled` boolean |

Player-facing (capability key in path, no admin cookie):

| Method | Path | Purpose |
| --- | --- | --- |
| `GET`/`HEAD` | `/all/:allFeedKey.m3u?region=` | Combined M3U of every enabled channel across all playlists (`url-tvg` points at the combined guide) |
| `GET`/`HEAD` | `/all/:allFeedKey.xml` (or `.xml.gz`) | Combined XMLTV guide for all enabled channels |
| `GET`/`HEAD` | `/f/:feedKey/playlist.m3u?region=` | Per-playlist M3U with relayed stream URLs (enabled channels only; `url-tvg` points at the playlist guide) |
| `GET`/`HEAD` | `/f/:feedKey/epg.xml` (or `.xml.gz`) | Per-playlist XMLTV guide (matched listings remapped to channel `tvg-id`s) |
| `GET`/`HEAD` | `/f/:feedKey/s/:channelId?region=` | Primary stream relay (manifest rewrite or passthrough; 404 while disabled) |
| `GET`/`HEAD` | `/f/:feedKey/r/:channelId?r=&u=&sig=` | Signed manifest child / segment / key relay |

Unauthenticated non-API routes redirect to `/login`; unauthenticated API calls return `401`. Invalid feed keys return `404 Not found`.

## Project layout

```
src/
  index.ts         Worker router, auth, admin API, feed playlist route
  auth.ts          Password check, HMAC session cookies
  login.ts         Generic standalone sign-in page (public)
  egress.ts        Durable Object relay, location hints, JP/KR pool, probes
  stream.ts        Resource resolution, failover, manifest/segment proxying
  hls.ts           HLS URI rewriting
  m3u.ts           M3U parser + player M3U builder
  signing.ts       HMAC signing for relay URLs
  db.ts            D1 schema + queries
  epg.ts           XMLTV source fetching, matching, filtering/remapping and guide caching
  instance.ts      Instance config export/import validation and apply
  http.ts          URL safety, response helpers, base64url
  regions.ts       Region catalog + validation
  env.ts           Bindings and constants
  plugins/
    types.ts       Plugin contracts (channel source + stream handler contexts)
    kit.ts         Shared plugin fetch/response helpers
    index.ts       Plugin registry, plugin:// URL parser, option validation
    daddylive/     Built-in DaddyLive plugin (channels, decrypt, sessions, tokens, solver client, premium decrypt, HLS relay, unwrap, embedded GIF WASM kernel)
solver/            Optional FlareSolverr-style Playwright solver service for DaddyLive (Docker + Node)
public/            Dashboard (vanilla HTML/CSS/JS), MFC design tokens + fonts, vendored players
docs/              README banner graphic
migrations/        Optional explicit D1 migrations (runtime lazy schema matches them)
test/              Unit + workerd integration tests and fake upstream
scripts/           Vendor copy script + GIF WASM kernel source/build script
wrangler.jsonc     Worker config (assets gated via run_worker_first, DO + D1 bindings)
```

## Limitations

- Location hints and the JP/KR pool are best effort, not guarantees of egress country. `auto` chooses the lowest measured latency relay for each upstream host (cached 30 minutes), which is a network-distance heuristic rather than a guaranteed geographic match; first use of a new host adds a brief probe step.
- No server-side transcoding; unsupported codecs/containers must be played by a compatible client. HLS and MPEG-TS are the relayed formats; DASH (`.mpd`) manifests (for example MNB World) are passed through unmodified and are not proxy-rewritten, so their child URLs will not resolve through Vantage.
- Plugins are compiled into the Worker; there is no remote plugin marketplace or dynamic code loading.
- The DaddyLive plugin depends on third-party upstream pages and CDNs; when they change, its extractors or fallback order may need updating. Its first channel tune can take several seconds while failing players cascade; later requests reuse the cached session. Large polyglot GIF/WebP/PNG segments still require more CPU than plain TS segments, but the WASM kernel and fast unwrap paths keep them below Worker CPU limits in testing.
- DaddyLive's Turnstile-gated dembed players (PLAYER 1/3/7) only work with a configured solver service; the solver runs a real browser and may need a non-datacenter address or headed Chromium (`SOLVER_HEADLESS=0` under Xvfb) if Cloudflare rejects the automated browser. When Turnstile rejects the solver browser (error codes in the `600*`/`300*` families), the plugin fails over to the other player servers and skips the solver token flow for a cooldown period; playback remains available through the non-Turnstile players. Other player servers continue to work without a solver.
- No DVR or catch-up features. EPG coverage depends on free public XMLTV sources; channels without listings still appear in the guide with no programmes, and other regions/playlists can add their own XMLTV URLs.
- Live stream playback in browsers depends on hls.js/mpegts.js and codec support; use VLC or another player for anything the browser can't decode.

## Credits

- UI styling follows the [MFC Design System v1.2 — The Salmon Standard](https://github.com/pukikiko/mfc-design-system): Instrument Serif italic headings, IBM Plex Mono copy, frosted glass panes, 0px radius, Salmon `#FA8072` accents, soft shadows, braille loading and Ink / Paper themes.
- Typefaces: **Instrument Serif** and **IBM Plex Mono** (SIL Open Font License 1.1); self-hosted in `public/fonts/` with their licence files.
- Vendored browser libraries: [hls.js](https://github.com/video-dev/hls.js) and [mpegts.js](https://github.com/xqq/mpegts.js) (Apache-2.0); licence files are in `public/vendor/`.

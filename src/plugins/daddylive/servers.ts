// Player-server profiles and upstream transport rules, ported from
// daddylive-stream-resolver (src/servers, src/proxy/rules.ts).

export const PLAYERS = [
  { id: "stream", label: "PLAYER 1" },
  { id: "cast", label: "PLAYER 2" },
  { id: "watch", label: "PLAYER 3" },
  { id: "plus", label: "PLAYER 4" },
  { id: "casting", label: "PLAYER 5" },
  { id: "player", label: "PLAYER 6" },
  { id: "hub", label: "PLAYER 7" },
] as const;

export type PlayerServer = (typeof PLAYERS)[number]["id"];

export const PLAYER_IDS: PlayerServer[] = PLAYERS.map((player) => player.id);
export const DEFAULT_SERVER: PlayerServer = "stream";

export function isPlayerServer(value: unknown): value is PlayerServer {
  return typeof value === "string" && (PLAYER_IDS as string[]).includes(value);
}

export function playerLabel(server: PlayerServer): string {
  return PLAYERS.find((player) => player.id === server)?.label ?? server;
}

export type RefererMode = "required" | "omit" | "optional";

export interface ServerProfile {
  id: PlayerServer;
  label: string;
  transport: {
    refererMode: RefererMode;
    refererOrigin?: string;
    vlcDirectPlayable: boolean;
    mpvDirectPlayable: boolean;
    toolsUserAgent?: boolean;
  };
}

const PROFILES: Record<PlayerServer, ServerProfile> = {
  stream: {
    id: "stream",
    label: "PLAYER 1",
    transport: { refererMode: "required", vlcDirectPlayable: true, mpvDirectPlayable: true, toolsUserAgent: true },
  },
  cast: {
    id: "cast",
    label: "PLAYER 2",
    transport: { refererMode: "required", vlcDirectPlayable: true, mpvDirectPlayable: true, toolsUserAgent: true },
  },
  watch: {
    id: "watch",
    label: "PLAYER 3",
    transport: { refererMode: "optional", vlcDirectPlayable: false, mpvDirectPlayable: false },
  },
  plus: {
    id: "plus",
    label: "PLAYER 4",
    transport: {
      refererMode: "required",
      refererOrigin: "https://ehgembxe.cfd/",
      vlcDirectPlayable: false,
      mpvDirectPlayable: false,
    },
  },
  casting: {
    id: "casting",
    label: "PLAYER 5",
    transport: { refererMode: "required", vlcDirectPlayable: false, mpvDirectPlayable: false },
  },
  player: {
    id: "player",
    label: "PLAYER 6",
    transport: { refererMode: "omit", vlcDirectPlayable: true, mpvDirectPlayable: true },
  },
  hub: {
    id: "hub",
    label: "PLAYER 7",
    transport: { refererMode: "required", vlcDirectPlayable: true, mpvDirectPlayable: true, toolsUserAgent: true },
  },
};

export function serverProfile(server: PlayerServer): ServerProfile {
  return PROFILES[server];
}

/** Referer value sent to stream/CDN hosts for a session. */
export function streamReferer(server: PlayerServer, embedUrl: string): string {
  const profile = serverProfile(server);
  if (profile.transport.refererMode === "omit") return "";
  if (profile.transport.refererMode === "required") {
    return profile.transport.refererOrigin ?? embedUrl;
  }
  return embedUrl;
}

export interface UpstreamRule {
  refererMode: RefererMode;
  forceReferer?: string;
  rewritePlaylist: boolean;
}

export function upstreamRuleFor(playableUrl: string): UpstreamRule {
  let host = "";
  try {
    host = new URL(playableUrl).hostname;
  } catch {
    return { refererMode: "optional", rewritePlaylist: true };
  }
  if (/7odxv0l067ka|tiestep|assetrage/i.test(host)) {
    return { refererMode: "required", rewritePlaylist: true };
  }
  if (/bluetier|wideiptv|cdnlivetv/i.test(host)) {
    return { refererMode: "omit", rewritePlaylist: true };
  }
  if (/dreamstream|livelive24/i.test(host)) {
    return { refererMode: "optional", rewritePlaylist: false };
  }
  if (/tiktokcdn/i.test(host)) {
    return { refererMode: "omit", rewritePlaylist: true };
  }
  if (/biboguv|matchora|redoboj/i.test(host)) {
    return { refererMode: "required", rewritePlaylist: true };
  }
  if (/sytes\.net|ehgembxe/i.test(host)) {
    return { refererMode: "required", forceReferer: "https://ehgembxe.cfd/", rewritePlaylist: true };
  }
  return { refererMode: "optional", rewritePlaylist: true };
}

/** True when a session's signed URL is missing or about to expire. */
export function needsRefresh(
  meta: Record<string, string>,
  leadSec = 45,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const expiresAt = Number(meta.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return nowSec >= expiresAt - leadSec;
}

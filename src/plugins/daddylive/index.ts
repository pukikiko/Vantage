import type { PluginListContext, PluginListResult, VantagePlugin } from "../types";
import { classifyAndSort, parseChannelList } from "./channels";
import { DADDYLIVE_PLUGIN_ID, htmlHeaders, resolvePluginConfig } from "./config";
import { DEFAULT_SERVER, PLAYERS } from "./servers";
import { handleDaddyliveStream } from "./stream";

export const daddylivePlugin: VantagePlugin = {
  meta: {
    id: DADDYLIVE_PLUGIN_ID,
    name: "DaddyLive",
    version: "1.1.0",
    description:
      "DaddyLive / DLHD channel resolver. Resolves player embeds to HLS with automatic player-server fallback, optional Turnstile solver for token-gated dembed players, playlist token minting and wrapped-segment unwrapping.",
    homepage: "https://github.com/Lunatic16/daddylive-stream-resolver",
    options: [
      {
        key: "server",
        label: "Preferred player",
        type: "select",
        default: DEFAULT_SERVER,
        choices: PLAYERS.map((player) => ({ value: player.id, label: player.label })),
        description: "Tried first. If it fails, the plugin falls back through the remaining players automatically.",
      },
      {
        key: "baseUrl",
        label: "Upstream base URL",
        type: "url",
        placeholder: "https://thedaddy.li/",
        description: "Optional. Leave blank to use the built-in DaddyLive origin.",
      },
    ],
  },

  async listChannels(ctx: PluginListContext): Promise<PluginListResult> {
    const config = resolvePluginConfig(ctx.options);
    const listUrl = `${config.baseUrl}/24-7-channels.php`;
    const result = await ctx.fetch(listUrl, { headers: htmlHeaders(listUrl) });
    const channels = parseChannelList(result.response.text());
    if (channels.length === 0) {
      throw new Error("No channels found in the upstream channel list");
    }
    const entries = classifyAndSort(channels);
    return {
      channels: entries.map(({ channel, group }) => ({
        key: String(channel.id),
        name: channel.name,
        groupTitle: group,
        tvgId: String(channel.id),
        tvgName: channel.name,
        tvgLogo: null,
        url: `plugin://${DADDYLIVE_PLUGIN_ID}/channel/${channel.id}?server=${config.server}`,
      })),
      egress: {
        region: result.region,
        colo: result.colo,
        durationMs: result.durationMs,
        attempts: result.attempts,
      },
    };
  },

  stream: {
    handle: handleDaddyliveStream,
  },
};

import type { PluginStreamContext } from "../types";
import { resolvePluginConfig, type DaddyliveConfig } from "./config";
import type { ResolveNetwork } from "./decrypt";
import { createResolveNetwork } from "./net";

export interface DaddyliveRuntime {
  ctx: PluginStreamContext;
  config: DaddyliveConfig;
  net: ResolveNetwork;
}

export function createRuntime(ctx: PluginStreamContext): DaddyliveRuntime {
  const config = resolvePluginConfig(ctx.pluginOptions);
  return { ctx, config, net: createResolveNetwork(ctx) };
}

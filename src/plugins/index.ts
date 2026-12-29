import { checkHttpUrl } from "../http";
import { daddylivePlugin } from "./daddylive";
import type { PluginLocator, PluginSummary, VantagePlugin } from "./types";

export const PLUGINS: VantagePlugin[] = [daddylivePlugin];

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;

const registry = new Map<string, VantagePlugin>();
for (const plugin of PLUGINS) {
  if (!PLUGIN_ID_RE.test(plugin.meta.id)) {
    throw new Error(`Invalid plugin id: ${plugin.meta.id}`);
  }
  if (registry.has(plugin.meta.id)) {
    throw new Error(`Duplicate plugin id: ${plugin.meta.id}`);
  }
  registry.set(plugin.meta.id, plugin);
}

export function getPlugin(id: string | null | undefined): VantagePlugin | null {
  if (!id) return null;
  return registry.get(id) ?? null;
}

export function listPlugins(): VantagePlugin[] {
  return [...PLUGINS];
}

export function pluginSummaries(): PluginSummary[] {
  return PLUGINS.map((plugin) => ({
    id: plugin.meta.id,
    name: plugin.meta.name,
    version: plugin.meta.version,
    description: plugin.meta.description,
    ...(plugin.meta.homepage ? { homepage: plugin.meta.homepage } : {}),
    providesChannels: typeof plugin.listChannels === "function",
    handlesStreams: typeof plugin.stream?.handle === "function",
    options: plugin.meta.options,
  }));
}

/** Canonical source URL stored on plugin-backed playlist rows. */
export function pluginSourceUrl(pluginId: string): string {
  return `plugin://${pluginId}`;
}

/** Parse a `plugin://<pluginId>/<path>?<query>` channel locator. */
export function parsePluginUrl(raw: string | null | undefined): PluginLocator | null {
  if (typeof raw !== "string" || !raw.startsWith("plugin://")) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "plugin:") return null;
  const pluginId = parsed.hostname.toLowerCase();
  if (!PLUGIN_ID_RE.test(pluginId)) return null;
  const path = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  return {
    pluginId,
    path,
    segments: path ? path.split("/") : [],
    params: parsed.searchParams,
    raw,
  };
}

export class PluginConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginConfigError";
  }
}

/** Defensive parse of plugin options stored as JSON in D1. */
export function parseStoredPluginOptions(json: string | null | undefined): Record<string, string> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.length <= 500) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** Validate admin-supplied plugin options against the plugin's option schema. */
export function validatePluginOptions(
  plugin: VantagePlugin,
  raw: unknown,
  allowPrivate: boolean,
): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PluginConfigError("options must be a JSON object");
  }
  const fields = new Map(plugin.meta.options.map((field) => [field.key, field]));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = fields.get(key);
    if (!field) {
      throw new PluginConfigError(`Unknown option "${key}" for plugin ${plugin.meta.name}`);
    }
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new PluginConfigError(`Option "${field.label}" must be a string`);
    }
    const cleaned = String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (!cleaned) continue;
    if (cleaned.length > 500) {
      throw new PluginConfigError(`Option "${field.label}" must be 500 characters or fewer`);
    }
    if (field.type === "select" && field.choices && !field.choices.some((choice) => choice.value === cleaned)) {
      throw new PluginConfigError(
        `Invalid value for "${field.label}". Choose one of: ${field.choices.map((choice) => choice.value).join(", ")}`,
      );
    }
    if (field.type === "url") {
      const check = checkHttpUrl(cleaned, allowPrivate);
      if (!check.ok) {
        throw new PluginConfigError(
          `Option "${field.label}" must be a valid http:// or https:// URL (${check.error ?? "invalid URL"})`,
        );
      }
    }
    out[key] = cleaned;
  }
  for (const field of plugin.meta.options) {
    if (field.required && !out[field.key] && !field.default) {
      throw new PluginConfigError(`Option "${field.label}" is required`);
    }
  }
  return out;
}

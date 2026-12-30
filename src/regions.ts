// Egress regions. Each non-"auto" region maps to a Durable Object location hint.
// Hints are best-effort: Cloudflare may place a relay in a nearby data center,
// especially for sam / afr / me.
//
// "jp" and "kr" are country-targeted profiles. Cloudflare has no country-level
// location hint, so the Worker creates a pool of apac-ne relay objects (which
// can land in KIX/NRT in Japan or ICN in South Korea), probes where each one
// actually lives, and pins traffic to a node verified in the target country.

export const REGION_HINTS = [
  "wnam",
  "enam",
  "sam",
  "weur",
  "eeur",
  "me",
  "afr",
  "apac",
  "apac-ne",
  "apac-se",
  "oc",
] as const;

export type RegionHint = (typeof REGION_HINTS)[number];
export type CountryTarget = "JP" | "KR";
export type RegionId = "auto" | "jp" | "kr" | RegionHint;

export interface RegionInfo {
  id: RegionId;
  /** Uppercase badge text shown in the UI. */
  code: string;
  name: string;
  description: string;
  /** Durable Object location hint. `null` means direct fetch from the Worker edge. */
  hint: RegionHint | null;
  /** True when Cloudflare commonly places this hint in a nearby supported region. */
  bestEffort: boolean;
  /** Country-targeted profiles only: country label for the verified relay. */
  targetCountry?: CountryTarget;
  /**
   * Country-targeted profiles only: Cloudflare colo codes accepted as being in
   * the target country. Selection uses the actual colo reported by a trace
   * request made inside the relay (the trace `loc` field can reflect the
   * registration country of Cloudflare's egress IP rather than the data center).
   */
  targetColos?: string[];
}

export const REGIONS: RegionInfo[] = [
  {
    id: "auto",
    code: "AUTO",
    name: "Auto (nearest origin)",
    description:
      "Probes regional relays and routes each upstream host through the relay closest to the stream server (falls back to the request edge if probes fail).",
    hint: null,
    bestEffort: false,
  },
  {
    id: "jp",
    code: "JP",
    name: "Japan (targeted)",
    description:
      "Country-targeted. Probes apac-ne relay nodes until one is verified in Japan (KIX/NRT), then pins traffic there.",
    hint: "apac-ne",
    bestEffort: true,
    targetCountry: "JP",
    targetColos: ["KIX", "NRT", "FUK", "OKA", "CTS"],
  },
  {
    id: "kr",
    code: "KR",
    name: "South Korea (targeted)",
    description:
      "Country-targeted. Probes apac-ne relay nodes until one is verified in South Korea (ICN), then pins traffic there.",
    hint: "apac-ne",
    bestEffort: true,
    targetCountry: "KR",
    targetColos: ["ICN"],
  },
  {
    id: "apac-ne",
    code: "APAC-NE",
    name: "Northeast Asia-Pacific",
    description: "Single apac-ne relay. Best-effort — it may land in Japan or South Korea.",
    hint: "apac-ne",
    bestEffort: true,
  },
  {
    id: "apac",
    code: "APAC",
    name: "Asia-Pacific",
    description: "Broad placement across Asia-Pacific data centers.",
    hint: "apac",
    bestEffort: false,
  },
  {
    id: "apac-se",
    code: "APAC-SE",
    name: "Southeast Asia-Pacific",
    description: "Focused placement for Southeast Asia-Pacific.",
    hint: "apac-se",
    bestEffort: false,
  },
  {
    id: "oc",
    code: "OC",
    name: "Oceania",
    description: "Relay placed near Australian and New Zealand data centers.",
    hint: "oc",
    bestEffort: false,
  },
  {
    id: "wnam",
    code: "WNAM",
    name: "Western North America",
    description: "Relay placed near western North American data centers.",
    hint: "wnam",
    bestEffort: false,
  },
  {
    id: "enam",
    code: "ENAM",
    name: "Eastern North America",
    description: "Relay placed near eastern North American data centers.",
    hint: "enam",
    bestEffort: false,
  },
  {
    id: "sam",
    code: "SAM",
    name: "South America",
    description: "Hinted at South America. May be placed in a nearby supported region.",
    hint: "sam",
    bestEffort: true,
  },
  {
    id: "weur",
    code: "WEUR",
    name: "Western Europe",
    description: "Relay placed near western European data centers.",
    hint: "weur",
    bestEffort: false,
  },
  {
    id: "eeur",
    code: "EEUR",
    name: "Eastern Europe",
    description: "Relay placed near central and eastern European data centers.",
    hint: "eeur",
    bestEffort: false,
  },
  {
    id: "me",
    code: "ME",
    name: "Middle East",
    description: "Hinted at the Middle East. May be placed in a nearby supported region.",
    hint: "me",
    bestEffort: true,
  },
  {
    id: "afr",
    code: "AFR",
    name: "Africa",
    description: "Hinted at Africa. May be placed in a nearby supported region.",
    hint: "afr",
    bestEffort: true,
  },
];

export const DEFAULT_REGION: RegionId = "auto";
export const MAX_FALLBACK_REGIONS = 12;

const REGION_MAP = new Map<string, RegionInfo>(REGIONS.map((region) => [region.id, region]));

export function isRegionId(value: unknown): value is RegionId {
  return typeof value === "string" && REGION_MAP.has(value);
}

export function getRegion(id: RegionId): RegionInfo {
  return REGION_MAP.get(id) ?? REGIONS[0]!;
}

export function regionName(id: RegionId): string {
  return getRegion(id).name;
}

export function formatRegionList(): string {
  return REGIONS.map((region) => region.id).join(", ");
}

/**
 * Validate, dedupe and cap a list of fallback regions. The primary region is
 * removed from the failover order.
 */
export function normalizeFallbackRegions(value: unknown, primary: RegionId): RegionId[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const result: RegionId[] = [];
  for (const item of value) {
    if (!isRegionId(item)) return null;
    if (item === primary) continue;
    if (!result.includes(item)) result.push(item);
  }
  return result.slice(0, MAX_FALLBACK_REGIONS);
}

export function buildRegionOrder(primary: RegionId, fallbacks: Iterable<RegionId>): RegionId[] {
  const order: RegionId[] = [];
  for (const region of [primary, ...fallbacks]) {
    if (!order.includes(region)) order.push(region);
  }
  return order;
}

/** Parse a stored JSON fallback list defensively, dropping unknown entries. */
export function parseStoredFallbacks(json: string | null | undefined, primary: RegionId): RegionId[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const result: RegionId[] = [];
    for (const item of parsed) {
      if (!isRegionId(item) || item === primary || result.includes(item)) continue;
      result.push(item);
    }
    return result.slice(0, MAX_FALLBACK_REGIONS);
  } catch {
    return [];
  }
}

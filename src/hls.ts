import { checkHttpUrl } from "./http";

export type UriRewriter = (absoluteUrl: string) => Promise<string | null> | string | null;

/**
 * Resolve a URI found in an HLS playlist against the playlist's final URL.
 * Returns null for non-HTTP schemes (data:, skd:, ...), malformed URIs, and
 * disallowed private hosts.
 */
export function resolveHlsReference(reference: string, baseUrl: string, allowPrivate = false): string | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("skd:") || lower.startsWith("blob:") || lower.startsWith("file:")) {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }
  const check = checkHttpUrl(resolved.toString(), allowPrivate);
  return check.ok && check.url ? check.url.toString() : null;
}

/**
 * Rewrite every URI in an HLS master or media playlist: variant streams, media
 * renditions, segments, initialization maps, encryption keys, parts, etc.
 * Relative references are resolved against `baseUrl` (the playlist's final URL
 * after redirects).
 */
export async function rewriteManifest(
  manifest: string,
  baseUrl: string,
  rewrite: UriRewriter,
  allowPrivate = false,
): Promise<string> {
  const lines = manifest.split(/\r?\n/);
  const output: string[] = [];

  for (const line of lines) {
    if (!line.trim()) {
      output.push("");
      continue;
    }

    if (line.startsWith("#")) {
      if (!/URI="/i.test(line)) {
        output.push(line);
        continue;
      }
      const attrRe = /\b([A-Za-z0-9-]*URI)="([^"]*)"/gi;
      let result = "";
      let lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = attrRe.exec(line))) {
        const attrName = match[1]!;
        const rawReference = match[2]!;
        const absolute = resolveHlsReference(rawReference, baseUrl, allowPrivate);
        let replacement = match[0];
        if (absolute) {
          const mapped = await rewrite(absolute);
          if (mapped) replacement = `${attrName}="${mapped}"`;
        }
        result += line.slice(lastIndex, match.index) + replacement;
        lastIndex = match.index + match[0].length;
      }
      result += line.slice(lastIndex);
      output.push(result);
      continue;
    }

    const reference = line.trim();
    const absolute = resolveHlsReference(reference, baseUrl, allowPrivate);
    if (!absolute) {
      output.push(reference);
      continue;
    }
    const mapped = await rewrite(absolute);
    output.push(mapped ?? reference);
  }

  return `${output.join("\n").replace(/\n+$/, "")}\n`;
}

/** True when a playlist body looks like an HLS playlist. */
export function isHlsManifestText(text: string): boolean {
  return /^\s*#EXTM3U/.test(text.replace(/^\uFEFF/, ""));
}

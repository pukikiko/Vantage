// Decryption for token-gated premium (dembed) playlists. The edge may list
// segment URIs as base64url(AES-CTR(url)) keyed by the token response's `k`
// field and the media sequence number (big-endian 16-byte counter block).
import { base64ToBytes } from "./crypto";

function counterBlock(seq: number): Uint8Array {
  const block = new Uint8Array(16);
  let value = Math.max(0, Math.floor(seq));
  for (let i = 15; i >= 0 && value > 0; i--) {
    block[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return block;
}

function looksEncrypted(line: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(line) && !line.includes(".") && line.length >= 16;
}

/**
 * Replace encrypted premium segment URIs with their plaintext URLs. Returns the
 * input unchanged when the key is missing/invalid or nothing decrypts.
 */
export async function decryptPremiumPlaylist(text: string, segmentKey: string): Promise<string> {
  if (!text || !segmentKey) return text;
  let keyBytes: Uint8Array;
  try {
    keyBytes = base64ToBytes(segmentKey);
  } catch {
    return text;
  }
  if (keyBytes.length !== 16 && keyBytes.length !== 24 && keyBytes.length !== 32) return text;
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: "AES-CTR" }, false, ["decrypt"]);
  } catch {
    return text;
  }

  let seq = 0;
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith("#")) {
      const match = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/i.exec(trimmed);
      if (match) seq = Number(match[1]) || 0;
      out.push(line);
      continue;
    }
    let replacement = line;
    if (looksEncrypted(trimmed)) {
      try {
        const encrypted = base64ToBytes(trimmed);
        const plain = await crypto.subtle.decrypt(
          { name: "AES-CTR", counter: counterBlock(seq) as BufferSource, length: 128 },
          key,
          encrypted as BufferSource,
        );
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(plain).trim();
        if (/^https?:\/\//i.test(decoded)) replacement = decoded;
      } catch {
        /* keep the original line */
      }
    }
    out.push(replacement);
    seq++;
  }
  return out.join("\n");
}

// WebP / PNG polyglot MPEG-TS segment unwrapping, ported from
// daddylive-stream-resolver (src/proxy/unwrap-webp-ts.ts) to Worker-safe
// Uint8Array + DecompressionStream implementations.
import { base64ToBytes } from "./crypto";
import { GIF_KERNEL_BASE64 } from "./gifKernel";

const TPIX = new Uint8Array([84, 73, 75, 84, 73, 75, 80, 88]); // TIKTIKPX
const TRAW = new Uint8Array([84, 73, 75, 84, 73, 75, 82, 65, 87]); // TIKTIKRAW
const TSGZ = new Uint8Array([84, 73, 75, 84, 73, 75, 84, 83, 71, 90]); // TIKTIKTSGZ
const TGIF = new Uint8Array([84, 73, 75, 84, 73, 75, 71, 70]); // TIKTIKGF

function ascii(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = "";
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0
  );
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
  );
}

function equalsBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function indexOfByte(bytes: Uint8Array, value: number, from: number): number {
  for (let i = from; i < bytes.length; i++) if (bytes[i] === value) return i;
  return -1;
}

function concatBytes(parts: Uint8Array[], total?: number): Uint8Array {
  const length = total ?? parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function decompress(bytes: Uint8Array, format: "gzip" | "deflate"): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  return decompress(bytes, "deflate");
}

function gunzip(bytes: Uint8Array): Promise<Uint8Array | null> {
  return decompress(bytes, "gzip");
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function webpExifTs(buf: Uint8Array): Uint8Array | null {
  if (buf.length < 20) return null;
  if (ascii(buf, 0, 4) !== "RIFF") return null;
  if (ascii(buf, 8, 12) !== "WEBP") return null;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const fourcc = ascii(buf, pos, pos + 4);
    const size = readU32LE(buf, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = Math.min(dataStart + size, buf.length);
    if (fourcc === "EXIF") {
      const payload = buf.subarray(dataStart, dataEnd);
      return payload.length > 188 && payload[0] === 0x47 ? payload : null;
    }
    pos = dataEnd + (size & 1);
  }
  return null;
}

function pngIendTs(buf: Uint8Array): Uint8Array | null {
  if (buf.length < 16 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = readU32BE(buf, off);
    if (len > buf.length - off - 12) return null;
    const type = ascii(buf, off + 4, off + 8);
    off += 8 + len + 4;
    if (type === "IEND") {
      if (off < buf.length && buf[off] === 0x47 && off + 188 < buf.length && buf[off + 188] === 0x47) {
        return buf.subarray(off);
      }
      return null;
    }
  }
  return null;
}

async function pngRgb(buf: Uint8Array): Promise<Uint8Array | null> {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
  let off = 8;
  let w = 0;
  let h = 0;
  let depth = 0;
  let ctype = 0;
  let interlace = 0;
  const idats: Uint8Array[] = [];
  while (off + 8 <= buf.length) {
    const len = readU32BE(buf, off);
    if (len > buf.length - off - 12) return null;
    const type = ascii(buf, off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = readU32BE(data, 0);
      h = readU32BE(data, 4);
      depth = data[8]!;
      ctype = data[9]!;
      interlace = data[12]!;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (!w || !h || depth !== 8 || interlace || (ctype !== 2 && ctype !== 6)) return null;
  const raw = await inflate(concatBytes(idats));
  if (!raw) return null;
  const bpp = ctype === 6 ? 4 : 3;
  const stride = w * bpp;
  const rgb = new Uint8Array(w * h * 3);
  let src = 0;
  let dst = 0;
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    if (src + 1 + stride > raw.length) return null;
    const filter = raw[src++]!;
    const row = raw.subarray(src, src + stride);
    src += stride;
    const recon = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      let v = row[i]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) return null;
      recon[i] = v & 255;
    }
    if (ctype === 2) {
      rgb.set(recon, dst);
      dst += stride;
    } else {
      for (let i = 0; i < stride; i += 4) {
        rgb[dst++] = recon[i]!;
        rgb[dst++] = recon[i + 1]!;
        rgb[dst++] = recon[i + 2]!;
      }
    }
    prev = recon;
  }
  return rgb;
}

async function unwrapPixels(buf: Uint8Array): Promise<Uint8Array | null> {
  const rgb = await pngRgb(buf);
  if (!rgb || rgb.length < 12) return null;
  if (!equalsBytes(rgb.subarray(0, 8), TPIX)) return null;
  const n = readU32BE(rgb, 8);
  if (n <= 0 || 12 + n > rgb.length) return null;
  const gz = rgb.subarray(12, 12 + n);
  if (gz.length < 2 || gz[0] !== 0x1f || gz[1] !== 0x8b) return null;
  const ts = await gunzip(gz);
  return ts && ts.length && ts[0] === 0x47 ? ts : null;
}

async function unwrapMatchoraPng(buf: Uint8Array): Promise<Uint8Array | null> {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  let off = 8;
  const parts: { i: number; c: number; d: Uint8Array }[] = [];
  while (off + 12 <= buf.length) {
    const s = off + 8;
    const len = readU32BE(buf, off);
    const e = s + len;
    if (e + 4 > buf.length) break;
    const type = ascii(buf, off + 4, s);
    if (type === "iTXt") {
      const z = indexOfByte(buf, 0, s);
      if (z > s && z < e) {
        const keyword = ascii(buf, s, z);
        if (keyword.startsWith("payload-")) {
          const idx = parseInt(keyword.slice(8), 10);
          const compressed = buf[z + 1]!;
          const langEnd = indexOfByte(buf, 0, z + 3);
          const transEnd = indexOfByte(buf, 0, langEnd + 1);
          if (langEnd < 0 || transEnd < 0) return null;
          const d = buf.subarray(transEnd + 1, e);
          parts.push({ i: idx, c: compressed, d });
        }
      }
    }
    off = e + 4;
  }
  if (!parts.length) return null;
  parts.sort((a, b) => a.i - b.i);
  let b64 = "";
  for (const p of parts) {
    const raw = p.c ? await inflate(p.d) : p.d;
    if (!raw) return null;
    b64 += ascii(raw);
  }
  try {
    const ts = base64ToBytes(b64);
    return ts.length > 0 && ts[0] === 0x47 ? ts : null;
  } catch {
    return null;
  }
}

async function unwrapKwp1Png(buf: Uint8Array): Promise<Uint8Array | null> {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  let pos = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let kwln = -1;
  const idatParts: Uint8Array[] = [];
  let idatTotal = 0;

  while (pos + 12 <= buf.length) {
    const len = readU32BE(buf, pos);
    const type = ascii(buf, pos + 4, pos + 8);
    const dStart = pos + 8;
    const dEnd = dStart + len;
    if (dEnd + 4 > buf.length) break;

    if (type === "IHDR") {
      w = readU32BE(buf, dStart);
      h = readU32BE(buf, dStart + 4);
      bitDepth = buf[dStart + 8]!;
      colorType = buf[dStart + 9]!;
      interlace = buf[dStart + 12]!;
    } else if (type === "kwLn" && len === 4) {
      kwln = readU32BE(buf, dStart);
    } else if (type === "IDAT") {
      idatParts.push(buf.subarray(dStart, dEnd));
      idatTotal += len;
    } else if (type === "IEND") {
      break;
    }
    pos = dEnd + 4;
  }

  if (bitDepth !== 8 || interlace !== 0 || !w || !h) return null;
  const bppMap: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) return null;

  const raw = await inflate(concatBytes(idatParts, idatTotal));
  if (!raw) return null;

  const stride = w * bpp;
  const out = new Uint8Array(h * stride);
  let prev = new Uint8Array(stride);
  let fi = 0;

  for (let y = 0; y < h; y++) {
    if (fi >= raw.length) return null;
    const filter = raw[fi++]!;
    const row = raw.subarray(fi, fi + stride);
    fi += stride;
    const dest = out.subarray(y * stride, (y + 1) * stride);
    if (filter === 0) {
      dest.set(row);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++) dest[i] = (row[i]! + (i >= bpp ? dest[i - bpp]! : 0)) & 0xff;
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) dest[i] = (row[i]! + prev[i]!) & 0xff;
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        dest[i] = (row[i]! + (((i >= bpp ? dest[i - bpp]! : 0) + prev[i]!) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        dest[i] = (row[i]! + paeth(i >= bpp ? dest[i - bpp]! : 0, prev[i]!, i >= bpp ? prev[i - bpp]! : 0)) & 0xff;
      }
    } else {
      return null;
    }
    prev = dest;
  }

  let payload = out;
  if (colorType === 4 || colorType === 6) {
    const keep = colorType === 4 ? 1 : 3;
    const stripped = new Uint8Array(w * h * keep);
    for (let i = 0, j = 0; i < payload.length; i += bpp, j += keep) {
      for (let k = 0; k < keep; k++) stripped[j + k] = payload[i + k]!;
    }
    payload = stripped;
  }

  if (kwln >= 0 && kwln <= payload.length) payload = payload.subarray(0, kwln);

  if (
    payload.length >= 8 &&
    payload[0] === 0x4b &&
    payload[1] === 0x57 &&
    payload[2] === 0x50 &&
    payload[3] === 0x31
  ) {
    const dataLen = readU32BE(payload, 4);
    if (8 + dataLen <= payload.length) {
      const seg = payload.subarray(8, 8 + dataLen);
      return seg.length > 0 && seg[0] === 0x47 ? seg : null;
    }
  }

  if (payload.length >= 188 && payload[0] === 0x47) {
    let end = Math.floor(payload.length / 188) * 188;
    while (end >= 376 && (payload[end - 188] !== 0x47 || payload[end - 376] !== 0x47)) {
      end -= 188;
    }
    return end > 0 ? payload.subarray(0, end) : payload;
  }

  return null;
}

function startsWithAt(buf: Uint8Array, offset: number, marker: Uint8Array): boolean {
  if (offset + marker.length > buf.length) return false;
  for (let i = 0; i < marker.length; i++) if (buf[offset + i] !== marker[i]) return false;
  return true;
}

async function markerPayload(buf: Uint8Array, marker: Uint8Array): Promise<Uint8Array | null> {
  // Use native Uint8Array.search for the first marker byte; scanning a multi-MB
  // plain TS/MP4 segment byte-by-byte in JS was burning Worker CPU time.
  const first = marker[0]!;
  let from = 0;
  while (from < buf.length) {
    const i = buf.indexOf(first, from);
    if (i < 0 || i + marker.length >= buf.length) return null;
    if (startsWithAt(buf, i, marker)) {
      if (marker === TSGZ) {
        const ts = await gunzip(buf.subarray(i + marker.length));
        return ts && ts.length && ts[0] === 0x47 ? ts : null;
      }
      const ts = buf.subarray(i + marker.length);
      return ts.length && ts[0] === 0x47 ? ts : null;
    }
    from = i + 1;
  }
  return null;
}

function scanTs(buf: Uint8Array): Uint8Array | null {
  let i = buf.indexOf(0x47);
  while (i >= 0 && i + 188 < buf.length) {
    if (buf[i + 188] === 0x47) return buf.subarray(i);
    i = buf.indexOf(0x47, i + 1);
  }
  return null;
}

function gifLzwDecode(minCode: number, data: Uint8Array, expectedLen: number): Uint8Array {
  const clear = 1 << minCode;
  const eoi = clear + 1;
  const out = new Uint8Array(expectedLen);
  let op = 0;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(0x10000);
  let codeSize = minCode + 1;
  let nextCode = eoi + 1;
  let prevCode = -1;
  let firstChar = 0;
  let bitBuf = 0;
  let bitCnt = 0;
  let dataPos = 0;
  while (op < expectedLen) {
    while (bitCnt < codeSize) {
      if (dataPos >= data.length) return out.slice(0, op);
      bitBuf |= data[dataPos++]! << bitCnt;
      bitCnt += 8;
    }
    const code = bitBuf & ((1 << codeSize) - 1);
    bitBuf >>= codeSize;
    bitCnt -= codeSize;
    if (code === clear) {
      codeSize = minCode + 1;
      nextCode = eoi + 1;
      prevCode = -1;
      continue;
    }
    if (code === eoi) break;
    if (prevCode < 0) {
      if (code >= clear) break;
      out[op++] = code;
      prevCode = code;
      firstChar = code;
      continue;
    }
    let sp = 0;
    let cur = code;
    if (code === nextCode) {
      stack[sp++] = firstChar;
      cur = prevCode;
    } else if (code > nextCode) {
      break;
    }
    while (cur > eoi) {
      stack[sp++] = suffix[cur]!;
      cur = prefix[cur]!;
    }
    const c = cur;
    out[op++] = c;
    while (sp > 0 && op < expectedLen) out[op++] = stack[--sp]!;
    if (nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = c;
      nextCode++;
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prevCode = code;
    firstChar = c;
  }
  return out.slice(0, op);
}

/** Decode a GIF image into its per-pixel palette brightness bytes. */
function gifPixels(buf: Uint8Array): Uint8Array | null {
  if (buf.length < 14) return null;
  const sig = ascii(buf, 0, 6);
  if (sig !== "GIF89a" && sig !== "GIF87a") return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const flags = buf[10]!;
  let pos = 13;
  let globalTable: Uint8Array | null = null;
  if (flags & 0x80) {
    const size = 3 * (1 << ((flags & 7) + 1));
    globalTable = buf.subarray(pos, pos + size);
    pos += size;
  }
  while (pos < buf.length) {
    const block = buf[pos++]!;
    if (block === 0x3b) break;
    if (block === 0x21) {
      pos++;
      while (pos < buf.length) {
        const sz = buf[pos++]!;
        if (!sz) break;
        pos += sz;
      }
      continue;
    }
    if (block !== 0x2c) return null;
    const w = view.getUint16(pos + 4, true);
    const h = view.getUint16(pos + 6, true);
    const f2 = buf[pos + 8]!;
    pos += 9;
    let table = globalTable;
    if (f2 & 0x80) {
      const size = 3 * (1 << ((f2 & 7) + 1));
      table = buf.subarray(pos, pos + size);
      pos += size;
    }
    if (!table || !w || !h) return null;
    const minCode = buf[pos++]!;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (pos < buf.length) {
      const sz = buf[pos++]!;
      if (!sz) break;
      chunks.push(buf.subarray(pos, pos + sz));
      total += sz;
      pos += sz;
    }
    const lzw = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      lzw.set(chunk, offset);
      offset += chunk.length;
    }
    let pixels = gifLzwDecode(minCode, lzw, w * h);
    if (pixels.length < w * h) return null;
    if (f2 & 0x40) {
      const dst = new Uint8Array(w * h);
      const starts = [0, 4, 2, 1];
      const steps = [8, 8, 4, 2];
      let src = 0;
      for (let p = 0; p < 4; p++) {
        for (let y = starts[p]!; y < h; y += steps[p]!) {
          dst.set(pixels.subarray(src, src + w), y * w);
          src += w;
        }
      }
      pixels = dst;
    }
    const out = new Uint8Array(w * h);
    for (let i = 0; i < pixels.length; i++) out[i] = table[pixels[i]! * 3]!;
    return out;
  }
  return null;
}

async function unwrapGifTs(buf: Uint8Array): Promise<Uint8Array | null> {
  if (buf.length < 14 || ascii(buf, 0, 4) !== "GIF8") return null;
  const parsed = parseGifForKernel(buf);
  if (parsed) {
    const fast = await unwrapGifKernel(buf, parsed);
    if (fast !== undefined) return fast;
  }
  const pixels = gifPixels(buf);
  if (!pixels) return null;
  // Undo the byte-stuffing used to keep palette indices valid: ff 01 -> ff,
  // ff 02 -> 0x31, ff xx -> xx.
  const unescaped = new Uint8Array(pixels.length);
  let n = 0;
  for (let i = 0; i < pixels.length; i++) {
    const v = pixels[i]!;
    if (v === 0xff && i + 1 < pixels.length) {
      const q = pixels[++i]!;
      unescaped[n++] = q === 0x01 ? 0xff : q === 0x02 ? 0x31 : q;
    } else {
      unescaped[n++] = v;
    }
  }
  const data = unescaped.subarray(0, n);
  let marker = -1;
  search: for (let i = 0; i + TGIF.length <= data.length; i++) {
    for (let j = 0; j < TGIF.length; j++) if (data[i + j] !== TGIF[j]) continue search;
    marker = i;
    break;
  }
  if (marker < 0 || marker + 12 > data.length) return null;
  const len =
    ((data[marker + 8]! << 24) | (data[marker + 9]! << 16) | (data[marker + 10]! << 8) | data[marker + 11]!) >>> 0;
  if (len <= 0 || marker + 12 + len > data.length) return null;
  const compressed = data.subarray(marker + 12, marker + 12 + len);
  const ts = await gunzip(compressed);
  return ts && ts.length && ts[0] === 0x47 ? ts : null;
}


// ---------------------------------------------------------------------------
// Fast WebAssembly GIF kernel
// ---------------------------------------------------------------------------
// Real DaddyLive TIKTIKGF segments are 512px-wide GIFs containing a gzipped
// MPEG-TS payload encoded as palette indices with byte-stuffing. Decoding the
// 2M+ LZW codes in JavaScript exceeds Worker CPU limits on some requests
// (Cloudflare 503 / error 1102), so the hot decoder runs in a tiny WASM kernel
// and falls back to the JS implementation only for unsupported variants.

interface ParsedGifForKernel {
  width: number;
  height: number;
  minCode: number;
  palette: Uint8Array;
  chunks: Array<{ offset: number; length: number }>;
  total: number;
}

interface GifKernelExports {
  memory: WebAssembly.Memory;
  decode_gif: (
    lzwOffset: number,
    lzwLength: number,
    paletteOffset: number,
    width: number,
    height: number,
    minCode: number,
    outOffset: number,
    resultOffset: number,
  ) => number;
}

const GIF_KERNEL_INPUT_OFFSET = 65536;
// Cache the resolved kernel, not an instantiation promise: promises created in
// one Worker request must not be awaited by later requests.
let gifKernel: GifKernelExports | null | undefined;
let gifKernelLoading: Promise<GifKernelExports | null> | null = null;

async function getGifKernel(): Promise<GifKernelExports | null> {
  if (gifKernel !== undefined) return gifKernel;
  if (!gifKernelLoading) {
    gifKernelLoading = WebAssembly.instantiate(base64ToBytes(GIF_KERNEL_BASE64), {})
      .then((result) => {
        const source = result as unknown as { instance?: { exports?: WebAssembly.Exports }; exports?: WebAssembly.Exports };
        const exports = (source.instance?.exports ?? source.exports) as unknown as Partial<GifKernelExports> | undefined;
        if (!exports || typeof exports.decode_gif !== "function" || !(exports.memory instanceof WebAssembly.Memory)) {
          return null;
        }
        return exports as GifKernelExports;
      })
      .catch(() => null)
      .finally(() => {
        gifKernelLoading = null;
      });
  }
  const loaded = await gifKernelLoading;
  gifKernel = loaded;
  return loaded;
}

function parseGifForKernel(buf: Uint8Array): ParsedGifForKernel | null {
  if (buf.length < 14 || ascii(buf, 0, 4) !== "GIF8") return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const flags = buf[10]!;
  let pos = 13;
  let globalTable: Uint8Array | null = null;
  if (flags & 0x80) {
    const size = 3 * (1 << ((flags & 7) + 1));
    if (pos + size > buf.length) return null;
    globalTable = buf.subarray(pos, pos + size);
    pos += size;
  }
  while (pos < buf.length) {
    const block = buf[pos++]!;
    if (block === 0x3b) return null;
    if (block === 0x21) {
      if (pos >= buf.length) return null;
      pos++;
      while (pos < buf.length) {
        const size = buf[pos++]!;
        if (!size) break;
        if (pos + size > buf.length) return null;
        pos += size;
      }
      continue;
    }
    if (block !== 0x2c) return null;
    if (pos + 9 > buf.length) return null;
    const width = view.getUint16(pos + 4, true);
    const height = view.getUint16(pos + 6, true);
    const imageFlags = buf[pos + 8]!;
    if (imageFlags & 0x40) return null; // interlaced GIFs use the JS fallback
    pos += 9;
    let table = globalTable;
    if (imageFlags & 0x80) {
      const size = 3 * (1 << ((imageFlags & 7) + 1));
      if (pos + size > buf.length) return null;
      table = buf.subarray(pos, pos + size);
      pos += size;
    }
    if (!table || !width || !height) return null;
    if (pos >= buf.length) return null;
    const minCode = buf[pos++]!;
    if (minCode < 2 || minCode > 11) return null;
    const palette = new Uint8Array(256);
    for (let i = 0; i < 256; i++) palette[i] = i * 3 < table.length ? table[i * 3]! : 0;
    const chunks: Array<{ offset: number; length: number }> = [];
    let total = 0;
    while (pos < buf.length) {
      const size = buf[pos++]!;
      if (!size) break;
      if (pos + size > buf.length) return null;
      chunks.push({ offset: pos, length: size });
      total += size;
      pos += size;
    }
    if (!chunks.length || total <= 0) return null;
    return { width, height, minCode, palette, chunks, total };
  }
  return null;
}

/**
 * Decode a TIKTIKGF GIF with the WASM kernel.
 * Returns a TS payload, null when the GIF is valid but carries no payload, or
 * undefined when the kernel cannot handle it and the JS fallback should run.
 */
async function unwrapGifKernel(buf: Uint8Array, parsed: ParsedGifForKernel): Promise<Uint8Array | null | undefined> {
  const kernel = await getGifKernel();
  if (!kernel) return undefined;
  const maxOut = parsed.width * parsed.height;
  if (maxOut <= 0 || maxOut > 64 * 1024 * 1024) return undefined;

  const paletteOffset = GIF_KERNEL_INPUT_OFFSET + parsed.total;
  const outOffset = (paletteOffset + 256 + 7) & ~7;
  const neededPages = Math.ceil((outOffset + maxOut) / 65536);
  try {
    const currentPages = kernel.memory.buffer.byteLength / 65536;
    if (currentPages < neededPages) kernel.memory.grow(neededPages - currentPages);
  } catch {
    return undefined;
  }

  const bytes = new Uint8Array(kernel.memory.buffer);
  let offset = GIF_KERNEL_INPUT_OFFSET;
  for (const chunk of parsed.chunks) {
    bytes.set(buf.subarray(chunk.offset, chunk.offset + chunk.length), offset);
    offset += chunk.length;
  }
  bytes.set(parsed.palette, paletteOffset);

  let ok = 0;
  try {
    ok = kernel.decode_gif(
      GIF_KERNEL_INPUT_OFFSET,
      parsed.total,
      paletteOffset,
      parsed.width,
      parsed.height,
      parsed.minCode,
      outOffset,
      0,
    );
  } catch {
    return undefined;
  }
  const result = new DataView(kernel.memory.buffer);
  const status = result.getInt32(0, true);
  if (!ok || status !== 0) {
    // status 2 = truncated LZW (plain/invalid GIF), 5/6 = valid GIF without a
    // TIKTIKGF payload. Other statuses indicate an unimplemented edge case.
    if (status === 2 || status === 4 || status === 5 || status === 6) return null;
    return undefined;
  }
  const markerOffset = result.getInt32(4, true);
  const gzipLength = result.getInt32(8, true);
  if (markerOffset < 0 || gzipLength <= 0 || markerOffset + 12 + gzipLength > maxOut) return null;
  const compressed = new Uint8Array(gzipLength);
  compressed.set(bytes.subarray(outOffset + markerOffset + 12, outOffset + markerOffset + 12 + gzipLength));
  const ts = await gunzip(compressed);
  return ts && ts.length && ts[0] === 0x47 ? ts : null;
}

export async function unwrapWebpMpegTs(buf: Uint8Array): Promise<Uint8Array | null> {
  // Fast path for ordinary MPEG-TS segments: nothing to unwrap.
  if (buf.length >= 188 && buf[0] === 0x47 && (buf.length < 376 || buf[188] === 0x47)) return buf;
  const candidates: Array<() => Promise<Uint8Array | null> | Uint8Array | null> = [
    () => webpExifTs(buf),
    () => pngIendTs(buf),
    () => unwrapMatchoraPng(buf),
    () => unwrapKwp1Png(buf),
    () => unwrapPixels(buf),
    () => unwrapGifTs(buf),
    () => markerPayload(buf, TRAW),
    () => markerPayload(buf, TSGZ),
  ];
  for (const candidate of candidates) {
    const result = await candidate();
    if (result) return result;
  }
  if (buf[0] === 0x89 && buf[1] === 0x50) return null;
  return scanTs(buf);
}

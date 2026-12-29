// WebP / PNG polyglot MPEG-TS segment unwrapping, ported from
// daddylive-stream-resolver (src/proxy/unwrap-webp-ts.ts) to Worker-safe
// Uint8Array + DecompressionStream implementations.
import { base64ToBytes } from "./crypto";

const TPIX = new Uint8Array([84, 73, 75, 84, 73, 75, 80, 88]); // TIKTIKPX
const TRAW = new Uint8Array([84, 73, 75, 84, 73, 75, 82, 65, 87]); // TIKTIKRAW
const TSGZ = new Uint8Array([84, 73, 75, 84, 73, 75, 84, 83, 71, 90]); // TIKTIKTSGZ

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
  for (let i = 0; i + marker.length < buf.length; i++) {
    if (!startsWithAt(buf, i, marker)) continue;
    if (marker === TSGZ) {
      const ts = await gunzip(buf.subarray(i + marker.length));
      return ts && ts.length && ts[0] === 0x47 ? ts : null;
    }
    const ts = buf.subarray(i + marker.length);
    return ts.length && ts[0] === 0x47 ? ts : null;
  }
  return null;
}

function scanTs(buf: Uint8Array): Uint8Array | null {
  for (let i = 0; i + 188 < buf.length; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47) return buf.subarray(i);
  }
  return null;
}

export async function unwrapWebpMpegTs(buf: Uint8Array): Promise<Uint8Array | null> {
  const candidates: Array<() => Promise<Uint8Array | null> | Uint8Array | null> = [
    () => webpExifTs(buf),
    () => pngIendTs(buf),
    () => unwrapMatchoraPng(buf),
    () => unwrapKwp1Png(buf),
    () => unwrapPixels(buf),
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

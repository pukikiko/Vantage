typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;

#define EMIT(idx) do { \
  u8 v_ = palette[(idx)]; \
  if (escape) { \
    escape = 0; \
    if (op < maxOut) out[op++] = (v_ == 1 ? 0xff : (v_ == 2 ? 0x31 : v_)); \
  } else if (v_ == 0xff) { \
    escape = 1; \
  } else { \
    if (op < maxOut) out[op++] = v_; \
  } \
} while (0)

static inline u32 load32(const u8 *p) {
  return (u32)p[0] | ((u32)p[1] << 8) | ((u32)p[2] << 16) | ((u32)p[3] << 24);
}

__attribute__((export_name("decode_gif")))
int decode_gif(const u8 *lzw, int lzwLen, const u8 *palette, int width, int height, int minCode, u8 *out, int *result) {
  int maxOut = width * height;
  if (maxOut <= 0 || maxOut > (1 << 26)) { result[0] = 1; return 0; }

  u16 prefix[4096];
  u8 suffix[4096];
  u8 stack[4096];

  int clear = 1 << minCode;
  int eoi = clear + 1;
  int codeSize = minCode + 1;
  int nextCode = eoi + 1;
  int prevCode = -1;
  int firstChar = 0;
  u64 bitBuf = 0;
  int bitCnt = 0;
  int dataPos = 0;
  int op = 0;
  u8 escape = 0;

  while (op < maxOut) {
    if (bitCnt < codeSize) {
      if (dataPos + 4 <= lzwLen) {
        bitBuf |= (u64)load32(lzw + dataPos) << bitCnt;
        dataPos += 4;
        bitCnt += 32;
      } else {
        while (bitCnt < codeSize) {
          if (dataPos >= lzwLen) { result[0] = 2; return 0; }
          bitBuf |= (u64)lzw[dataPos++] << bitCnt;
          bitCnt += 8;
        }
      }
    }
    int code = (int) (bitBuf & ((1u << codeSize) - 1u));
    bitBuf >>= codeSize;
    bitCnt -= codeSize;

    if (code == clear) {
      codeSize = minCode + 1;
      nextCode = eoi + 1;
      prevCode = -1;
      continue;
    }
    if (code == eoi) break;

    if (prevCode < 0) {
      if (code >= clear) break;
      EMIT(code);
      prevCode = code;
      firstChar = code;
      continue;
    }

    int c;
    if (code < clear) {
      c = code;
      EMIT(c);
    } else {
      int sp = 0;
      int cur = code;
      if (code == nextCode) {
        stack[sp++] = (u8) firstChar;
        cur = prevCode;
      } else if (code > nextCode) {
        break;
      }
      while (cur > eoi) {
        if (sp >= 4096) { result[0] = 3; return 0; }
        stack[sp++] = suffix[cur];
        cur = prefix[cur];
      }
      c = cur;
      EMIT(c);
      while (sp > 0 && op < maxOut) {
        int x = stack[--sp];
        EMIT(x);
      }
    }
    if (nextCode < 4096) {
      prefix[nextCode] = (u16) prevCode;
      suffix[nextCode] = (u8) c;
      nextCode++;
      if (nextCode == (1 << codeSize) && codeSize < 12) codeSize++;
    }
    prevCode = code;
    firstChar = c;
  }

  result[3] = op;
  if (op < 12) { result[0] = 4; return 0; }
  int marker = -1;
  if (out[0] == 84 && out[1] == 73 && out[2] == 75 && out[3] == 84 &&
      out[4] == 73 && out[5] == 75 && out[6] == 71 && out[7] == 70) {
    marker = 0;
  } else {
    for (int i = 1; i + 12 <= op; i++) {
      if (out[i] == 84 && out[i + 1] == 73 && out[i + 2] == 75 && out[i + 3] == 84 &&
          out[i + 4] == 73 && out[i + 5] == 75 && out[i + 6] == 71 && out[i + 7] == 70) {
        marker = i;
        break;
      }
    }
  }
  result[1] = marker;
  if (marker < 0 || marker + 12 > op) { result[0] = 5; return 0; }
  u32 gzLen = ((u32) out[marker + 8] << 24) | ((u32) out[marker + 9] << 16) |
              ((u32) out[marker + 10] << 8) | (u32) out[marker + 11];
  result[2] = (int) gzLen;
  if (gzLen == 0 || marker + 12 + (int) gzLen > op) { result[0] = 6; return 0; }
  result[0] = 0;
  return 1;
}

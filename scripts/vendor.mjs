// Copies the browser player libraries out of node_modules into public/vendor so
// the Worker serves them itself (no third-party CDN needed at runtime).
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public", "vendor");
await mkdir(outDir, { recursive: true });

const files = [
  ["node_modules/hls.js/dist/hls.min.js", "public/vendor/hls.min.js"],
  ["node_modules/hls.js/LICENSE", "public/vendor/hls.js.LICENSE"],
  ["node_modules/mpegts.js/dist/mpegts.js", "public/vendor/mpegts.js"],
  ["node_modules/mpegts.js/LICENSE", "public/vendor/mpegts.js.LICENSE"],
];

for (const [from, to] of files) {
  await copyFile(join(root, from), join(root, to));
  console.log(`copied ${from} -> ${to}`);
}

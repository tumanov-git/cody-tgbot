import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  throw new Error("Usage: node scripts/generate-frames.mjs INPUT.mp4 OUTPUT.json");
}

const ffmpeg = spawn("ffmpeg", [
  "-v", "error",
  "-i", input,
  "-vf", "fps=1,scale=8:6:flags=area,format=gray",
  "-f", "rawvideo",
  "-pix_fmt", "gray",
  "pipe:1",
]);

const chunks = [];
for await (const chunk of ffmpeg.stdout) chunks.push(chunk);
const exitCode = await new Promise((resolve) => ffmpeg.once("close", resolve));
if (exitCode !== 0) throw new Error(`ffmpeg exited with ${exitCode}`);

const pixels = Buffer.concat(chunks);
const frames = [];
for (let offset = 0; offset + 48 <= pixels.length; offset += 48) {
  let mask = 0n;
  for (let pixel = 0; pixel < 48; pixel += 1) {
    if (pixels[offset + pixel] < 128) mask |= 1n << BigInt(pixel);
  }
  const hex = mask.toString(16).padStart(12, "0");
  if (hex !== frames.at(-1)) frames.push(hex);
}

await writeFile(output, `${JSON.stringify(frames)}\n`, "utf8");
console.log(`${frames.length} unique frames written`);

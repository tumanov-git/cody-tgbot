import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  throw new Error("Usage: node scripts/generate-ascii.mjs INPUT.mp4 OUTPUT.json");
}

const width = 32;
const height = 18;
const palette = "@%#*+=-:. ";
const ffmpeg = spawn("ffmpeg", [
  "-v", "error",
  "-i", input,
  "-vf", `fps=1,scale=${width}:${height}:flags=area,format=gray`,
  "-f", "rawvideo",
  "-pix_fmt", "gray",
  "pipe:1",
]);

const chunks = [];
for await (const chunk of ffmpeg.stdout) chunks.push(chunk);
const exitCode = await new Promise((resolve) => ffmpeg.once("close", resolve));
if (exitCode !== 0) throw new Error(`ffmpeg exited with ${exitCode}`);

const pixels = Buffer.concat(chunks);
const frameSize = width * height;
const frames = [];
for (let offset = 0; offset + frameSize <= pixels.length; offset += frameSize) {
  const lines = [];
  for (let row = 0; row < height; row += 1) {
    let line = "";
    for (let column = 0; column < width; column += 1) {
      const value = pixels[offset + row * width + column];
      const index = Math.min(palette.length - 1, Math.floor(value * palette.length / 256));
      line += palette[index];
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  const frame = lines.join("\n");
  if (frame !== frames.at(-1)) frames.push(frame);
}

await writeFile(output, `${JSON.stringify(frames)}\n`, "utf8");
console.log(`${frames.length} unique ASCII frames written`);

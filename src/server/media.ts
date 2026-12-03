import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import sharp, { type Metadata, type Sharp } from "sharp";
import { z } from "zod";
import {
  MAX_UPLOAD_BYTES,
  MIN_SIDE,
  PRINT_HEIGHT,
  PRINT_WIDTH,
  SHEET_SIZE,
  STICKER_SIZE,
  gridFor,
  planAnimation,
} from "../shared/formats.ts";

export type SourceType = "still" | "animated";
export type PrintMode = "fill" | "fit";

export class MediaError extends Error {}

const FRAME_SIZE = 512;
const PRINT_ASPECT = PRINT_WIDTH / PRINT_HEIGHT;

const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "mkv", "gif"]);
const IMAGE_FORMATS = new Set<string>(["png", "jpeg", "webp", "gif"]);
// Decoding needs several bytes per pixel, so a small file with huge dimensions could exhaust memory.
const MAX_PIXELS = 50_000_000;
const TOOL_TIMEOUT_MS = 60_000;

// FFmpeg demuxer for a file, from its first bytes. Pinning it means a playlist or script renamed to
// .mp4 is never interpreted as one (those formats can point ffmpeg at other files).
export async function demuxerFor(path: string): Promise<"mov" | "matroska" | "gif"> {
  const head = new Uint8Array(await Bun.file(path).slice(0, 12).arrayBuffer());
  const ascii = String.fromCharCode(...head);
  if (ascii.startsWith("GIF8")) return "gif";
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "matroska";
  if (["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(ascii.slice(4, 8))) return "mov";
  throw new MediaError("That doesn't look like a GIF, MP4, MOV or WebM file.");
}

// Decide whether a downloaded file is a still image or an animation.
export async function inspect(path: string, ext: string): Promise<SourceType> {
  if (VIDEO_EXTENSIONS.has(ext) && ext !== "gif") return "animated";
  let meta: Metadata;
  try {
    meta = await sharp(path).metadata();
  } catch {
    throw new MediaError("That file doesn't look like an image I can read.");
  }
  if (!IMAGE_FORMATS.has(meta.format)) throw new MediaError("I can read PNG, JPG, WebP and GIF images.");
  if (meta.width * meta.height > MAX_PIXELS) throw new MediaError("That image is too large, the limit is 50 megapixels.");
  if (meta.width < MIN_SIDE || meta.height < MIN_SIDE) {
    throw new MediaError(`The image is too small, VRChat needs at least ${MIN_SIDE}x${MIN_SIDE}.`);
  }
  const pages = meta.pages ?? 1;
  if (pages > 1) {
    if (ext === "gif") return "animated";
    throw new MediaError("Animated WebP isn't supported yet, send it as a GIF or MP4 instead.");
  }
  return "still";
}

export async function aspectRatio(path: string): Promise<number> {
  const meta = await sharp(path).metadata();
  return meta.autoOrient.width / Math.max(1, meta.autoOrient.height);
}

export function isPrintShaped(ratio: number): boolean {
  return Math.abs(ratio - PRINT_ASPECT) / PRINT_ASPECT < 0.03;
}

async function writePng(pipeline: Sharp, out: string): Promise<void> {
  const info = await pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toFile(out);
  if (info.size > MAX_UPLOAD_BYTES) {
    await rm(out, { force: true });
    throw new MediaError("The converted image is over VRChat's 10MB limit.");
  }
}

const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };

// True when the image has an alpha channel that is actually used (not just fully opaque).
export async function hasTransparency(input: string): Promise<boolean> {
  const { hasAlpha } = await sharp(input).metadata();
  if (!hasAlpha) return false;
  const { isOpaque } = await sharp(input).stats();
  return !isOpaque;
}

export interface StillResult {
  transparent: boolean;
}

// Stickers and static emoji: trim transparent edges, then fit into a transparent 1024x1024 square.
export async function makeSquare(input: string, out: string): Promise<StillResult> {
  const transparent = await hasTransparency(input);
  const base = await sharp(input).autoOrient().ensureAlpha().toBuffer();
  let trimmed = base;
  if (transparent) {
    try {
      trimmed = await sharp(base).trim({ background: CLEAR, threshold: 1 }).toBuffer();
    } catch {
      // Nothing to trim: keep the original.
    }
  }
  await writePng(
    sharp(trimmed).resize(STICKER_SIZE, STICKER_SIZE, {
      fit: "contain",
      background: CLEAR,
      kernel: "lanczos3",
    }),
    out,
  );
  return { transparent };
}

const WHITE = { r: 255, g: 255, b: 255, alpha: 1 };

// The photo part of a print: 1920x1080 and opaque, like a VRChat camera photo. "fill" crops to 16:9,
// "fit" keeps the whole picture with white bars, the way VRChat's own uploader pads it. Transparent
// areas become white, the colour of the card around the photo.
export async function makePrint(input: string, out: string, mode: PrintMode): Promise<StillResult> {
  const transparent = await hasTransparency(input);
  const photo = sharp(input)
    .autoOrient()
    .resize(PRINT_WIDTH, PRINT_HEIGHT, mode === "fill" ? { fit: "cover", position: "attention" } : { fit: "contain", background: WHITE })
    .flatten({ background: WHITE });
  await writePng(photo, out);
  return { transparent };
}

// Layout of a print card as VRChat stores it (measured from prints made in VRChat): a white
// 2048x1440 card, the photo at (64, 69), the note centred below it, the author bottom left and the
// date bottom right. VRChat shows a print image as the whole card, so an uploaded print must be this.
export const CARD_WIDTH = 2048;
export const CARD_HEIGHT = 1440;
const PHOTO_LEFT = 64;
const PHOTO_TOP = 69;
const NOTE_CENTRE_Y = 1264;
const CAPTION_CENTRE_Y = 1405;
const CAPTION_SIZE = 36;
const ICON_SIZE = 28;
const MAX_NOTE_CHARS = 120;
const MAX_AUTHOR_CHARS = 40;

const FONT_DIR = new URL("../../assets/fonts/", import.meta.url).pathname;
const CAPTION_FONT = { font: "Open Sans", fontfile: `${FONT_DIR}OpenSans.ttf` };
const NOTE_FONT = { font: "Kalam Light", fontfile: `${FONT_DIR}Kalam-Light.ttf` };

// sharp renders text as Pango markup, so text from users must not be able to add markup.
function plainText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function shorten(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}...` : clean;
}

async function renderText(text: string, font: { font: string; fontfile: string }, size: number, width?: number) {
  return sharp({
    text: {
      text: plainText(text),
      font: `${font.font} ${size}`,
      fontfile: font.fontfile,
      rgba: true,
      ...(width ? { width, align: "centre" as const, wrap: "word" as const } : {}),
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
}

const PERSON_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 24 24"><g fill="#444"><circle cx="12" cy="5.5" r="4.5"/><path d="M6 23v-6a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v6z"/></g></svg>`;
const CALENDAR_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 24 24"><path d="M5 3h2V1h3v2h4V1h3v2h2a3 3 0 0 1 3 3v2H2V6a3 3 0 0 1 3-3zM2 10h20v11a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3z" fill="#444"/></svg>`;

function cardDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}/${date.getUTCFullYear()}`;
}

// Turn the 1920x1080 photo from makePrint into the card VRChat expects for an uploaded print.
export async function makePrintCard(
  photo: string,
  out: string,
  caption: { note?: string; author: string; date: Date },
): Promise<void> {
  const layers: Array<{ input: Buffer; left: number; top: number }> = [];
  const photoLayer = await sharp(photo).resize(PRINT_WIDTH, PRINT_HEIGHT, { fit: "fill" }).flatten({ background: WHITE }).toBuffer();
  layers.push({ input: photoLayer, left: PHOTO_LEFT, top: PHOTO_TOP });

  const note = caption.note ? shorten(caption.note, MAX_NOTE_CHARS) : "";
  if (note) {
    const text = await renderText(note, NOTE_FONT, 82, PRINT_WIDTH - 80);
    layers.push({
      input: text.data,
      left: Math.round((CARD_WIDTH - text.info.width) / 2),
      top: Math.max(PHOTO_TOP + PRINT_HEIGHT + 4, Math.round(NOTE_CENTRE_Y - text.info.height / 2)),
    });
  }

  const iconTop = Math.round(CAPTION_CENTRE_Y - ICON_SIZE / 2);
  const by = await renderText("Captured by", CAPTION_FONT, CAPTION_SIZE);
  const author = await renderText(shorten(caption.author, MAX_AUTHOR_CHARS) || "Unknown", CAPTION_FONT, CAPTION_SIZE);
  const date = await renderText(cardDate(caption.date), CAPTION_FONT, CAPTION_SIZE);
  const textTop = (h: number) => Math.round(CAPTION_CENTRE_Y - h / 2);
  let x = PHOTO_LEFT;
  layers.push({ input: by.data, left: x, top: textTop(by.info.height) });
  x += by.info.width + 14;
  layers.push({ input: Buffer.from(PERSON_ICON), left: x, top: iconTop });
  x += ICON_SIZE + 8;
  layers.push({ input: author.data, left: x, top: textTop(author.info.height) });
  const dateLeft = PHOTO_LEFT + PRINT_WIDTH - date.info.width;
  layers.push({ input: date.data, left: dateLeft, top: textTop(date.info.height) });
  layers.push({ input: Buffer.from(CALENDAR_ICON), left: dateLeft - ICON_SIZE - 8, top: iconTop });

  const card = sharp({ create: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 3, background: WHITE } }).composite(layers);
  await writePng(card, out);
}

const ProbeOutput = z.object({
  streams: z
    .array(
      z.object({
        codec_name: z.string().optional(),
        avg_frame_rate: z.string().optional(),
        r_frame_rate: z.string().optional(),
        duration: z.string().optional(),
      }),
    )
    .default([]),
  format: z.object({ duration: z.string().optional() }).optional(),
});

function parseRate(rate: string | undefined): number {
  if (!rate) return Number.NaN;
  const [num, den] = rate.split("/").map(Number);
  if (num === undefined || !Number.isFinite(num)) return Number.NaN;
  if (den === undefined) return num;
  return den > 0 ? num / den : Number.NaN;
}

async function run(cmd: string[]): Promise<string> {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // ffmpeg parses files from strangers: it gets no access to the bot token and can't run forever.
      env: { PATH: process.env.PATH ?? "" },
      timeout: TOOL_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch {
    throw new Error(`${cmd[0]} is not installed or not on PATH`);
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode === "SIGKILL") throw new MediaError("That file took too long to convert. Try a shorter or smaller one.");
  if (code !== 0) throw new Error(`${cmd[0]} failed (${code}): ${stderr.trim().slice(-500)}`);
  return stdout;
}

// Input options: one fixed demuxer, local files only.
function safeInput(demuxer: string): string[] {
  return ["-protocol_whitelist", "file", "-f", demuxer];
}

export async function probe(input: string): Promise<{ duration: number; fps: number; codec: string }> {
  const raw = await run([
    "ffprobe",
    "-v",
    "error",
    ...safeInput(await demuxerFor(input)),
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=codec_name,avg_frame_rate,r_frame_rate,duration:format=duration",
    "-of",
    "json",
    input,
  ]);
  const parsed = ProbeOutput.parse(JSON.parse(raw));
  const stream = parsed.streams[0];
  let fps = parseRate(stream?.avg_frame_rate);
  if (!Number.isFinite(fps) || fps <= 0) fps = parseRate(stream?.r_frame_rate);
  let duration = Number(stream?.duration);
  if (!Number.isFinite(duration) || duration <= 0) duration = Number(parsed.format?.duration);
  return { duration, fps, codec: stream?.codec_name ?? "" };
}

// FFmpeg's built-in VP8/VP9 decoders ignore the alpha layer of transparent WebM; libvpx reads it.
const ALPHA_DECODERS: Record<string, string> = { vp8: "libvpx", vp9: "libvpx-vp9" };

// GIF or video to a 1024x1024 animated emoji sprite sheet.
export async function makeSpriteSheet(
  input: string,
  out: string,
  workDir: string,
): Promise<{ frames: number; fps: number }> {
  const { duration, fps: sourceFps, codec } = await probe(input);
  const plan = planAnimation(duration, sourceFps);
  const decoder = ALPHA_DECODERS[codec];
  const framesDir = join(workDir, "frames");
  await rm(framesDir, { recursive: true, force: true });
  await mkdir(framesDir, { recursive: true });
  try {
    const filter = [
      `fps=${plan.fps}`,
      `scale=${FRAME_SIZE}:${FRAME_SIZE}:force_original_aspect_ratio=decrease:flags=lanczos`,
      "format=rgba",
      `pad=${FRAME_SIZE}:${FRAME_SIZE}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
    ].join(",");
    await run([
      "ffmpeg",
      "-v",
      "error",
      "-nostdin",
      "-threads",
      "2",
      "-max_pixels",
      String(MAX_PIXELS),
      ...safeInput(await demuxerFor(input)),
      ...(decoder ? ["-c:v", decoder] : []),
      "-i",
      input,
      "-vf",
      filter,
      "-frames:v",
      String(plan.frames),
      join(framesDir, "f_%03d.png"),
    ]);
    const files = (await readdir(framesDir)).filter((f) => f.endsWith(".png")).sort();
    if (files.length < 2) {
      throw new MediaError("That animation is too short, it needs at least 2 frames.");
    }
    const { cols, cell } = gridFor(files.length);
    const tiles = await Promise.all(
      files.map(async (file, i) => ({
        input: await sharp(join(framesDir, file)).resize(cell, cell).png().toBuffer(),
        left: (i % cols) * cell,
        top: Math.floor(i / cols) * cell,
      })),
    );
    const sheet = sharp({
      create: {
        width: SHEET_SIZE,
        height: SHEET_SIZE,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    }).composite(tiles);
    await writePng(sheet, out);
    return { frames: files.length, fps: plan.fps };
  } finally {
    await rm(framesDir, { recursive: true, force: true });
  }
}

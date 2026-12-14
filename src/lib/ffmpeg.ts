import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";

const execFileAsync = promisify(execFile);

export function getFfmpegPath(): string {
  if (!ffmpegStatic) {
    throw new Error("ffmpeg-static binary path was not resolved");
  }
  return ffmpegStatic;
}

export function getFfprobePath(): string {
  if (!ffprobeStatic?.path) {
    throw new Error("ffprobe-static binary path was not resolved");
  }
  return ffprobeStatic.path;
}

export interface FfmpegCapabilities {
  ffmpegPath: string;
  ffprobePath: string;
  version: string;
  hasLibass: boolean;
  hasNvenc: boolean;
}

export async function verifyFfmpegCapabilities(): Promise<FfmpegCapabilities> {
  const ffmpegPath = getFfmpegPath();
  const ffprobePath = getFfprobePath();

  const { stdout: versionOut } = await execFileAsync(ffmpegPath, ["-version"], {
    timeout: 10_000,
  });
  const firstLine = versionOut.split(/\r?\n/)[0]?.trim() || "unknown";

  const { stdout: filtersOut } = await execFileAsync(
    ffmpegPath,
    ["-hide_banner", "-filters"],
    { timeout: 10_000 }
  );
  const hasLibass = /\bass\b/.test(filtersOut);

  let hasNvenc = false;
  try {
    await execFileAsync(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=320x240:d=0.2",
        "-c:v",
        "h264_nvenc",
        "-f",
        "null",
        "-",
      ],
      { timeout: 15_000 }
    );
    hasNvenc = true;
  } catch {
    hasNvenc = false;
  }

  return {
    ffmpegPath,
    ffprobePath,
    version: firstLine,
    hasLibass,
    hasNvenc,
  };
}

export interface MediaProbeInfo {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  hasVideo: boolean;
  format: string;
}

export async function probeMedia(inputPath: string): Promise<MediaProbeInfo> {
  const ffprobePath = getFfprobePath();
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      inputPath,
    ],
    { timeout: 20_000 }
  );

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
  };

  const streams = parsed.streams || [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");

  const duration = Number(
    parsed.format?.duration || videoStream?.duration || audioStream?.duration || 0
  );

  return {
    duration: Number.isFinite(duration) ? duration : 0,
    width: Number(videoStream?.width || 0),
    height: Number(videoStream?.height || 0),
    hasAudio: Boolean(audioStream),
    hasVideo: Boolean(videoStream),
    format: String(parsed.format?.format_name || ""),
  };
}

export async function extractAudioMono16k(
  inputVideoPath: string,
  outputAudioPath: string
): Promise<MediaProbeInfo> {
  const probe = await probeMedia(inputVideoPath);
  if (!probe.hasAudio) {
    throw new Error(
      "This video does not contain an audio track, so it cannot be transcribed."
    );
  }

  const ffmpegPath = getFfmpegPath();
  await fs.mkdir(path.dirname(outputAudioPath), { recursive: true });

  await execFileAsync(
    ffmpegPath,
    [
      "-y",
      "-i",
      inputVideoPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-b:a",
      "32k",
      "-f",
      "mp3",
      outputAudioPath,
    ],
    { timeout: 180_000 }
  );

  return probe;
}

export interface AudioChunk {
  index: number;
  path: string;
  startOffsetSec: number;
  durationSec: number;
  overlapSec: number;
  bytes: number;
}

export async function splitAudioIntoChunks(
  audioPath: string,
  chunkDir: string,
  options?: {
    chunkDurationSec?: number;
    overlapSec?: number;
    maxChunkBytes?: number;
  }
): Promise<AudioChunk[]> {
  const chunkDurationSec = options?.chunkDurationSec ?? 600; // ~10 minutes
  const overlapSec = options?.overlapSec ?? 1;
  const maxChunkBytes = options?.maxChunkBytes ?? 24 * 1024 * 1024;

  const probe = await probeMedia(audioPath);
  const stat = await fs.stat(audioPath);

  if (probe.duration <= chunkDurationSec && stat.size <= maxChunkBytes) {
    return [
      {
        index: 0,
        path: audioPath,
        startOffsetSec: 0,
        durationSec: probe.duration,
        overlapSec: 0,
        bytes: stat.size,
      },
    ];
  }

  await fs.mkdir(chunkDir, { recursive: true });
  const ffmpegPath = getFfmpegPath();
  const effectiveDuration =
    stat.size > maxChunkBytes && probe.duration <= chunkDurationSec
      ? Math.max(30, Math.floor((probe.duration * maxChunkBytes) / stat.size * 0.85))
      : chunkDurationSec;

  const chunks: AudioChunk[] = [];
  let start = 0;
  let index = 0;

  while (start < probe.duration) {
    const remaining = probe.duration - start;
    const isLast = remaining <= effectiveDuration;
    const sliceDuration = isLast
      ? remaining
      : Math.min(remaining, effectiveDuration + overlapSec);

    const outPath = path.join(chunkDir, `chunk_${String(index).padStart(3, "0")}.mp3`);
    await execFileAsync(
      ffmpegPath,
      [
        "-y",
        "-ss",
        start.toFixed(3),
        "-t",
        sliceDuration.toFixed(3),
        "-i",
        audioPath,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "32k",
        "-f",
        "mp3",
        outPath,
      ],
      { timeout: 120_000 }
    );

    const chunkStat = await fs.stat(outPath);
    chunks.push({
      index,
      path: outPath,
      startOffsetSec: start,
      durationSec: sliceDuration,
      overlapSec: index === 0 ? 0 : overlapSec,
      bytes: chunkStat.size,
    });

    if (isLast) break;
    start += effectiveDuration;
    index += 1;
  }

  return chunks;
}

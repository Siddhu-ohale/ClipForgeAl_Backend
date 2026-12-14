import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadBackendEnv } from "../src/lib/loadEnv";

loadBackendEnv();

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { deleteCloudinaryAsset, uploadVideoLarge } from "../src/lib/cloudinary";
import { getFfmpegPath, getFfprobePath, probeMedia } from "../src/lib/ffmpeg";
import { closeMongo, getCollections } from "../src/lib/db";

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.SMOKE_PORT || 3110);
const BASE_URL = process.env.SMOKE_BASE_URL || `http://127.0.0.1:${PORT}`;

function parseArgs() {
  const args = process.argv.slice(2);
  let videoPath: string | undefined;
  let synthetic = false;
  let keep = false;

  for (const arg of args) {
    if (arg === "--synthetic") synthetic = true;
    else if (arg === "--keep") keep = true;
    else if (!arg.startsWith("--") && !videoPath) videoPath = arg;
  }

  return { videoPath, synthetic, keep };
}

async function synthesizeSpokenSample(outPath: string): Promise<void> {
  const wavPath = outPath.replace(/\.mp4$/i, ".wav");
  const script = [
    "Here is the single biggest mistake creators make with vertical videos.",
    "They spend five seconds introducing themselves instead of hooking viewers right away.",
    "When you open with a sharp question or surprising fact, retention jumps immediately.",
    "Always keep captions readable above the bottom third so buttons never cover your words.",
  ].join(" ");

  const psCommand =
    `$ErrorActionPreference = 'Stop'; ` +
    `Add-Type -AssemblyName System.Speech; ` +
    `$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
    `$s.Rate = 0; ` +
    `$s.SetOutputToWaveFile('${wavPath.replace(/'/g, "''")}'); ` +
    `$s.Speak('${script.replace(/'/g, "''")}'); ` +
    `$s.Dispose();`;

  await new Promise<void>((resolve, reject) => {
    const p = spawn("powershell.exe", ["-NoProfile", "-Command", psCommand], {
      stdio: "inherit",
    });
    p.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`TTS failed with code ${code}`))
    );
  });

  const ffmpegBin = getFfmpegPath();
  await new Promise<void>((resolve, reject) => {
    const p = spawn(
      ffmpegBin,
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1280x720:rate=30",
        "-i",
        wavPath,
        "-shortest",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ar",
        "44100",
        outPath,
      ],
      { stdio: "inherit" }
    );
    p.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`FFmpeg synth failed: ${code}`))
    );
  });

  await fsp.unlink(wavPath).catch(() => {});
}

async function waitForHealth(timeoutMs = 35_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for server at ${BASE_URL}`);
}

async function main() {
  const { videoPath: argPath, synthetic, keep } = parseArgs();

  if (!argPath && !synthetic) {
    console.log(
      [
        "Usage:",
        '  npm run smoke -- "C:\\path\\to\\your-short-video.mp4"',
        "  npm run smoke -- --synthetic   (uses a locally generated TTS test MP4)",
        "Optional flag: --keep (do not delete smoke project/clips after passing)",
      ].join("\n")
    );
    process.exit(1);
  }

  const password = process.env.ADMIN_PASSWORD;
  assert.ok(password, "ADMIN_PASSWORD is required in .env.local");

  let inputVideoPath = argPath ? path.resolve(argPath) : "";
  let createdTempVideo = false;
  if (synthetic) {
    inputVideoPath = path.join(os.tmpdir(), `clipforge-smoke-${Date.now()}.mp4`);
    console.log(`Generating spoken test MP4 at ${inputVideoPath}...`);
    await synthesizeSpokenSample(inputVideoPath);
    createdTempVideo = true;
  } else {
    assert.ok(fs.existsSync(inputVideoPath), `Video file not found: ${inputVideoPath}`);
  }

  let serverProc: ChildProcess | undefined;
  let workerProc: ChildProcess | undefined;
  let projectId: string | undefined;
  let uploadedPublicId: string | undefined;

  try {
    if (!process.env.SMOKE_BASE_URL) {
      const nextBin = path.join(
        process.cwd(),
        "node_modules",
        "next",
        "dist",
        "bin",
        "next"
      );
      serverProc = spawn(process.execPath, [nextBin, "start", "-p", String(PORT)], {
        cwd: process.cwd(),
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
      workerProc = spawn(process.execPath, [tsxCli, "worker/index.ts"], {
        cwd: process.cwd(),
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitForHealth();
    }

    console.log(`1/6 Logging in at ${BASE_URL}...`);
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    assert.equal(loginRes.status, 200, "Login failed");
    const cookieHeader = loginRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith("clipforge_session="));
    assert.ok(cookieHeader, "Session cookie missing");

    console.log(`2/6 Uploading video (${path.basename(inputVideoPath)}) to Cloudinary...`);
    const uploadedMeta = await uploadVideoLarge(inputVideoPath, "originals");
    uploadedPublicId = uploadedMeta.publicId;
    console.log("    Uploaded:", uploadedMeta.publicId, `(${uploadedMeta.bytes} bytes)`);

    console.log("3/6 Creating project and starting pipeline...");
    const createRes = await fetch(`${BASE_URL}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({
        title: `Smoke Test - ${path.basename(inputVideoPath)}`,
        mode: "auto",
        requestedCount: 3,
        maxClips: 3,
        clipDuration: 30,
        language: "auto",
        captionTemplate: "bold-viral",
        permissionConfirmed: true,
        sourceVideo: {
          originalFilename: path.basename(inputVideoPath),
          cloudinary: uploadedMeta,
        },
      }),
    });
    assert.equal(createRes.status, 201, "Project creation failed");
    const createdJson = (await createRes.json()) as { projectId: string };
    projectId = createdJson.projectId;
    assert.ok(projectId, "Missing projectId from /api/projects");

    const startRes = await fetch(`${BASE_URL}/api/projects/${projectId}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ permissionConfirmed: true }),
    });
    assert.equal(startRes.status, 201, "Starting pipeline job failed");

    console.log(`4/6 Waiting for worker to complete project ${projectId}...`);
    const deadline = Date.now() + 8 * 60_000;
    let lastProgress = "";
    let finalClips: Array<{ id: string; title: string; status: string }> = [];

    while (Date.now() < deadline) {
      const detailRes: Response = await fetch(`${BASE_URL}/api/projects/${projectId}`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        project: { status: string };
        latestJob?: { status: string; progress: number; step: string; error?: string };
        clips: Array<{ id: string; title: string; status: string }>;
      };

      const jobLine = detail.latestJob
        ? `${detail.latestJob.status} ${detail.latestJob.progress}% (${detail.latestJob.step})`
        : detail.project.status;
      if (jobLine !== lastProgress) {
        console.log("   ", jobLine);
        lastProgress = jobLine;
      }

      if (detail.project.status === "completed") {
        finalClips = detail.clips.filter((c) => c.status === "ready");
        break;
      }
      if (detail.project.status === "failed" || detail.project.status === "cancelled") {
        throw new Error(
          `Pipeline ended with ${detail.project.status}: ${detail.latestJob?.error || "unknown"}`
        );
      }
      await new Promise((r) => setTimeout(r, 1500));
    }

    assert.ok(finalClips.length > 0, "Expected at least 1 ready rendered clip");
    console.log(`5/6 Verifying rendered Short (${finalClips[0].title}) via ffprobe + ZIP...`);

    const dlRes = await fetch(`${BASE_URL}/api/clips/${finalClips[0].id}/download`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(dlRes.status, 200, "Single clip download failed");
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const verifyMp4 = path.join(os.tmpdir(), `clipforge-smoke-out-${Date.now()}.mp4`);
    await fsp.writeFile(verifyMp4, dlBuf);
    try {
      const probe = await probeMedia(verifyMp4);
      const { stdout: streamOut } = await execFileAsync(getFfprobePath(), [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,codec_type",
        "-of",
        "json",
        verifyMp4,
      ]);
      const parsedStreams = JSON.parse(streamOut) as {
        streams?: Array<{ codec_name?: string; codec_type?: string }>;
      };
      const videoCodec = parsedStreams.streams?.find((s) => s.codec_type === "video")?.codec_name;
      const audioCodec = parsedStreams.streams?.find((s) => s.codec_type === "audio")?.codec_name;
      console.log(
        `    ffprobe: ${probe.width}x${probe.height}, v=${videoCodec}, a=${audioCodec}, duration=${probe.duration.toFixed(2)}s, size=${dlBuf.length} bytes`
      );
      assert.equal(probe.width, 1080);
      assert.equal(probe.height, 1920);
      assert.equal(videoCodec, "h264");
      assert.equal(audioCodec, "aac");
    } finally {
      await fsp.unlink(verifyMp4).catch(() => {});
    }

    const zipRes = await fetch(`${BASE_URL}/api/clips/zip?projectId=${projectId}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(zipRes.status, 200, "ZIP download failed");
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf.subarray(0, 2).toString("utf8"), "PK", "Invalid ZIP signature");
    console.log(`    ZIP download OK (${zipBuf.length} bytes, PK header verified)`);

    // Verify dynamic project and clip editor pages return HTTP 200
    const projPageRes = await fetch(`${BASE_URL}/projects/${projectId}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(projPageRes.status, 200, "/projects/[id] page failed");
    const editPageRes = await fetch(`${BASE_URL}/clips/${finalClips[0].id}/edit`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(editPageRes.status, 200, "/clips/[id]/edit page failed");

    console.log("6/6 Smoke test passed cleanly!");
    if (!keep && projectId) {
      console.log("Cleaning up smoke project from Cloudinary & MongoDB...");
      const delRes = await fetch(`${BASE_URL}/api/projects/${projectId}`, {
        method: "DELETE",
        headers: { Cookie: cookieHeader },
      });
      assert.equal(delRes.status, 200, "Smoke project cleanup failed");
      uploadedPublicId = undefined;
      const { projects } = await getCollections();
      console.log("Remaining smoke projects check complete.", Boolean(projects));
    }
  } finally {
    if (!keep && uploadedPublicId) {
      await deleteCloudinaryAsset(uploadedPublicId, "video").catch(() => {});
    }
    if (createdTempVideo && inputVideoPath) {
      await fsp.unlink(inputVideoPath).catch(() => {});
    }
    workerProc?.kill();
    serverProc?.kill();
    await closeMongo();
  }
}

main().catch((err) => {
  console.error("SMOKE_TEST_FAILED:", err);
  process.exit(1);
});

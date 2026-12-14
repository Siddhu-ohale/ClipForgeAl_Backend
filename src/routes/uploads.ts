import fs from "node:fs";
import fsp from "node:fs/promises";
import express, { Router } from "express";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth";
import { createUploadSignature } from "@/lib/cloudinary";
import { getEnv } from "@/lib/env";
import { probeMedia } from "@/lib/ffmpeg";
import {
  cleanupTempUploadById,
  extractVideoExtension,
  findTempFileByUploadId,
  isValidTempUploadId,
  resolveSafeTempPaths,
} from "@/lib/tempUploads";

const ALLOWED_EXTENSIONS = new Set(["mp4", "mov", "mkv", "webm"]);

const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  webm: "video/webm",
};

const signatureSchema = z.object({
  folder: z.enum(["originals", "shorts", "thumbnails"]).default("originals"),
  filename: z.string().trim().max(260).optional(),
  fileSizeBytes: z.number().int().positive().optional(),
  publicId: z
    .string()
    .trim()
    .max(120)
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
});

export const uploadsRouter = Router();

uploadsRouter.post("/signature", requireApiAuth, (req, res) => {
  const parsed = signatureSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid upload request",
    });
    return;
  }

  const { folder, filename, fileSizeBytes, publicId } = parsed.data;
  const env = getEnv();

  if (filename && folder === "originals") {
    const ext = filename.split(".").pop()?.toLowerCase() || "";
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      res.status(400).json({
        error:
          "Unsupported video format. Please upload MP4, MOV, MKV, or WEBM.",
      });
      return;
    }
  }

  const maxBytes = env.MAX_VIDEO_SIZE_MB * 1024 * 1024;
  if (fileSizeBytes && fileSizeBytes > maxBytes) {
    res.status(400).json({
      error: `Video is larger than the ${env.MAX_VIDEO_SIZE_MB} MB limit.`,
    });
    return;
  }

  try {
    const signed = createUploadSignature({ folder, publicId });
    res.json({
      ...signed,
      maxVideoSizeMb: env.MAX_VIDEO_SIZE_MB,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Failed to generate Cloudinary signature",
    });
  }
});

uploadsRouter.post(
  "/temp",
  requireApiAuth,
  express.raw({ type: "*/*", limit: "64mb" }),
  async (req, res) => {
    const uploadId = String(req.headers["x-upload-id"] ?? "").trim();
    const filename = decodeURIComponent(
      String(req.headers["x-filename"] ?? "video.mp4").trim()
    );
    const chunkIndex = Number(req.headers["x-chunk-index"] ?? "-1");
    const totalChunks = Number(req.headers["x-total-chunks"] ?? "0");
    const totalBytes = Number(req.headers["x-total-bytes"] ?? "0");

    if (!isValidTempUploadId(uploadId)) {
      res.status(400).json({ error: "Invalid temporary upload ID." });
      return;
    }

    const ext = extractVideoExtension(filename);
    if (!ext) {
      res.status(400).json({
        error: "Unsupported video format. Use MP4, MOV, MKV, or WEBM.",
      });
      return;
    }

    if (
      !Number.isInteger(chunkIndex) ||
      !Number.isInteger(totalChunks) ||
      chunkIndex < 0 ||
      totalChunks < 1 ||
      chunkIndex >= totalChunks
    ) {
      res.status(400).json({ error: "Invalid chunk index metadata." });
      return;
    }

    const { dir, partPath, finalPath } = resolveSafeTempPaths(uploadId, ext);
    await fsp.mkdir(dir, { recursive: true });

    const buf = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(req.body ?? "");
    if (buf.length === 0) {
      res.status(400).json({ error: "Uploaded chunk was empty." });
      return;
    }

    if (chunkIndex === 0) {
      await fsp.writeFile(partPath, buf);
    } else {
      await fsp.appendFile(partPath, buf);
    }

    if (chunkIndex < totalChunks - 1) {
      res.json({
        ok: true,
        completed: false,
        chunkIndex,
        totalChunks,
      });
      return;
    }

    await fsp.rename(partPath, finalPath);
    const stat = await fsp.stat(finalPath);
    const probed = await probeMedia(finalPath).catch(() => ({
      duration: 0,
      width: 0,
      height: 0,
      hasAudio: true,
      hasVideo: true,
      format: ext,
    }));

    res.json({
      ok: true,
      completed: true,
      storageMode: "temp" as const,
      tempUploadId: uploadId,
      localTempPath: finalPath,
      cloudinary: {
        publicId: `temp/${uploadId}`,
        secureUrl: `/api/uploads/temp?uploadId=${encodeURIComponent(uploadId)}`,
        bytes: stat.size || totalBytes,
        format: ext,
        duration: probed.duration,
        width: probed.width,
        height: probed.height,
      },
    });
  }
);

uploadsRouter.get("/temp", requireApiAuth, async (req, res) => {
  const uploadId = String(req.query.uploadId ?? "").trim();
  const filePath = await findTempFileByUploadId(uploadId);
  if (!filePath) {
    res.status(404).json({
      error: "Temporary video not found (it may have been auto-cleaned).",
    });
    return;
  }

  const stat = await fsp.stat(filePath);
  const total = stat.size;
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "mp4";
  const contentType = MIME_BY_EXT[ext] ?? "video/mp4";

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (start <= end && start < total) {
        res.status(206).set({
          "Content-Type": contentType,
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(end - start + 1),
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }

  res.status(200).set({
    "Content-Type": contentType,
    "Content-Length": String(total),
    "Accept-Ranges": "bytes",
  });
  fs.createReadStream(filePath).pipe(res);
});

uploadsRouter.delete("/temp", requireApiAuth, async (req, res) => {
  const uploadId = String(req.query.uploadId ?? "").trim();
  if (!isValidTempUploadId(uploadId)) {
    res.status(400).json({ error: "Invalid temporary upload ID." });
    return;
  }

  await cleanupTempUploadById(uploadId);
  res.json({ ok: true, uploadId });
});

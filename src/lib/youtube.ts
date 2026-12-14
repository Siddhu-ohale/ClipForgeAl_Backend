import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { google, type youtube_v3 } from "googleapis";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "./db";
import { getConfiguredServices, getEnv } from "./env";
import {
  serializePublishedVideo,
  serializeYouTubeAccount,
  type SerializedPublishedVideo,
  type SerializedYouTubeAccount,
} from "./serializers";
import type { PublishedVideoDoc, YouTubePrivacyStatus } from "@/types/db";

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
];

export const YOUTUBE_TESTING_MODE_NOTICE =
  "Google OAuth apps in Testing mode expire refresh tokens after ~7 days. Reconnect your channel if uploads return an auth error.";

function deriveAesKey(secretOverride?: string): Buffer {
  const secret = secretOverride ?? getEnv().APP_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error("APP_SECRET must be configured (at least 16 chars) to encrypt tokens.");
  }
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

/**
 * Encrypts a sensitive token using AES-256-GCM with a key derived from APP_SECRET.
 */
export function encryptToken(plainText: string, secretOverride?: string): string {
  if (!plainText) {
    throw new Error("Cannot encrypt an empty token.");
  }
  const key = deriveAesKey(secretOverride);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plainText, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Decrypts an AES-256-GCM encrypted token payload created by encryptToken.
 */
export function decryptToken(payload: string, secretOverride?: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted token format.");
  }
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ciphertext = Buffer.from(parts[3], "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Corrupted encrypted token metadata.");
  }
  const key = deriveAesKey(secretOverride);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

export function createYouTubeOAuthClient() {
  const env = getEnv();
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw new Error(
      "Google OAuth credentials (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured."
    );
  }
  return new google.auth.OAuth2(
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_REDIRECT_URI
  );
}

export function generateYouTubeAuthUrl(state: string): string {
  const client = createYouTubeOAuthClient();
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: YOUTUBE_SCOPES,
    state,
  });
}

export function normalizeHashtags(input: string | string[] | undefined): string[] {
  if (!input) return [];
  const rawParts = Array.isArray(input)
    ? input
    : input
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const part of rawParts) {
    const clean = part.replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "");
    if (!clean) continue;
    const tag = `#${clean}`.slice(0, 32);
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(tag);
    }
    if (normalized.length >= 15) break;
  }
  return normalized;
}

export const publishShortInputSchema = z
  .object({
    clipId: z.string().trim().min(1, "Please select a rendered Short."),
    title: z
      .string()
      .trim()
      .min(1, "Title is required.")
      .max(100, "YouTube titles can be at most 100 characters."),
    description: z
      .string()
      .trim()
      .max(4500, "Description must be under 4500 characters.")
      .optional()
      .default(""),
    hashtags: z.union([z.string(), z.array(z.string())]).optional(),
    privacy: z.enum(["private", "unlisted", "public"]).default("private"),
    publishAt: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
    approvalConfirmed: z.literal(true, {
      error: "Explicit approval is required before uploading to YouTube.",
    }),
  })
  .superRefine((val, ctx) => {
    if (!ObjectId.isValid(val.clipId)) {
      ctx.addIssue({
        code: "custom",
        path: ["clipId"],
        message: "Invalid clip ID.",
      });
    }
    if (val.publishAt) {
      const date = new Date(val.publishAt);
      if (Number.isNaN(date.getTime())) {
        ctx.addIssue({
          code: "custom",
          path: ["publishAt"],
          message: "Invalid schedule date/time.",
        });
      } else if (date.getTime() <= Date.now() + 60_000) {
        ctx.addIssue({
          code: "custom",
          path: ["publishAt"],
          message: "Scheduled time must be at least 1 minute in the future.",
        });
      }
      if (val.privacy !== "private") {
        ctx.addIssue({
          code: "custom",
          path: ["privacy"],
          message:
            "Scheduled uploads must have Privacy set to Private (YouTube publishes automatically at the scheduled time).",
        });
      }
    }
  });

export type PublishShortInput = z.infer<typeof publishShortInputSchema>;

export function buildYouTubeDescription(
  baseDescription: string,
  hashtags: string[]
): string {
  const cleanTags = hashtags.some((t) => t.toLowerCase() === "#shorts")
    ? hashtags
    : [...hashtags, "#Shorts"];
  const tagLine = cleanTags.join(" ");
  const parts = [baseDescription.trim(), tagLine].filter(Boolean);
  return parts.join("\n\n").slice(0, 4950);
}

export function deriveUploadStatusText(options: {
  uploadStatus?: string | null;
  privacyStatus?: string | null;
  publishAt?: string | null;
  rejectionReason?: string | null;
  failureReason?: string | null;
}): string {
  const uploadStatus = options.uploadStatus ?? "uploaded";
  if (uploadStatus === "rejected") {
    return options.rejectionReason
      ? `Rejected (${options.rejectionReason})`
      : "Rejected";
  }
  if (uploadStatus === "failed") {
    return options.failureReason ? `Failed (${options.failureReason})` : "Failed";
  }
  if (options.publishAt) {
    return "Scheduled";
  }
  if (uploadStatus === "processed" && options.privacyStatus === "public") {
    return "Live";
  }
  if (uploadStatus === "processed") {
    return "Uploaded";
  }
  return "Processing";
}

export function formatYouTubeError(err: unknown): {
  status: number;
  message: string;
  code: string;
} {
  const anyErr = err as {
    code?: number | string;
    status?: number;
    message?: string;
    response?: {
      status?: number;
      data?: {
        error?:
          | string
          | {
              code?: number;
              message?: string;
              errors?: Array<{ reason?: string; message?: string }>;
            };
      };
    };
  };

  const apiErrorObj =
    typeof anyErr?.response?.data?.error === "object"
      ? anyErr.response.data.error
      : undefined;
  const apiErrorStr =
    typeof anyErr?.response?.data?.error === "string"
      ? anyErr.response.data.error
      : undefined;
  const reason = apiErrorObj?.errors?.[0]?.reason ?? "";
  const rawMessage =
    apiErrorObj?.message ??
    apiErrorStr ??
    anyErr?.message ??
    "Unknown YouTube API error";

  if (
    rawMessage.includes("invalid_grant") ||
    rawMessage.includes("Token has been expired or revoked")
  ) {
    return {
      status: 401,
      code: "YOUTUBE_TOKEN_EXPIRED",
      message:
        "YouTube authorization expired or was revoked (Testing mode tokens expire every ~7 days). Please click 'Connect channel' again.",
    };
  }

  if (
    reason === "quotaExceeded" ||
    reason === "dailyLimitExceeded" ||
    reason === "uploadLimitExceeded" ||
    rawMessage.toLowerCase().includes("quota")
  ) {
    return {
      status: 429,
      code: "YOUTUBE_QUOTA_EXCEEDED",
      message:
        "YouTube Data API quota or daily upload limit exceeded. Wait for Google's daily quota reset (midnight Pacific Time) before uploading again.",
    };
  }

  if (reason === "youtubeSignupRequired" || reason === "channelNotFound") {
    return {
      status: 400,
      code: "YOUTUBE_CHANNEL_MISSING",
      message:
        "This Google account does not have an active YouTube channel yet. Create a channel on YouTube first, then reconnect.",
    };
  }

  const httpStatus = anyErr?.response?.status ?? anyErr?.status;
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: httpStatus,
      code: "YOUTUBE_AUTH_ERROR",
      message: `YouTube permission error: ${rawMessage}`,
    };
  }

  return {
    status: 500,
    code: "YOUTUBE_UPLOAD_ERROR",
    message: rawMessage,
  };
}

/**
 * Exchanges Google OAuth callback code for tokens, fetches the user's YouTube channel,
 * encrypts the refresh token with AES-256-GCM, and saves it in MongoDB.
 */
export async function exchangeCodeAndSaveAccount(
  code: string
): Promise<SerializedYouTubeAccount> {
  const oauthClient = createYouTubeOAuthClient();
  const { tokens } = await oauthClient.getToken(code);
  oauthClient.setCredentials(tokens);

  const { youtubeAccounts } = await getCollections();
  const existing = await youtubeAccounts.findOne({ key: "default" });

  let encryptedRefreshToken: string | undefined;
  if (tokens.refresh_token) {
    encryptedRefreshToken = encryptToken(tokens.refresh_token);
  } else if (existing?.encryptedRefreshToken) {
    encryptedRefreshToken = existing.encryptedRefreshToken;
  }

  if (!encryptedRefreshToken) {
    throw new Error(
      "Google did not return a refresh token. Remove app access in Google Account permissions and reconnect with consent."
    );
  }

  const yt = google.youtube({ version: "v3", auth: oauthClient });
  const channelRes = await yt.channels.list({
    part: ["snippet"],
    mine: true,
  });

  const channel = channelRes.data.items?.[0];
  if (!channel?.id) {
    throw new Error("No YouTube channel found for this Google account.");
  }

  const channelTitle = channel.snippet?.title ?? "Connected Channel";
  const channelThumbnail =
    channel.snippet?.thumbnails?.default?.url ??
    channel.snippet?.thumbnails?.medium?.url ??
    undefined;

  const now = new Date();
  await youtubeAccounts.updateOne(
    { key: "default" },
    {
      $set: {
        channelId: channel.id,
        channelTitle,
        ...(channelThumbnail ? { channelThumbnail } : {}),
        encryptedRefreshToken,
        scope: tokens.scope ?? YOUTUBE_SCOPES.join(" "),
        updatedAt: now,
      },
      $setOnInsert: {
        key: "default",
        connectedAt: now,
      },
    },
    { upsert: true }
  );

  const saved = await youtubeAccounts.findOne({ key: "default" });
  const { youtube } = getConfiguredServices();
  return serializeYouTubeAccount(saved, youtube, YOUTUBE_TESTING_MODE_NOTICE);
}

export async function getYouTubeStatusData(): Promise<{
  account: SerializedYouTubeAccount;
  history: SerializedPublishedVideo[];
}> {
  const { youtubeAccounts, publishedVideos } = await getCollections();
  const account = await youtubeAccounts.findOne({ key: "default" });
  const historyDocs = account?.channelId
    ? await publishedVideos
        .find({ channelId: account.channelId })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray()
    : [];
  const { youtube } = getConfiguredServices();
  return {
    account: serializeYouTubeAccount(account, youtube, YOUTUBE_TESTING_MODE_NOTICE),
    history: historyDocs.map(serializePublishedVideo),
  };
}

export async function disconnectYouTubeAccount(): Promise<void> {
  const { youtubeAccounts } = await getCollections();
  await youtubeAccounts.deleteOne({ key: "default" });
}

async function downloadFileToTemp(url: string, clipId: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(
      `Failed to fetch rendered clip from storage (HTTP ${response.status}).`
    );
  }
  const arrayBuffer = await response.arrayBuffer();
  const tempPath = path.join(
    os.tmpdir(),
    `clipforge-yt-${clipId}-${Date.now()}.mp4`
  );
  await fsp.writeFile(tempPath, Buffer.from(arrayBuffer));
  return tempPath;
}

export interface PublishDeps {
  youtube?: youtube_v3.Youtube;
  downloadVideo?: (url: string, clipId: string) => Promise<string>;
}

/**
 * Uploads an approved rendered clip to YouTube via resumable upload (`googleapis`),
 * verifies real status via `youtube.videos.list`, and records the result in MongoDB.
 */
export async function publishShortToYouTube(
  rawInput: unknown,
  deps?: PublishDeps
): Promise<SerializedPublishedVideo> {
  const parsed = publishShortInputSchema.parse(rawInput);
  const { clips, projects, youtubeAccounts, publishedVideos } = await getCollections();

  const clip = await clips.findOne({ _id: new ObjectId(parsed.clipId) });
  if (!clip) {
    throw new Error("Selected clip was not found.");
  }
  if (clip.status !== "ready" || !clip.cloudinary?.secureUrl) {
    throw new Error("Clip must be rendered and ready before publishing to YouTube.");
  }

  const account = await youtubeAccounts.findOne({ key: "default" });
  if (!account) {
    throw new Error("No YouTube channel is connected. Connect your channel first.");
  }
  const project = await projects.findOne({ _id: clip.projectId });

  let ytClient = deps?.youtube;
  if (!ytClient) {
    const refreshToken = decryptToken(account.encryptedRefreshToken);
    const oauthClient = createYouTubeOAuthClient();
    oauthClient.setCredentials({ refresh_token: refreshToken });
    ytClient = google.youtube({ version: "v3", auth: oauthClient });
  }

  const hashtags = normalizeHashtags(parsed.hashtags ?? clip.hashtags);
  const fullDescription = buildYouTubeDescription(parsed.description, hashtags);
  const tags = hashtags.map((t) => t.replace(/^#/, ""));
  const publishAtIso = parsed.publishAt
    ? new Date(parsed.publishAt).toISOString()
    : undefined;

  const tempPath = await (deps?.downloadVideo ?? downloadFileToTemp)(
    clip.cloudinary.secureUrl,
    parsed.clipId
  );

  try {
    const insertRes = await ytClient.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: {
          title: parsed.title,
          description: fullDescription,
          tags,
          categoryId: "22",
        },
        status: {
          privacyStatus: parsed.privacy,
          selfDeclaredMadeForKids: false,
          ...(publishAtIso ? { publishAt: publishAtIso } : {}),
        },
      },
      media: {
        mimeType: "video/mp4",
        body: fs.createReadStream(/*turbopackIgnore: true*/ tempPath),
      },
    });

    const videoId = insertRes.data.id;
    if (!videoId) {
      throw new Error("YouTube upload did not return a video ID.");
    }

    // Attempt custom thumbnail upload if project includes one (non-fatal if restricted for Shorts/unverified accounts)
    if (project?.customThumbnail?.secureUrl) {
      let thumbTempPath: string | undefined;
      try {
        const thumbRes = await fetch(project.customThumbnail.secureUrl);
        if (thumbRes.ok) {
          const buf = Buffer.from(await thumbRes.arrayBuffer());
          thumbTempPath = path.join(
            os.tmpdir(),
            `clipforge-yt-thumb-${parsed.clipId}-${Date.now()}.jpg`
          );
          await fsp.writeFile(thumbTempPath, buf);
          await ytClient.thumbnails.set({
            videoId,
            media: {
              mimeType: thumbRes.headers.get("content-type") || "image/jpeg",
              body: fs.createReadStream(/*turbopackIgnore: true*/ thumbTempPath),
            },
          });
        }
      } catch {
        // Ignore thumbnail rejection so video upload still succeeds cleanly
      } finally {
        if (thumbTempPath) {
          await fsp.unlink(thumbTempPath).catch(() => {});
        }
      }
    }

    // Verify real video status on YouTube after upload
    const listRes = await ytClient.videos.list({
      part: ["status", "snippet"],
      id: [videoId],
    });
    const verified = listRes.data.items?.[0];
    const uploadStatus =
      verified?.status?.uploadStatus ??
      insertRes.data.status?.uploadStatus ??
      "uploaded";
    const privacyStatus = (verified?.status?.privacyStatus ??
      insertRes.data.status?.privacyStatus ??
      parsed.privacy) as YouTubePrivacyStatus;
    const verifiedPublishAt =
      verified?.status?.publishAt ?? publishAtIso ?? undefined;

    if (uploadStatus === "rejected" || uploadStatus === "failed") {
      const reason =
        verified?.status?.rejectionReason ??
        verified?.status?.failureReason ??
        uploadStatus;
      throw new Error(`YouTube did not accept the video: ${reason}`);
    }

    const statusText = deriveUploadStatusText({
      uploadStatus,
      privacyStatus,
      publishAt: verifiedPublishAt ?? null,
      rejectionReason: verified?.status?.rejectionReason,
      failureReason: verified?.status?.failureReason,
    });

    const now = new Date();
    const doc: PublishedVideoDoc = {
      clipId: clip._id!,
      projectId: clip.projectId,
      channelId: account.channelId,
      channelTitle: account.channelTitle,
      youtubeVideoId: videoId,
      watchUrl: `https://www.youtube.com/shorts/${videoId}`,
      studioUrl: `https://studio.youtube.com/video/${videoId}/edit`,
      title: parsed.title,
      description: fullDescription,
      hashtags,
      privacy: parsed.privacy,
      ...(verifiedPublishAt ? { publishAt: new Date(verifiedPublishAt) } : {}),
      statusText,
      uploadStatus,
      privacyStatus,
      approvedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    const inserted = await publishedVideos.insertOne(doc);
    doc._id = inserted.insertedId;
    return serializePublishedVideo(doc);
  } finally {
    await fsp.unlink(tempPath).catch(() => {});
  }
}

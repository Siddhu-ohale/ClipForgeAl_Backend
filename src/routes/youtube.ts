import crypto from "node:crypto";
import { Router } from "express";
import { ObjectId } from "mongodb";
import { z, ZodError } from "zod";
import {
  isSecureRequest,
  requireApiAuth,
  signOAuthStateToken,
  verifyOAuthStateToken,
} from "@/lib/auth";
import { getCollections } from "@/lib/db";
import { getEnv } from "@/lib/env";
import { generateYouTubeSeoPack } from "@/lib/gemini";
import { serializeClip } from "@/lib/serializers";
import {
  disconnectYouTubeAccount,
  exchangeCodeAndSaveAccount,
  formatYouTubeError,
  generateYouTubeAuthUrl,
  getYouTubeStatusData,
  normalizeHashtags,
  publishShortInputSchema,
  publishShortToYouTube,
} from "@/lib/youtube";

export const OAUTH_STATE_COOKIE = "clipforge_yt_oauth_state";

const optimizeSchema = z.object({
  clipId: z.string().trim().min(1),
});

export const youtubeRouter = Router();

youtubeRouter.get("/connect", requireApiAuth, async (req, res) => {
  const env = getEnv();
  const wantsJson = req.query.format === "json";

  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    const msg =
      "Google OAuth credentials are not configured in backend environment variables.";
    if (wantsJson) {
      res.status(400).json({ error: msg });
      return;
    }
    res.redirect(
      new URL(`/youtube?error=${encodeURIComponent(msg)}`, env.FRONTEND_URL).toString()
    );
    return;
  }

  const nonce = crypto.randomBytes(24).toString("hex");
  const signedState = await signOAuthStateToken(nonce);
  const authUrl = generateYouTubeAuthUrl(signedState);

  res.cookie(OAUTH_STATE_COOKIE, nonce, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: 600 * 1000,
  });

  if (wantsJson) {
    res.json({ url: authUrl });
    return;
  }
  res.redirect(authUrl);
});

// Callback receives top-level GET redirect from Google; validates signed JWT state + cookie nonce
youtubeRouter.get("/callback", async (req, res) => {
  const { FRONTEND_URL } = getEnv();
  const redirectWithError = (message: string) => {
    res.clearCookie(OAUTH_STATE_COOKIE, { path: "/" });
    res.redirect(
      new URL(`/youtube?error=${encodeURIComponent(message)}`, FRONTEND_URL).toString()
    );
  };

  const oauthError =
    typeof req.query.error === "string" ? req.query.error : undefined;
  if (oauthError) {
    redirectWithError(
      oauthError === "access_denied"
        ? "Google OAuth authorization was cancelled."
        : `Google OAuth returned error: ${oauthError}`
    );
    return;
  }

  const code = typeof req.query.code === "string" ? req.query.code : undefined;
  const stateToken =
    typeof req.query.state === "string" ? req.query.state : undefined;
  const cookieNonce = req.cookies?.[OAUTH_STATE_COOKIE];

  const verifiedState = await verifyOAuthStateToken(stateToken);
  if (!verifiedState || !cookieNonce || verifiedState.nonce !== cookieNonce) {
    redirectWithError(
      "OAuth security state mismatch. Please click Connect channel again."
    );
    return;
  }

  if (!code) {
    redirectWithError("Missing authorization code from Google.");
    return;
  }

  try {
    await exchangeCodeAndSaveAccount(code);
    res.clearCookie(OAUTH_STATE_COOKIE, { path: "/" });
    res.redirect(new URL("/youtube?connected=1", FRONTEND_URL).toString());
  } catch (err) {
    const formatted = formatYouTubeError(err);
    redirectWithError(formatted.message);
  }
});

// Returns status, publish history, ready clips, and project thumbnails in one payload
youtubeRouter.get("/status", requireApiAuth, async (req, res) => {
  const includeWorkspace = req.query.includeClips === "1";
  const data = await getYouTubeStatusData();

  if (!includeWorkspace) {
    res.json(data);
    return;
  }

  const { clips, projects } = await getCollections();
  const readyClipDocs = await clips
    .find({ status: "ready", cloudinary: { $exists: true } })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();

  const projectIds = readyClipDocs.map((c) => c.projectId);
  const projectDocs =
    projectIds.length > 0
      ? await projects
          .find({
            _id: { $in: projectIds },
            "customThumbnail.secureUrl": { $exists: true },
          })
          .toArray()
      : [];

  const projectThumbnails: Record<string, string> = {};
  for (const p of projectDocs) {
    if (p._id && p.customThumbnail?.secureUrl) {
      projectThumbnails[p._id.toString()] = p.customThumbnail.secureUrl;
    }
  }

  res.json({
    ...data,
    readyClips: readyClipDocs.map(serializeClip),
    projectThumbnails,
  });
});

youtubeRouter.delete("/status", requireApiAuth, async (_req, res) => {
  await disconnectYouTubeAccount();
  res.json({ ok: true });
});

youtubeRouter.post("/publish", requireApiAuth, async (req, res) => {
  const parsed = publishShortInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error:
        parsed.error.issues[0]?.message ?? "Invalid YouTube publish parameters.",
    });
    return;
  }

  try {
    const published = await publishShortToYouTube(parsed.data);
    res.status(201).json({ published });
  } catch (err) {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: err.issues[0]?.message ?? "Invalid publish input.",
      });
      return;
    }
    const formatted = formatYouTubeError(err);
    res
      .status(formatted.status)
      .json({ error: formatted.message, code: formatted.code });
  }
});

youtubeRouter.post("/optimize", requireApiAuth, async (req, res) => {
  const parsed = optimizeSchema.safeParse(req.body);
  if (!parsed.success || !ObjectId.isValid(parsed.data.clipId)) {
    res.status(400).json({ error: "Invalid clip ID." });
    return;
  }

  const { clips, projects, transcripts } = await getCollections();
  const clip = await clips.findOne({ _id: new ObjectId(parsed.data.clipId) });
  if (!clip) {
    res.status(404).json({ error: "Clip not found." });
    return;
  }

  const [project, transcript] = await Promise.all([
    projects.findOne({ _id: clip.projectId }),
    transcripts.findOne({ projectId: clip.projectId }),
  ]);

  const clipWords = (transcript?.words ?? [])
    .filter((w) => w.end >= clip.start && w.start <= clip.end)
    .map((w) => w.word)
    .join(" ");

  try {
    const seo = await generateYouTubeSeoPack({
      currentTitle: clip.title,
      hook: clip.hook,
      category: clip.category,
      transcriptSnippet: clipWords || clip.description || clip.reason,
      language: project?.language,
    });

    res.json({
      titles: seo.titles.map((t) => t.slice(0, 100)),
      description: seo.description,
      hashtags: normalizeHashtags(["#Shorts", ...seo.hashtags]),
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Could not generate YouTube SEO suggestions.",
    });
  }
});

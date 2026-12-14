import { Router } from "express";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth";
import { getCollections, getOrCreateSettings } from "@/lib/db";
import { getConfiguredServices, getEnv } from "@/lib/env";

const updateSettingsSchema = z.object({
  defaultDuration: z.number().int().min(10).max(60),
  maxAutoClips: z.number().int().min(1).max(50),
  defaultLanguage: z.enum(["auto", "en", "hi", "hinglish"]),
  defaultCaptionTemplate: z.enum([
    "bold-viral",
    "minimal-white",
    "gaming",
    "podcast",
    "cinematic",
  ]),
});

export const settingsRouter = Router();

settingsRouter.get("/", requireApiAuth, async (_req, res) => {
  const env = getEnv();
  const doc = await getOrCreateSettings();
  const configured = getConfiguredServices(env);
  res.json({
    defaultDuration: doc.defaultDuration,
    maxAutoClips: doc.maxAutoClips,
    defaultLanguage: doc.defaultLanguage,
    defaultCaptionTemplate: doc.defaultCaptionTemplate,
    maxVideoSizeMb: env.MAX_VIDEO_SIZE_MB,
    youtubeConfigured: configured.youtube,
  });
});

settingsRouter.patch("/", requireApiAuth, async (req, res) => {
  const parsed = updateSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid settings values",
    });
    return;
  }

  await getOrCreateSettings();
  const { settings } = await getCollections();
  const updated = await settings.findOneAndUpdate(
    { key: "default" },
    {
      $set: {
        ...parsed.data,
        updatedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );

  res.json({
    defaultDuration: updated?.defaultDuration ?? parsed.data.defaultDuration,
    maxAutoClips: updated?.maxAutoClips ?? parsed.data.maxAutoClips,
    defaultLanguage: updated?.defaultLanguage ?? parsed.data.defaultLanguage,
    defaultCaptionTemplate:
      updated?.defaultCaptionTemplate ?? parsed.data.defaultCaptionTemplate,
  });
});

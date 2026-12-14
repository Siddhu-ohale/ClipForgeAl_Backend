import { Router } from "express";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth";

const bodySchema = z.object({
  url: z.string().trim().url("Please enter a valid URL"),
});

function isAllowedYouTubeHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "youtube.com" ||
    h === "www.youtube.com" ||
    h === "m.youtube.com" ||
    h === "youtu.be" ||
    h === "www.youtu.be"
  );
}

export const youtubeMetaRouter = Router();

youtubeMetaRouter.post("/", requireApiAuth, async (req, res) => {
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Invalid YouTube URL",
    });
    return;
  }

  let target: URL;
  try {
    target = new URL(parsed.data.url);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  if (target.protocol !== "https:" && target.protocol !== "http:") {
    res.status(400).json({ error: "Invalid URL protocol" });
    return;
  }

  if (!isAllowedYouTubeHost(target.hostname)) {
    res.status(400).json({
      error: "Please enter a valid youtube.com or youtu.be link.",
    });
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      target.toString()
    )}&format=json`;
    const upstream = await fetch(oembedUrl, { signal: controller.signal });
    if (!upstream.ok) {
      res.status(404).json({
        error: "Could not fetch YouTube video details. Check that the video is public.",
      });
      return;
    }
    const data = (await upstream.json()) as {
      title?: string;
      thumbnail_url?: string;
      author_name?: string;
    };
    res.json({
      title: data.title || "YouTube Video",
      thumbnail: data.thumbnail_url || "",
      author: data.author_name || "",
      url: target.toString(),
    });
  } catch {
    res.status(502).json({ error: "Failed to contact YouTube oEmbed." });
  } finally {
    clearTimeout(timer);
  }
});

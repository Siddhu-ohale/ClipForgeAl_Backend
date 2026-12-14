import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import { Readable } from "stream";

export async function downloadSourceVideo(options: {
  url: string;
  destDir: string;
  filename?: string;
  shouldCancel?: () => Promise<boolean> | boolean;
}): Promise<string> {
  const safeName = (options.filename || "source.mp4").replace(/[^a-zA-Z0-9._-]/g, "_");
  const outPath = path.join(options.destDir, safeName);

  const controller = new AbortController();
  const cancelTimer = options.shouldCancel
    ? setInterval(async () => {
        try {
          if (await options.shouldCancel?.()) {
            controller.abort();
          }
        } catch {}
      }, 500)
    : null;

  try {
    const res = await fetch(options.url, { signal: controller.signal });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download source video (HTTP ${res.status})`);
    }
    const nodeStream = Readable.fromWeb(res.body as unknown as import("stream/web").ReadableStream);
    await pipeline(nodeStream, fs.createWriteStream(outPath));
    return outPath;
  } finally {
    if (cancelTimer) clearInterval(cancelTimer);
  }
}

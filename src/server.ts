import { loadBackendEnv } from "./lib/loadEnv";

loadBackendEnv();

import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { ensureIndexes } from "./lib/db";
import { getConfiguredServices, getEnv } from "./lib/env";
import { verifyFfmpegCapabilities } from "./lib/ffmpeg";
import { checkAllServicesHealth } from "./lib/health";
import { authRouter } from "./routes/auth";
import { clipsRouter } from "./routes/clips";
import { dashboardRouter } from "./routes/dashboard";
import { healthRouter } from "./routes/health";
import { jobsRouter } from "./routes/jobs";
import { projectsRouter } from "./routes/projects";
import { settingsRouter } from "./routes/settings";
import { storageRouter } from "./routes/storage";
import { uploadsRouter } from "./routes/uploads";
import { youtubeRouter } from "./routes/youtube";
import { youtubeMetaRouter } from "./routes/youtubeMeta";

function buildAllowedOrigins(): Set<string> {
  const env = getEnv();
  const origins = new Set<string>([
    env.FRONTEND_URL.replace(/\/+$/, ""),
    env.APP_URL.replace(/\/+$/, ""),
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ]);
  if (env.CORS_ORIGINS) {
    for (const entry of env.CORS_ORIGINS.split(",")) {
      const clean = entry.trim().replace(/\/+$/, "");
      if (clean) origins.add(clean);
    }
  }
  return origins;
}

function isOriginAllowed(origin: string | undefined, allowed: Set<string>): boolean {
  if (!origin) return true; // curl, server-to-server SSR, health probes
  const clean = origin.replace(/\/+$/, "");
  if (allowed.has(clean)) return true;

  // Allow local LAN testing on dev ports (e.g. phone testing on Wi-Fi)
  if (/^https?:\/\/(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(:\d+)?$/i.test(clean)) {
    return true;
  }

  // Allow any Vercel preview deployment matching the project when allowed list has a vercel.app origin
  const hasVercel = Array.from(allowed).some((o) => o.endsWith(".vercel.app"));
  if (hasVercel && /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(clean)) {
    return true;
  }

  return false;
}

export function createApp() {
  const app = express();
  const allowedOrigins = buildAllowedOrigins();

  app.set("trust proxy", 1);

  app.use((req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
      if (req.originalUrl.startsWith("/api")) {
        const elapsed = Date.now() - started;
        console.log(`[api] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${elapsed}ms)`);
      }
    });
    next();
  });

  app.use(
    cors({
      origin: (origin, callback) => {
        if (isOriginAllowed(origin, allowedOrigins)) {
          callback(null, true);
        } else {
          callback(new Error(`CORS blocked for origin: ${origin}`));
        }
      },
      credentials: true,
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Range",
        "X-Upload-Id",
        "X-Filename",
        "X-Chunk-Index",
        "X-Total-Chunks",
        "X-Total-Bytes",
      ],
      exposedHeaders: [
        "Content-Range",
        "Accept-Ranges",
        "Content-Length",
        "Content-Disposition",
        "Retry-After",
      ],
    })
  );

  app.use(cookieParser());
  app.use((req, res, next) => {
    // Skip JSON body parsing on raw binary chunk upload endpoint
    if (req.path === "/api/uploads/temp" && req.method === "POST") {
      next();
      return;
    }
    express.json({ limit: "4mb" })(req, res, next);
  });

  app.get("/", (_req, res) => {
    res.json({
      service: "clipforge-backend",
      status: "ok",
      health: "/api/health",
    });
  });

  app.use("/api/health", healthRouter);
  app.use("/api/auth", authRouter);
  app.use("/api/dashboard", dashboardRouter);
  app.use("/api/projects", projectsRouter);
  app.use("/api/jobs", jobsRouter);
  app.use("/api/clips", clipsRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/storage", storageRouter);
  app.use("/api/uploads", uploadsRouter);
  app.use("/api/youtube", youtubeRouter);
  app.use("/api/youtube-meta", youtubeMetaRouter);

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });

  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    const status = /CORS blocked/i.test(err.message) ? 403 : 500;
    console.error(`[api] ERROR ${status} on ${req.method} ${req.originalUrl}: ${err.message}`);
    res.status(status).json({
      error: err.message || "Internal server error",
    });
  });

  return app;
}

async function logStartupConnections(): Promise<void> {
  const env = getEnv();
  const configured = getConfiguredServices(env);
  const [health, ffmpegCaps] = await Promise.all([
    checkAllServicesHealth(true).catch(() => null),
    verifyFfmpegCapabilities().catch((err) => err as Error),
  ]);

  console.log("[api] ---------- Service Connections ----------");
  if (health) {
    for (const s of health.services) {
      const tag =
        s.state === "connected"
          ? "CONNECTED"
          : s.state === "missing"
          ? "MISSING  "
          : "ERROR    ";
      const latency = s.latencyMs !== undefined ? ` (${s.latencyMs}ms)` : "";
      const detail = s.detail ? ` — ${s.detail}` : "";
      console.log(`[api] [${tag}] ${s.name}: ${s.label}${detail}${latency}`);
    }
  } else {
    console.warn("[api] [ERROR    ] Health diagnostics failed during startup");
  }

  console.log(
    `[api] [${configured.app ? "CONFIGURED" : "MISSING   "}] Admin Auth: ${
      configured.app ? "ADMIN_PASSWORD & APP_SECRET set" : "Missing ADMIN_PASSWORD or APP_SECRET"
    }`
  );
  console.log(
    `[api] [${configured.youtube ? "CONFIGURED" : "MISSING   "}] YouTube OAuth: ${
      configured.youtube
        ? `Ready (redirect=${env.GOOGLE_REDIRECT_URI})`
        : "Optional OAuth keys not set"
    }`
  );

  if (ffmpegCaps instanceof Error) {
    console.warn(`[api] [ERROR    ] FFmpeg: ${ffmpegCaps.message}`);
  } else {
    console.log(
      `[api] [READY    ] FFmpeg: libass=${ffmpegCaps.hasLibass}, nvenc=${ffmpegCaps.hasNvenc}`
    );
  }
  console.log("[api] -----------------------------------------");
}

if (require.main === module) {
  const env = getEnv();
  const app = createApp();
  const server = app.listen(env.PORT, "0.0.0.0", () => {
    console.log(
      `[api] ClipForge Backend listening on http://0.0.0.0:${env.PORT} (FRONTEND_URL=${env.FRONTEND_URL})`
    );
    void ensureIndexes()
      .then(() => {
        console.log(`[api] [CONNECTED] MongoDB indexes verified (db=${env.MONGODB_DB})`);
      })
      .catch((err) => {
        console.warn(
          "[api] [ERROR    ] MongoDB index initialization failed:",
          err instanceof Error ? err.message : String(err)
        );
      });
    void logStartupConnections();
  });

  // Increase timeouts for large video ZIP streaming and temp chunk assembly
  server.requestTimeout = 30 * 60 * 1000;
  server.headersTimeout = 65 * 1000;
}

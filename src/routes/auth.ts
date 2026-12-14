import { Router } from "express";
import { z } from "zod";
import {
  AUTH_COOKIE_NAME,
  checkLoginRateLimit,
  clearFailedLogins,
  getClientIp,
  isRequestAuthenticated,
  isSecureRequest,
  recordFailedLogin,
  signSessionToken,
  verifyAdminPassword,
} from "@/lib/auth";
import { getEnv } from "@/lib/env";

const loginSchema = z.object({
  password: z.string().min(1, "Password is required"),
});

export const authRouter = Router();

authRouter.get("/login", async (req, res) => {
  const authenticated = await isRequestAuthenticated(req);
  res.json({ authenticated });
});

authRouter.post("/login", async (req, res) => {
  const env = getEnv();
  if (!env.ADMIN_PASSWORD || !env.APP_SECRET) {
    res.status(503).json({
      error: "Server auth is not configured in backend environment variables.",
    });
    return;
  }

  const ip = getClientIp(req);
  const rate = checkLoginRateLimit(ip);
  if (!rate.allowed) {
    res.setHeader("Retry-After", String(rate.retryAfterSeconds ?? 60));
    res.status(429).json({
      error: `Too many failed attempts. Try again in ${rate.retryAfterSeconds}s.`,
    });
    return;
  }

  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || "Password is required",
    });
    return;
  }

  if (!verifyAdminPassword(parsed.data.password)) {
    recordFailedLogin(ip);
    res.status(401).json({ error: "Invalid password" });
    return;
  }

  clearFailedLogins(ip);
  const token = await signSessionToken();
  const secure = isSecureRequest(req);

  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: secure ? "none" : "lax",
    secure,
    path: "/",
    maxAge: 60 * 60 * 24 * 7 * 1000,
  });

  res.json({ ok: true, token });
});

authRouter.post("/logout", (req, res) => {
  const secure = isSecureRequest(req);
  res.cookie(AUTH_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: secure ? "none" : "lax",
    secure,
    path: "/",
    maxAge: 0,
  });
  res.json({ ok: true });
});

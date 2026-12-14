import { Router } from "express";
import { requireApiAuth } from "@/lib/auth";
import { getDashboardSummary } from "@/lib/dashboard";

export const dashboardRouter = Router();

dashboardRouter.get("/", requireApiAuth, async (_req, res) => {
  try {
    const payload = await getDashboardSummary();
    res.json(payload);
  } catch (err) {
    res.status(500).json({
      error: "Failed to load dashboard data from MongoDB",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
});

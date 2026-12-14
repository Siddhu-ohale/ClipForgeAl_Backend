import { Router } from "express";
import { checkAllServicesHealth } from "@/lib/health";

export const healthRouter = Router();

healthRouter.get("/", async (req, res) => {
  const refresh = req.query.refresh === "1";
  const report = await checkAllServicesHealth(refresh);
  if (refresh) {
    const summary = report.services
      .map((s) => `${s.id}=${s.state}`)
      .join(", ");
    console.log(`[health] status=${report.status} | ${summary}`);
  }
  res.status(report.ok ? 200 : 503).json(report);
});

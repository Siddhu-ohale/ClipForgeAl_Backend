import { getCollections } from "./db";

export interface DashboardSummary {
  stats: {
    videos: number;
    shorts: number;
    jobsRunning: number;
    completed: number;
    storageBytes: number;
  };
  recentProjects: Array<{
    id: string;
    title: string;
    status: string;
    shortsCount: number;
    progress: number;
    step: string;
    createdAt: string;
  }>;
}

export async function getDashboardSummary(): Promise<DashboardSummary> {
  const { projects, sourceVideos, clips, jobs } = await getCollections();

  const [
    videos,
    shorts,
    jobsRunning,
    completed,
    sourceStorageAgg,
    clipStorageAgg,
    latestProjects,
  ] = await Promise.all([
    sourceVideos.countDocuments(),
    clips.countDocuments({ status: "ready" }),
    jobs.countDocuments({
      status: { $nin: ["completed", "failed", "cancelled"] },
    }),
    projects.countDocuments({ status: "completed" }),
    sourceVideos
      .aggregate<{ total: number }>([
        { $group: { _id: null, total: { $sum: "$cloudinary.bytes" } } },
      ])
      .toArray(),
    clips
      .aggregate<{ total: number }>([
        { $group: { _id: null, total: { $sum: "$cloudinary.bytes" } } },
      ])
      .toArray(),
    projects.find({}).sort({ createdAt: -1 }).limit(5).toArray(),
  ]);

  const storageBytes =
    (sourceStorageAgg[0]?.total ?? 0) + (clipStorageAgg[0]?.total ?? 0);

  const projectIds = latestProjects
    .map((p) => p._id)
    .filter((id): id is NonNullable<typeof id> => Boolean(id));

  const [clipCounts, latestJobs] =
    projectIds.length > 0
      ? await Promise.all([
          clips
            .aggregate<{ _id: string; count: number }>([
              { $match: { projectId: { $in: projectIds } } },
              {
                $group: {
                  _id: { $toString: "$projectId" },
                  count: { $sum: 1 },
                },
              },
            ])
            .toArray(),
          jobs
            .find({ projectId: { $in: projectIds } })
            .sort({ createdAt: -1 })
            .toArray(),
        ])
      : [[], []];

  const clipCountMap = new Map(clipCounts.map((c) => [c._id, c.count]));
  const jobMap = new Map<string, (typeof latestJobs)[number]>();
  for (const j of latestJobs) {
    const pid = j.projectId.toString();
    if (!jobMap.has(pid)) jobMap.set(pid, j);
  }

  return {
    stats: {
      videos,
      shorts,
      jobsRunning,
      completed,
      storageBytes,
    },
    recentProjects: latestProjects.map((p) => {
      const id = p._id!.toString();
      const job = jobMap.get(id);
      return {
        id,
        title: p.title,
        status: p.status,
        shortsCount: clipCountMap.get(id) ?? 0,
        progress: job?.progress ?? (p.status === "completed" ? 100 : 0),
        step: job?.step ?? p.status,
        createdAt: p.createdAt.toISOString(),
      };
    }),
  };
}

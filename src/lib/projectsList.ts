import type { ObjectId } from "mongodb";
import { getCollections } from "./db";

export interface ProjectListItem {
  id: string;
  title: string;
  status: string;
  shortsCount: number;
  durationSec: number;
  progress: number;
  step: string;
  createdAt: string;
}

export interface ProjectsListResponse {
  page: number;
  limit: number;
  total: number;
  projects: ProjectListItem[];
}

export async function listProjectsPaginated(options: {
  page: number;
  limit: number;
  statusFilter?: string;
}): Promise<ProjectsListResponse> {
  const page = Math.max(1, options.page);
  const limit = Math.min(50, Math.max(1, options.limit));
  const statusFilter = options.statusFilter?.trim();

  const query: Record<string, unknown> = {};
  if (statusFilter && statusFilter !== "all") {
    if (statusFilter === "running") {
      query.status = { $in: ["queued", "processing"] };
    } else {
      query.status = statusFilter;
    }
  }

  const { projects, sourceVideos, clips, jobs } = await getCollections();
  const [total, docs] = await Promise.all([
    projects.countDocuments(query),
    projects
      .find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
  ]);

  const projectIds = docs
    .map((d) => d._id)
    .filter((id): id is ObjectId => Boolean(id));

  const [sources, clipCounts, latestJobs] =
    projectIds.length > 0
      ? await Promise.all([
          sourceVideos.find({ projectId: { $in: projectIds } }).toArray(),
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
      : [[], [], []];

  const sourceDurMap = new Map(
    sources.map((s) => [s.projectId.toString(), s.cloudinary.duration || 0])
  );
  const clipMap = new Map(clipCounts.map((c) => [c._id, c.count]));
  const jobMap = new Map<string, (typeof latestJobs)[number]>();
  for (const j of latestJobs) {
    const pid = j.projectId.toString();
    if (!jobMap.has(pid)) jobMap.set(pid, j);
  }

  return {
    page,
    limit,
    total,
    projects: docs.map((p) => {
      const id = p._id!.toString();
      const job = jobMap.get(id);
      return {
        id,
        title: p.title,
        status: p.status,
        shortsCount: clipMap.get(id) ?? 0,
        durationSec: sourceDurMap.get(id) ?? 0,
        progress: job?.progress ?? 0,
        step: job?.step ?? p.status,
        createdAt: p.createdAt.toISOString(),
      };
    }),
  };
}

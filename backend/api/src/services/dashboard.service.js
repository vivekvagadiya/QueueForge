import { JOB_STATUSES } from '../models/job.model.js';
import { QUEUE_STATUSES } from '../models/queue.model.js';
import { WORKER_STATUSES } from '../models/worker.model.js';
import { dashboardRepository } from '../repositories/dashboard.repository.js';

const QUEUE_LIMIT = 8;
const PROBLEM_JOB_LIMIT = 6;

/** Supported throughput windows → bucket size and count. */
export const THROUGHPUT_WINDOWS = Object.freeze({
  '15m': { bucketSeconds: 60, buckets: 15 },
  '1h': { bucketSeconds: 60, buckets: 60 },
  '24h': { bucketSeconds: 30 * 60, buckets: 48 },
});

/** `[{ status, count }]` → `{ STATUS: count }` with every known status present (0 if none). */
const countsByStatus = (rows, statuses) => {
  const out = Object.fromEntries(statuses.map((s) => [s, 0]));
  for (const row of rows) out[row.status] = row.count;
  return out;
};

const sum = (values) => values.reduce((a, b) => a + b, 0);

export const dashboardService = {
  /** One request with everything the Overview page shows. */
  async summary({ userId }) {
    const [jobRows, queueRows, queues, workerRows, problemJobs] = await Promise.all([
      dashboardRepository.jobStatusCounts(userId),
      dashboardRepository.queueStatusCounts(userId),
      dashboardRepository.queuesWithCounts(userId, QUEUE_LIMIT),
      dashboardRepository.workerStatusCounts(),
      dashboardRepository.recentProblemJobs(userId, PROBLEM_JOB_LIMIT),
    ]);

    const jobsByStatus = countsByStatus(jobRows, JOB_STATUSES);
    const queuesByStatus = countsByStatus(queueRows, QUEUE_STATUSES);
    const workersByStatus = countsByStatus(workerRows, WORKER_STATUSES);
    const liveWorkers = workerRows.filter((w) => w.status !== 'STOPPED');

    return {
      jobs: { total: sum(Object.values(jobsByStatus)), byStatus: jobsByStatus },
      queues: {
        total: sum(Object.values(queuesByStatus)),
        byStatus: queuesByStatus,
        busiest: queues.map((q) => ({
          id: q.id,
          name: q.name,
          status: q.status,
          concurrency: q.concurrency,
          counts: {
            waiting: q.waiting,
            active: q.active,
            delayed: q.delayed,
            completed: q.completed,
            failed: q.failed,
          },
        })),
      },
      workers: {
        total: sum(Object.values(workersByStatus)),
        byStatus: workersByStatus,
        // Capacity across workers that are not STOPPED.
        activeJobs: sum(liveWorkers.map((w) => w.active_jobs)),
        concurrency: sum(liveWorkers.map((w) => w.concurrency)),
      },
      recentFailures: problemJobs.map((j) => ({
        id: j.id,
        queueId: j.queue_id,
        queueName: j.queue_name,
        name: j.name,
        status: j.status,
        attemptsMade: j.attempts_made,
        maxAttempts: j.max_attempts,
        lastError: j.last_error,
        updatedAt: j.updated_at,
      })),
      generatedAt: new Date().toISOString(),
    };
  },

  /** `{ [queueId]: { waiting, active, delayed, completed, failed } }`; foreign or unknown IDs are omitted. */
  async queueStats({ userId, queueIds }) {
    const rows = await dashboardRepository.queueJobCounts(userId, queueIds);
    return Object.fromEntries(
      rows.map((r) => [
        r.id,
        { waiting: r.waiting, active: r.active, delayed: r.delayed, completed: r.completed, failed: r.failed },
      ])
    );
  },

  async throughput({ userId, window }) {
    const { bucketSeconds, buckets } = THROUGHPUT_WINDOWS[window];
    const rows = await dashboardRepository.throughput(userId, { bucketSeconds, buckets });
    const points = rows.map((r) => ({
      at: new Date(r.bucket).toISOString(),
      completed: r.completed,
      failed: r.failed,
      submitted: r.submitted,
    }));
    return {
      window,
      bucketSeconds,
      points,
      totals: {
        completed: sum(points.map((p) => p.completed)),
        failed: sum(points.map((p) => p.failed)),
        submitted: sum(points.map((p) => p.submitted)),
      },
    };
  },
};

import { QueryTypes } from 'sequelize';
import { getDatabase } from '../config/database.js';

const select = (sql, bind = []) => getDatabase().query(sql, { bind, type: QueryTypes.SELECT });

/**
 * Read-only aggregates for the dashboard. Job and queue figures are scoped to
 * the caller's queues; workers are shared infrastructure (see worker.service).
 * Job counts include retained finished jobs, so they are bounded by the
 * retention settings (JOB_RETENTION_*), not the full history.
 */
export const dashboardRepository = {
  jobStatusCounts: (userId) =>
    select(
      `SELECT j.status, COUNT(*)::int AS count
       FROM jobs j
       JOIN queues q ON q.id = j.queue_id
       WHERE q.user_id = $1
       GROUP BY j.status`,
      [userId]
    ),

  queueStatusCounts: (userId) =>
    select(`SELECT status, COUNT(*)::int AS count FROM queues WHERE user_id = $1 GROUP BY status`, [userId]),

  /** Non-archived queues with per-status job counts, busiest (most unfinished work) first. */
  queuesWithCounts: (userId, limit) =>
    select(
      `SELECT q.id, q.name, q.status, q.concurrency,
              COUNT(j.id) FILTER (WHERE j.status = 'WAITING')::int AS waiting,
              COUNT(j.id) FILTER (WHERE j.status = 'ACTIVE')::int AS active,
              COUNT(j.id) FILTER (WHERE j.status IN ('SCHEDULED', 'RETRYING'))::int AS delayed,
              COUNT(j.id) FILTER (WHERE j.status = 'COMPLETED')::int AS completed,
              COUNT(j.id) FILTER (WHERE j.status IN ('FAILED', 'DEAD'))::int AS failed
       FROM queues q
       LEFT JOIN jobs j ON j.queue_id = q.id
       WHERE q.user_id = $1 AND q.status <> 'ARCHIVED'
       GROUP BY q.id
       ORDER BY COUNT(j.id) FILTER (WHERE j.status IN ('WAITING', 'ACTIVE', 'SCHEDULED', 'RETRYING')) DESC,
                q.name
       LIMIT ${Number(limit)}`,
      [userId]
    ),

  /** Per-status job counts for the given queue IDs, limited to queues the user owns. */
  queueJobCounts: (userId, queueIds) =>
    select(
      `SELECT q.id,
              COUNT(j.id) FILTER (WHERE j.status = 'WAITING')::int AS waiting,
              COUNT(j.id) FILTER (WHERE j.status = 'ACTIVE')::int AS active,
              COUNT(j.id) FILTER (WHERE j.status IN ('SCHEDULED', 'RETRYING'))::int AS delayed,
              COUNT(j.id) FILTER (WHERE j.status = 'COMPLETED')::int AS completed,
              COUNT(j.id) FILTER (WHERE j.status IN ('FAILED', 'DEAD'))::int AS failed
       FROM queues q
       LEFT JOIN jobs j ON j.queue_id = q.id
       WHERE q.user_id = $1 AND q.id = ANY($2::uuid[])
       GROUP BY q.id`,
      [userId, queueIds]
    ),

  workerStatusCounts: () =>
    select(
      `SELECT status, COUNT(*)::int AS count,
              COALESCE(SUM(active_jobs), 0)::int AS active_jobs,
              COALESCE(SUM(concurrency), 0)::int AS concurrency
       FROM workers
       GROUP BY status`
    ),

  /** Most recently updated jobs that failed, died or are waiting to retry. */
  recentProblemJobs: (userId, limit) =>
    select(
      `SELECT j.id, j.queue_id, q.name AS queue_name, j.name, j.status,
              j.attempts_made, j.max_attempts, j.last_error, j.updated_at
       FROM jobs j
       JOIN queues q ON q.id = j.queue_id
       WHERE q.user_id = $1 AND j.status IN ('FAILED', 'DEAD', 'RETRYING')
       ORDER BY j.updated_at DESC
       LIMIT ${Number(limit)}`,
      [userId]
    ),

  /**
   * Jobs submitted and finished per time bucket, for the last `buckets`
   * buckets of `bucketSeconds` (the current, partial bucket included).
   * Buckets are aligned with date_bin on PostgreSQL's clock and returned
   * zero-filled, oldest first. "failed" counts terminal failures (FAILED and
   * DEAD); a RETRYING job is not finished yet.
   */
  throughput: (userId, { bucketSeconds, buckets }) =>
    select(
      `WITH step AS (
         SELECT make_interval(secs => $2::int) AS size
       ),
       series AS (
         SELECT generate_series(
                  date_bin(step.size, NOW(), TIMESTAMPTZ '2000-01-01') - ($3::int - 1) * step.size,
                  date_bin(step.size, NOW(), TIMESTAMPTZ '2000-01-01'),
                  step.size
                ) AS bucket
         FROM step
       ),
       owned AS (
         SELECT id FROM queues WHERE user_id = $1
       ),
       finished AS (
         SELECT date_bin((SELECT size FROM step), completed_at, TIMESTAMPTZ '2000-01-01') AS bucket,
                COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
                COUNT(*) FILTER (WHERE status IN ('FAILED', 'DEAD'))::int AS failed
         FROM jobs
         WHERE queue_id IN (SELECT id FROM owned)
           AND completed_at >= (SELECT MIN(bucket) FROM series)
         GROUP BY 1
       ),
       submitted AS (
         SELECT date_bin((SELECT size FROM step), created_at, TIMESTAMPTZ '2000-01-01') AS bucket,
                COUNT(*)::int AS submitted
         FROM jobs
         WHERE queue_id IN (SELECT id FROM owned)
           AND created_at >= (SELECT MIN(bucket) FROM series)
         GROUP BY 1
       )
       SELECT s.bucket,
              COALESCE(f.completed, 0) AS completed,
              COALESCE(f.failed, 0) AS failed,
              COALESCE(sub.submitted, 0) AS submitted
       FROM series s
       LEFT JOIN finished f ON f.bucket = s.bucket
       LEFT JOIN submitted sub ON sub.bucket = s.bucket
       ORDER BY s.bucket`,
      [userId, bucketSeconds, buckets]
    ),
};

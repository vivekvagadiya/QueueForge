import 'dotenv/config';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { QueryTypes, Sequelize } from 'sequelize';

const DEFAULT_CLAIM_TIMEOUT_MS = Number(process.env.OUTBOX_CLAIM_TIMEOUT_MS || 30_000);

const select = (db, sql, bind = []) => db.query(sql, { bind, type: QueryTypes.SELECT });

export const INVARIANT_CHECKS = [
  {
    name: 'active_job_running_attempt',
    description: 'Every ACTIVE job has exactly one RUNNING attempt, and no job has more than one.',
    run: (db) =>
      select(
        db,
        `SELECT j.id AS job_id,
                j.status AS job_status,
                COUNT(a.id) FILTER (WHERE a.status = 'RUNNING')::int AS running_attempts
         FROM jobs j
         LEFT JOIN job_attempts a ON a.job_id = j.id
         GROUP BY j.id, j.status
         HAVING (j.status = 'ACTIVE' AND COUNT(a.id) FILTER (WHERE a.status = 'RUNNING') <> 1)
             OR COUNT(a.id) FILTER (WHERE a.status = 'RUNNING') > 1`
      ),
  },
  {
    name: 'attempts_made_matches_rows',
    description: 'attempts_made equals the job’s number of job_attempts rows.',
    run: (db) =>
      select(
        db,
        `SELECT j.id AS job_id,
                j.attempts_made,
                COUNT(a.id)::int AS attempt_rows
         FROM jobs j
         LEFT JOIN job_attempts a ON a.job_id = j.id
         GROUP BY j.id, j.attempts_made
         HAVING j.attempts_made <> COUNT(a.id)`
      ),
  },
  {
    name: 'queue_concurrency_limit',
    description: 'No queue has more ACTIVE jobs than its concurrency.',
    run: (db) =>
      select(
        db,
        `SELECT q.id AS queue_id,
                q.name,
                q.concurrency,
                COUNT(j.id)::int AS active_jobs
         FROM queues q
         JOIN jobs j ON j.queue_id = q.id AND j.status = 'ACTIVE'
         GROUP BY q.id, q.name, q.concurrency
         HAVING COUNT(j.id) > q.concurrency`
      ),
  },
  {
    name: 'waiting_job_has_outbox_event',
    description: 'Every WAITING job has an outbox event created at or after its last transition to WAITING.',
    run: (db) =>
      select(
        db,
        `SELECT j.id AS job_id,
                j.queue_id,
                j.updated_at
         FROM jobs j
         WHERE j.status = 'WAITING'
           AND NOT EXISTS (
             SELECT 1
             FROM outbox_events o
             WHERE o.aggregate_type = 'job'
               AND o.aggregate_id = j.id
               AND o.event_type = 'job.ready'
               AND o.created_at >= j.updated_at
           )`
      ),
  },
  {
    name: 'terminal_jobs_clean',
    description: 'Terminal jobs have locked_by cleared and a completed_at timestamp.',
    run: (db) =>
      select(
        db,
        `SELECT id AS job_id, status, locked_by, completed_at
         FROM jobs
         WHERE status IN ('COMPLETED', 'FAILED', 'DEAD', 'CANCELLED')
           AND (locked_by IS NOT NULL OR completed_at IS NULL)`
      ),
  },
  {
    name: 'no_stale_processing_outbox',
    description: 'No PROCESSING outbox row is older than OUTBOX_CLAIM_TIMEOUT_MS.',
    run: (db, { claimTimeoutMs = DEFAULT_CLAIM_TIMEOUT_MS } = {}) =>
      select(
        db,
        `SELECT id AS event_id, locked_by, locked_at
         FROM outbox_events
         WHERE status = 'PROCESSING'
           AND locked_at < NOW() - make_interval(secs => $1::double precision / 1000)`,
        [claimTimeoutMs]
      ),
  },
];

/** Runs all 6 read-only invariant queries and returns `{ ok, results }`. */
export const checkInvariants = async (db, { claimTimeoutMs = DEFAULT_CLAIM_TIMEOUT_MS } = {}) => {
  const results = [];
  for (const check of INVARIANT_CHECKS) {
    const violations = await check.run(db, { claimTimeoutMs });
    results.push({
      name: check.name,
      description: check.description,
      ok: violations.length === 0,
      violations,
    });
  }
  return { ok: results.every((r) => r.ok), results };
};

/** Throws an AssertionError with offending rows if any invariant is violated. */
export const assertInvariants = async (db, options = {}) => {
  const report = await checkInvariants(db, options);
  const failed = report.results.filter((r) => !r.ok);
  assert.equal(
    failed.length,
    0,
    `Invariant violation(s):\n${JSON.stringify(failed, null, 2)}`
  );
  return report;
};

/**
 * Samples invariant #3 (queue concurrency limit) periodically during a run.
 * Call `stop()` to halt sampling and assert zero violations were ever observed.
 */
export const startConcurrencySampler = (db, { intervalMs = 25 } = {}) => {
  const check = INVARIANT_CHECKS.find((c) => c.name === 'queue_concurrency_limit');
  const observed = [];
  let running = true;
  let samples = 0;

  const loop = (async () => {
    while (running) {
      const violations = await check.run(db);
      samples += 1;
      if (violations.length > 0) {
        observed.push({ at: new Date().toISOString(), violations });
      }
      if (running) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
  })();

  return {
    async stop() {
      running = false;
      await loop;
      assert.equal(
        observed.length,
        0,
        `Queue concurrency exceeded during run (${observed.length} sample(s)):\n${JSON.stringify(observed, null, 2)}`
      );
      return { samples, violations: observed };
    },
  };
};

const parseArgs = (argv) => {
  const args = { databaseUrl: process.env.DATABASE_URL, claimTimeoutMs: DEFAULT_CLAIM_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--database-url' && argv[i + 1]) {
      args.databaseUrl = argv[++i];
    } else if (argv[i] === '--claim-timeout-ms' && argv[i + 1]) {
      args.claimTimeoutMs = Number(argv[++i]);
    }
  }
  return args;
};

const main = async () => {
  const { databaseUrl, claimTimeoutMs } = parseArgs(process.argv.slice(2));
  if (!databaseUrl) {
    console.error('Usage: DATABASE_URL=... node scripts/check-invariants.js [--claim-timeout-ms <ms>]');
    process.exit(2);
  }

  const db = new Sequelize(databaseUrl, { dialect: 'postgres', logging: false });
  try {
    const report = await checkInvariants(db, { claimTimeoutMs });
    for (const item of report.results) {
      const prefix = item.ok ? 'PASS' : 'FAIL';
      console.log(`[${prefix}] ${item.name} (${item.violations.length} violation(s)) — ${item.description}`);
      if (!item.ok) {
        console.log(JSON.stringify(item.violations.slice(0, 10), null, 2));
      }
    }
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    await db.close();
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

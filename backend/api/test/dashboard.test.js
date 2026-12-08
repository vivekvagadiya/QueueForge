import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryTypes } from 'sequelize';
import { getDatabase } from '../src/config/database.js';
import { Job, Worker } from '../src/models/index.js';
import { JOB_STATUSES } from '../src/models/job.model.js';
import { QUEUE_STATUSES } from '../src/models/queue.model.js';
import { WORKER_STATUSES } from '../src/models/worker.model.js';
import {
  app,
  createQueue,
  createUser,
  request,
  resetDatabase,
  setupDatabase,
  teardownDatabase,
} from './helpers.js';

before(setupDatabase);
after(teardownDatabase);

let owner;
let other;

beforeEach(async () => {
  await resetDatabase();
  owner = await createUser();
  other = await createUser();
});

const createJobRow = (queueId, overrides = {}) => {
  const status = overrides.status ?? 'WAITING';
  const leaseDefaults =
    status === 'ACTIVE'
      ? { lockedBy: '00000000-0000-4000-8000-000000000099', lockExpiresAt: new Date(Date.now() + 60_000) }
      : {};
  const scheduleDefaults =
    status === 'SCHEDULED' || status === 'RETRYING' ? { scheduledAt: new Date(Date.now() + 60_000) } : {};
  return Job.create({
    queueId,
    name: 'task',
    payload: {},
    status,
    priority: 0,
    attemptsMade: 0,
    maxAttempts: 3,
    ...leaseDefaults,
    ...scheduleDefaults,
    ...overrides,
  });
};

describe('GET /api/v1/dashboard/summary', () => {
  test('returns zeros and empty lists for an empty account', async () => {
    const res = await request(app).get('/api/v1/dashboard/summary').set('Authorization', owner.auth);
    assert.equal(res.status, 200);
    assert.match(res.headers['cache-control'], /no-store/);

    const { jobs, queues, workers, recentFailures, generatedAt } = res.body.data;
    assert.equal(jobs.total, 0);
    for (const s of JOB_STATUSES) assert.equal(jobs.byStatus[s], 0);
    assert.equal(queues.total, 0);
    for (const s of QUEUE_STATUSES) assert.equal(queues.byStatus[s], 0);
    assert.deepEqual(queues.busiest, []);
    assert.equal(workers.total, 0);
    for (const s of WORKER_STATUSES) assert.equal(workers.byStatus[s], 0);
    assert.equal(workers.activeJobs, 0);
    assert.equal(workers.concurrency, 0);
    assert.deepEqual(recentFailures, []);
    assert.ok(!Number.isNaN(Date.parse(generatedAt)));
  });

  test('scopes jobs, queues, and recent failures to the caller while reporting shared worker capacity', async () => {
    const qActive = await createQueue(owner.auth, { name: 'alpha', concurrency: 4 });
    const qPaused = await createQueue(owner.auth, { name: 'beta', concurrency: 2 });
    await request(app)
      .patch(`/api/v1/queues/${qPaused.id}`)
      .set('Authorization', owner.auth)
      .send({ status: 'PAUSED' });
    const qArchived = await createQueue(owner.auth, { name: 'gamma' });
    await request(app)
      .patch(`/api/v1/queues/${qArchived.id}`)
      .set('Authorization', owner.auth)
      .send({ status: 'ARCHIVED' });

    const otherQueue = await createQueue(other.auth, { name: 'foreign' });

    await createJobRow(qActive.id, { name: 'w1', status: 'WAITING' });
    await createJobRow(qActive.id, { name: 'a1', status: 'ACTIVE' });
    await createJobRow(qActive.id, { name: 's1', status: 'SCHEDULED', scheduledAt: new Date() });
    await createJobRow(qActive.id, { name: 'c1', status: 'COMPLETED', completedAt: new Date() });
    const failedJob = await createJobRow(qPaused.id, {
      name: 'f1',
      status: 'FAILED',
      attemptsMade: 1,
      lastError: { code: 'BOOM', message: 'bad' },
      completedAt: new Date(),
    });
    const retryingJob = await createJobRow(qPaused.id, {
      name: 'r1',
      status: 'RETRYING',
      attemptsMade: 1,
    });
    // Foreign jobs & failures must not leak into owner's summary.
    await createJobRow(otherQueue.id, { name: 'foreign-w', status: 'WAITING' });
    await createJobRow(otherQueue.id, { name: 'foreign-dead', status: 'DEAD', completedAt: new Date() });

    await Worker.create({
      name: 'w-live',
      hostname: 'h1',
      processId: 1,
      status: 'RUNNING',
      concurrency: 5,
      activeJobs: 2,
      queues: ['*'],
      lastHeartbeatAt: new Date(),
    });
    await Worker.create({
      name: 'w-stopped',
      hostname: 'h2',
      processId: 2,
      status: 'STOPPED',
      concurrency: 10,
      activeJobs: 3,
      queues: ['*'],
      lastHeartbeatAt: new Date(),
      stoppedAt: new Date(),
    });

    const res = await request(app).get('/api/v1/dashboard/summary').set('Authorization', owner.auth);
    assert.equal(res.status, 200);
    const data = res.body.data;

    assert.equal(data.jobs.total, 6);
    assert.equal(data.jobs.byStatus.WAITING, 1);
    assert.equal(data.jobs.byStatus.ACTIVE, 1);
    assert.equal(data.jobs.byStatus.SCHEDULED, 1);
    assert.equal(data.jobs.byStatus.COMPLETED, 1);
    assert.equal(data.jobs.byStatus.FAILED, 1);
    assert.equal(data.jobs.byStatus.RETRYING, 1);
    assert.equal(data.jobs.byStatus.DEAD, 0);

    assert.equal(data.queues.total, 3);
    assert.deepEqual(data.queues.byStatus, { ACTIVE: 1, PAUSED: 1, ARCHIVED: 1 });
    // Archived queues are omitted from busiest; alpha has 3 unfinished vs beta's 1.
    assert.deepEqual(
      data.queues.busiest.map((q) => q.id),
      [qActive.id, qPaused.id]
    );
    assert.deepEqual(data.queues.busiest[0].counts, {
      waiting: 1,
      active: 1,
      delayed: 1,
      completed: 1,
      failed: 0,
    });

    // Workers are shared, and capacity excludes STOPPED workers.
    assert.equal(data.workers.total, 2);
    assert.equal(data.workers.byStatus.RUNNING, 1);
    assert.equal(data.workers.byStatus.STOPPED, 1);
    assert.equal(data.workers.activeJobs, 2);
    assert.equal(data.workers.concurrency, 5);

    const failureIds = data.recentFailures.map((f) => f.id);
    assert.ok(failureIds.includes(failedJob.id));
    assert.ok(failureIds.includes(retryingJob.id));
    assert.equal(failureIds.length, 2);
  });
});

describe('GET /api/v1/dashboard/queue-stats', () => {
  test('validates queueIds query parameter', async () => {
    const cases = [
      '/api/v1/dashboard/queue-stats',
      '/api/v1/dashboard/queue-stats?queueIds=',
      '/api/v1/dashboard/queue-stats?queueIds=not-a-uuid',
    ];
    for (const url of cases) {
      const res = await request(app).get(url).set('Authorization', owner.auth);
      assert.equal(res.status, 400, url);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });

  test('returns counts for owned queues and omits foreign or unknown queue IDs', async () => {
    const q1 = await createQueue(owner.auth, { name: 'owned-1' });
    const q2 = await createQueue(owner.auth, { name: 'owned-2' });
    const foreign = await createQueue(other.auth, { name: 'foreign' });
    const missingId = '00000000-0000-4000-8000-000000000001';

    await createJobRow(q1.id, { status: 'WAITING' });
    await createJobRow(q1.id, { status: 'RETRYING' });
    await createJobRow(q1.id, { status: 'DEAD', completedAt: new Date() });
    await createJobRow(foreign.id, { status: 'WAITING' });

    const res = await request(app)
      .get(`/api/v1/dashboard/queue-stats?queueIds=${q1.id},${q2.id},${foreign.id},${missingId},${q1.id}`)
      .set('Authorization', owner.auth);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, {
      [q1.id]: { waiting: 1, active: 0, delayed: 1, completed: 0, failed: 1 },
      [q2.id]: { waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0 },
    });
  });
});

describe('GET /api/v1/dashboard/throughput', () => {
  test('validates window parameter and returns zeroed buckets for empty accounts', async () => {
    const invalid = await request(app)
      .get('/api/v1/dashboard/throughput?window=7d')
      .set('Authorization', owner.auth);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');

    const empty = await request(app)
      .get('/api/v1/dashboard/throughput?window=15m')
      .set('Authorization', owner.auth);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.data.window, '15m');
    assert.equal(empty.body.data.bucketSeconds, 60);
    assert.equal(empty.body.data.points.length, 15);
    assert.deepEqual(empty.body.data.totals, { completed: 0, failed: 0, submitted: 0 });
  });

  test('aligns bucket boundaries to date_bin, scopes to caller, and excludes out-of-window jobs', async () => {
    const ownerQueue = await createQueue(owner.auth, { name: 'throughput-q' });
    const otherQueue = await createQueue(other.auth, { name: 'other-throughput-q' });

    const completedJob = await createJobRow(ownerQueue.id, { name: 'done', status: 'COMPLETED' });
    const deadJob = await createJobRow(ownerQueue.id, { name: 'dead', status: 'DEAD' });
    const retryingJob = await createJobRow(ownerQueue.id, { name: 'retry', status: 'RETRYING' });
    const oldJob = await createJobRow(ownerQueue.id, { name: 'old', status: 'COMPLETED' });
    const foreignJob = await createJobRow(otherQueue.id, { name: 'foreign', status: 'COMPLETED' });

    // Place jobs at explicit PostgreSQL-clock times so bucket membership is deterministic.
    // completedJob: created 3m10s ago, completed in the current minute bucket.
    // deadJob: created and completed 2m10s ago.
    // retryingJob: created 2m10s ago, not finished (must not count as failed).
    // oldJob: created and completed 2 hours ago (outside 15m window).
    // foreignJob: in the current bucket, but owned by another user.
    const db = getDatabase();
    const originMs = Date.UTC(2000, 0, 1, 0, 0, 0);
    await db.query(
      `UPDATE jobs
       SET created_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') - INTERVAL '3 minutes' + INTERVAL '10 seconds',
           completed_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') + INTERVAL '5 seconds'
       WHERE id = $1`,
      { bind: [completedJob.id], type: QueryTypes.UPDATE }
    );
    await db.query(
      `UPDATE jobs
       SET created_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') - INTERVAL '2 minutes' + INTERVAL '10 seconds',
           completed_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') - INTERVAL '2 minutes' + INTERVAL '30 seconds'
       WHERE id = $1`,
      { bind: [deadJob.id], type: QueryTypes.UPDATE }
    );
    await db.query(
      `UPDATE jobs
       SET created_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') - INTERVAL '2 minutes' + INTERVAL '20 seconds'
       WHERE id = $1`,
      { bind: [retryingJob.id], type: QueryTypes.UPDATE }
    );
    await db.query(
      `UPDATE jobs
       SET created_at = NOW() - INTERVAL '2 hours',
           completed_at = NOW() - INTERVAL '2 hours'
       WHERE id = $1`,
      { bind: [oldJob.id], type: QueryTypes.UPDATE }
    );
    await db.query(
      `UPDATE jobs
       SET created_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') + INTERVAL '1 second',
           completed_at = date_bin(INTERVAL '1 minute', NOW(), TIMESTAMPTZ '2000-01-01') + INTERVAL '2 seconds'
       WHERE id = $1`,
      { bind: [foreignJob.id], type: QueryTypes.UPDATE }
    );

    const res = await request(app)
      .get('/api/v1/dashboard/throughput?window=15m')
      .set('Authorization', owner.auth);
    assert.equal(res.status, 200);

    const { points, totals, bucketSeconds } = res.body.data;
    assert.equal(bucketSeconds, 60);
    assert.equal(points.length, 15);

    // Every bucket aligns to 60s from 2000-01-01T00:00:00Z and steps by exactly 60s.
    for (let i = 0; i < points.length; i += 1) {
      const ts = Date.parse(points[i].at);
      assert.equal((ts - originMs) % (bucketSeconds * 1000), 0);
      if (i > 0) {
        assert.equal(ts - Date.parse(points[i - 1].at), bucketSeconds * 1000);
      }
    }

    // Last point is the current bucket (index 14); -2m is index 12; -3m is index 11.
    assert.deepEqual(
      { submitted: points[11].submitted, completed: points[11].completed, failed: points[11].failed },
      { submitted: 1, completed: 0, failed: 0 }
    );
    assert.deepEqual(
      { submitted: points[12].submitted, completed: points[12].completed, failed: points[12].failed },
      { submitted: 2, completed: 0, failed: 1 }
    );
    assert.deepEqual(
      { submitted: points[14].submitted, completed: points[14].completed, failed: points[14].failed },
      { submitted: 0, completed: 1, failed: 0 }
    );
    assert.deepEqual(totals, { completed: 1, failed: 1, submitted: 3 });

    // Check 24h window bucket alignment as well (30-minute buckets, 48 points).
    const dayRes = await request(app)
      .get('/api/v1/dashboard/throughput?window=24h')
      .set('Authorization', owner.auth);
    assert.equal(dayRes.status, 200);
    assert.equal(dayRes.body.data.bucketSeconds, 1800);
    assert.equal(dayRes.body.data.points.length, 48);
    assert.equal((Date.parse(dayRes.body.data.points[0].at) - originMs) % (1800 * 1000), 0);
  });
});

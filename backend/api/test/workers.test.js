import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryTypes } from 'sequelize';
import { getDatabase } from '../src/config/database.js';
import { Worker } from '../src/models/index.js';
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

const createWorker = (overrides = {}) =>
  Worker.create({
    name: `worker-${Math.random().toString(36).slice(2, 8)}`,
    hostname: 'host-1',
    processId: 1234,
    status: 'RUNNING',
    concurrency: 4,
    activeJobs: 0,
    queues: ['*'],
    lastHeartbeatAt: new Date(),
    ...overrides,
  });

describe('GET /api/v1/workers', () => {
  test('requires authentication', async () => {
    const res = await request(app).get('/api/v1/workers');
    assert.equal(res.status, 401);
  });

  test('lists live workers first ordered by most recent heartbeat, with pagination and status filter', async () => {
    const now = Date.now();
    const stoppedRecent = await createWorker({
      name: 'stopped-recent',
      status: 'STOPPED',
      lastHeartbeatAt: new Date(now - 1_000),
      stoppedAt: new Date(now - 500),
    });
    const runningOld = await createWorker({
      name: 'running-old',
      status: 'RUNNING',
      lastHeartbeatAt: new Date(now - 30_000),
    });
    const unhealthy = await createWorker({
      name: 'unhealthy-mid',
      status: 'UNHEALTHY',
      lastHeartbeatAt: new Date(now - 15_000),
    });
    const drainingNew = await createWorker({
      name: 'draining-new',
      status: 'DRAINING',
      lastHeartbeatAt: new Date(now - 2_000),
    });

    const page1 = await request(app)
      .get('/api/v1/workers?page=1&limit=2')
      .set('Authorization', owner.auth);
    assert.equal(page1.status, 200);
    assert.deepEqual(page1.body.meta, {
      page: 1,
      limit: 2,
      total: 4,
      totalPages: 2,
      statusCounts: { RUNNING: 1, DRAINING: 1, UNHEALTHY: 1, STOPPED: 1 },
    });
    assert.deepEqual(
      page1.body.data.map((w) => w.id),
      [drainingNew.id, unhealthy.id]
    );

    const page2 = await request(app)
      .get('/api/v1/workers?page=2&limit=2')
      .set('Authorization', owner.auth);
    assert.equal(page2.status, 200);
    assert.deepEqual(
      page2.body.data.map((w) => w.id),
      [runningOld.id, stoppedRecent.id]
    );

    // Status filter narrows data and pagination total, while meta.statusCounts still reflects all workers.
    const filtered = await request(app)
      .get('/api/v1/workers?status=RUNNING,UNHEALTHY')
      .set('Authorization', owner.auth);
    assert.equal(filtered.status, 200);
    assert.deepEqual(
      filtered.body.data.map((w) => w.id),
      [unhealthy.id, runningOld.id]
    );
    assert.equal(filtered.body.meta.total, 2);
    assert.deepEqual(filtered.body.meta.statusCounts, {
      RUNNING: 1,
      DRAINING: 1,
      UNHEALTHY: 1,
      STOPPED: 1,
    });
  });

  test('computes heartbeatAgeMs using the PostgreSQL clock', async () => {
    const aged = await createWorker({ name: 'aged-worker' });
    const noHeartbeat = await createWorker({
      name: 'starting-worker',
      status: 'STARTING',
      lastHeartbeatAt: null,
    });

    await getDatabase().query(
      `UPDATE workers SET last_heartbeat_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
      { bind: [aged.id], type: QueryTypes.UPDATE }
    );

    const res = await request(app).get('/api/v1/workers').set('Authorization', owner.auth);
    assert.equal(res.status, 200);

    const agedRow = res.body.data.find((w) => w.id === aged.id);
    const startingRow = res.body.data.find((w) => w.id === noHeartbeat.id);

    assert.equal(typeof agedRow.heartbeatAgeMs, 'number');
    assert.ok(
      agedRow.heartbeatAgeMs >= 4500 && agedRow.heartbeatAgeMs < 15000,
      `expected ~5000ms, got ${agedRow.heartbeatAgeMs}`
    );
    assert.equal(startingRow.heartbeatAgeMs, null);
  });

  test('filters consumed queueIds to the caller’s queues and sets consumesAllQueues for "*"', async () => {
    const ownerQueue1 = await createQueue(owner.auth, { name: 'owner-q1' });
    const ownerQueue2 = await createQueue(owner.auth, { name: 'owner-q2' });
    const otherQueue = await createQueue(other.auth, { name: 'other-q' });

    const wildcardWorker = await createWorker({
      name: 'wildcard',
      queues: ['*'],
    });
    const scopedWorker = await createWorker({
      name: 'scoped',
      queues: [ownerQueue1.id, otherQueue.id, ownerQueue2.id],
    });
    const otherOnlyWorker = await createWorker({
      name: 'other-only',
      queues: [otherQueue.id],
    });

    const ownerRes = await request(app).get('/api/v1/workers').set('Authorization', owner.auth);
    assert.equal(ownerRes.status, 200);
    const byName = Object.fromEntries(ownerRes.body.data.map((w) => [w.name, w]));

    assert.equal(byName.wildcard.consumesAllQueues, true);
    assert.deepEqual(byName.wildcard.queueIds, []);

    assert.equal(byName.scoped.consumesAllQueues, false);
    assert.deepEqual(byName.scoped.queueIds, [ownerQueue1.id, ownerQueue2.id]);
    assert.ok(!byName.scoped.queueIds.includes(otherQueue.id));

    assert.equal(byName['other-only'].consumesAllQueues, false);
    assert.deepEqual(byName['other-only'].queueIds, []);

    // From the other user's perspective, only otherQueue is visible.
    const otherRes = await request(app).get('/api/v1/workers').set('Authorization', other.auth);
    const otherByName = Object.fromEntries(otherRes.body.data.map((w) => [w.name, w]));
    assert.deepEqual(otherByName.scoped.queueIds, [otherQueue.id]);
    assert.deepEqual(otherByName['other-only'].queueIds, [otherQueue.id]);
    assert.equal(wildcardWorker.id, byName.wildcard.id);
    assert.equal(scopedWorker.id, byName.scoped.id);
    assert.equal(otherOnlyWorker.id, byName['other-only'].id);
  });

  test('rejects invalid status filters', async () => {
    const res = await request(app)
      .get('/api/v1/workers?status=BOGUS')
      .set('Authorization', owner.auth);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  });
});

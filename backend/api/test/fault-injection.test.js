import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';
import { QueryTypes } from 'sequelize';
import { getDatabase } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { closeRedis } from '../src/config/redis.js';
import { Job, JobAttempt, OutboxEvent } from '../src/models/index.js';
import { OutboxPublisher } from '../src/outbox/outboxPublisher.js';
import { RecoveryService } from '../src/recovery/recoveryService.js';
import { jobExecutionRepository } from '../src/repositories/jobExecution.repository.js';
import { jobStreamKey, toStreamFields } from '../src/streams/jobStream.js';
import { HandlerRegistry } from '../src/worker/handlerRegistry.js';
import { Worker } from '../src/worker/worker.js';
import { assertInvariants, startConcurrencySampler } from '../scripts/check-invariants.js';
import {
  app,
  clearTestStreams,
  connectTestRedis,
  createQueue,
  createUser,
  request,
  resetDatabase,
  setupDatabase,
  teardownDatabase,
} from './helpers.js';

const GROUP = env.CONSUMER_GROUP;
const WORKER_CONFIG = {
  group: GROUP,
  queueIds: null,
  queueRefreshMs: 40,
  concurrency: 4,
  blockMs: 50,
  leaseMs: 30_000,
  heartbeatMs: 5000,
  pendingIdleMs: 60_000,
  pendingCheckMs: 60_000,
  cancelCheckMs: 5000,
  capacityRetryBaseMs: 20,
  capacityRetryMaxMs: 100,
  shutdownGraceMs: 5000,
  retryBaseMs: 1000,
  retryMaxMs: 60_000,
};

let redis;
let owner;
let queue;
let calls;
let workers;
let publishers;
let recoveryServices;
let extraRedisClients;

const sql = async (query, bind = []) => (await getDatabase().query(query, { bind }))[0];

const waitUntil = async (fn, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
};

const makeRegistry = () =>
  new HandlerRegistry()
    .register('test.ok', async ({ job }) => {
      calls.push(job.id);
      return { ok: true, attempt: job.attempt };
    })
    .register('test.slow', async ({ job, signal }) => {
      calls.push(job.id);
      await delay(job.payload.ms ?? 30, undefined, { signal });
      return { ok: true };
    });

const makeWorker = async ({ config = {}, repository, commands = redis, reader } = {}) => {
  const r = reader ?? (await connectTestRedis());
  if (!reader) extraRedisClients.push(r);
  const worker = new Worker({
    reader: r,
    commands,
    registry: makeRegistry(),
    logger,
    config: { ...WORKER_CONFIG, ...config },
    repository,
  });
  await worker.register();
  workers.push(worker);
  return worker;
};

const makePublisher = ({ client = redis, config = {} } = {}) => {
  const pub = new OutboxPublisher({
    redis: client,
    logger,
    config: {
      pollIntervalMs: 10,
      batchSize: 50,
      claimTimeoutMs: 30_000,
      baseMs: 20,
      maxMs: 100,
      ...config,
    },
  });
  publishers.push(pub);
  return pub;
};

/** Local TCP proxy to Redis so tests can cut and restore Redis mid-run. */
const createRedisProxy = async () => {
  const target = new URL(env.REDIS_URL);
  const targetPort = Number(target.port || 6379);
  const targetHost = target.hostname || '127.0.0.1';
  const activeSockets = new Set();
  let server = null;

  const startServer = (port = 0) =>
    new Promise((resolve, reject) => {
      server = net.createServer((clientSocket) => {
        const upstream = net.connect(targetPort, targetHost);
        activeSockets.add(clientSocket);
        activeSockets.add(upstream);
        const drop = () => {
          activeSockets.delete(clientSocket);
          activeSockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        clientSocket.on('error', drop);
        upstream.on('error', drop);
        clientSocket.on('close', drop);
        upstream.on('close', drop);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    });

  const port = await startServer(0);

  return {
    port,
    async cut() {
      const s = server;
      server = null;
      for (const sock of activeSockets) sock.destroy();
      activeSockets.clear();
      if (s) await new Promise((resolve) => s.close(resolve));
    },
    async restore() {
      if (!server) await startServer(port);
    },
  };
};

const connectProxyRedis = async (port, name) => {
  const client = new Redis({
    host: '127.0.0.1',
    port,
    connectionName: `queueforge:${name}`,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
    retryStrategy: () => 50,
  });
  client.on('error', () => {});
  if (client.status !== 'ready') {
    await new Promise((resolve, reject) => {
      client.once('ready', resolve);
      client.once('error', reject);
    });
  }
  extraRedisClients.push(client);
  return client;
};

before(async () => {
  await setupDatabase();
  redis = await connectTestRedis();
});

after(async () => {
  await closeRedis(redis);
  await teardownDatabase();
});

beforeEach(async () => {
  await resetDatabase();
  await clearTestStreams(redis);
  owner = await createUser();
  queue = await createQueue(owner.auth, { name: 'fault-queue', concurrency: 3 });
  calls = [];
  workers = [];
  publishers = [];
  recoveryServices = [];
  extraRedisClients = [];
});

afterEach(async () => {
  for (const w of workers) await w.stop().catch(() => {});
  for (const p of publishers) await p.stop().catch(() => {});
  for (const r of recoveryServices) await r.stop().catch(() => {});
  for (const c of extraRedisClients) await closeRedis(c);
});

describe('7B-2 race and fault-injection scenarios', () => {
  test('duplicate entries at volume: XADD every event 3x, handler runs once per claim', async () => {
    const COUNT = 50;
    const jobIds = [];
    for (let i = 0; i < COUNT; i += 1) {
      const res = await request(app)
        .post(`/api/v1/queues/${queue.id}/jobs`)
        .set('Authorization', owner.auth)
        .send({ name: 'test.ok', payload: { i } });
      assert.equal(res.status, 201);
      jobIds.push(res.body.data.id);
    }

    const pub = makePublisher({ config: { batchSize: 100 } });
    const pubResult = await pub.runOnce();
    assert.equal(pubResult.published, COUNT);

    // XADD every event 2 additional times (3x total per event).
    const streamKey = jobStreamKey(queue.id);
    const events = await OutboxEvent.findAll({ order: [['createdAt', 'ASC']] });
    for (const ev of events) {
      const fields = toStreamFields(ev);
      await redis.xadd(streamKey, '*', ...fields);
      await redis.xadd(streamKey, '*', ...fields);
    }
    assert.equal(await redis.xlen(streamKey), COUNT * 3);

    const sampler = startConcurrencySampler(getDatabase(), { intervalMs: 10 });
    const w1 = await makeWorker({ config: { queueIds: [queue.id], concurrency: 4 } });
    const w2 = await makeWorker({ config: { queueIds: [queue.id], concurrency: 4 } });
    await w1.start();
    await w2.start();

    await waitUntil(
      async () => (await Job.count({ where: { queueId: queue.id, status: 'COMPLETED' } })) === COUNT,
      { label: 'all 50 duplicated jobs to complete' }
    );
    await waitUntil(
      async () => {
        const [pending] = await redis.xpending(streamKey, GROUP);
        return Number(pending) === 0;
      },
      { label: 'all duplicate entries acknowledged' }
    );

    await w1.stop();
    await w2.stop();
    await sampler.stop();

    assert.equal(calls.length, COUNT);
    assert.equal(new Set(calls).size, COUNT);
    assert.equal(await JobAttempt.count(), COUNT);
    for (const id of jobIds) {
      const row = await Job.findByPk(id);
      assert.equal(row.status, 'COMPLETED');
      assert.equal(row.attemptsMade, 1);
    }
    await assertInvariants(getDatabase());
  });

  test('concurrent publishers: 3 publishers process 1,000 events with no stuck PROCESSING rows', async () => {
    const TOTAL = 1000;
    const db = getDatabase();
    await db.transaction(async (transaction) => {
      const insertedJobs = await db.query(
        `INSERT INTO jobs (queue_id, name, payload, status)
         SELECT $1, 'test.ok', '{}'::jsonb, 'WAITING'
         FROM generate_series(1, $2)
         RETURNING id, queue_id`,
        { bind: [queue.id, TOTAL], type: QueryTypes.SELECT, transaction }
      );
      await db.query(
        `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
         SELECT 'job', r.id, 'job.ready', jsonb_build_object('jobId', r.id, 'queueId', r.queue_id)
         FROM jsonb_to_recordset($1::jsonb) AS r(id uuid, queue_id uuid)`,
        { bind: [JSON.stringify(insertedJobs)], type: QueryTypes.INSERT, transaction }
      );
    });

    const p1 = makePublisher({ config: { batchSize: 40, pollIntervalMs: 10 } });
    const p2 = makePublisher({ config: { batchSize: 40, pollIntervalMs: 10 } });
    const p3 = makePublisher({ config: { batchSize: 40, pollIntervalMs: 10 } });
    p1.start();
    p2.start();
    p3.start();

    await waitUntil(
      async () => (await OutboxEvent.count({ where: { status: 'PUBLISHED' } })) === TOTAL,
      { timeoutMs: 20_000, label: '1,000 outbox events published' }
    );

    await Promise.all([p1.stop(), p2.stop(), p3.stop()]);

    assert.equal(await OutboxEvent.count({ where: { status: 'PENDING' } }), 0);
    assert.equal(await OutboxEvent.count({ where: { status: 'PROCESSING' } }), 0);

    const streamEntries = await redis.xrange(jobStreamKey(queue.id), '-', '+');
    const publishedEventIds = new Set(
      streamEntries.map(([, fields]) => fields[fields.indexOf('eventId') + 1])
    );
    assert.equal(publishedEventIds.size, TOTAL);
    await assertInvariants(db);
  });

  test('Redis outage mid-run: nothing is lost and outbox attempts do not climb while Redis is down', async () => {
    const proxy = await createRedisProxy();
    try {
      const pubClient = await connectProxyRedis(proxy.port, 'proxy-pub');
      const cmdClient = await connectProxyRedis(proxy.port, 'proxy-worker-cmd');
      const readerClient = await connectProxyRedis(proxy.port, 'proxy-worker-reader');

      const pub = makePublisher({ client: pubClient, config: { pollIntervalMs: 15, batchSize: 20 } });
      const worker = await makeWorker({
        commands: cmdClient,
        reader: readerClient,
        config: { queueIds: [queue.id], concurrency: 2, blockMs: 40 },
      });

      const firstBatch = [];
      for (let i = 0; i < 10; i += 1) {
        const res = await request(app)
          .post(`/api/v1/queues/${queue.id}/jobs`)
          .set('Authorization', owner.auth)
          .send({ name: 'test.slow', payload: { ms: 40, i } });
        assert.equal(res.status, 201);
        firstBatch.push(res.body.data.id);
      }

      pub.start();
      await worker.start();

      await waitUntil(
        async () => (await Job.count({ where: { queueId: queue.id, status: 'COMPLETED' } })) >= 2,
        { label: 'initial jobs to complete before Redis outage' }
      );

      // Cut Redis mid-run.
      await proxy.cut();
      await waitUntil(() => pubClient.status !== 'ready', { label: 'publisher client disconnect' });

      // Submit a second batch while Redis is unreachable.
      const outageBatch = [];
      for (let i = 0; i < 10; i += 1) {
        const res = await request(app)
          .post(`/api/v1/queues/${queue.id}/jobs`)
          .set('Authorization', owner.auth)
          .send({ name: 'test.ok', payload: { outage: true, i } });
        assert.equal(res.status, 201);
        outageBatch.push(res.body.data.id);
      }

      // Let several publisher cycles run during the outage.
      await delay(300);

      const outageEvents = await OutboxEvent.findAll({ where: { aggregateId: outageBatch } });
      assert.equal(outageEvents.length, 10);
      for (const ev of outageEvents) {
        assert.equal(ev.status, 'PENDING');
        assert.equal(ev.attempts, 0);
      }

      // Restore Redis and verify all 20 jobs drain to COMPLETED.
      await proxy.restore();

      await waitUntil(
        async () => (await Job.count({ where: { queueId: queue.id, status: 'COMPLETED' } })) === 20,
        { timeoutMs: 20_000, label: 'all 20 jobs completed after Redis recovery' }
      );

      await worker.stop();
      await pub.stop();
      await assertInvariants(getDatabase());
    } finally {
      await proxy.cut();
    }
  });

  test('PostgreSQL error on outcome write: entry stays unacknowledged and XAUTOCLAIM later completes it', async () => {
    const res = await request(app)
      .post(`/api/v1/queues/${queue.id}/jobs`)
      .set('Authorization', owner.auth)
      .send({ name: 'test.ok', payload: { x: 1 } });
    assert.equal(res.status, 201);
    const jobId = res.body.data.id;

    const pub = makePublisher();
    assert.equal((await pub.runOnce()).published, 1);

    let failOnce = true;
    const flakyRepo = {
      ...jobExecutionRepository,
      complete: async (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('simulated PostgreSQL outcome write failure');
        }
        return jobExecutionRepository.complete(...args);
      },
    };

    const w1 = await makeWorker({ repository: flakyRepo, config: { queueIds: [queue.id] } });
    await w1.refreshQueues();
    const streamKey = jobStreamKey(queue.id);
    const delivery = await redis.xreadgroup(
      'GROUP',
      GROUP,
      w1.consumerName,
      'COUNT',
      1,
      'STREAMS',
      streamKey,
      '>'
    );
    const [[, [[entryId, fields]]]] = delivery;

    const outcomeResult = await w1.processEntry(streamKey, entryId, fields);
    assert.deepEqual(outcomeResult, { outcome: 'pending:persist-error', acked: false });

    const [pendingBefore] = await redis.xpending(streamKey, GROUP);
    assert.equal(Number(pendingBefore), 1);
    assert.equal((await Job.findByPk(jobId)).status, 'ACTIVE');

    // Expire the lease and recover the job back to WAITING without publishing a new entry,
    // leaving only the original unacknowledged stream entry for XAUTOCLAIM to take over.
    await sql(`UPDATE jobs SET lock_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [jobId]);
    const recovery = new RecoveryService({
      logger,
      config: { intervalMs: 50, batchSize: 100, heartbeatTimeoutMs: 30_000, retryBaseMs: 1, retryMaxMs: 5 },
    });
    recoveryServices.push(recovery);
    await recovery.runOnce(); // ACTIVE -> RETRYING
    await delay(20);
    await recovery.runOnce(); // RETRYING -> WAITING
    assert.equal((await Job.findByPk(jobId)).status, 'WAITING');

    // Wait past pendingIdleMs so worker 2 reclaims the stale pending entry via XAUTOCLAIM.
    await delay(60);
    const w2 = await makeWorker({
      config: {
        queueIds: [queue.id],
        pendingIdleMs: 30,
        pendingCheckMs: 15,
        blockMs: 40,
      },
    });
    await w2.start();

    await waitUntil(
      async () => (await Job.findByPk(jobId)).status === 'COMPLETED',
      { label: 'XAUTOCLAIM to complete the job' }
    );
    await waitUntil(
      async () => Number((await redis.xpending(streamKey, GROUP))[0]) === 0,
      { label: 'entry acknowledged after XAUTOCLAIM completion' }
    );
    await w2.stop();

    const finalJob = await Job.findByPk(jobId);
    assert.equal(finalJob.status, 'COMPLETED');
    assert.equal(finalJob.attemptsMade, 2);
    const attempts = await JobAttempt.findAll({ where: { jobId }, order: [['attemptNumber', 'ASC']] });
    assert.deepEqual(
      attempts.map((a) => a.status),
      ['INTERRUPTED', 'SUCCEEDED']
    );
    await assertInvariants(getDatabase());
  });

  test('cancel racing a claim: both forced orders and concurrent races yield CANCELLED (0 attempts) or ACTIVE (cancel_requested_at set)', async () => {
    const worker = await makeWorker();

    // Order 1: Claim waits on the queue row lock while cancel commits first.
    const job1Res = await request(app)
      .post(`/api/v1/queues/${queue.id}/jobs`)
      .set('Authorization', owner.auth)
      .send({ name: 'test.ok' });
    const job1Id = job1Res.body.data.id;

    let releaseLock;
    const lockHeld = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let markLockAcquired;
    const lockAcquired = new Promise((resolve) => {
      markLockAcquired = resolve;
    });

    const blockerTx = getDatabase().transaction(async (transaction) => {
      await getDatabase().query(`SELECT id FROM queues WHERE id = $1 FOR NO KEY UPDATE`, {
        bind: [queue.id],
        type: QueryTypes.SELECT,
        transaction,
      });
      markLockAcquired();
      await lockHeld;
    });

    await lockAcquired;
    const claimPromise = jobExecutionRepository.claim({
      jobId: job1Id,
      queueId: queue.id,
      workerId: worker.workerId,
      leaseMs: 30_000,
    });
    const cancel1 = await request(app)
      .post(`/api/v1/jobs/${job1Id}/cancel`)
      .set('Authorization', owner.auth);
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.body.data.status, 'CANCELLED');

    releaseLock();
    await blockerTx;
    assert.equal(await claimPromise, null);
    const job1After = await Job.findByPk(job1Id);
    assert.equal(job1After.status, 'CANCELLED');
    assert.equal(job1After.attemptsMade, 0);
    assert.equal(await JobAttempt.count({ where: { jobId: job1Id } }), 0);

    // Order 2: Claim commits before cancel runs.
    const job2Res = await request(app)
      .post(`/api/v1/queues/${queue.id}/jobs`)
      .set('Authorization', owner.auth)
      .send({ name: 'test.ok' });
    const job2Id = job2Res.body.data.id;

    const claim2 = await jobExecutionRepository.claim({
      jobId: job2Id,
      queueId: queue.id,
      workerId: worker.workerId,
      leaseMs: 30_000,
    });
    assert.ok(claim2?.jobId);

    const cancel2 = await request(app)
      .post(`/api/v1/jobs/${job2Id}/cancel`)
      .set('Authorization', owner.auth);
    assert.equal(cancel2.status, 202);
    assert.equal(cancel2.body.data.status, 'ACTIVE');
    assert.ok(cancel2.body.data.cancelRequestedAt);

    const job2After = await Job.findByPk(job2Id);
    assert.equal(job2After.status, 'ACTIVE');
    assert.ok(job2After.cancelRequestedAt);
    assert.equal(job2After.attemptsMade, 1);

    // Unforced concurrent races across 20 jobs (high queue concurrency so capacity isn't the bottleneck).
    const raceQueue = await createQueue(owner.auth, { name: 'cancel-race-q', concurrency: 50 });
    for (let i = 0; i < 20; i += 1) {
      const r = await request(app)
        .post(`/api/v1/queues/${raceQueue.id}/jobs`)
        .set('Authorization', owner.auth)
        .send({ name: 'test.ok', payload: { i } });
      const id = r.body.data.id;

      const [claimed, cancelRes] = await Promise.all([
        jobExecutionRepository.claim({
          jobId: id,
          queueId: raceQueue.id,
          workerId: worker.workerId,
          leaseMs: 30_000,
        }),
        request(app).post(`/api/v1/jobs/${id}/cancel`).set('Authorization', owner.auth),
      ]);

      assert.ok(cancelRes.status === 200 || cancelRes.status === 202);
      const jobRow = await Job.findByPk(id);
      const attempts = await JobAttempt.findAll({ where: { jobId: id } });

      if (jobRow.status === 'CANCELLED') {
        assert.equal(claimed, null);
        assert.equal(jobRow.attemptsMade, 0);
        assert.equal(attempts.length, 0);
        assert.equal(jobRow.lockedBy, null);
        assert.ok(jobRow.cancelRequestedAt);
      } else {
        assert.equal(jobRow.status, 'ACTIVE');
        assert.ok(claimed?.jobId);
        assert.equal(jobRow.attemptsMade, 1);
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].status, 'RUNNING');
        assert.ok(jobRow.cancelRequestedAt);
      }
    }

    await assertInvariants(getDatabase());
  });
});

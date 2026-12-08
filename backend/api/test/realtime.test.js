import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import { QueryTypes } from 'sequelize';
import { io as ioClient } from 'socket.io-client';
import { getDatabase } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { Job, Worker } from '../src/models/index.js';
import { PgEventListener } from '../src/realtime/pgEventListener.js';
import { createSocketServer } from '../src/realtime/socketServer.js';
import {
  createQueue,
  createUser,
  resetDatabase,
  setupDatabase,
  teardownDatabase,
} from './helpers.js';

before(setupDatabase);
after(teardownDatabase);

let owner;
let other;
let listener;
let realtime;
let baseUrl;
let sockets = [];

const waitForEvent = (emitter, event, predicate = () => true, timeoutMs = 4000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`Timed out waiting for "${event}"`));
    }, timeoutMs);
    const onEvent = (arg) => {
      if (!predicate(arg)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(arg);
    };
    emitter.on(event, onEvent);
  });

const connectSocket = (token) =>
  new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      path: '/socket.io',
      auth: token === undefined ? {} : { token },
      reconnection: false,
      transports: ['websocket'],
    });
    sockets.push(socket);
    const cleanup = () => {
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    };
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    socket.on('connect', onConnect);
    socket.on('connect_error', onError);
  });

beforeEach(async () => {
  await resetDatabase();
  owner = await createUser();
  other = await createUser();

  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  listener = new PgEventListener({ connectionString: process.env.DATABASE_URL, logger });
  realtime = createSocketServer(server, { listener, corsOrigin: '*', logger });
  await listener.start();
});

afterEach(async () => {
  for (const s of sockets) s.disconnect();
  sockets = [];
  await realtime.close();
  await listener.stop();
});

describe('PostgreSQL NOTIFY triggers', () => {
  test('notify on job insert, job status or cancel_requested_at change, queue changes, and worker status or active_jobs change', async () => {
    const received = [];
    listener.on('event', (e) => received.push(e));

    const queue = await createQueue(owner.auth, { name: 'rt-q' });
    await delay(50);
    assert.ok(received.some((e) => e.type === 'queue' && e.id === queue.id && e.status === 'ACTIVE'));

    // Queue update notifies.
    received.length = 0;
    await getDatabase().query(`UPDATE queues SET concurrency = 10 WHERE id = $1`, {
      bind: [queue.id],
      type: QueryTypes.UPDATE,
    });
    const qUpdate = await waitForEvent(listener, 'event', (e) => e.type === 'queue' && e.id === queue.id)
      .catch(() => null);
    assert.ok(qUpdate || received.some((e) => e.type === 'queue' && e.id === queue.id));

    // Job insert notifies.
    const job = await Job.create({ queueId: queue.id, name: 'rt-job', payload: {}, status: 'WAITING' });
    await delay(50);
    assert.ok(received.some((e) => e.type === 'job' && e.id === job.id && e.status === 'WAITING'));

    // Job status change notifies.
    received.length = 0;
    const worker = await Worker.create({
      name: 'rt-worker',
      hostname: 'h1',
      processId: 100,
      status: 'RUNNING',
      concurrency: 2,
      activeJobs: 0,
      queues: ['*'],
      lastHeartbeatAt: new Date(),
    });
    await delay(50);
    assert.ok(received.some((e) => e.type === 'worker' && e.id === worker.id && e.status === 'RUNNING'));

    received.length = 0;
    await getDatabase().query(
      `UPDATE jobs SET status = 'ACTIVE', locked_by = $2, lock_expires_at = NOW() + INTERVAL '30 seconds' WHERE id = $1`,
      { bind: [job.id, worker.id], type: QueryTypes.UPDATE }
    );
    await delay(50);
    assert.ok(received.some((e) => e.type === 'job' && e.id === job.id && e.status === 'ACTIVE'));

    // Job cancel_requested_at change notifies.
    received.length = 0;
    await getDatabase().query(`UPDATE jobs SET cancel_requested_at = NOW() WHERE id = $1`, {
      bind: [job.id],
      type: QueryTypes.UPDATE,
    });
    await delay(50);
    assert.ok(received.some((e) => e.type === 'job' && e.id === job.id && e.status === 'ACTIVE'));

    // Worker active_jobs and status changes notify.
    received.length = 0;
    await getDatabase().query(`UPDATE workers SET active_jobs = 1 WHERE id = $1`, {
      bind: [worker.id],
      type: QueryTypes.UPDATE,
    });
    await delay(50);
    assert.ok(received.some((e) => e.type === 'worker' && e.id === worker.id && e.activeJobs === 1));

    received.length = 0;
    await getDatabase().query(`UPDATE workers SET status = 'DRAINING' WHERE id = $1`, {
      bind: [worker.id],
      type: QueryTypes.UPDATE,
    });
    await delay(50);
    assert.ok(received.some((e) => e.type === 'worker' && e.id === worker.id && e.status === 'DRAINING'));
  });

  test('stay silent on heartbeats, lease renewals, rolled-back transactions, and retention deletes', async () => {
    const queue = await createQueue(owner.auth, { name: 'silent-q' });
    const worker = await Worker.create({
      name: 'silent-w',
      hostname: 'h1',
      processId: 101,
      status: 'RUNNING',
      concurrency: 2,
      activeJobs: 1,
      queues: ['*'],
      lastHeartbeatAt: new Date(),
    });
    const activeJob = await Job.create({
      queueId: queue.id,
      name: 'silent-active',
      payload: {},
      status: 'ACTIVE',
      lockedBy: worker.id,
      lockExpiresAt: new Date(Date.now() + 30_000),
    });
    const doneJob = await Job.create({
      queueId: queue.id,
      name: 'silent-done',
      payload: {},
      status: 'COMPLETED',
      completedAt: new Date(),
    });
    await delay(80);

    const received = [];
    listener.on('event', (e) => received.push(e));

    // Heartbeat without status or active_jobs change.
    await getDatabase().query(`UPDATE workers SET last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1`, {
      bind: [worker.id],
      type: QueryTypes.UPDATE,
    });

    // Lease renewal without status or cancel_requested_at change.
    await getDatabase().query(
      `UPDATE jobs SET lock_expires_at = NOW() + INTERVAL '60 seconds', updated_at = NOW() WHERE id = $1`,
      { bind: [activeJob.id], type: QueryTypes.UPDATE }
    );

    // Rolled-back transaction.
    await assert.rejects(
      getDatabase().transaction(async (transaction) => {
        await Job.create({ queueId: queue.id, name: 'rolled-back', payload: {}, status: 'WAITING' }, { transaction });
        throw new Error('force rollback');
      }),
      /force rollback/
    );

    // Retention delete.
    await getDatabase().query(`DELETE FROM jobs WHERE id = $1`, {
      bind: [doneJob.id],
      type: QueryTypes.DELETE,
    });

    await delay(120);
    assert.deepEqual(received, []);
  });
});

describe('PgEventListener recovery', () => {
  test('reconnects after pg_terminate_backend and broadcasts resync', async () => {
    assert.equal(listener.connected, true);
    const pid = listener.client.processID;
    assert.ok(pid);

    const clientSocket = await connectSocket(owner.token);
    const listenerResync = waitForEvent(listener, 'resync');
    const socketResync = waitForEvent(clientSocket, 'resync');

    await getDatabase().query(`SELECT pg_terminate_backend($1)`, {
      bind: [pid],
      type: QueryTypes.SELECT,
    });

    await Promise.all([listenerResync, socketResync]);
    assert.equal(listener.connected, true);
    assert.notEqual(listener.client.processID, pid);
  });
});

describe('Socket.IO auth, routing, and coalescing', () => {
  test('rejects missing, invalid, and expired tokens, and disconnects when token expires', async () => {
    await assert.rejects(connectSocket(undefined), /UNAUTHORIZED/);
    await assert.rejects(connectSocket('not-a-jwt'), /UNAUTHORIZED/);

    const alreadyExpired = jwt.sign({}, env.JWT_SECRET, {
      algorithm: 'HS256',
      subject: owner.user.id,
      issuer: env.JWT_ISSUER,
      expiresIn: -10,
    });
    await assert.rejects(connectSocket(alreadyExpired), /UNAUTHORIZED/);

    const shortLived = jwt.sign({}, env.JWT_SECRET, {
      algorithm: 'HS256',
      subject: owner.user.id,
      issuer: env.JWT_ISSUER,
      expiresIn: 1,
    });
    const socket = await connectSocket(shortLived);
    const expiredPromise = waitForEvent(socket, 'session-expired', () => true, 3000);
    const disconnectPromise = waitForEvent(socket, 'disconnect', () => true, 3000);

    await Promise.all([expiredPromise, disconnectPromise]);
    assert.equal(socket.connected, false);
  });

  test('routes job and queue events only to the owner, strips userId, and broadcasts worker events to all', async () => {
    const ownerSocket = await connectSocket(owner.token);
    const otherSocket = await connectSocket(other.token);

    const ownerBatches = [];
    const otherBatches = [];
    ownerSocket.on('events', (batch) => ownerBatches.push(batch));
    otherSocket.on('events', (batch) => otherBatches.push(batch));

    const queue = await createQueue(owner.auth, { name: 'owned-rt' });
    const job = await Job.create({ queueId: queue.id, name: 'owned-job', payload: {}, status: 'WAITING' });
    const worker = await Worker.create({
      name: 'shared-worker',
      hostname: 'h1',
      processId: 202,
      status: 'RUNNING',
      concurrency: 2,
      activeJobs: 0,
      queues: ['*'],
      lastHeartbeatAt: new Date(),
    });

    await delay(400);

    const ownerEvents = ownerBatches.flat();
    const otherEvents = otherBatches.flat();

    assert.ok(ownerEvents.some((e) => e.type === 'queue' && e.id === queue.id));
    assert.ok(ownerEvents.some((e) => e.type === 'job' && e.id === job.id));
    assert.ok(ownerEvents.some((e) => e.type === 'worker' && e.id === worker.id));
    for (const ev of ownerEvents) {
      assert.equal('userId' in ev, false);
    }

    assert.ok(!otherEvents.some((e) => e.type === 'queue' && e.id === queue.id));
    assert.ok(!otherEvents.some((e) => e.type === 'job' && e.id === job.id));
    assert.ok(otherEvents.some((e) => e.type === 'worker' && e.id === worker.id));
  });

  test('coalesces a burst within 250ms into one events batch with latest state per entity', async () => {
    const ownerSocket = await connectSocket(owner.token);
    const batches = [];
    ownerSocket.on('events', (batch) => batches.push(batch));

    const queue = await createQueue(owner.auth, { name: 'burst-q' });
    const job = await Job.create({ queueId: queue.id, name: 'burst-job', payload: {}, status: 'WAITING' });
    // Wait for initial queue + job notifications to flush before starting the burst.
    await delay(400);
    batches.length = 0;

    // Trigger rapid transitions on the same job and queue well within 250ms.
    await getDatabase().query(
      `UPDATE jobs SET status = 'ACTIVE', locked_by = $2, lock_expires_at = NOW() + INTERVAL '30 seconds' WHERE id = $1`,
      { bind: [job.id, '00000000-0000-4000-8000-000000000011'], type: QueryTypes.UPDATE }
    );
    await getDatabase().query(
      `UPDATE jobs SET status = 'COMPLETED', completed_at = NOW(), locked_by = NULL, lock_expires_at = NULL WHERE id = $1`,
      { bind: [job.id], type: QueryTypes.UPDATE }
    );
    await getDatabase().query(`UPDATE queues SET status = 'PAUSED' WHERE id = $1`, {
      bind: [queue.id],
      type: QueryTypes.UPDATE,
    });

    await delay(400);

    assert.equal(batches.length, 1);
    const batch = batches[0];
    assert.equal(batch.length, 2);
    assert.deepEqual(
      batch.find((e) => e.type === 'job' && e.id === job.id),
      { type: 'job', id: job.id, queueId: queue.id, status: 'COMPLETED' }
    );
    assert.deepEqual(
      batch.find((e) => e.type === 'queue' && e.id === queue.id),
      { type: 'queue', id: queue.id, status: 'PAUSED' }
    );
  });
});

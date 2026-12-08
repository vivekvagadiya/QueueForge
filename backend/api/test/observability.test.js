import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { promisify } from 'node:util';
import pino from 'pino';
import { getDatabase } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { closeRedis } from '../src/config/redis.js';
import { configureApiReadiness } from '../src/controllers/health.controller.js';
import { OutboxEvent } from '../src/models/index.js';
import { registerClusterMetrics } from '../src/observability/clusterMetrics.js';
import { getCorrelationId, withCorrelationId } from '../src/observability/context.js';
import { createReadiness, postgresCheck, stateCheck } from '../src/observability/health.js';
import { isMetricsAuthorized, startOpsServer } from '../src/observability/opsServer.js';
import { OutboxPublisher } from '../src/outbox/outboxPublisher.js';
import { jobStreamKey } from '../src/streams/jobStream.js';
import { HandlerRegistry } from '../src/worker/handlerRegistry.js';
import { Worker } from '../src/worker/worker.js';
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

const execFileAsync = promisify(execFile);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let redis;
let owner;
let queue;
let readers = [];

// Register cluster metrics once for this process, backed by a switchable stub.
let failSnapshot = false;
registerClusterMetrics({
  cacheMs: 0,
  repository: {
    snapshot: async () => {
      if (failSnapshot) throw new Error('simulated snapshot failure');
      return {
        queueIds: [],
        jobs: [],
        workers: [],
        outbox: { pending: 0, processing: 0, oldestUnpublishedAgeMs: 0 },
      };
    },
  },
});

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });

const httpGet = (url, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });

const captureLogs = async (fn) => {
  const sym = pino.symbols.streamSym;
  const origStream = logger[sym];
  const origLevel = logger.level;
  const rawLines = [];
  logger[sym] = {
    write: (line) => {
      rawLines.push(line);
    },
  };
  logger.level = 'info';
  try {
    await fn();
  } finally {
    logger[sym] = origStream;
    logger.level = origLevel;
  }
  return {
    raw: rawLines.join(''),
    parsed: rawLines.map((line) => JSON.parse(line)),
  };
};

before(async () => {
  await setupDatabase();
  redis = await connectTestRedis();
});

after(async () => {
  configureApiReadiness([postgresCheck()]);
  await closeRedis(redis);
  await teardownDatabase();
});

beforeEach(async () => {
  await resetDatabase();
  await clearTestStreams(redis);
  failSnapshot = false;
  configureApiReadiness([postgresCheck()]);
  owner = await createUser();
  queue = await createQueue(owner.auth, { name: 'obs-queue' });
});

afterEach(async () => {
  for (const r of readers) await closeRedis(r);
  readers = [];
});

describe('X-Request-Id and error.requestId', () => {
  test('echoes well-formed X-Request-Id, replaces malformed ones with a UUID, and sets error.requestId', async () => {
    const validId = 'trace_abc-123:span.9';
    const okRes = await request(app)
      .get('/api/v1/queues')
      .set('Authorization', owner.auth)
      .set('X-Request-Id', validId);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['x-request-id'], validId);

    for (const badId of ['has spaces', 'bad!id@here', 'a'.repeat(129)]) {
      const res = await request(app)
        .get('/api/v1/jobs/00000000-0000-4000-8000-000000000001')
        .set('Authorization', owner.auth)
        .set('X-Request-Id', badId);
      assert.equal(res.status, 404);
      const returnedId = res.headers['x-request-id'];
      assert.notEqual(returnedId, badId);
      assert.match(returnedId, UUID_RE);
      assert.equal(res.body.error.requestId, returnedId);
    }

    const errRes = await request(app)
      .post(`/api/v1/queues/${queue.id}/jobs`)
      .set('Authorization', owner.auth)
      .set('X-Request-Id', validId)
      .send({});
    assert.equal(errRes.status, 400);
    assert.equal(errRes.body.error.code, 'VALIDATION_ERROR');
    assert.equal(errRes.body.error.requestId, validId);
  });
});

describe('cross-process correlation ID flow', () => {
  test('flows from API X-Request-Id to outbox_events, Redis stream entry, and worker log context', async () => {
    const correlationId = 'corr-flow-42';
    const submitRes = await request(app)
      .post(`/api/v1/queues/${queue.id}/jobs`)
      .set('Authorization', owner.auth)
      .set('X-Request-Id', correlationId)
      .send({ name: 'obs.job', payload: { x: 1 } });
    assert.equal(submitRes.status, 201);
    const jobId = submitRes.body.data.id;

    const event = await OutboxEvent.findOne({ where: { aggregateId: jobId } });
    assert.ok(event);
    assert.equal(event.correlationId, correlationId);

    const publisher = new OutboxPublisher({
      redis,
      logger,
      config: { pollIntervalMs: 20, batchSize: 100, claimTimeoutMs: 30_000, baseMs: 1000, maxMs: 60_000 },
    });
    const pubResult = await publisher.runOnce();
    assert.equal(pubResult.published, 1);

    const streamKey = jobStreamKey(queue.id);
    const rawEntries = await redis.xrange(streamKey, '-', '+');
    assert.equal(rawEntries.length, 1);
    const [, rawFields] = rawEntries[0];
    const idx = rawFields.indexOf('correlationId');
    assert.notEqual(idx, -1);
    assert.equal(rawFields[idx + 1], correlationId);

    let handlerCorrelationId = null;
    const registry = new HandlerRegistry();
    registry.register('obs.job', async ({ logger: jobLogger }) => {
      handlerCorrelationId = getCorrelationId();
      jobLogger.info('inside handler');
      return { done: true };
    });

    const reader = await connectTestRedis();
    readers.push(reader);

    let logs;
    await captureLogs(async () => {
      const worker = new Worker({
        reader,
        commands: redis,
        registry,
        logger,
        config: {
          group: env.CONSUMER_GROUP,
          queueIds: [queue.id],
          queueRefreshMs: 50,
          concurrency: 2,
          blockMs: 100,
          leaseMs: 30_000,
          shutdownGraceMs: 5000,
          retryBaseMs: 1000,
          retryMaxMs: 60_000,
        },
      });
      await worker.register();
      await worker.refreshQueues();

      const delivery = await redis.xreadgroup(
        'GROUP',
        env.CONSUMER_GROUP,
        worker.consumerName,
        'COUNT',
        1,
        'STREAMS',
        streamKey,
        '>'
      );
      const [[, [[entryId, fields]]]] = delivery;

      const result = await worker.processEntry(streamKey, entryId, fields);
      assert.equal(result.outcome, 'completed');
    }).then((captured) => {
      logs = captured;
    });

    assert.equal(handlerCorrelationId, correlationId);

    const handlerLog = logs.parsed.find((l) => l.msg === 'inside handler');
    const finishedLog = logs.parsed.find((l) => l.msg === 'Job attempt finished');
    assert.ok(handlerLog);
    assert.ok(finishedLog);
    assert.equal(handlerLog.correlationId, correlationId);
    assert.equal(finishedLog.correlationId, correlationId);
  });
});

describe('health and readiness', () => {
  test('API /health/ready reports ok, degraded, unavailable, and shutting_down with expected status codes', async () => {
    const live = await request(app).get('/api/v1/health/live');
    assert.equal(live.status, 200);
    assert.equal(live.body.data.status, 'ok');

    let criticalUp = true;
    let nonCriticalUp = true;
    const readiness = configureApiReadiness([
      postgresCheck(),
      stateCheck('critical-dep', () => criticalUp, { critical: true, code: 'CRIT_DOWN' }),
      stateCheck('optional-dep', () => nonCriticalUp, { critical: false, code: 'OPT_DOWN' }),
    ]);

    const ok = await request(app).get('/api/v1/health/ready');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.status, 'ok');

    nonCriticalUp = false;
    const degraded = await request(app).get('/api/v1/health/ready');
    assert.equal(degraded.status, 200);
    assert.equal(degraded.body.data.status, 'degraded');
    assert.equal(degraded.body.data.checks['optional-dep'].error, 'OPT_DOWN');

    criticalUp = false;
    const unavailable = await request(app).get('/api/v1/health/ready');
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.data.status, 'unavailable');

    criticalUp = true;
    nonCriticalUp = true;
    readiness.markShuttingDown();
    const shuttingDown = await request(app).get('/api/v1/health/ready');
    assert.equal(shuttingDown.status, 503);
    assert.equal(shuttingDown.body.data.status, 'shutting_down');
  });

  test('ops server /health/live and /health/ready return expected statuses and codes', async () => {
    let criticalUp = true;
    let nonCriticalUp = true;
    const readiness = createReadiness([
      stateCheck('pg', () => criticalUp, { critical: true, code: 'PG_DOWN' }),
      stateCheck('redis', () => nonCriticalUp, { critical: false, code: 'REDIS_DOWN' }),
    ]);
    const port = await getFreePort();
    const ops = await startOpsServer({ port, host: '127.0.0.1', readiness, logger });
    const base = `http://127.0.0.1:${port}`;

    try {
      const live = await httpGet(`${base}/health/live`);
      assert.equal(live.status, 200);
      assert.equal(JSON.parse(live.body).status, 'ok');

      const ok = await httpGet(`${base}/health/ready`);
      assert.equal(ok.status, 200);
      assert.equal(JSON.parse(ok.body).status, 'ok');

      nonCriticalUp = false;
      const degraded = await httpGet(`${base}/health/ready`);
      assert.equal(degraded.status, 200);
      assert.equal(JSON.parse(degraded.body).status, 'degraded');

      criticalUp = false;
      const unavailable = await httpGet(`${base}/health/ready`);
      assert.equal(unavailable.status, 503);
      assert.equal(JSON.parse(unavailable.body).status, 'unavailable');

      readiness.markShuttingDown();
      const shuttingDown = await httpGet(`${base}/health/ready`);
      assert.equal(shuttingDown.status, 503);
      assert.equal(JSON.parse(shuttingDown.body).status, 'shutting_down');
    } finally {
      await ops.close();
    }
  });
});

describe('/metrics endpoint', () => {
  test('normalizes UUID path segments to :id, labels unmatched routes, and sets cluster_metrics_up=0 on snapshot failure', async () => {
    const jobRes = await request(app)
      .post(`/api/v1/queues/${queue.id}/jobs`)
      .set('Authorization', owner.auth)
      .send({ name: 'metric-job' });
    const jobId = jobRes.body.data.id;

    await request(app).get(`/api/v1/jobs/${jobId}`).set('Authorization', owner.auth);
    await request(app).get(`/api/v1/unknown/${queue.id}`).set('Authorization', owner.auth);

    const upRes = await request(app).get('/metrics');
    assert.equal(upRes.status, 200);
    assert.match(upRes.text, /queueforge_cluster_metrics_up\{[^}]*\}\s+1/);
    assert.match(
      upRes.text,
      /queueforge_http_request_duration_seconds_count\{[^}]*route="\/api\/v1\/queues\/:id\/jobs"[^}]*\}/
    );
    assert.match(
      upRes.text,
      /queueforge_http_request_duration_seconds_count\{[^}]*route="\/api\/v1\/jobs\/:id"[^}]*\}/
    );
    assert.match(
      upRes.text,
      /queueforge_http_request_duration_seconds_count\{[^}]*route="unmatched"[^}]*\}/
    );
    assert.equal(upRes.text.includes(`route="/api/v1/jobs/${jobId}"`), false);

    failSnapshot = true;
    const downRes = await request(app).get('/metrics');
    assert.equal(downRes.status, 200);
    assert.match(downRes.text, /queueforge_cluster_metrics_up\{[^}]*\}\s+0/);
    assert.equal(downRes.text.includes('queueforge_outbox_events{'), false);
  });

  test('enforces METRICS_TOKEN when configured', async () => {
    const secret = 'metrics-secret-token-12345';
    assert.equal(isMetricsAuthorized(undefined, secret), false);
    assert.equal(isMetricsAuthorized('Basic abc', secret), false);
    assert.equal(isMetricsAuthorized('Bearer wrong-token', secret), false);
    assert.equal(isMetricsAuthorized(`Bearer ${secret}`, secret), true);
    assert.equal(isMetricsAuthorized(`bearer ${secret}`, secret), true);

    // Also verify end-to-end against app.js in a process where METRICS_TOKEN is set before env loads.
    const script = `
      import http from 'node:http';
      import app from './src/app.js';
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      const get = (headers = {}) => fetch(\`http://127.0.0.1:\${port}/metrics\`, { headers }).then((r) => r.status);
      const results = [
        await get(),
        await get({ Authorization: 'Bearer wrong-metrics-token-0' }),
        await get({ Authorization: 'Bearer ${secret}' }),
      ];
      server.closeAllConnections();
      server.close();
      console.log(JSON.stringify(results));
    `;
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        JWT_SECRET: env.JWT_SECRET,
        METRICS_TOKEN: secret,
      },
    });
    assert.deepEqual(JSON.parse(stdout.trim()), [401, 401, 200]);
  });
});

describe('log redaction', () => {
  test('never outputs password, token, or authorization values', async () => {
    const secrets = [
      'super-secret-password-999',
      'nested-password-888',
      'raw-jwt-token-777',
      'nested-token-666',
      'Bearer secret-auth-header-555',
      'Bearer top-headers-auth-444',
      'session=secret-cookie-333',
    ];

    const { raw, parsed } = await captureLogs(() =>
      withCorrelationId('redact-check-1', () => {
        logger.info(
          {
            password: secrets[0],
            token: secrets[2],
            headers: { authorization: secrets[5] },
            req: { headers: { authorization: secrets[4], cookie: secrets[6] } },
            payload: { password: secrets[1], token: secrets[3] },
          },
          'redaction check'
        );
      })
    );

    for (const s of secrets) {
      assert.equal(raw.includes(s), false, `secret leaked in log output: ${s}`);
    }
    assert.equal(parsed[0].password, '[REDACTED]');
    assert.equal(parsed[0].token, '[REDACTED]');
    assert.equal(parsed[0].headers.authorization, '[REDACTED]');
    assert.equal(parsed[0].req.headers.authorization, '[REDACTED]');
    assert.equal(parsed[0].req.headers.cookie, '[REDACTED]');
    assert.equal(parsed[0].payload.password, '[REDACTED]');
    assert.equal(parsed[0].payload.token, '[REDACTED]');
  });
});

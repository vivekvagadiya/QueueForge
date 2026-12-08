import 'dotenv/config';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { QueryTypes, Sequelize } from 'sequelize';
import { assertInvariants, startConcurrencySampler } from './check-invariants.js';

const execFileAsync = promisify(execFile);

const API_URL = process.env.API_URL ?? 'http://localhost:4000/api/v1';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://queueforge:queueforge@localhost:5433/queueforge';
const COMPOSE_DIR =
  process.env.COMPOSE_PROJECT_DIR ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const JOB_COUNT = Number(process.env.CHAOS_JOB_COUNT ?? 40);
const QUEUE_CONCURRENCY = Number(process.env.CHAOS_QUEUE_CONCURRENCY ?? 3);
const TIMEOUT_MS = Number(process.env.CHAOS_TIMEOUT_MS ?? 120_000);

const compose = async (...args) => {
  console.log(`$ docker compose --profile full ${args.join(' ')}`);
  const { stdout, stderr } = await execFileAsync(
    'docker',
    ['compose', '--profile', 'full', ...args],
    { cwd: COMPOSE_DIR }
  );
  if (stdout.trim()) console.log(stdout.trim());
  if (stderr.trim()) console.log(stderr.trim());
};

const api = async (route, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${API_URL}${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`${method} ${route} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json.data;
};

const waitUntil = async (fn, { timeoutMs = TIMEOUT_MS, intervalMs = 250, label = 'condition' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
};

const main = async () => {
  const ready = await fetch(`${API_URL}/health/ready`).then((r) => r.ok).catch(() => false);
  if (!ready) {
    throw new Error(
      `API is not ready at ${API_URL}/health/ready. Start the stack first: docker compose --profile full up -d --build`
    );
  }

  const db = new Sequelize(DATABASE_URL, { dialect: 'postgres', logging: false });
  let sampler = null;

  try {
    const auth = await api('/auth/register', {
      method: 'POST',
      body: {
        name: 'Chaos Runner',
        email: `chaos-${Date.now()}@example.com`,
        password: 'chaos-password-1234',
      },
    });
    const token = auth.accessToken;

    const queue = await api('/queues', {
      method: 'POST',
      token,
      body: { name: `chaos-${Date.now()}`, concurrency: QUEUE_CONCURRENCY },
    });
    console.log(`Created chaos queue ${queue.name} (${queue.id}), concurrency=${QUEUE_CONCURRENCY}`);

    sampler = startConcurrencySampler(db, { intervalMs: 50 });

    // Submit a mix of sleep and echo jobs so workers are mid-batch when killed.
    for (let i = 0; i < JOB_COUNT; i += 1) {
      const isSleep = i % 2 === 0;
      await api(`/queues/${queue.id}/jobs`, {
        method: 'POST',
        token,
        body: isSleep
          ? { name: 'system.sleep', payload: { ms: 2000, i } }
          : { name: 'system.echo', payload: { i } },
      });
    }
    console.log(`Submitted ${JOB_COUNT} jobs`);

    await waitUntil(
      async () => {
        const [{ count }] = await db.query(
          `SELECT COUNT(*)::int AS count FROM jobs WHERE queue_id = $1 AND status = 'ACTIVE'`,
          { bind: [queue.id], type: QueryTypes.SELECT }
        );
        return count > 0;
      },
      { timeoutMs: 30_000, intervalMs: 100, label: 'at least one ACTIVE job' }
    );

    console.log('Jobs are ACTIVE; killing worker containers and restarting Redis...');
    await compose('kill', 'worker');
    await delay(500);
    await compose('restart', 'redis');
    await compose('up', '-d', 'worker');

    await waitUntil(
      async () => {
        const [counts] = await db.query(
          `SELECT COUNT(*) FILTER (WHERE status IN ('COMPLETED', 'FAILED', 'DEAD', 'CANCELLED'))::int AS terminal,
                  COUNT(*)::int AS total
           FROM jobs
           WHERE queue_id = $1`,
          { bind: [queue.id], type: QueryTypes.SELECT }
        );
        return counts.total === JOB_COUNT && counts.terminal === JOB_COUNT;
      },
      { timeoutMs: TIMEOUT_MS, intervalMs: 500, label: 'all chaos jobs to reach terminal state' }
    );

    const sampleStats = await sampler.stop();
    sampler = null;
    console.log(`Concurrency sampler passed (${sampleStats.samples} samples, 0 violations)`);

    const report = await assertInvariants(db);
    for (const item of report.results) {
      console.log(`[PASS] ${item.name}`);
    }

    const summary = await db.query(
      `SELECT status, COUNT(*)::int AS count FROM jobs WHERE queue_id = $1 GROUP BY status ORDER BY status`,
      { bind: [queue.id], type: QueryTypes.SELECT }
    );
    console.log('Chaos batch final job statuses:', summary);
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await db.close();
  }
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

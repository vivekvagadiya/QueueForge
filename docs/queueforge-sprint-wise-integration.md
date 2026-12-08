# QueueForge — Sprint-wise Integration Roadmap

> **Goal:** Build QueueForge as a production-minded distributed job queue in small, verifiable sprints.
>
> **Architecture baseline:** Node.js + Express, Sequelize/Umzug, PostgreSQL as the source of truth, Redis Streams for job delivery, separate API and worker processes, and React dashboard later.
>
> **Implementation rule:** Finish the acceptance criteria of a sprint before moving to the next. Keep configuration values adjustable and validate them with tests.

## Current progress

- [x] PostgreSQL installed and `queueforge` database created.
- [x] API can connect to PostgreSQL through Sequelize (`SELECT 1+1` smoke test passed).
- [x] Redis and Docker setup/basic commands verified.
- [x] Umzug installed.
- [x] Migration runner and first migration implemented.
- [x] Five-table schema migrated and verified.
- [x] Transactional outbox and publisher deliver jobs to Redis Streams.
- [x] Workers consume streams and execute jobs.
- [x] Leases, heartbeat, retry release, and crash recovery.
- [x] Scheduled release, queue pause/resume, cooperative cancellation, queue concurrency limits, and retention.
- [x] React dashboard with real-time updates (Sprint 6).
- [x] Structured logs with correlation IDs, Prometheus metrics, and health/readiness for every process (Sprint 7A).

**Immediate next step:** demonstrate Sprint 7C (Compose stack, first CI run). Sprint 7B (tests, load tests, query tuning) was skipped and is still open.

Operations guide (setup, environment variables, deployment, backup/restore, runbooks): [operations.md](operations.md).

### Schema notes (Sprint 0)
- Migrations live in `backend/api/src/database/migrations/`; applied migrations are tracked in `schema_migrations`.
- `jobs` already includes the lease/fencing columns (`locked_by`, `lock_expires_at`, `lease_version`) and `idempotency_key` (unique per queue when not null), so Sprints 1 and 3 need no schema change.
- `jobs.locked_by` has no foreign key on purpose: a lease must remain recoverable even if the worker row is cleaned up.
- Status columns use `VARCHAR` + `CHECK` constraints rather than PostgreSQL enum types, which are easier to change in later migrations.
- `job_attempts.lease_version` records the fencing token each attempt ran under.
- Sprint 5 migration `20261127000007` adds `jobs.cancel_requested_at` plus partial indexes for retention (terminal jobs by `completed_at`, published outbox rows by `published_at`) and for the worker's cancel poll.

## Agreed MVP database schema

| Table | Purpose | Key relationships |
|---|---|---|
| `users` | Application users / queue owners | One user can own multiple queues |
| `queues` | Queue configuration and state | Belongs to `users`; has many jobs |
| `jobs` | Persisted job payload, status, schedule, and result | Belongs to `queues`; has many attempts |
| `workers` | Worker process registration and heartbeat | Has many job attempts |
| `job_attempts` | Per-execution history, result, and error details | Belongs to `jobs`; optionally references `workers` |
| `outbox_events` | Transactional outbox (added deliberately in Sprint 2) | `aggregate_id` references a job; no FK, so events outlive job cleanup |

Keep `job_attempts.worker_id` nullable so an attempt can still be recorded when worker attribution is unavailable (for example, during certain recovery paths). Use UUID identifiers, PostgreSQL-native types such as `JSONB` where appropriate, timestamps, foreign keys, unique constraints, and indexes matching the agreed schema.

---

## Sprint 0 — Database foundation

**Goal:** Make schema creation repeatable and safe.

### Tasks
- [x] Create `src/database/migrate.js` using Umzug.
- [x] Configure Sequelize storage/context and migration discovery.
- [x] Add `db:migrate`, `db:migrate:undo`, and status/list scripts as appropriate.
- [x] Create migration `create-users-table`.
- [x] Create the remaining migrations in dependency order: `queues`, `jobs`, `workers`, `job_attempts`.
- [x] Add foreign keys, unique constraints, check constraints, and indexes from the agreed schema.
- [x] Add matching Sequelize models and associations.
- [x] Verify `up` against an empty database and `down` in reverse order.
- [x] Keep migration files as the source of truth; do not rely on `sequelize.sync()` for schema changes.

### Acceptance criteria
- [x] A fresh `queueforge` database can be migrated from zero using one command.
- [x] All five tables, constraints, indexes, and associations match the agreed schema.
- [x] Rollback works in reverse dependency order.
- [x] API startup fails clearly when the database is unavailable (also aborts when migrations are pending).

## Sprint 1 — API foundation and persistence

**Goal:** Implement the control-plane API and persist queues/jobs without Redis.

### Tasks
- [x] Organize modules: config, database, models, repositories, services, controllers, routes, middleware, validators, and errors.
- [x] Add centralized error handling and request validation with Zod.
- [x] Implement queue create/list/get/update operations.
- [x] Implement job submission and job retrieval endpoints.
- [x] Validate queue ownership and job input before persistence.
- [x] Add pagination and status filtering.
- [x] Add idempotency-key support backed by a database uniqueness constraint.
- [x] Add authentication/authorization before exposing user-owned resources.
- [x] Write integration tests against a test PostgreSQL database.

### Acceptance criteria
- [x] Queue and job CRUD flows work through HTTP.
- [x] Invalid requests return consistent validation errors.
- [x] A job cannot be submitted to a queue the caller does not own.
- [x] Duplicate idempotency keys do not create duplicate logical jobs.
- [x] API restart does not lose persisted jobs.

### API (Sprint 1)
All routes are under `/api/v1`. Everything except `auth/register` and `auth/login` requires `Authorization: Bearer <token>`.

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/register` | `{ name, email, password }` → user + access token |
| POST | `/auth/login` | `{ email, password }` → user + access token |
| GET | `/auth/me` | Current user |
| POST | `/queues` | `{ name, description?, concurrency?, defaultJobOptions?: { maxAttempts?, priority? } }` |
| GET | `/queues` | `?page&limit&status=ACTIVE,PAUSED&search=mail` (`search`: name contains, case-insensitive; Sprint 6A) |
| GET / PATCH | `/queues/:queueId` | PATCH accepts any create field plus `status`; `defaultJobOptions` is replaced whole |
| POST | `/queues/:queueId/pause` | Stop dispatching (Sprint 5). Idempotent; `409 QUEUE_ARCHIVED` for archived queues |
| POST | `/queues/:queueId/resume` | Resume dispatch and re-announce waiting jobs (Sprint 5). Idempotent; `409` for archived queues |
| POST | `/queues/:queueId/jobs` | `{ name, payload?, priority?, maxAttempts?, delayMs? \| scheduledAt?, idempotencyKey? }`; the key may also be sent as the `Idempotency-Key` header |
| GET | `/queues/:queueId/jobs` | `?page&limit&status=WAITING,SCHEDULED&search=` (`search`: name contains, or exact job ID; Sprint 6B) |
| GET | `/jobs/:jobId` | Job plus attempt history |
| GET | `/workers` | Sprint 6B. `?page&limit&status=RUNNING,UNHEALTHY`; read-only worker health, with `meta.statusCounts` |
| POST | `/jobs/:jobId/cancel` | Sprint 5. `200` when the job is cancelled, or `202` when a running job was asked to stop (it stays `ACTIVE`). `409 JOB_NOT_CANCELLABLE` once finished |
| GET | `/health`, `/health/live`, `/health/ready` | Sprint 7A, no auth. `ready` returns `503` unless PostgreSQL answers |
| GET | `/metrics` (root, not `/api/v1`) | Sprint 7A. Prometheus format; requires `Bearer <METRICS_TOKEN>` when that is set |

Behavior notes:
- Another user's queue or job returns `404`, the same as a missing one, so IDs don't reveal what exists.
- Idempotency keys are unique per queue. A replay returns `200` with the original job and `Idempotent-Replayed: true`. Reusing a key with a different `name` or `payload` returns `409 IDEMPOTENCY_KEY_CONFLICT`.
- `ARCHIVED` queues reject new jobs (`409`). `PAUSED` queues still accept them; pausing only stops dispatch.
- Errors always have the shape `{ success: false, error: { code, message, details?, requestId } }`. `requestId` (Sprint 7A) matches the `X-Request-Id` response header and the server logs.
- Tests: `npm test` runs the integration suite against `queueforge_test`, which is created automatically. Set `TEST_DATABASE_URL` to use a different database; its name must end in `_test`.

## Sprint 2 — Redis Streams and transactional outbox

**Goal:** Deliver job-ready events reliably after the database transaction commits.

### Tasks
- [x] Add Redis client configuration, connection lifecycle, health checks, and bounded retry behavior.
- [x] Add an `outbox_events` table only if/when the MVP schema is deliberately extended; document and migrate that schema change rather than silently adding it.
- [x] Persist job creation and its outbox event in one PostgreSQL transaction.
- [x] Implement an outbox publisher that safely claims pending events.
- [x] Publish lightweight job-ready events with `XADD`.
- [x] Mark events published only after Redis confirms the write.
- [x] Make duplicate publication safe; a crash between `XADD` and marking published can produce duplicates.
- [x] Add structured logs and retry/backoff for publisher failures.

### Acceptance criteria
- [x] A committed job eventually produces a Redis Stream entry.
- [x] Redis downtime does not lose a committed job (verified with a real Redis outage).
- [x] Publisher restart resumes pending publication.
- [x] Duplicate stream events are safe to consume. *Closed in Sprint 3: a duplicate entry fails the claim, so the handler doesn't run again, and the entry is acknowledged.*

### How it works (Sprint 2)
- Submitting a `WAITING` job inserts the job and a `job.ready` row in `outbox_events` in one transaction. `SCHEDULED` jobs get their event when the scheduler releases them (Sprint 5).
- Run the publisher with `npm run publisher`; several instances can run at once. Each cycle claims due events with `FOR UPDATE SKIP LOCKED`, sends each one with `XADD`, then marks the successful ones `PUBLISHED`. Failed events go back to `PENDING` with exponential backoff and jitter.
- While Redis is unreachable the publisher claims nothing, so attempt counts don't climb. A claim older than `OUTBOX_CLAIM_TIMEOUT_MS` is treated as abandoned by a crashed publisher and taken over. Every update after a claim checks `locked_by`.
- Streams: `<STREAM_PREFIX>:queue:<queueId>:jobs`, with entry fields `eventId`, `eventType`, `jobId`, `queueId`. The job payload is never copied to Redis.
- Stream trimming and cleanup of published outbox rows are handled by retention (Sprint 5).

## Sprint 3 — Worker runtime and atomic job claiming

**Goal:** Execute handlers without allowing two workers to own the same job simultaneously.

### Tasks
- [x] Create a separately runnable worker process from the same codebase.
- [x] Define a job-handler registry and handler contract.
- [x] Consume Redis Stream entries with `XREADGROUP` and a consumer group.
- [x] Claim a job atomically in PostgreSQL before executing it.
- [x] Persist worker ownership and a lease/fencing token as part of the agreed schema evolution.
- [x] Create a `job_attempts` row in the same transaction as a successful claim.
- [x] Execute handlers outside the database transaction.
- [x] Persist success/failure with guarded updates using job ID, worker ID, and fencing token.
- [x] Call `XACK` only after the durable database outcome commits.

### Acceptance criteria
- [x] Two workers receiving the same event cannot execute the same eligible job concurrently.
- [x] A worker that fails to claim a job never executes its handler.
- [x] A database failure does not cause premature acknowledgement.
- [x] Delivery semantics are documented as at-least-once; handlers are expected to be idempotent.

### How it works (Sprint 3)
- `npm run worker` registers the process in `workers`. That row's ID is both the lease owner (`jobs.locked_by`) and the consumer name (`worker:<id>`) in the `CONSUMER_GROUP`.
- `WORKER_QUEUES=*` consumes every non-archived queue and picks up new queues every `WORKER_QUEUE_REFRESH_MS`. Consumer groups start at ID `0`, so jobs published before any worker existed are still delivered.
- For each entry the worker: claims the job (`WAITING → ACTIVE`, `lease_version + 1`, `attempts_made + 1`, new `RUNNING` attempt row, all in one transaction) → runs the handler with no transaction open → saves the outcome. That write only applies if job ID, `locked_by`, `lease_version` and `status = ACTIVE` all still match → commits → `XACK`.
- **Handler contract** (see `src/worker/handlerRegistry.js`): `async ({ job, signal, logger }) => result`. The result must be JSON-serializable. Throw `NonRetryableError` to fail permanently. Register handlers in `src/worker/handlers/index.js`. Built-in demo handlers: `system.echo`, `system.sleep`, `system.fail`.
- **Delivery is at-least-once.** A handler can run more than once, for example after a crash between a side effect and saving the result. Handlers must be idempotent; pass `job.id` as the idempotency key to external providers.
- **Outcomes:**
  - Success → `COMPLETED`.
  - Retryable error with attempts left → `RETRYING`, with `scheduled_at` set by exponential backoff with jitter.
  - Last allowed attempt fails → `DEAD`.
  - `NonRetryableError`, unknown job name (`HANDLER_NOT_FOUND`), or a result that can't be serialized → `FAILED`.
- **Entries that can't be claimed are acknowledged without running anything.** That covers a finished job, an `ACTIVE`, `SCHEDULED` or `RETRYING` job, an unknown job, or a malformed entry. **Event policy:** every transition into `WAITING` must create a fresh `job.ready` outbox event. The scheduler, retry release and recovery in Sprints 4–5 must follow this rule.
- Database errors during the claim, the inspection, or the outcome write leave the entry **unacknowledged**.
- **Backpressure:** a worker reads only when it has a free slot. `XREADGROUP` `COUNT` applies per stream, so extra entries from one multi-stream read wait in a small local backlog, at most one per stream.
- **Shutdown:** the worker is marked `DRAINING`, stops reading, and finishes in-flight and already-delivered entries within `WORKER_SHUTDOWN_GRACE_MS`. It then aborts the rest and is marked `STOPPED`. *(Sprint 4: aborted jobs are now handed back immediately; see below.)*

## Sprint 4 — Retry policy, leases, heartbeat, and recovery

**Goal:** Recover from worker crashes and transient handler failures.

### Tasks
- [x] Add configurable maximum attempts and retryable/non-retryable error classification. *(Sprint 3: per-job `maxAttempts` with a queue default; `NonRetryableError`.)*
- [x] Implement exponential backoff with jitter.
- [x] Add job lease renewal using PostgreSQL time.
- [x] Reject state updates from workers with stale ownership/fencing tokens.
- [x] Implement worker heartbeat and worker status transitions.
- [x] Recover jobs whose execution leases have expired.
- [x] Preserve interrupted attempt history and transition jobs to retry or terminal state.
- [x] Handle stale Redis pending entries with `XPENDING` / `XAUTOCLAIM` where appropriate.
- [x] Add graceful worker shutdown and bounded draining.
- [x] Test crash windows: before claim, during execution, after DB completion but before `XACK`, and during recovery.

### Acceptance criteria
- [x] Expired jobs are recovered without stale workers overwriting newer state.
- [x] Attempt history is retained.
- [x] Retry exhaustion reaches a terminal state.
- [x] Shutdown stops new consumption and handles in-flight work safely.

### How it works (Sprint 4)
- **New process:** `npm run recovery` (PostgreSQL only; several instances are safe). Every `RECOVERY_INTERVAL_MS` it runs three steps, each claiming rows with `FOR UPDATE SKIP LOCKED` and re-checking the condition in the `UPDATE`:
  1. **Expired leases:** an `ACTIVE` job whose `lock_expires_at` has passed gets its `RUNNING` attempt marked `INTERRUPTED` (`LEASE_EXPIRED`), then goes to `RETRYING` with backoff, or to `DEAD` if that was its last attempt. This is one statement, so the job and its attempt change together. The interrupted attempt counts toward `max_attempts`, so a job that crashes its worker every time eventually stops.
  2. **Retry release:** due `RETRYING` jobs become `WAITING`, and a `job.ready` outbox event is inserted in the same transaction (event policy).
  3. **Worker health:** workers with no heartbeat for `WORKER_HEARTBEAT_TIMEOUT_MS` are marked `UNHEALTHY`. This is informational only; leases are what keep jobs safe. A worker that comes back resets its own status on its next heartbeat. `STOPPED` workers are never changed.
- **Lease renewal:** while a handler runs, the worker extends `lock_expires_at` every `WORKER_LEASE_RENEW_MS` (default: a third of the lease). The renewal is fenced on `locked_by` + `lease_version`. The handler's `signal` is aborted if renewal finds another owner, or if renewal keeps failing until the lease has certainly expired. The outcome is then discarded and the entry acknowledged, because the new owner is responsible. **Handlers that run long must honour `signal`.**
- **Fencing:** after recovery, the old worker's complete, fail and renew calls all match zero rows, because the job is no longer `ACTIVE` under its `locked_by`/`lease_version`. A worker may still finish after its lease expired if nobody has taken the job over yet.
- **Stale pending entries:** every `WORKER_PENDING_CHECK_MS`, a worker with free slots runs `XAUTOCLAIM` for entries idle longer than `WORKER_PENDING_IDLE_MS` in any consumer, then processes them normally. The PostgreSQL claim still decides whether anything runs. This covers:
  - a crash after reading but before claiming (the job is still `WAITING`, so it runs)
  - a crash after the outcome commit but before `XACK` (the job is terminal, so the entry is discarded)
  - entries left pending by database errors

  Taking over an entry whose job is still `ACTIVE` with a live worker is harmless: it is acknowledged as redundant.
- **Heartbeat:** every `WORKER_HEARTBEAT_MS` the worker updates `last_heartbeat_at`, `active_jobs` and its own status (`RUNNING` / `DRAINING`). Heartbeats continue while draining.
- **Shutdown:** handlers aborted at the end of the grace period have actually returned. Their job is therefore handed back at once: the attempt becomes `INTERRUPTED` (`WORKER_SHUTDOWN`) and the job goes to `RETRYING`/`DEAD` with a fenced write, and the entry is acknowledged. If that write fails, the job stays `ACTIVE` and lease recovery handles it.
- Crash windows covered by `test/recovery.test.js`: before claim, during execution, after the DB outcome but before `XACK`, recovery racing a finishing worker, concurrent recovery instances, renewal loss, and retry exhaustion. A real `taskkill /F` of a worker mid-job was also verified end to end.
- **Known limits** (all closed in Sprint 5): dead consumers are now removed, streams and outbox rows are trimmed by retention, and `SCHEDULED` jobs are released by the scheduler.

## Sprint 5 — Scheduling and queue controls

**Goal:** Add time-based execution and operational controls.

### Tasks
- [x] Implement delayed/scheduled job release.
- [x] Add queue pause/resume.
- [x] Add job cancellation; running cancellation must be cooperative.
- [x] Enforce worker and queue concurrency limits.
- [x] Add rate limiting if required by the MVP. *Decision: not required for the MVP. Queue concurrency covers the common need of protecting a downstream service. Per-queue rate limits (jobs per interval) can be added later at the same claim point.*
- [x] Define retention/cleanup for completed jobs and old attempts.

### Acceptance criteria
- [x] Scheduled jobs become eligible at the correct time (within one `RECOVERY_INTERVAL_MS`, never early).
- [x] Paused queues do not dispatch new work.
- [x] Concurrency limits hold across multiple worker processes.
- [x] Running cancellation does not falsely report a job as stopped while its handler is still executing.

### How it works (Sprint 5)
- **Scheduler:** the recovery process has a new step. Due `SCHEDULED` jobs (`delayMs` / `scheduledAt`) become `WAITING`, and a `job.ready` event is inserted in the same transaction. This is the same code path as retry release: `FOR UPDATE SKIP LOCKED`, with the status re-checked in the `UPDATE`, so several instances are safe. A job is never released early. It is released at most one `RECOVERY_INTERVAL_MS` late, plus the publisher poll and worker read.
- **Claim-time queue controls:** the claim now locks the queue row first (`FOR NO KEY UPDATE`). Under that lock it reads the queue status and counts the queue's `ACTIVE` jobs:
  - Queue not `ACTIVE` (paused or archived) → `{ rejected: 'QUEUE_NOT_ACTIVE' }`.
  - Queue already running `queues.concurrency` jobs → `{ rejected: 'QUEUE_AT_CAPACITY' }`.

  Claims on one queue are serialized, so the count includes every committed claim from every worker process. `NO KEY UPDATE` doesn't conflict with the `KEY SHARE` lock that job inserts take, so submission is never blocked. Cost: claims on a single queue run one at a time; each holds the lock for only a few milliseconds. An `ACTIVE` job whose worker died still holds its slot until lease recovery frees it.
- **Pause/resume:** `POST /queues/:id/pause` and `/resume`, or `PATCH status`. Status changes take the same queue-row lock, so a claim and a pause never interleave. Jobs submitted to a paused queue are accepted and stay `WAITING`.
  - Entries a worker reads for a paused queue are acknowledged without running anything.
  - When a queue becomes `ACTIVE` again, every `WAITING` job gets a fresh `job.ready` event in the same transaction as the status change. This extends the event policy: *every transition that makes a WAITING job claimable again emits an event*.
  - Workers using `WORKER_QUEUES=*` stop reading paused and archived streams within `WORKER_QUEUE_REFRESH_MS`. This is only an optimization; the claim check is what enforces the pause.
  - Scheduled and retry releases still happen while paused; those jobs wait as `WAITING`.
  - Resume emits one event per waiting job in a single transaction, which is fine at MVP scale.
- **Concurrency:** `WORKER_CONCURRENCY` limits each process, as before. `queues.concurrency` limits each queue across all workers, enforced by the claim.
  - When a claim is rejected for capacity, the worker **defers** the entry: no ack, so it stays pending and a crash loses nothing. The worker stops reading that queue's stream and retries the claim with backoff (`WORKER_CAPACITY_RETRY_BASE_MS` to `WORKER_CAPACITY_RETRY_MAX_MS`).
  - So a full queue costs each worker about one claim attempt per backoff interval, rather than a stream of rejections.
  - Deferred entries are left pending on shutdown; XAUTOCLAIM hands them to another worker.
- **Cancellation:** `POST /jobs/:id/cancel`.
  - `SCHEDULED`, `WAITING` or `RETRYING` jobs become `CANCELLED` immediately (`200`). Nothing is running them, and the claim only takes `WAITING` jobs. This is a single guarded `UPDATE`: if a claim commits first, the re-check sees `ACTIVE` and the running-job path below applies.
  - An `ACTIVE` job only gets `cancel_requested_at` and **stays `ACTIVE`** (`202`). Every `WORKER_CANCEL_CHECK_MS`, each worker queries for cancel requests on its running jobs and aborts those handlers' `signal`. Once the handler has returned, the job and its attempt are written as `CANCELLED`, fenced like any other outcome.
  - A handler that ignores the signal and succeeds is recorded as `COMPLETED`, because that is what happened. A failure after a cancel request becomes `CANCELLED` and is never retried.
  - If a worker dies while a cancel is pending, lease recovery turns the job `CANCELLED` (attempt `INTERRUPTED`) instead of retrying it. This relies on the lease being expired, the same assumption Sprint 4 makes.
  - Cancelling a `CANCELLED` job is a no-op `200`. Other finished jobs return `409 JOB_NOT_CANCELLABLE`.
- **Retention:** runs in the recovery process every `RETENTION_INTERVAL_MS`, in batches of `RETENTION_BATCH_SIZE` using `SKIP LOCKED`. An age of `0` keeps that data forever.
  - **Jobs:** `COMPLETED` jobs older than `JOB_RETENTION_COMPLETED_MS` (default 7 days) and `FAILED` / `DEAD` / `CANCELLED` jobs older than `JOB_RETENTION_FAILED_MS` (default 30 days) are deleted, measured from `completed_at`. Their attempts go with them through the FK cascade. Deleting a job frees its idempotency key.
  - **Outbox:** `PUBLISHED` events older than `OUTBOX_RETENTION_MS` (default 1 day) are deleted. `PENDING` and `PROCESSING` events never are.
  - **Streams:** each stream is trimmed with `XTRIM MINID` to the oldest entry still needed. Nothing at or after a group's smallest pending ID or its first undelivered entry is removed. Acknowledged entries are kept for `STREAM_RETENTION_MS` (default 1 hour). Streams without a consumer group are never trimmed. Redis is used only here; the step is skipped while Redis is down.
  - **Consumers:** removed with `XGROUP DELCONSUMER` only when all of these hold:
    - no pending entries;
    - idle longer than `STREAM_CONSUMER_RETENTION_MS`;
    - the worker row is `STOPPED`, gone, or silent for that long.

    Pending entries are re-checked right before the delete.
- **Known limits:**
  - A freed queue slot is noticed on the next capacity retry, so a saturated queue can sit idle for up to `WORKER_CAPACITY_RETRY_MAX_MS` between jobs. In the end-to-end smoke test, 6 one-second jobs at concurrency 2 took about 5.7s instead of the ideal 3s. Lower the max for latency, or later add a slot-freed notification.
  - Scheduled jobs start up to about `RECOVERY_INTERVAL_MS` + `OUTBOX_POLL_INTERVAL_MS` after their time; the smoke test measured about 1.7s late with 1s defaults.
- End to end (API, publisher, recovery and two workers, each a separate process) was verified: the limit held at 2 active jobs across both workers, a delayed job ran after its delay, a paused queue held a job for 3s and ran it on resume, a running 60s job was cancelled in under 1s (attempt `CANCELLED`), and cancelling a completed job returned `409`.
- Tests: `test/controls.test.js` covers scheduling accuracy and concurrent release, a pause racing a claim, resume re-announcement, every cancellation path (including a handler that ignores its signal), the concurrency limit under simultaneous claims and with two running worker loops, and retention boundaries for rows, stream entries and consumers.

## Sprint 6 — Dashboard and real-time visibility

**Goal:** Expose queue operations and job execution status. Divided into 3 incremental parts so each part stays small, testable, and easy to verify.

### Sprint 6A — Auth, App Shell, and Queues Management
- [x] Set up frontend routing, API client (JWT attach + 401 handling), and Login/Register pages.
- [x] Build main dashboard layout (sidebar/header, navigation between Queues and Workers, logout).
- [x] Build Queues page: list queues with search, status filter (`ACTIVE`, `PAUSED`, `ARCHIVED`), pagination, and empty/error states.
- [x] Add queue actions: create queue, edit queue, pause, and resume.

#### How it works (Sprint 6A)
- **Stack:** React 19 + Vite, React Router 7, and plain CSS with light/dark tokens (`src/index.css`). There is no state library: pages fetch from the API directly. Tests use Vitest, Testing Library and jsdom.
- **Run it:** start the API (`backend/api`: `npm run dev`), then in `frontend/` run `npm run dev` and open `http://localhost:5173`.
  - The Vite dev server proxies `/api` to `http://localhost:4000` (override with `VITE_API_PROXY_TARGET`), so the browser talks to a single origin.
  - For a separately hosted build, set `VITE_API_BASE_URL` (for example `https://api.example.com/api/v1`) and add that origin to the API's `CORS_ORIGIN`.
- **API client** (`src/api/client.js`):
  - Attaches `Authorization: Bearer <token>`.
  - Turns every failure into an `ApiError` with the API's `code`, `message` and `details`. Network failures get `NETWORK_ERROR`. `fieldErrors()` maps validation details to form fields.
  - A 401 on an authenticated request clears the token and ends the session. A 401 from login does not.
- **Session** (`src/auth/AuthContext.jsx`):
  - The token is kept in `localStorage`, falling back to memory if storage is blocked.
  - On load, `GET /auth/me` restores the user, so refreshing keeps the session while the token is valid.
  - Signed-out users are sent to `/login` and returned to the page they asked for, including its query string. An expired token shows "Your session has ended".
  - There is no refresh token: the user signs in again when `JWT_EXPIRES_IN` runs out.
- **Queues page:**
  - Search, status filter and page live in the URL (`/queues?status=PAUSED&search=mail&page=2`). Refreshing or sharing the link restores the same view from the API. Search is debounced by 300 ms.
  - Pause, resume and edit replace the row with the queue the API returned, so the UI only shows persisted state.
  - Create and edit validate on the client with the same rules as the server. Server errors such as `QUEUE_NAME_TAKEN` or validation details appear on the matching field.
  - Edit sends only the changed fields. Archiving is done through the edit dialog's status field.
- **Backend change:** `GET /queues` accepts `search` (case-insensitive substring match on the name, with `%` and `_` treated literally). It can be combined with `status`.
- **Workers page:** a placeholder until the workers endpoint arrives in 6B.
- **Tests:** `npm test` in `frontend/` runs 24 tests: the API client, form rules, auth flows (login redirect-back, register errors, session restore, logout, expiry mid-session), and the Queues page (filters in the URL, refresh restore, pagination, pause/resume, create/edit errors, empty/error states). On Windows, run them from PowerShell or cmd. From Git Bash, a lowercase drive letter in the working directory (`c:\`) makes Vitest load itself twice and fail with "failed to find the current suite".

### Sprint 6B — Jobs, Attempts, and Workers Visibility
- [x] Backend: add read-only `GET /api/v1/workers` endpoint to expose worker status, concurrency, active jobs, and last heartbeat.
- [x] Build Jobs page (per queue): list jobs with search, status filters, pagination, and empty/error states.
- [x] Add job actions: submit new job (payload JSON, delay/schedule, priority, max attempts, idempotency key) and cancel job (`WAITING`/`SCHEDULED`/`RETRYING` or cooperative `ACTIVE`).
- [x] Build Job Detail & Attempts view: inspect payload, result, error details, and full `job_attempts` timeline.
- [x] Build Workers page: inspect worker health (`RUNNING`, `DRAINING`, `UNHEALTHY`, `STOPPED`), active job count, and heartbeat timestamps.
- [x] Ensure refreshing any page restores the exact persisted state from API/PostgreSQL.

#### How it works (Sprint 6B)
- **`GET /api/v1/workers`** (authenticated, read-only): `?page&limit&status=RUNNING,UNHEALTHY`.
  - Live workers come first (anything not `STOPPED`), then the most recent heartbeat.
  - `heartbeatAgeMs` is computed with PostgreSQL `NOW()`, so the browser's clock doesn't affect it. `meta.statusCounts` gives counts per status over all workers.
  - **Visibility decision:** workers are shared infrastructure, so every signed-in user sees the list, including name, hostname, pid, status, capacity and heartbeat. What a worker consumes is filtered per caller: `consumesAllQueues` for `WORKER_QUEUES=*`, otherwise `queueIds` lists only the caller's own queues. Other tenants' queue IDs are never returned.
- **`GET /queues/:id/jobs?search=`** matches the job name case-insensitively (wildcards treated literally), or the exact job ID when the search is a UUID.
- **Routes:**
  - `/queues/:queueId/jobs`: search, status and page in the URL.
  - `/jobs/:jobId`: job detail.
  - `/workers`: status and page in the URL.

  Every page loads from the API on open and has a Refresh button, so a reload always shows persisted state. Live updates come in 6C.
- **Submit job:**
  - Name, with the built-in handlers suggested.
  - JSON-object payload, validated before sending.
  - When: now, after a delay in seconds (sent as `delayMs`), or at a local date and time (sent as an ISO `scheduledAt`).
  - Priority and max attempts, where blank means the queue default.
  - Idempotency key. Server errors such as `IDEMPOTENCY_KEY_CONFLICT` appear on the matching field.
- **Cancel:** available on the list and the detail page for `SCHEDULED`, `WAITING`, `RETRYING` and `ACTIVE` jobs, after a confirm prompt.
  - The row or page shows the job the API returned. `CANCELLED` means done.
  - An `ACTIVE` job shows "Cancelling…" with the time of the request until its handler returns, so a running job is never shown as stopped early.
- **Job detail:** summary, payload, result, last error, and the attempts timeline. Each attempt shows status, start and finish times, duration, worker, error code and message, and result. Error stacks are not exposed.
- **Workers page:** status tabs with counts, capacity bar (active / concurrency), heartbeat age, which queues the worker consumes, and start and stop times.
- Per CLAUDE.md, this increment added no tests. It was verified with `npm run build`, `npm run lint` and `node --check`.

### Sprint 6C — Real-time Updates (Socket.IO)
- [x] Backend: integrate Socket.IO on the API server (authenticated) and emit job/worker state change events **only after** state is persisted in PostgreSQL.
- [x] Frontend: connect `socket.io-client` to update queues, jobs, attempts, and worker health live without page refresh.
- [x] Keep Socket.IO strictly as an enhancement — reconnects/refreshes always fall back to API/PostgreSQL as the source of truth.

#### How it works (Sprint 6C)
- **Event source: PostgreSQL `NOTIFY` from triggers** (migration `20261128000008`). Triggers on `jobs`, `queues` and `workers` call `pg_notify('queueforge_events', …)`.
  - PostgreSQL delivers a notification only when the sending transaction commits, and drops it on rollback. So events can only describe committed state, whichever process wrote it: API, worker, recovery or publisher. No writer code changed.
  - What triggers an event:
    - jobs: insert, or a change of `status` or `cancel_requested_at`;
    - queues: any insert or update;
    - workers: insert, or a change of `status` or `active_jobs`.

    Lease renewals and heartbeats don't notify.
  - Payloads are small invalidation hints: `{ type, id, queueId?, status, activeJobs? }`, plus the owner's `userId` for routing only. Retention deletes don't notify.
- **API process** (`src/realtime/`):
  - `PgEventListener` holds one dedicated `LISTEN` connection, separate from the Sequelize pool, and reconnects with backoff.
  - After a reconnect it broadcasts `resync`, because notifications sent while it was disconnected are lost.
  - `createSocketServer` attaches Socket.IO to the HTTP server at `/socket.io`, with the same CORS origin as the API.
- **Socket auth and routing:**
  - The handshake requires `auth.token`, a valid access token checked like REST requests. The socket is disconnected when that token expires.
  - Job and queue events go only to the owner's room (`user:<id>`), and the `userId` is stripped before sending. Worker events go to every authenticated client.
  - Events are coalesced per room for 250 ms, latest state per entity, and sent as one `events` batch, so bursts (for example recovery releasing many jobs) stay cheap.
- **Clients never trust event contents as data.** They reload from the REST API, so ownership checks and serialization stay in one place, and the page always shows what PostgreSQL holds. Socket.IO can be down entirely and every page still works through load and Refresh.
- **Frontend** (`src/realtime/`):
  - `RealtimeProvider` connects while signed in. In development, the Vite dev server proxies `/socket.io` (with WebSocket upgrade). With an absolute `VITE_API_BASE_URL`, it connects to that origin.
  - `useLiveRefresh(match, refresh)` debounces matching events by 300 ms into one quiet reload (no dimming). Every subscriber reloads after a reconnect or a server `resync`.
  - What each page listens for:
    - Queues: any queue event.
    - Jobs: job events for this queue, and changes to the queue itself.
    - Job detail: events for this job (status, attempts, cancel progress).
    - Workers: worker events. Heartbeat ages advance locally between reloads.
  - The top bar shows the connection state: Live, Connecting, Reconnecting, or Live updates off.
- **Setup:** run `npm run db:migrate` in `backend/api`. The API refuses to start while migrations are pending.
- Per CLAUDE.md, this increment added no tests. It was verified with `npm run build`, `npm run lint` and `node --check`.

### Acceptance criteria
- [x] Users can inspect queues, jobs, attempts, and worker health.
- [x] Refreshing the dashboard restores the same persisted state.
- [x] Socket.IO is an enhancement, not the source of truth.

## Sprint 7 — Observability, testing, and production hardening

**Goal:** Validate correctness under failure and load. Divided into 3 incremental parts so each part stays focused and easy to verify.

### Sprint 7A — Observability & Health Checks
- [x] Add structured logs and correlation IDs across API, publisher, worker, and recovery.
- [x] Add metrics for queue depth, waiting age, execution duration, retries, failures, worker utilization, and publisher lag.
- [x] Add health/readiness endpoints (PostgreSQL & Redis connectivity checks).

#### How it works (Sprint 7A)

**Structured logs**
- All four processes write JSON lines with pino.
- Every line carries `service`, `role` (`api`, `publisher`, `worker`, `recovery`; taken from the entry script), `pid`, `hostname` and, when there is one, `correlationId`.
- Secrets are redacted: `authorization` and `cookie` headers, `password` and `token` fields.
- morgan was removed. The API writes one access line per request: method, path, route, status, duration and user ID. Health and metrics requests are logged at `debug`.

**Correlation IDs**
- The ID lives in an AsyncLocalStorage context (`src/observability/context.js`). The logger adds it to every line written inside that context, including lines from repositories, job handlers and lease timers.
- Where IDs come from:
  - **API request:** the caller's `X-Request-Id` if it is well formed (`[A-Za-z0-9._:-]`, up to 128 characters), otherwise a new UUID. It is returned in the `X-Request-Id` response header and as `error.requestId` in error bodies.
  - **Publisher cycle, recovery pass, retention pass:** a new ID each time.
  - **Worker stream entry:** the ID carried by the entry.
- **Across processes:** the ID that created an outbox event is saved on it in the new `outbox_events.correlation_id` column (migration `20261129000009`). The publisher copies it into the stream entry as the `correlationId` field, and the worker handles that entry under it.
- **Result:** a job's submit request, its publish failures and its worker attempt all log the same ID. Jobs released by the scheduler or after a retry carry the ID of the recovery pass that released them.

**Metrics**
Prometheus format via prom-client. Every process labels its metrics with `role` and includes Node process metrics (`queueforge_process_*`, `queueforge_nodejs_*`).

| Metric | Process | What it measures |
|---|---|---|
| `queueforge_http_request_duration_seconds{method,route,status_code}` | api | Request latency. In `route`, UUID path segments become `:id` and unmatched paths become `unmatched`, so labels stay bounded |
| `queueforge_queue_jobs{queue_id,status}` | api (from PostgreSQL) | Non-terminal jobs per queue. Queue depth is the `status="WAITING"` series |
| `queueforge_queue_oldest_waiting_age_seconds{queue_id}` | api (from PostgreSQL) | Waiting age: how long the oldest `WAITING` job has waited |
| `queueforge_workers{status}` | api (from PostgreSQL) | Number of registered workers in each status |
| `queueforge_cluster_worker_active_jobs`, `_capacity`, `_utilization_ratio` | api (from PostgreSQL) | Cluster-wide utilization: jobs running on serving workers (from heartbeats) against their total concurrency |
| `queueforge_outbox_events{status}`, `queueforge_outbox_oldest_unpublished_age_seconds` | api (from PostgreSQL) | Outbox backlog, i.e. publisher lag as seen from the database |
| `queueforge_cluster_metrics_up` | api | `0` when the PostgreSQL snapshot failed; the gauges above are then left out |
| `queueforge_outbox_events_total{result}` | publisher | Events `published`, `failed` (will be retried) or `lost` (claim taken over) |
| `queueforge_outbox_publish_lag_seconds` | publisher | Time from commit to stream entry: age at claim (PostgreSQL clock) plus local time since the claim, so clock skew doesn't distort it |
| `queueforge_job_attempts_total{queue_id,outcome}` | worker | Finished attempts. Retries are `outcome="retrying"`; failures are `failed` and `dead`. Other outcomes: `completed`, `cancelled`, `interrupted`, `lease_lost`, `fenced`, `persist_error` |
| `queueforge_job_execution_duration_seconds{queue_id,outcome}` | worker | Attempt duration, from claim to outcome |
| `queueforge_worker_stream_entries_total{outcome,acked}` | worker | Every stream entry handled, including discarded and deferred ones |
| `queueforge_worker_running_jobs`, `_concurrency`, `_utilization_ratio`, `_deferred_entries` | worker | Utilization of this worker |
| `queueforge_recovery_actions_total{action,next_status}` | recovery | `lease_recovered`, `scheduled_released`, `retry_released`, `worker_unhealthy` |
| `queueforge_retention_deleted_total{kind}` | recovery | Rows and stream data removed by retention |

- **Cluster gauges come from the API, not the workers.** They are computed from PostgreSQL at scrape time with four aggregate queries, so their values don't depend on which processes are scraped.
  - The snapshot is shared by every gauge in a scrape and reused for `METRICS_CACHE_MS` (default 5 s), so extra scrapers don't add database load.
  - Scrape one API instance for them.
  - Only non-terminal jobs are counted. Finished work is measured by the workers' counters.
- **Protecting `/metrics`:** set `METRICS_TOKEN` to require `Authorization: Bearer <token>`. Without it, keep `/metrics` off public networks.

**Health and readiness**

| Process | Liveness | Readiness | Critical checks | Reported only |
|---|---|---|---|---|
| API (on `PORT`) | `/api/v1/health/live` | `/api/v1/health/ready` | PostgreSQL | Redis, realtime listener |
| Publisher | `/health/live` | `/health/ready` | PostgreSQL, Redis (PING), publisher loop running | — |
| Worker | `/health/live` | `/health/ready` | PostgreSQL, Redis commands connection (PING), reader connection state, worker `RUNNING` | — |
| Recovery | `/health/live` | `/health/ready` | PostgreSQL, recovery loop running | Redis (only used for stream trimming) |

- **Liveness** never checks dependencies, so a brief database outage doesn't get every process restarted.
- **Readiness** returns `200` with status `ok`, or `degraded` when only a reported-only check fails. It returns `503` with `unavailable` when a critical check fails, and with `shutting_down` once a stop signal arrives, so load balancers drain the process first.
- **Check limits:** each check times out after `HEALTH_CHECK_TIMEOUT_MS` (default 2 s). Responses show only a short error code such as `NOT_CONNECTED`, `TIMEOUT` or `ECONNREFUSED`. The full error is logged once, when a check changes state.
- **The worker's reader connection** sits in a blocking `XREADGROUP`, so readiness checks only its connection state; the PING goes through the commands connection.
- **Ops server for the other processes:** the publisher, workers and recovery serve these endpoints on `OPS_PORT` (optional, unset by default). Give each process on a host its own port.
  - A worker starts its ops server before registering, so a port already in use fails at startup without leaving a worker row behind.
- `/api/v1/health` keeps its old response for compatibility.

**Setup**
- Run `npm run db:migrate` (migration 009).
- New environment variables: `OPS_PORT`, `OPS_HOST`, `METRICS_TOKEN`, `METRICS_CACHE_MS` and `HEALTH_CHECK_TIMEOUT_MS` (see `.env.example`).
- New dependency: `prom-client`. npm marks it deprecated in favour of `@prometheus-io/client` (same API); switching only changes the import in `src/observability/metrics.js`.

**Not covered yet**
- Per CLAUDE.md, this increment added no tests. It was verified with `node --check` and the migration only.
- The cluster snapshot queries have not been run through `EXPLAIN`; that is Sprint 7B.

### Sprint 7B — Testing, Load Testing & Query Tuning
> **Skipped for now** (decided before 7C). Still open; see the next-session checklist. Split into five parts (7B-1 to 7B-5) so each can be done and verified separately.

- [ ] Add unit, integration, end-to-end, race, and fault-injection tests (including Sprint 6B/6C coverage when requested).
- [ ] Load-test throughput, latency, recovery time, and database connection usage.
- [ ] Inspect critical queries with `EXPLAIN (ANALYZE, BUFFERS)` and tune indexes from measured plans.

#### Current coverage (baseline)
- **Backend** (`backend/api/test/`, about 123 cases): `auth`, `queues`, `jobs`, `outbox`, `worker`, `recovery` (crash windows), `controls` (scheduling, pause, cancel, concurrency, retention), `migrations`.
- **Frontend** (`frontend/src/**/*.test.*`): API client, queue form rules, auth pages, Queues page.
- **Not covered:**
  - the workers endpoint, jobs search, notify triggers and sockets (6B/6C);
  - correlation IDs, readiness and metrics (7A);
  - the dashboard module (`GET /dashboard/summary`, `/dashboard/queue-stats`, `/dashboard/throughput`) and `GET /jobs`;
  - the Jobs, Job detail and Workers pages, and the realtime hooks.

#### 7B-1 — Backend integration gaps
Write new test files that follow the existing `test/helpers.js` patterns. Run each one on its own with `node --import ./test/setup.js --test test/<file>.test.js`.
- [x] `test/workers.test.js`:
  - pagination and the status filter;
  - `meta.statusCounts` across all workers;
  - live workers listed first;
  - `heartbeatAgeMs` measured with the PostgreSQL clock;
  - **tenant filtering:** `queueIds` never contains another user's queue, and `consumesAllQueues` is set for `*`.
- [x] `test/jobs.test.js` (extend):
  - `search` matches names case-insensitively;
  - `%` and `_` are matched literally;
  - a UUID search matches the exact job ID;
  - `GET /jobs` returns only the caller's jobs and supports its filters.
- [x] `test/dashboard.test.js`:
  - summary, queue stats and throughput are scoped to the caller;
  - invalid parameters return validation errors;
  - empty accounts return zeros, not errors;
  - throughput buckets have the right boundaries.
- [x] `test/realtime.test.js`:
  - **Triggers:** these each notify:
    - a job insert;
    - a change to a job's `status` or `cancel_requested_at`;
    - any queue change;
    - a change to a worker's `status` or `active_jobs`.
  - **No notification:** heartbeats, lease renewals, rolled-back transactions and retention deletes stay silent.
  - **Listener:** `PgEventListener` reconnects after its connection is killed (`pg_terminate_backend`), then broadcasts `resync`.
  - **Socket auth:** missing, invalid or expired tokens are rejected, and the socket is disconnected when its token expires.
  - **Routing:** user A never receives user B's job or queue events, `userId` is stripped, and worker events reach everyone.
  - **Coalescing:** a burst within 250 ms arrives as one `events` batch carrying the latest state per entity.
- [x] `test/observability.test.js`:
  - **`X-Request-Id`:** a well-formed ID is echoed back; a malformed one is replaced with a UUID; the ID appears as `error.requestId`.
  - **Correlation:** the ID flows from the API request to `outbox_events.correlation_id`, then to the stream entry's `correlationId` field, then to the worker's log context.
  - **Readiness:** returns `ok`, `degraded`, `unavailable` and `shutting_down` with the right status codes, for the API and for one ops server.
  - **`/metrics`:**
    - `METRICS_TOKEN` is enforced;
    - UUID path segments become `:id`;
    - `queueforge_cluster_metrics_up` is `0` when the snapshot query fails.
  - **Log redaction:** `password`, `token` and `authorization` never appear in log output.

#### 7B-2 — Race and fault-injection tests
Already covered in `recovery.test.js` and `controls.test.js`:
- crash before claim, during execution, and before `XACK`;
- recovery racing a finishing worker;
- pause racing a claim;
- concurrency under simultaneous claims.

New scenarios:
- [ ] **Duplicate entries at volume:** XADD every event 3 times. Each job's handler should run once per successful claim, with one attempt row per claim.
- [ ] **Concurrent publishers:** run 3 publishers on 1,000 events. Every event reaches the stream at least once and is marked `PUBLISHED` once, with no stuck `PROCESSING` rows.
- [ ] **Redis outage mid-run:** cut the client off during publish and worker reads. Once Redis is back, nothing is lost and outbox attempt counts don't climb while it is down.
- [ ] **PostgreSQL error on the outcome write:** inject a failure on that write. The entry stays unacknowledged, and `XAUTOCLAIM` later completes it.
- [ ] **Cancel racing a claim**, with both orders forced. The result is either `CANCELLED` with no attempt, or `ACTIVE` with `cancel_requested_at` set. Never both.
- [ ] **Chaos run on the Compose stack (scripted, not in CI):**
  - Run `docker compose kill worker` mid-batch, then restart Redis.
  - Every job must end in a terminal state, and the invariant checker below must pass.
- [ ] **Invariant checker** (`scripts/check-invariants.js`, read-only SQL), run after every fault and load scenario:
  1. Every `ACTIVE` job has exactly one `RUNNING` attempt. No job has more than one.
  2. `attempts_made` equals the job's number of attempt rows.
  3. No queue has more `ACTIVE` jobs than its `concurrency`. Sample this during the run, not only at the end.
  4. Every `WAITING` job has an outbox event created at or after its last transition to `WAITING`.
  5. Terminal jobs have `locked_by` cleared and a `completed_at`.
  6. No `PROCESSING` outbox row is older than `OUTBOX_CLAIM_TIMEOUT_MS` once the publishers have settled.

#### 7B-3 — Frontend and end-to-end tests
- [ ] **Jobs page:** filters stored in the URL, search, pagination, and the cancel flow (an `ACTIVE` job shows "Cancelling…").
- [ ] **Submit-job form:**
  - JSON payload validation;
  - a delay in seconds is sent as `delayMs`, and a local date and time as an ISO `scheduledAt`;
  - blank fields fall back to the queue defaults;
  - an `IDEMPOTENCY_KEY_CONFLICT` error shows on the key field.
- [ ] **Job detail:** attempts timeline, result and error rendering, and error stacks never shown.
- [ ] **Workers page:** status tab counts, the capacity bar, and heartbeat age advancing between reloads.
- [ ] **Dashboard summary page:** empty, error and loaded states.
- [ ] **Realtime:**
  - `useLiveRefresh` debounces a burst into one reload, ignores non-matching events, and reloads on `resync` or reconnect;
  - the top-bar status shows each connection state.
- [ ] **Optional end-to-end** (Playwright against `docker compose --profile full`):
  1. Register, then create a queue.
  2. Submit `system.echo` and watch it reach `COMPLETED` live without a refresh.
  3. Submit `system.sleep`, cancel it, and see "Cancelling…" turn into `CANCELLED`.
  4. Pause the queue and submit a job: it stays `WAITING`. Resume, and it runs.

#### 7B-4 — Load tests
**Tooling:**
- Use k6 or a Node script built from `scripts/bulk-job.js`.
- First move that script's credentials, queue and counts into environment variables or arguments.
- Run against the Compose stack, and record the hardware, versions and every non-default setting.

| # | Scenario | Measure |
|---|---|---|
| L1 | Submission: `POST /queues/:id/jobs` at stepped rates (50 → 100 → 200 → 500 req/s) | p50/p95/p99 latency, error rate, rate at which p99 > 500 ms, Sequelize pool waits |
| L2 | End-to-end: 10k `system.echo` jobs with 2, 4 and 8 workers | Completed jobs/s, submit→complete latency (`completed_at - created_at`), `queueforge_outbox_publish_lag_seconds`, worker utilization |
| L3 | One hot queue with `concurrency` = 2, 10 and 50 | Cost of serializing claims, idle gap from `WORKER_CAPACITY_RETRY_MAX_MS`, lock waits on the queue row |
| L4 | Recovery time: kill a worker holding N active jobs | Time until every job runs again. Expect about lease duration + `RECOVERY_INTERVAL_MS` |
| L5 | Backlog drain: 100k `WAITING` jobs, workers start cold. Then a 60 s Redis outage during the drain | Drain rate, outbox backlog peak, time to catch up after Redis returns, invariant checker passes |
| L6 | Scheduled burst: 10k jobs with the same `scheduledAt` | How late the release starts and ends, size of the recovery transaction |
| L7 | Read paths at about 1M rows in `jobs`: `/metrics`, `/dashboard/*`, `GET /queues/:id/jobs?search=` | p95 latency, effect of `METRICS_CACHE_MS` |

- **Connection usage:**
  - Sample `pg_stat_activity` (count by `application_name` and `state`) throughout each run.
  - Check the budget: the sum of every process's pool max, plus the API's `LISTEN` connection, must stay below `max_connections` at the planned replica counts.
- **Recording:** write each run to `docs/load-test-results.md` with:
  - environment and configuration;
  - results;
  - a note on the bottleneck seen: CPU, PostgreSQL locks, Redis, or the pool.

#### 7B-5 — Query tuning
**Method:**
1. Seed realistic data (about 1M jobs, about 90% terminal, about 3M attempts) and enable `pg_stat_statements`.
2. Run `EXPLAIN (ANALYZE, BUFFERS)` on each query below.
3. Record the plan before and after any change.
4. Add indexes **only through migrations**.
5. During L2 and L7, cross-check the top queries by total time in `pg_stat_statements`.

| Hot query | Watch for |
|---|---|
| Claim: queue-row `FOR NO KEY UPDATE`, count of `ACTIVE` jobs, job update with attempt insert | Count must use an index on `(queue_id, status)`; lock hold time |
| Outbox claim (`FOR UPDATE SKIP LOCKED`, due `PENDING` or abandoned `PROCESSING` rows) | Index on status and due time; no seq scan once many rows are `PUBLISHED` |
| Recovery: expired leases, due `RETRYING`, due `SCHEDULED` | Partial indexes on status and time |
| Worker cancel poll | Uses the Sprint 5 partial index |
| Retention deletes (jobs, outbox) | Batch delete cost, FK cascade into `job_attempts` (`job_id` index) |
| Jobs list: status filter, `ILIKE` search, `COUNT` for pagination | Seq scan on search. Consider `pg_trgm` only if measured slow; pagination count cost |
| Cluster metrics snapshot (4 aggregates) | Aggregates over non-terminal jobs only |
| Dashboard summary, queue stats, throughput | Throughput's time-bucket scan on `completed_at`; per-user scoping join |
| Workers list | Trivial at expected sizes; confirm only |

#### Acceptance criteria (7B)
- [ ] New backend and frontend test files pass locally (one file at a time) and in CI.
- [ ] The invariant checker passes after every fault scenario and load run.
- [ ] L1–L7 results are recorded in `docs/load-test-results.md`, including environment and bottleneck notes.
- [ ] Every hot query has a recorded plan. Hot paths at 1M rows don't seq-scan `jobs`, and every new index has a migration and before/after numbers.
- [ ] Known limits (Sprint 5) are updated with measured values.

### Sprint 7C — Docker Compose, CI & Production Runbooks
- [x] Add Docker Compose services for API, publisher, recovery (scheduler), workers, frontend, PostgreSQL, and Redis.
- [x] Add CI checks for linting, tests, and migration validation against a fresh database.
- [x] Document environment variables, setup, migrations, deployment, backup/restore, and recovery runbooks.

#### How it works (Sprint 7C)

**Docker Compose** (`docker-compose.yml`)
- `docker compose up -d` still starts Redis only, for local development. The full stack is in the `full` profile: `docker compose --profile full up -d --build`.
- Settings come from the root `.env` (`.env.example`). `JWT_SECRET` is required.
- **Services:**
  - `postgres` 17: host port 5433, so it doesn't clash with a local server.
  - `redis` 7.
  - `migrate`: one-shot; every backend service waits for it to complete.
  - `api`.
  - `publisher`, `recovery`.
  - `worker`: `WORKER_REPLICAS`, 2 by default.
  - `frontend`: nginx on port 8080.
- **Health checks:** each backend container is checked through its 7A readiness endpoint. The publisher, worker and recovery containers serve it on `OPS_PORT` 9464.
- **Shutdown:** workers get `stop_grace_period: 35s`, which is longer than the 20 s handler grace.
- **Backend image** (`backend/api/Dockerfile`): one image for all roles, selected by `command`.
  - Built on `node:24-bookworm-slim`, so argon2's prebuilt binary is used and no compiler is needed.
  - Production dependencies only; runs as the `node` user.
  - Node runs as PID 1, so SIGTERM reaches the shutdown handlers.
- **Frontend image** (`frontend/Dockerfile`, `frontend/nginx.conf`): a Vite build served by nginx.
  - nginx proxies `/api` and `/socket.io` (with WebSocket upgrade) to `api:4000`, so the dashboard uses `/api/v1` from the same origin.
  - nginx passes on the caller's `X-Request-Id`, or generates one, so the correlation ID starts at the edge.
  - Client-side routes fall back to `index.html`, and hashed assets are cached as immutable.
- **Settings change:** `env.js` now treats an empty variable as unset. Compose passes unset optional settings, such as `METRICS_TOKEN`, as empty strings.
- **Git:** a root `.gitignore` keeps the root `.env` out of git.

**CI** (`.github/workflows/ci.yml`, on pushes to `main` and on pull requests)
- **Backend job**, with PostgreSQL 17 and Redis 7 service containers:
  1. `npm run check:syntax`: `node --check` on every file. The backend has no ESLint yet.
  2. Migrations applied to the fresh, empty database.
  3. A full rollback (`db:migrate:undo:all`), then a re-apply.
  4. `npm test`. CI runs the whole suite; the CLAUDE.md limit on running tests applies only to local agent sessions.
- **Frontend job:** `npm run lint`, `npm test` (Vitest) and `npm run build`.
- **Docker job:** `docker compose --profile full config` and `build`.

**Docs:** `docs/operations.md` covers:
- every environment variable;
- setup in Docker and for local development;
- migrations and deployment, with process table, probes, rollout order, shutdown and a security checklist;
- PostgreSQL backup and restore;
- recovery runbooks:
  - waiting jobs that never start;
  - growing publisher lag;
  - Redis data lost (with the re-announce SQL);
  - jobs stuck ACTIVE;
  - unhealthy workers;
  - DEAD and FAILED jobs;
  - database outages;
  - Redis outages.

**Not verified yet**
- Per CLAUDE.md, nothing was run apart from `node --check`. Specifically:
  - the images have not been built;
  - the stack has not been started;
  - the CI workflow has not run.
- The first push or pull request will exercise CI. Run `docker compose --profile full up -d --build` locally to confirm the stack starts.

### Acceptance criteria
- [ ] A clean environment can be started from documented instructions. *(Documented; not yet demonstrated.)*
- [ ] CI passes against a fresh database. *(Workflow added; not yet run.)*
- [ ] Failure and load-test results are recorded. *(Sprint 7B, skipped.)*
- [ ] Deployment and recovery procedures are reproducible. *(Documented in `docs/operations.md`; not yet rehearsed.)*

---

## Recommended next-session checklist

1. [x] Sprint 7A: structured logs with correlation IDs, Prometheus metrics, and health/readiness for every process.
2. [ ] Sprint 7B-1 / 7B-3: tests for the deferred Sprint 6B/6C/7A features and the dashboard module, backend and frontend.
3. [ ] Sprint 7B-2: fault-injection scenarios and `scripts/check-invariants.js`.
4. [ ] Sprint 7B-4 / 7B-5: load tests L1–L7, and `EXPLAIN (ANALYZE, BUFFERS)` on the hot queries, including the 7A cluster metrics snapshot.
5. [x] Sprint 7C: Docker Compose for every process, using the 7A readiness endpoints as healthchecks; CI; runbooks (`docs/operations.md`).
6. [ ] Demonstrate 7C:
   - Bring up `docker compose --profile full up -d --build` from a clean checkout.
   - Watch the first CI run.
   - Rehearse a backup and restore.
7. [ ] Optional: ESLint for the backend; CI currently runs a syntax check only.
8. [ ] Optional: per-queue job counts by status on the Queues page.

## Definition of done for each sprint

- [ ] Relevant automated tests pass.
- [ ] Database changes are represented by migrations.
- [ ] Authorization and ownership checks are enforced server-side.
- [ ] Errors and logs are actionable and do not expose secrets.
- [ ] Documentation is updated when setup or behavior changes.
- [ ] Acceptance criteria are demonstrated locally.

## Architecture invariants

- PostgreSQL is the source of truth for persisted job state.
- Redis Streams transports work notifications; a stream entry does not grant execution ownership.
- Delivery is at-least-once, not exactly-once.
- Persist durable state before acknowledging a Redis stream entry.
- Use atomic claims and lease/fencing checks to prevent stale or concurrent workers from corrupting job state.
- Keep API and worker process roles independently runnable while sharing one codebase initially.

import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Ban, RefreshCw } from 'lucide-react'
import { jobsApi, queuesApi } from '../../api/endpoints.js'
import { CopyButton, JsonPanel } from '../../components/CodeBlock.jsx'
import { ConfirmDialog } from '../../components/ConfirmDialog.jsx'
import { useToast } from '../../components/Toasts.jsx'
import { EmptyState, ErrorState, Spinner, StatusBadge } from '../../components/ui.jsx'
import { useApiQuery } from '../../hooks/useApiQuery.js'
import { useLiveRefresh } from '../../realtime/useLiveRefresh.js'
import { formatDuration, formatTimestamp, shortId } from '../../utils/format.js'
import { cancelMessage, canCancel, isCancelling } from './jobConstants.js'

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'DEAD', 'CANCELLED'])
const between = (from, to) => (from && to ? Math.max(0, Date.parse(to) - Date.parse(from)) : null)

const workerLabel = (attempt) =>
  attempt.worker
    ? `${attempt.worker.hostname} · pid ${attempt.worker.processId}`
    : attempt.workerId
      ? `Worker ${shortId(attempt.workerId)}`
      : 'Unknown worker'

const FINAL = {
  COMPLETED: { title: 'Completed', tone: 'success' },
  FAILED: { title: 'Failed', tone: 'danger' },
  DEAD: { title: 'Dead: no attempts left', tone: 'danger' },
  CANCELLED: { title: 'Cancelled', tone: 'neutral' },
}

/**
 * Lifecycle events built only from stored data: creation, each attempt
 * (start, end, worker, error), cancel request, retry/schedule times, and the
 * final state. Steps without a stored timestamp are shown without one.
 */
function lifecycle(job) {
  const events = [{ key: 'created', title: 'Created', time: job.createdAt, tone: 'neutral' }]
  const attempts = job.attempts ?? []

  attempts.forEach((a, i) => {
    events.push({
      key: `attempt-${a.id}`,
      title: `Attempt ${a.attemptNumber}`,
      badge: a.status,
      time: a.startedAt,
      tone: { SUCCEEDED: 'success', FAILED: 'danger', RUNNING: 'info', INTERRUPTED: 'warning' }[a.status] ?? 'neutral',
      lines: [
        workerLabel(a),
        a.finishedAt ? `Ran ${formatDuration(a.durationMs ?? between(a.startedAt, a.finishedAt))}` : 'Running now',
      ],
      error: a.errorCode || a.errorMessage ? { code: a.errorCode, message: a.errorMessage } : null,
      pending: a.status === 'RUNNING',
    })
    const next = attempts[i + 1]
    if (next && a.status !== 'SUCCEEDED') {
      events.push({
        key: `retry-${a.id}`,
        title: a.status === 'INTERRUPTED' ? 'Recovered and requeued' : 'Retried after backoff',
        tone: 'warning',
        minor: true,
      })
    }
  })

  if (job.cancelRequestedAt) {
    events.push({ key: 'cancel', title: 'Cancellation requested', time: job.cancelRequestedAt, tone: 'warning' })
  }

  if (TERMINAL.has(job.status)) {
    const final = FINAL[job.status]
    events.push({ key: 'final', title: final.title, time: job.completedAt, tone: final.tone, final: true })
  } else if (job.status === 'RETRYING') {
    events.push({ key: 'next', title: 'Next retry', time: job.scheduledAt, tone: 'warning', pending: true })
  } else if (job.status === 'SCHEDULED') {
    events.push({ key: 'next', title: 'Scheduled to run', time: job.scheduledAt, tone: 'sched', pending: true })
  } else if (job.status === 'WAITING') {
    events.push({ key: 'next', title: 'Waiting for a worker', tone: 'neutral', pending: true })
  }
  return events
}

function Timeline({ job }) {
  return (
    <ol className="lifecycle">
      {lifecycle(job).map((e) => (
        <li
          key={e.key}
          className={`lc-item lc-${e.tone}${e.pending ? ' lc-pending' : ''}${e.minor ? ' lc-minor' : ''}${e.final ? ' lc-final' : ''}`}
        >
          <span className="lc-dot" aria-hidden="true" />
          <div className="lc-body">
            <div className="lc-head">
              <span className="lc-title">{e.title}</span>
              {e.badge && <StatusBadge status={e.badge} />}
              {e.time && (
                <time className="lc-time" dateTime={e.time}>
                  {formatTimestamp(e.time)}
                </time>
              )}
            </div>
            {e.lines && (
              <div className="lc-lines">
                {e.lines.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </div>
            )}
            {e.error && (
              <div className="lc-error">
                {e.error.code && <span className="mono lc-error-code">{e.error.code}</span>}
                {e.error.message && <p>{e.error.message}</p>}
              </div>
            )}
          </div>
        </li>
      ))}
    </ol>
  )
}

function Fact({ label, children, mono = false }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  )
}

function AttemptsTable({ attempts }) {
  if (!attempts?.length) {
    return <p className="card-empty">No attempts yet. The job hasn’t been picked up by a worker.</p>
  }
  return (
    <div className="table-scroll">
      <table className="table table-flush">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Status</th>
            <th scope="col">Worker</th>
            <th scope="col">Started</th>
            <th scope="col">Finished</th>
            <th scope="col" className="num">
              Duration
            </th>
            <th scope="col">Error</th>
          </tr>
        </thead>
        <tbody>
          {attempts.map((a) => (
            <tr key={a.id}>
              <td className="mono">{a.attemptNumber}</td>
              <td>
                <StatusBadge status={a.status} />
              </td>
              <td className="mono cell-sub nowrap" title={a.workerId ?? undefined}>
                {workerLabel(a)}
              </td>
              <td className="cell-sub nowrap">{formatTimestamp(a.startedAt)}</td>
              <td className="cell-sub nowrap">{a.finishedAt ? formatTimestamp(a.finishedAt) : 'Running'}</td>
              <td className="num mono">{formatDuration(a.durationMs ?? between(a.startedAt, a.finishedAt))}</td>
              <td className="error-cell mono" title={a.errorMessage ?? ''}>
                {a.errorCode || a.errorMessage ? [a.errorCode, a.errorMessage].filter(Boolean).join(': ') : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** One job: overview, lifecycle, attempts, payload, result and last error. */
export function JobDetailPage() {
  const { jobId } = useParams()
  const toast = useToast()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const job = useApiQuery(`job:${jobId}`, (signal) => jobsApi.get(jobId, { signal }))
  const queueId = job.data?.queueId
  const queue = useApiQuery(`queue:${queueId ?? ''}`, (signal) =>
    queueId ? queuesApi.get(queueId, { signal }) : Promise.resolve({ data: null })
  )

  // Live updates: any change of this job (status, attempts, cancel progress).
  useLiveRefresh((e) => e.type === 'job' && e.id === jobId, job.refresh)

  const cancel = async () => {
    setBusy(true)
    try {
      const res = await jobsApi.cancel(job.data.id)
      // The cancel response has no attempts; keep the ones already loaded.
      job.setData((current) => ({ ...res.data, attempts: current.attempts }))
      toast.success(cancelMessage(res.data))
      job.refresh()
    } catch (err) {
      toast.error(err.message)
      job.reload()
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  if (job.error) {
    return job.error.status === 404 || job.error.status === 400 ? (
      <EmptyState title="Job not found" action={<Link to="/jobs">Back to jobs</Link>}>
        It doesn’t exist, was removed by retention, or isn’t yours.
      </EmptyState>
    ) : (
      <ErrorState error={job.error} onRetry={job.reload} />
    )
  }
  if (!job.data) return <Spinner label="Loading job…" />

  const j = job.data
  const queueName = queue.data?.name
  const lastAttempt = j.attempts?.at(-1)
  const finalError = j.lastError

  return (
    <section className={`job-detail${job.loading ? ' is-refreshing' : ''}`}>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/jobs">Jobs</Link> <span aria-hidden="true">/</span>{' '}
        <Link to={`/queues/${j.queueId}/jobs`}>{queueName ?? 'Queue'}</Link> <span aria-hidden="true">/</span>{' '}
        <span className="mono">{shortId(j.id)}</span>
      </nav>

      <div className="page-header">
        <div className="job-title">
          <h1 className="title-with-badge">
            <span className="mono">{j.name}</span> <StatusBadge status={j.status} />
          </h1>
          <p className="job-id-row">
            <span className="mono">{j.id}</span>
            <CopyButton text={j.id} label="Copy ID" />
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="button" onClick={job.reload} disabled={job.loading}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {canCancel(j) && (
            <button type="button" className="button button-danger" onClick={() => setConfirming(true)} disabled={busy}>
              <Ban size={14} aria-hidden="true" />
              {j.status === 'ACTIVE' ? 'Request cancel' : 'Cancel job'}
            </button>
          )}
        </div>
      </div>

      {isCancelling(j) && (
        <p className="alert alert-info">
          Cancellation requested {formatTimestamp(j.cancelRequestedAt)}. The job stays active until its handler returns.
        </p>
      )}

      <section className="card card-flush" aria-labelledby="job-overview-title">
        <div className="card-head">
          <h2 id="job-overview-title">Overview</h2>
        </div>
        <dl className="facts">
          <Fact label="Queue">
            <Link to={`/queues/${j.queueId}/jobs`} className="cell-link">
              {queueName ?? shortId(j.queueId)}
            </Link>
          </Fact>
          <Fact label="Attempts">
            {j.attemptsMade} of {j.maxAttempts}
          </Fact>
          <Fact label="Priority">{j.priority}</Fact>
          <Fact label="Created">{formatTimestamp(j.createdAt)}</Fact>
          {j.scheduledAt && (
            <Fact label={j.status === 'RETRYING' ? 'Next retry' : 'Scheduled for'}>{formatTimestamp(j.scheduledAt)}</Fact>
          )}
          <Fact label="Last started">{formatTimestamp(j.startedAt)}</Fact>
          <Fact label="Finished">{formatTimestamp(j.completedAt)}</Fact>
          <Fact label="Last run">{formatDuration(between(j.startedAt, j.completedAt))}</Fact>
          <Fact label="Total time">{formatDuration(between(j.createdAt, j.completedAt))}</Fact>
          <Fact label="Last worker" mono>
            {lastAttempt ? workerLabel(lastAttempt) : '—'}
          </Fact>
          <Fact label="Idempotency key" mono>
            {j.idempotencyKey ?? '—'}
          </Fact>
        </dl>
      </section>

      {finalError && (
        <section className="card error-panel" aria-labelledby="job-error-title">
          <div className="error-panel-head">
            <h2 id="job-error-title">Last error</h2>
            {finalError.code && <span className="mono error-code">{finalError.code}</span>}
            {finalError.attempt && <span className="muted-cell">attempt {finalError.attempt}</span>}
            <CopyButton text={[finalError.code, finalError.message].filter(Boolean).join(': ')} label="Copy error" />
          </div>
          <p className="error-message mono">{finalError.message}</p>
        </section>
      )}

      <div className="job-grid">
        <section className="card card-flush" aria-labelledby="job-lifecycle-title">
          <div className="card-head">
            <div>
              <h2 id="job-lifecycle-title">Lifecycle</h2>
              <p className="card-sub">From stored timestamps only</p>
            </div>
          </div>
          <Timeline job={j} />
        </section>

        <div className="job-data">
          <JsonPanel title="Payload" value={j.payload} />
          <JsonPanel
            title="Result"
            value={j.result}
            empty={j.status === 'COMPLETED' ? 'The handler returned no result.' : 'No result yet.'}
          />
        </div>
      </div>

      <section className="card card-flush" aria-labelledby="job-attempts-title">
        <div className="card-head">
          <h2 id="job-attempts-title">Attempts</h2>
          <span className="card-sub">
            {j.attemptsMade} of {j.maxAttempts} used
          </span>
        </div>
        <AttemptsTable attempts={j.attempts} />
      </section>

      {confirming && (
        <ConfirmDialog
          title={j.status === 'ACTIVE' ? 'Request cancellation?' : 'Cancel this job?'}
          confirmLabel={j.status === 'ACTIVE' ? 'Request cancel' : 'Cancel job'}
          danger
          busy={busy}
          onConfirm={cancel}
          onClose={() => setConfirming(false)}
        >
          {j.status === 'ACTIVE'
            ? 'The job is running. Its handler is asked to stop, and the job is cancelled once it returns.'
            : 'The job will not run.'}
        </ConfirmDialog>
      )}
    </section>
  )
}

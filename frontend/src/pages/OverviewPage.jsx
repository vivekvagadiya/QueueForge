import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CircleCheck, CircleX, Clock, Cpu, Layers, Loader, RefreshCw } from 'lucide-react'
import { dashboardApi, queuesApi, workersApi } from '../api/endpoints.js'
import { ConfirmDialog } from '../components/ConfirmDialog.jsx'
import { ThroughputChart } from '../components/ThroughputChart.jsx'
import { useToast } from '../components/Toasts.jsx'
import { EmptyState, ErrorState, Spinner, StatusBadge } from '../components/ui.jsx'
import { useApiQuery } from '../hooks/useApiQuery.js'
import { usePolling } from '../hooks/usePolling.js'
import { useLiveRefresh } from '../realtime/useLiveRefresh.js'
import { formatAge, shortId } from '../utils/format.js'

const WINDOWS = [
  { value: '15m', label: '15m' },
  { value: '1h', label: '1h' },
  { value: '24h', label: '24h' },
]
const fmt = (n) => (n ?? 0).toLocaleString()
const timeOf = (ms) => (ms ? new Date(ms).toLocaleTimeString() : '—')

function Kpi({ icon: Icon, label, value, detail, tone = 'neutral' }) {
  return (
    <div className={`kpi kpi-${tone}`}>
      <div className="kpi-head">
        <span>{label}</span>
        <span className="kpi-icon" aria-hidden="true">
          <Icon size={15} />
        </span>
      </div>
      <div className="kpi-value">{value}</div>
      <div className="kpi-detail">{detail}</div>
    </div>
  )
}

function KpiRow({ summary }) {
  const jobs = summary.jobs.byStatus
  const queues = summary.queues.byStatus
  const workers = summary.workers
  const w = workers.byStatus
  const failed = jobs.FAILED + jobs.DEAD
  const workerIssues = [w.UNHEALTHY && `${w.UNHEALTHY} unhealthy`, w.DRAINING && `${w.DRAINING} draining`].filter(Boolean)

  return (
    <section className="kpi-grid" aria-label="Key numbers">
      <Kpi
        icon={Layers}
        label="Queues"
        value={fmt(summary.queues.total - queues.ARCHIVED)}
        detail={`${queues.ACTIVE} active · ${queues.PAUSED} paused`}
      />
      <Kpi
        icon={Clock}
        label="Waiting"
        value={fmt(jobs.WAITING)}
        detail={`${fmt(jobs.SCHEDULED + jobs.RETRYING)} scheduled or retrying`}
      />
      <Kpi
        icon={Loader}
        label="Active"
        tone="info"
        value={fmt(jobs.ACTIVE)}
        detail={`${workers.activeJobs} / ${workers.concurrency} worker slots busy`}
      />
      <Kpi icon={CircleCheck} label="Completed" tone="success" value={fmt(jobs.COMPLETED)} detail="Within the retention window" />
      <Kpi
        icon={CircleX}
        label="Failed"
        tone={failed > 0 ? 'danger' : 'neutral'}
        value={fmt(failed)}
        detail={`${fmt(jobs.DEAD)} dead · ${fmt(jobs.RETRYING)} retrying`}
      />
      <Kpi
        icon={Cpu}
        label="Workers running"
        tone={w.UNHEALTHY > 0 ? 'warning' : w.RUNNING > 0 ? 'success' : 'neutral'}
        value={fmt(w.RUNNING)}
        detail={workerIssues.length ? workerIssues.join(' · ') : w.RUNNING > 0 ? 'All healthy' : 'No running workers'}
      />
    </section>
  )
}

function ThroughputCard() {
  const [win, setWin] = useState('1h')
  const query = useApiQuery(`throughput:${win}`, (signal) => dashboardApi.throughput(win, { signal }))
  // Finished jobs move the bars; buckets also roll over with time, so poll too.
  useLiveRefresh((e) => e.type === 'job', query.refresh, { delayMs: 3000 })
  usePolling(query.refresh, 15_000)

  const data = query.data
  const totals = data?.totals
  const finished = totals ? totals.completed + totals.failed : 0
  const failureRate = finished > 0 ? (totals.failed / finished) * 100 : null
  const per = data?.bucketSeconds === 60 ? 'minute' : '30 minutes'

  return (
    <section className="card card-flush" aria-labelledby="throughput-title">
      <div className="card-head">
        <div>
          <h2 id="throughput-title">Throughput</h2>
          <p className="card-sub">Jobs finished and submitted per {per}</p>
        </div>
        <div className="segmented" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button
              key={w.value}
              type="button"
              className={win === w.value ? 'active' : ''}
              aria-pressed={win === w.value}
              onClick={() => setWin(w.value)}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      {query.error && !data ? (
        <div className="card-body">
          <ErrorState error={query.error} onRetry={query.reload} />
        </div>
      ) : !data ? (
        <Spinner label="Loading throughput…" />
      ) : (
        <div className={query.loading ? 'is-refreshing' : ''}>
          <dl className="tp-totals">
            <div>
              <dt>
                <span className="swatch swatch-completed" aria-hidden="true" />
                Completed
              </dt>
              <dd>{fmt(totals.completed)}</dd>
            </div>
            <div>
              <dt>
                <span className="swatch swatch-failed" aria-hidden="true" />
                Failed
              </dt>
              <dd>{fmt(totals.failed)}</dd>
            </div>
            <div>
              <dt>
                <span className="swatch swatch-submitted" aria-hidden="true" />
                Submitted
              </dt>
              <dd>{fmt(totals.submitted)}</dd>
            </div>
            <div>
              <dt>Failure rate</dt>
              <dd className={failureRate > 5 ? 'text-danger' : ''}>{failureRate === null ? '—' : `${failureRate.toFixed(1)}%`}</dd>
            </div>
          </dl>
          <ThroughputChart points={data.points} bucketSeconds={data.bucketSeconds} />
          {finished === 0 && totals.submitted === 0 && <p className="chart-empty">No jobs were submitted or finished in this window.</p>}
        </div>
      )}
    </section>
  )
}

function QueuesCard({ queues, onChanged }) {
  const toast = useToast()
  const [confirming, setConfirming] = useState(null)
  const [busyId, setBusyId] = useState(null)

  const setPaused = async (queue, pause) => {
    setBusyId(queue.id)
    try {
      await (pause ? queuesApi.pause(queue.id) : queuesApi.resume(queue.id))
      toast.success(pause ? `Paused ${queue.name}` : `Resumed ${queue.name}`)
      onChanged()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBusyId(null)
      setConfirming(null)
    }
  }

  return (
    <section className="card card-flush overview-queues" aria-labelledby="ov-queues-title">
      <div className="card-head">
        <h2 id="ov-queues-title">Queues</h2>
        <Link to="/queues" className="card-link">
          View all
        </Link>
      </div>
      {queues.length === 0 ? (
        <p className="card-empty">No active or paused queues.</p>
      ) : (
        <div className="table-scroll">
          <table className="table table-flush">
            <thead>
              <tr>
                <th>Queue</th>
                <th>Status</th>
                <th className="num">Waiting</th>
                <th className="num">Active</th>
                <th className="num">Completed</th>
                <th className="num">Failed</th>
                <th className="num">Concurrency</th>
                <th className="actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {queues.map((q) => (
                <tr key={q.id}>
                  <td>
                    <Link to={`/queues/${q.id}/jobs`} className="cell-title">
                      {q.name}
                    </Link>
                  </td>
                  <td>
                    <StatusBadge status={q.status} />
                  </td>
                  <td className="num mono">{fmt(q.counts.waiting)}</td>
                  <td className="num mono">{fmt(q.counts.active)}</td>
                  <td className="num mono">{fmt(q.counts.completed)}</td>
                  <td className={`num mono${q.counts.failed > 0 ? ' text-danger' : ''}`}>{fmt(q.counts.failed)}</td>
                  <td className="num mono muted-cell">{q.concurrency}</td>
                  <td className="actions">
                    {q.status === 'ACTIVE' ? (
                      <button
                        type="button"
                        className="button button-small"
                        disabled={busyId === q.id}
                        onClick={() => setConfirming(q)}
                      >
                        Pause
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="button button-small"
                        disabled={busyId === q.id}
                        onClick={() => setPaused(q, false)}
                      >
                        Resume
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {confirming && (
        <ConfirmDialog
          title={`Pause ${confirming.name}?`}
          confirmLabel="Pause queue"
          busy={busyId === confirming.id}
          onConfirm={() => setPaused(confirming, true)}
          onClose={() => setConfirming(null)}
        >
          Workers stop picking up new jobs from this queue. Jobs already running finish normally, and waiting jobs stay
          queued until you resume it.
        </ConfirmDialog>
      )}
    </section>
  )
}

function WorkersCard() {
  const query = useApiQuery('overview-workers', (signal) => workersApi.list({ page: 1, limit: 5 }, { signal }))
  useLiveRefresh((e) => e.type === 'worker', query.refresh, { delayMs: 1000 })
  usePolling(query.refresh, 15_000)
  const rows = query.data ?? []

  return (
    <section className="card card-flush overview-workers" aria-labelledby="ov-workers-title">
      <div className="card-head">
        <h2 id="ov-workers-title">Workers</h2>
        <Link to="/workers" className="card-link">
          View all
        </Link>
      </div>
      {query.error && !query.data ? (
        <div className="card-body">
          <ErrorState error={query.error} onRetry={query.reload} />
        </div>
      ) : !query.data ? (
        <Spinner label="Loading workers…" />
      ) : rows.length === 0 ? (
        <p className="card-empty">
          No workers registered. Start one with <code className="mono">npm run worker</code>.
        </p>
      ) : (
        <ul className="worker-list">
          {rows.map((w) => {
            const pct = w.concurrency > 0 ? Math.min(100, Math.round((w.activeJobs / w.concurrency) * 100)) : 0
            return (
              <li key={w.id}>
                <div className="worker-main">
                  <span className="mono worker-host">
                    {w.hostname} <span className="muted-cell">pid {w.processId}</span>
                  </span>
                  <span className="worker-meta">
                    <span className="capacity-bar" aria-hidden="true">
                      <span style={{ width: `${pct}%` }} />
                    </span>
                    {w.activeJobs}/{w.concurrency} slots · heartbeat {formatAge(w.heartbeatAgeMs)}
                  </span>
                </div>
                <StatusBadge status={w.status} />
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function FailuresCard({ jobs, receivedAt }) {
  return (
    <section className="card card-flush" aria-labelledby="ov-failures-title">
      <div className="card-head">
        <div>
          <h2 id="ov-failures-title">Recent failures</h2>
          <p className="card-sub">Latest failed, dead and retrying jobs</p>
        </div>
      </div>
      {jobs.length === 0 ? (
        <p className="card-empty">No failed or retrying jobs.</p>
      ) : (
        <div className="table-scroll">
          <table className="table table-flush">
            <thead>
              <tr>
                <th>Job</th>
                <th>Queue</th>
                <th>Status</th>
                <th>Last error</th>
                <th className="num">Attempts</th>
                <th className="num">Updated</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}>
                  <td>
                    <Link to={`/jobs/${j.id}`} className="cell-title mono" title={j.id}>
                      {shortId(j.id)}
                    </Link>
                    <div className="cell-sub mono">{j.name}</div>
                  </td>
                  <td>
                    <Link to={`/queues/${j.queueId}/jobs`} className="cell-link">
                      {j.queueName}
                    </Link>
                  </td>
                  <td>
                    <StatusBadge status={j.status} />
                  </td>
                  <td className="error-cell mono" title={j.lastError?.message ?? ''}>
                    {j.lastError?.message ?? j.lastError?.code ?? '—'}
                  </td>
                  <td className="num mono">
                    {j.attemptsMade}/{j.maxAttempts}
                  </td>
                  <td className="num muted-cell">{formatAge(Math.max(0, receivedAt - Date.parse(j.updatedAt)))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

/** Overview: totals, throughput, busiest queues, workers and recent failures. Real API data only. */
export function OverviewPage() {
  const summary = useApiQuery('dashboard-summary', (signal) => dashboardApi.summary({ signal }))
  useLiveRefresh((e) => e.type === 'job' || e.type === 'queue' || e.type === 'worker', summary.refresh, { delayMs: 1000 })
  usePolling(summary.refresh, 10_000)

  const data = summary.data

  return (
    <section className="overview">
      <div className="page-header">
        <div>
          <h1>Overview</h1>
          <p className="muted">
            Current state of your queues, jobs and workers
            {summary.receivedAt ? ` · updated ${timeOf(summary.receivedAt)}` : ''}
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="button" onClick={summary.reload} disabled={summary.loading}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          <Link to="/queues" className="button button-primary">
            Manage queues
          </Link>
        </div>
      </div>

      {summary.error && !data ? (
        <ErrorState error={summary.error} onRetry={summary.reload} />
      ) : !data ? (
        <Spinner label="Loading overview…" />
      ) : data.queues.total === 0 ? (
        <EmptyState
          title="Your system is ready"
          action={
            <Link to="/queues" className="button button-primary">
              Create your first queue
            </Link>
          }
        >
          Create your first queue and submit a job to start processing.
        </EmptyState>
      ) : (
        <div className="overview-grid">
          <KpiRow summary={data} />
          <ThroughputCard />
          <div className="overview-split">
            <QueuesCard queues={data.queues.busiest} onChanged={summary.refresh} />
            <WorkersCard />
          </div>
          <FailuresCard jobs={data.recentFailures} receivedAt={summary.receivedAt} />
        </div>
      )}
    </section>
  )
}

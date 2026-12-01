import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { RefreshCw } from 'lucide-react'
import { dashboardApi, queuesApi, workersApi } from '../api/endpoints.js'
import { EmptyState, ErrorState, Pagination, Spinner, StatusBadge } from '../components/ui.jsx'
import { useApiQuery } from '../hooks/useApiQuery.js'
import { usePolling } from '../hooks/usePolling.js'
import { useUrlParams } from '../hooks/useUrlParams.js'
import { useLiveRefresh } from '../realtime/useLiveRefresh.js'
import { formatAge, formatDateTime, formatDuration, shortId } from '../utils/format.js'

const PAGE_SIZE = 20
const AGE_TICK_MS = 5000
const STATUSES = ['RUNNING', 'DRAINING', 'UNHEALTHY', 'STARTING', 'STOPPED']
/**
 * A heartbeat counts as late after 15 s: three missed beats at the default
 * WORKER_HEARTBEAT_MS (5 s). Recovery marks the worker UNHEALTHY after
 * WORKER_HEARTBEAT_TIMEOUT_MS (30 s by default); this is only an early hint.
 */
const LATE_HEARTBEAT_MS = 15_000
const MAX_QUEUE_CHIPS = 3

const STATUS_HELP = {
  RUNNING: 'Consuming jobs and heartbeating.',
  DRAINING: 'Shutting down: finishing in-flight jobs, taking no new ones.',
  UNHEALTHY: 'Missed heartbeats. Its jobs are recovered when their leases expire.',
  STARTING: 'Registering.',
  STOPPED: 'Shut down cleanly.',
}

const titleCase = (s) => s.charAt(0) + s.slice(1).toLowerCase()

/** What the worker is doing, from its status and active-job count (defined above each case). */
function activity(w) {
  if (w.status === 'STOPPED') return { label: 'Offline', tone: 'neutral' }
  if (w.status === 'UNHEALTHY') return { label: 'Not responding', tone: 'danger' }
  if (w.status === 'STARTING') return { label: 'Starting', tone: 'info' }
  if (w.activeJobs >= w.concurrency) return { label: 'Busy: all slots in use', tone: 'warning' }
  if (w.activeJobs > 0) return { label: 'Working', tone: 'info' }
  return { label: w.status === 'DRAINING' ? 'Drained' : 'Idle', tone: 'neutral' }
}

function Capacity({ active, total }) {
  const pct = total > 0 ? Math.min(100, Math.round((active / total) * 100)) : 0
  return (
    <div className="capacity" title={`${active} of ${total} slots in use`}>
      <span className="capacity-bar" aria-hidden="true">
        <span style={{ width: `${pct}%` }} className={pct >= 100 ? 'is-full' : undefined} />
      </span>
      <span className="num mono">
        {active}/{total}
      </span>
    </div>
  )
}

function QueueChips({ worker, names }) {
  if (worker.consumesAllQueues) return <span className="queue-chip queue-chip-all">All queues</span>
  if (worker.queueIds.length === 0) return <span className="muted-cell">None of your queues</span>
  const shown = worker.queueIds.slice(0, MAX_QUEUE_CHIPS)
  const rest = worker.queueIds.length - shown.length
  return (
    <span className="queue-chips">
      {shown.map((id) => (
        <Link key={id} to={`/queues/${id}/jobs`} className="queue-chip">
          {names.get(id) ?? shortId(id)}
        </Link>
      ))}
      {rest > 0 && (
        <span className="queue-chip queue-chip-more" title={worker.queueIds.slice(MAX_QUEUE_CHIPS).map((id) => names.get(id) ?? id).join(', ')}>
          +{rest}
        </span>
      )}
    </span>
  )
}

/** Worker health. Status filter and page are in the URL; data comes from the API. */
export function WorkersPage() {
  const { params, page, update } = useUrlParams()
  const status = params.get('status') ?? ''
  const workers = useApiQuery(JSON.stringify(['workers', page, status]), (signal) =>
    workersApi.list({ page, limit: PAGE_SIZE, status }, { signal })
  )
  // Cluster-wide capacity (all live workers, not just this page) and queue names.
  const summary = useApiQuery('workers-summary', (signal) => dashboardApi.summary({ signal }))
  const queues = useApiQuery('workers-queues', (signal) => queuesApi.list({ page: 1, limit: 100 }, { signal }))

  // Live updates on worker status / active-job changes. Heartbeats themselves
  // aren't pushed, so ages advance locally between reloads, and a slow poll
  // picks up fresh heartbeat times.
  useLiveRefresh((e) => e.type === 'worker', workers.refresh, { delayMs: 500 })
  useLiveRefresh((e) => e.type === 'worker', summary.refresh, { delayMs: 1000 })
  usePolling(workers.refresh, 15_000)
  usePolling(summary.refresh, 15_000)

  const [now, setNow] = useState(null)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGE_TICK_MS)
    return () => clearInterval(timer)
  }, [])
  const elapsed = now && workers.receivedAt ? Math.max(0, now - workers.receivedAt) : 0
  const heartbeatAge = (w) => (w.heartbeatAgeMs === null ? null : w.heartbeatAgeMs + elapsed)

  const rows = workers.data ?? []
  const counts = workers.meta?.statusCounts ?? {}
  const totalAll = Object.values(counts).reduce((a, b) => a + b, 0)
  const names = new Map((queues.data ?? []).map((q) => [q.id, q.name]))
  const capacity = summary.data?.workers
  const capacityPct = capacity?.concurrency ? Math.round((capacity.activeJobs / capacity.concurrency) * 100) : 0

  const tiles = [
    { value: '', label: 'All workers', count: totalAll },
    ...STATUSES.filter((s) => s !== 'STARTING' || counts.STARTING).map((s) => ({
      value: s,
      label: titleCase(s),
      count: counts[s] ?? 0,
      tone: { RUNNING: 'success', DRAINING: 'warning', UNHEALTHY: 'danger', STARTING: 'info', STOPPED: 'neutral' }[s],
      help: STATUS_HELP[s],
    })),
  ]

  return (
    <section>
      <div className="page-header">
        <div>
          <h1>Workers</h1>
          <p className="muted">Worker processes, their capacity and heartbeats. Shared by all queues.</p>
        </div>
        <button type="button" className="button" onClick={workers.reload} disabled={workers.loading}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <div className="workers-top">
        <div className="stat-tiles" role="group" aria-label="Filter by status">
          {tiles.map((t) => (
            <button
              key={t.label}
              type="button"
              className={`stat-tile stat-${t.tone ?? 'neutral'}${status === t.value ? ' active' : ''}`}
              aria-pressed={status === t.value}
              title={t.help}
              onClick={() => update({ status: t.value, page: 1 })}
            >
              <span className="stat-label">{t.label}</span>
              <span className="stat-value">{workers.meta ? t.count : '—'}</span>
            </button>
          ))}
        </div>
        <div className="capacity-card" aria-label="Cluster capacity">
          <span className="stat-label">Slots in use (live workers)</span>
          <span className="stat-value">
            {capacity ? `${capacity.activeJobs} / ${capacity.concurrency}` : '—'}
          </span>
          <span className="capacity-bar capacity-bar-wide" aria-hidden="true">
            <span style={{ width: `${Math.min(100, capacityPct)}%` }} />
          </span>
        </div>
      </div>

      <p className="legend-note">
        A heartbeat is shown as <strong>late</strong> after 15 s without one (three missed beats at the default 5 s
        interval). Recovery marks a worker UNHEALTHY after its heartbeat timeout (30 s by default).
      </p>

      {workers.error ? (
        <ErrorState error={workers.error} onRetry={workers.reload} />
      ) : workers.loading && rows.length === 0 ? (
        <Spinner label="Loading workers…" />
      ) : rows.length === 0 ? (
        status ? (
          <EmptyState
            title={`No ${status.toLowerCase()} workers`}
            action={
              <button type="button" className="button" onClick={() => update({ status: '', page: 1 })}>
                Show all
              </button>
            }
          />
        ) : (
          <EmptyState title="No workers have registered yet">
            Start one with <code>npm run worker</code> in <code>backend/api</code>.
          </EmptyState>
        )
      ) : (
        <>
          <div className={`table-wrap${workers.loading ? ' is-refreshing' : ''}`}>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Worker</th>
                  <th scope="col">Status</th>
                  <th scope="col">Load</th>
                  <th scope="col">Heartbeat</th>
                  <th scope="col">Queues</th>
                  <th scope="col" className="col-optional">
                    Started
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((w) => {
                  const act = activity(w)
                  const age = heartbeatAge(w)
                  const late = w.status !== 'STOPPED' && age !== null && age > LATE_HEARTBEAT_MS
                  const uptime =
                    w.status !== 'STOPPED' && w.startedAt && workers.receivedAt
                      ? workers.receivedAt + elapsed - Date.parse(w.startedAt)
                      : null
                  return (
                    <tr key={w.id}>
                      <td>
                        <div className="cell-title">{w.name}</div>
                        <div className="cell-sub mono">
                          {w.hostname} · pid {w.processId}
                        </div>
                        <div className="cell-sub mono" title={w.id}>
                          id {shortId(w.id)}
                        </div>
                      </td>
                      <td>
                        <span title={STATUS_HELP[w.status]}>
                          <StatusBadge status={w.status} />
                        </span>
                        <div className={`activity activity-${act.tone}`}>{act.label}</div>
                      </td>
                      <td>
                        <Capacity active={w.status === 'STOPPED' ? 0 : w.activeJobs} total={w.concurrency} />
                      </td>
                      <td title={w.lastHeartbeatAt ? new Date(w.lastHeartbeatAt).toLocaleString() : undefined}>
                        {w.status === 'STOPPED' ? (
                          <span className="muted-cell">—</span>
                        ) : (
                          <span className={`heartbeat${late ? ' heartbeat-late' : ''}`}>
                            <span className="heartbeat-dot" aria-hidden="true" />
                            {formatAge(age)}
                            {late && <span className="heartbeat-flag">late</span>}
                          </span>
                        )}
                      </td>
                      <td>
                        <QueueChips worker={w} names={names} />
                      </td>
                      <td className="cell-sub col-optional nowrap">
                        {formatDateTime(w.startedAt)}
                        <div>{w.stoppedAt ? `Stopped ${formatDateTime(w.stoppedAt)}` : `Up ${formatDuration(uptime)}`}</div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <Pagination meta={workers.meta} onPageChange={(p) => update({ page: p })} />
        </>
      )}
    </section>
  )
}

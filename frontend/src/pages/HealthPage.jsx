import { Cpu, Database, Globe, Radio, RefreshCw, Server, Wifi } from 'lucide-react'
import { dashboardApi, healthApi } from '../api/endpoints.js'
import { ErrorState, Spinner } from '../components/ui.jsx'
import { useApiQuery } from '../hooks/useApiQuery.js'
import { usePolling } from '../hooks/usePolling.js'
import { useRealtime } from '../realtime/RealtimeProvider.jsx'
import { useLiveRefresh } from '../realtime/useLiveRefresh.js'
import { formatTimestamp } from '../utils/format.js'

/** UI health levels. */
const LEVEL = {
  healthy: { label: 'Healthy', badge: 'health-healthy' },
  degraded: { label: 'Degraded', badge: 'health-degraded' },
  unavailable: { label: 'Unavailable', badge: 'health-unavailable' },
  unknown: { label: 'Unknown', badge: 'health-unknown' },
}

/** Overall readiness status from the API → UI level. */
const OVERALL = { ok: 'healthy', degraded: 'degraded', unavailable: 'unavailable', shutting_down: 'degraded' }

const ERROR_TEXT = {
  NOT_CONFIGURED: 'Not configured on the API.',
  NOT_CONNECTED: 'Not connected.',
  TIMEOUT: 'The check timed out.',
  UNEXPECTED_REPLY: 'Unexpected reply.',
}

/** A dependency check from /health/ready → { level, details[] }. */
function fromCheck(check) {
  if (!check) return { level: 'unknown', details: ['Not reported by the API.'] }
  const details = [`${check.latencyMs} ms`, check.critical ? 'Critical' : 'Non-critical']
  if (check.status === 'up') return { level: 'healthy', details }
  const reason = ERROR_TEXT[check.error] ?? `Error: ${check.error}`
  return { level: check.critical ? 'unavailable' : 'degraded', details: [reason, ...details] }
}

function workersHealth(summary) {
  if (!summary) return { level: 'unknown', details: ['Worker status unavailable.'] }
  const w = summary.workers.byStatus
  const details = [`${w.RUNNING} running`, w.DRAINING && `${w.DRAINING} draining`, w.UNHEALTHY && `${w.UNHEALTHY} unhealthy`]
    .filter(Boolean)
    .concat(`${summary.workers.activeJobs}/${summary.workers.concurrency} slots busy`)
  if (w.RUNNING === 0) return { level: 'unavailable', details: ['No running workers: jobs wait until one starts.', ...details] }
  if (w.UNHEALTHY > 0) return { level: 'degraded', details }
  return { level: 'healthy', details }
}

const SOCKET = {
  live: { level: 'healthy', details: ['Connected. Pages update automatically.'] },
  connecting: { level: 'unknown', details: ['Connecting…'] },
  reconnecting: { level: 'degraded', details: ['Reconnecting. Data reloads when the connection returns.'] },
  off: { level: 'unavailable', details: ['Not connected. Use Refresh to load the latest data.'] },
}

function HealthBadge({ level }) {
  const { label, badge } = LEVEL[level]
  return <span className={`badge ${badge}`}>{label}</span>
}

function ServiceCard({ icon: Icon, name, description, level, details }) {
  return (
    <article className={`service service-${level}`}>
      <div className="service-head">
        <span className="service-icon" aria-hidden="true">
          <Icon size={16} />
        </span>
        <h3>{name}</h3>
        <HealthBadge level={level} />
      </div>
      <p className="service-desc">{description}</p>
      <ul className="service-details">
        {details.map((d) => (
          <li key={d}>{d}</li>
        ))}
      </ul>
    </article>
  )
}

/** System health from the API's readiness checks, worker status and this browser's live connection. */
export function HealthPage() {
  const ready = useApiQuery('health-ready', (signal) => healthApi.ready({ signal }))
  const summary = useApiQuery('health-summary', (signal) => dashboardApi.summary({ signal }))
  const { status: socketStatus } = useRealtime()
  usePolling(ready.refresh, 15_000)
  usePolling(summary.refresh, 15_000)
  useLiveRefresh((e) => e.type === 'worker', summary.refresh, { delayMs: 1000 })

  const refreshAll = () => {
    ready.reload()
    summary.reload()
  }

  const report = ready.data
  const apiDown = Boolean(ready.error) && !report
  const checks = report?.checks ?? {}

  const services = [
    {
      icon: Globe,
      name: 'API',
      description: 'The QueueForge REST API.',
      ...(apiDown
        ? { level: 'unavailable', details: [ready.error.message] }
        : report
          ? { level: 'healthy', details: ['Responding to requests.'] }
          : { level: 'unknown', details: ['Checking…'] }),
    },
    { icon: Database, name: 'PostgreSQL', description: 'Source of truth for queues, jobs, attempts and workers.', ...fromCheck(report && checks.postgres) },
    { icon: Server, name: 'Redis', description: 'Redis Streams deliver work to workers.', ...fromCheck(report && checks.redis) },
    { icon: Radio, name: 'Event listener', description: 'Forwards database change events to live updates.', ...fromCheck(report && checks.realtime) },
    { icon: Cpu, name: 'Workers', description: 'Processes that run jobs.', ...workersHealth(summary.data) },
    { icon: Wifi, name: 'Live updates', description: 'This browser’s Socket.IO connection.', ...(SOCKET[socketStatus] ?? SOCKET.off) },
  ]

  const overall = apiDown ? 'unavailable' : report ? OVERALL[report.status] ?? 'unknown' : 'unknown'
  const headline = {
    healthy: 'All systems operational',
    degraded: report?.status === 'shutting_down' ? 'The API is shutting down' : 'Running with reduced functionality',
    unavailable: apiDown ? 'The API cannot be reached' : 'A critical dependency is down',
    unknown: 'Checking system health…',
  }[overall]

  return (
    <section>
      <div className="page-header">
        <div>
          <h1>System health</h1>
          <p className="muted">Live checks from the API, refreshed every 15 seconds.</p>
        </div>
        <button type="button" className="button" onClick={refreshAll} disabled={ready.loading}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {!report && !ready.error ? (
        <Spinner label="Checking system health…" />
      ) : (
        <>
          <div className={`health-banner health-banner-${overall}`} role="status">
            <HealthBadge level={overall} />
            <div>
              <strong>{headline}</strong>
              {report && <span className="muted-cell"> · checked {formatTimestamp(report.timestamp)}</span>}
            </div>
          </div>
          {apiDown && <ErrorState error={ready.error} onRetry={refreshAll} />}
          <div className="service-grid">
            {services.map((s) => (
              <ServiceCard key={s.name} {...s} />
            ))}
          </div>
        </>
      )}
    </section>
  )
}

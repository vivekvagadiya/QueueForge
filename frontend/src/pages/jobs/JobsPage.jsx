import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Pause, Pencil, Play, Plus, RefreshCw } from 'lucide-react'
import { dashboardApi, jobsApi, queuesApi, workersApi } from '../../api/endpoints.js'
import { ConfirmDialog } from '../../components/ConfirmDialog.jsx'
import { useToast } from '../../components/Toasts.jsx'
import { EmptyState, ErrorState, Pagination, Spinner, StatusBadge } from '../../components/ui.jsx'
import { useApiQuery } from '../../hooks/useApiQuery.js'
import { usePolling } from '../../hooks/usePolling.js'
import { useDebouncedUrlValue, useUrlParams } from '../../hooks/useUrlParams.js'
import { useLiveRefresh } from '../../realtime/useLiveRefresh.js'
import { formatDateTime } from '../../utils/format.js'
import { QueueFormModal } from '../QueueFormModal.jsx'
import { JobFilters, JobsTable } from './JobsTable.jsx'
import { SubmitJobModal } from './SubmitJobModal.jsx'

const PAGE_SIZE = 20
const fmt = (n) => (n ?? 0).toLocaleString()

/** Job counts for this queue; clicking one filters the list below. */
function QueueStats({ counts, status, onFilter }) {
  const tiles = [
    { key: 'waiting', label: 'Waiting', value: counts?.waiting, filter: 'WAITING' },
    { key: 'active', label: 'Active', value: counts?.active, filter: 'ACTIVE', tone: 'info' },
    { key: 'delayed', label: 'Scheduled / retrying', value: counts?.delayed, filter: 'SCHEDULED,RETRYING', tone: 'sched' },
    { key: 'completed', label: 'Completed', value: counts?.completed, filter: 'COMPLETED', tone: 'success' },
    { key: 'failed', label: 'Failed / dead', value: counts?.failed, filter: 'FAILED,DEAD', tone: 'danger' },
  ]
  return (
    <div className="stat-tiles" role="group" aria-label="Jobs by status">
      {tiles.map((t) => (
        <button
          key={t.key}
          type="button"
          className={`stat-tile stat-${t.tone ?? 'neutral'}${status === t.filter ? ' active' : ''}`}
          aria-pressed={status === t.filter}
          onClick={() => onFilter(status === t.filter ? '' : t.filter)}
          title={status === t.filter ? 'Show all jobs' : `Show ${t.label.toLowerCase()} jobs`}
        >
          <span className="stat-label">{t.label}</span>
          <span className="stat-value">{counts ? fmt(t.value) : '—'}</span>
        </button>
      ))}
    </div>
  )
}

/**
 * One queue: its configuration and job counts, actions, and its jobs. Search,
 * status filter and page are in the URL; data is always reloaded from the API.
 */
export function JobsPage() {
  const { queueId } = useParams()
  const toast = useToast()
  const { params, page, update } = useUrlParams()
  const search = params.get('search') ?? ''
  const status = params.get('status') ?? ''
  const [searchInput, setSearchInput] = useDebouncedUrlValue(search, (value) => update({ search: value, page: 1 }))
  const [dialog, setDialog] = useState(null) // 'submit' | 'edit' | 'pause' | null
  const [queueBusy, setQueueBusy] = useState(false)

  const queue = useApiQuery(`queue:${queueId}`, (signal) => queuesApi.get(queueId, { signal }))
  const stats = useApiQuery(`queue-stats:${queueId}`, (signal) => dashboardApi.queueStats([queueId], { signal }))
  const workers = useApiQuery('queue-workers', (signal) => workersApi.list({ page: 1, limit: 100 }, { signal }))
  const jobs = useApiQuery(
    JSON.stringify(['jobs', queueId, page, status, search]),
    (signal) => jobsApi.list(queueId, { page, limit: PAGE_SIZE, status, search }, { signal }),
    {
      onResult: (body) => {
        // A page past the end (e.g. after filtering) jumps to the last page.
        if (body.meta.totalPages > 0 && page > body.meta.totalPages) {
          update({ page: body.meta.totalPages })
          return false
        }
        return true
      },
    }
  )

  // Live updates: job changes in this queue, and changes to the queue itself.
  useLiveRefresh((e) => e.type === 'job' && e.queueId === queueId, jobs.refresh)
  useLiveRefresh((e) => e.type === 'job' && e.queueId === queueId, stats.refresh, { delayMs: 1000 })
  useLiveRefresh((e) => e.type === 'queue' && e.id === queueId, queue.refresh)
  useLiveRefresh((e) => e.type === 'worker', workers.refresh, { delayMs: 1000 })
  usePolling(stats.refresh, 15_000)

  const setPaused = async (pause) => {
    const q = queue.data
    setQueueBusy(true)
    try {
      const res = pause ? await queuesApi.pause(q.id) : await queuesApi.resume(q.id)
      queue.setData(() => res.data)
      toast.success(pause ? `Paused ${q.name}` : `Resumed ${q.name}`)
    } catch (err) {
      toast.error(err.message)
      queue.reload()
    } finally {
      setQueueBusy(false)
      setDialog(null)
    }
  }

  const onSubmitted = (job) => {
    setDialog(null)
    toast.success(`Submitted ${job.name} (${job.status.toLowerCase()})`)
    jobs.reload()
    stats.refresh()
  }

  if (queue.error) {
    return queue.error.status === 404 ? (
      <EmptyState title="Queue not found" action={<Link to="/queues">Back to queues</Link>}>
        It doesn’t exist or isn’t yours.
      </EmptyState>
    ) : (
      <ErrorState error={queue.error} onRetry={queue.reload} />
    )
  }

  const q = queue.data
  const rows = jobs.data ?? []
  const filtered = Boolean(search || status)
  const consumers = (workers.data ?? []).filter(
    (w) => w.status !== 'STOPPED' && (w.consumesAllQueues || w.queueIds.includes(queueId))
  )
  const runningConsumers = consumers.filter((w) => w.status === 'RUNNING').length

  return (
    <section>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/queues">Queues</Link> <span aria-hidden="true">/</span> <span>{q?.name ?? '…'}</span>
      </nav>
      <div className="page-header">
        <div>
          <h1 className="title-with-badge">
            {q?.name ?? 'Queue'} {q && <StatusBadge status={q.status} />}
          </h1>
          <p className="muted">{q ? q.description || 'No description' : 'Loading queue…'}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="button"
            onClick={() => {
              jobs.reload()
              stats.reload()
            }}
            disabled={jobs.loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {q && q.status !== 'ARCHIVED' && (
            <button
              type="button"
              className="button"
              disabled={queueBusy}
              onClick={() => (q.status === 'ACTIVE' ? setDialog('pause') : setPaused(false))}
            >
              {q.status === 'ACTIVE' ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              {q.status === 'ACTIVE' ? 'Pause' : 'Resume'}
            </button>
          )}
          {q && (
            <button type="button" className="button" onClick={() => setDialog('edit')}>
              <Pencil size={14} aria-hidden="true" />
              Edit
            </button>
          )}
          <button
            type="button"
            className="button button-primary"
            disabled={!q || q.status === 'ARCHIVED'}
            title={q?.status === 'ARCHIVED' ? 'Archived queues do not accept jobs' : undefined}
            onClick={() => setDialog('submit')}
          >
            <Plus size={15} aria-hidden="true" />
            Submit job
          </button>
        </div>
      </div>

      {q && (
        <dl className="config-strip">
          <div>
            <dt>Concurrency</dt>
            <dd>{q.concurrency}</dd>
          </div>
          <div>
            <dt>Default attempts</dt>
            <dd>{q.defaultJobOptions?.maxAttempts ?? 3}</dd>
          </div>
          <div>
            <dt>Default priority</dt>
            <dd>{q.defaultJobOptions?.priority ?? 0}</dd>
          </div>
          <div>
            <dt>Workers</dt>
            <dd>
              {workers.data ? (
                <Link to="/workers" className="cell-link">
                  {runningConsumers} running
                  {consumers.length > runningConsumers ? ` · ${consumers.length - runningConsumers} other` : ''}
                </Link>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{formatDateTime(q.createdAt)}</dd>
          </div>
        </dl>
      )}

      <QueueStats counts={stats.data?.[queueId]} status={status} onFilter={(value) => update({ status: value, page: 1 })} />

      <h2 className="section-title">Jobs</h2>
      <JobFilters
        searchInput={searchInput}
        onSearch={setSearchInput}
        status={status}
        onStatus={(value) => update({ status: value, page: 1 })}
        onClear={() => update({ search: '', status: '', page: 1 })}
        total={jobs.error ? null : jobs.meta?.total}
      />

      {jobs.error ? (
        <ErrorState error={jobs.error} onRetry={jobs.reload} />
      ) : jobs.loading && rows.length === 0 ? (
        <Spinner label="Loading jobs…" />
      ) : rows.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No matching jobs"
            action={
              <button type="button" className="button" onClick={() => update({ search: '', status: '', page: 1 })}>
                Clear filters
              </button>
            }
          >
            Nothing matches the current search or status filter.
          </EmptyState>
        ) : (
          <EmptyState
            title="No jobs yet"
            action={
              q?.status !== 'ARCHIVED' && (
                <button type="button" className="button button-primary" onClick={() => setDialog('submit')}>
                  Submit the first job
                </button>
              )
            }
          >
            Jobs submitted to this queue appear here.
          </EmptyState>
        )
      ) : (
        <>
          <JobsTable
            rows={rows}
            refreshing={jobs.loading}
            onJobChanged={(job) => jobs.setData((list) => list.map((j) => (j.id === job.id ? job : j)))}
            onConflict={jobs.reload}
          />
          <Pagination meta={jobs.meta} onPageChange={(p) => update({ page: p })} />
        </>
      )}

      {dialog === 'submit' && q && <SubmitJobModal queue={q} onClose={() => setDialog(null)} onSubmitted={onSubmitted} />}
      {dialog === 'edit' && q && (
        <QueueFormModal
          queue={q}
          onClose={() => setDialog(null)}
          onSaved={(saved) => {
            setDialog(null)
            queue.setData(() => saved)
            toast.success(`Saved ${saved.name}`)
          }}
        />
      )}
      {dialog === 'pause' && q && (
        <ConfirmDialog
          title={`Pause ${q.name}?`}
          confirmLabel="Pause queue"
          busy={queueBusy}
          onConfirm={() => setPaused(true)}
          onClose={() => setDialog(null)}
        >
          Workers stop picking up new jobs from this queue. Jobs already running finish normally, and waiting jobs stay
          queued until you resume it.
        </ConfirmDialog>
      )}
    </section>
  )
}

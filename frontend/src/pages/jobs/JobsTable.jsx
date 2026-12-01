import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Ban, FilterX, Search } from 'lucide-react'
import { jobsApi } from '../../api/endpoints.js'
import { ConfirmDialog } from '../../components/ConfirmDialog.jsx'
import { useToast } from '../../components/Toasts.jsx'
import { StatusBadge } from '../../components/ui.jsx'
import { formatDateTime, formatDuration, shortId } from '../../utils/format.js'
import { cancelMessage, canCancel, isCancelling, JOB_STATUSES } from './jobConstants.js'

const titleCase = (s) => s.charAt(0) + s.slice(1).toLowerCase()

/** Upcoming or finished time; "—" while a job just waits. */
function timing(job) {
  if (job.status === 'SCHEDULED') return { label: 'Runs', at: job.scheduledAt }
  if (job.status === 'RETRYING') return { label: 'Retry', at: job.scheduledAt }
  if (job.completedAt) return { label: 'Finished', at: job.completedAt }
  if (job.startedAt) return { label: 'Started', at: job.startedAt }
  return null
}

/** Length of the latest run (jobs.started_at is the latest claim). */
const lastRunMs = (job) =>
  job.startedAt && job.completedAt ? Math.max(0, Date.parse(job.completedAt) - Date.parse(job.startedAt)) : null

/** Search, status and (optionally) queue filters for job lists. */
export function JobFilters({ searchInput, onSearch, status, onStatus, queues, queueId, onQueue, onClear, total }) {
  const filtered = Boolean(searchInput || status || queueId)
  return (
    <div className="toolbar">
      <div className="search-field">
        <Search size={15} aria-hidden="true" className="search-icon" />
        <input
          type="search"
          className="search"
          placeholder="Search by name or job ID"
          aria-label="Search jobs by name or ID"
          value={searchInput}
          onChange={(e) => onSearch(e.target.value)}
        />
      </div>
      {queues && (
        <select className="select-inline" aria-label="Filter by queue" value={queueId} onChange={(e) => onQueue(e.target.value)}>
          <option value="">All queues</option>
          {queues.map((q) => (
            <option key={q.id} value={q.id}>
              {q.name}
            </option>
          ))}
        </select>
      )}
      <select className="select-inline" aria-label="Filter by status" value={status} onChange={(e) => onStatus(e.target.value)}>
        <option value="">All statuses</option>
        {status && !JOB_STATUSES.includes(status) && (
          <option value={status}>{status.split(',').map(titleCase).join(' or ')}</option>
        )}
        {JOB_STATUSES.map((s) => (
          <option key={s} value={s}>
            {titleCase(s)}
          </option>
        ))}
      </select>
      {filtered && (
        <button type="button" className="button button-ghost" onClick={onClear}>
          <FilterX size={14} aria-hidden="true" />
          Clear filters
        </button>
      )}
      {total !== undefined && total !== null && (
        <span className="toolbar-count">
          {total.toLocaleString()} {total === 1 ? 'job' : 'jobs'}
        </span>
      )}
    </div>
  )
}

/**
 * Job rows with a cancel action (confirmed first). `onJobChanged(job)` gets the
 * job the API returned; `onConflict()` runs when the job had already moved on.
 */
export function JobsTable({ rows, showQueue = false, refreshing = false, onJobChanged, onConflict }) {
  const toast = useToast()
  const [confirming, setConfirming] = useState(null)
  const [busyId, setBusyId] = useState(null)

  const cancel = async (job) => {
    setBusyId(job.id)
    try {
      const res = await jobsApi.cancel(job.id)
      onJobChanged(res.data)
      toast.success(cancelMessage(res.data))
    } catch (err) {
      toast.error(err.message)
      if (err.status === 409) onConflict?.()
    } finally {
      setBusyId(null)
      setConfirming(null)
    }
  }

  return (
    <>
      <div className={`table-wrap${refreshing ? ' is-refreshing' : ''}`}>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Job</th>
              {showQueue && <th scope="col">Queue</th>}
              <th scope="col">Status</th>
              <th scope="col" className="num">
                Attempts
              </th>
              <th scope="col" className="num">
                Priority
              </th>
              <th scope="col" className="col-optional">
                Created
              </th>
              <th scope="col">Timing</th>
              <th scope="col" className="num col-optional">
                Last run
              </th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((job) => {
              const t = timing(job)
              return (
                <tr key={job.id}>
                  <td className="job-name-cell">
                    <Link to={`/jobs/${job.id}`} className="cell-title mono">
                      {job.name}
                    </Link>
                    <div className="cell-sub mono" title={job.id}>
                      {shortId(job.id)}
                    </div>
                  </td>
                  {showQueue && (
                    <td>
                      <Link to={`/queues/${job.queueId}/jobs`} className="cell-link">
                        {job.queueName ?? shortId(job.queueId)}
                      </Link>
                    </td>
                  )}
                  <td>
                    <StatusBadge status={job.status} />
                    {isCancelling(job) && <div className="cell-sub">Cancelling…</div>}
                  </td>
                  <td className="num mono">
                    {job.attemptsMade}/{job.maxAttempts}
                  </td>
                  <td className="num mono">{job.priority}</td>
                  <td className="cell-sub nowrap col-optional">{formatDateTime(job.createdAt)}</td>
                  <td className="cell-sub nowrap">{t ? `${t.label} ${formatDateTime(t.at)}` : '—'}</td>
                  <td className="num cell-sub col-optional">{formatDuration(lastRunMs(job))}</td>
                  <td className="actions">
                    <div className="row-actions">
                      {canCancel(job) && (
                        <button
                          type="button"
                          className="button button-small"
                          disabled={busyId === job.id}
                          aria-label={`Cancel ${job.name} ${shortId(job.id)}`}
                          onClick={() => setConfirming(job)}
                        >
                          <Ban size={13} aria-hidden="true" />
                          Cancel
                        </button>
                      )}
                      <Link className="button button-small" to={`/jobs/${job.id}`}>
                        View
                      </Link>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {confirming && (
        <ConfirmDialog
          title={confirming.status === 'ACTIVE' ? 'Request cancellation?' : 'Cancel this job?'}
          confirmLabel={confirming.status === 'ACTIVE' ? 'Request cancel' : 'Cancel job'}
          danger
          busy={busyId === confirming.id}
          onConfirm={() => cancel(confirming)}
          onClose={() => setConfirming(null)}
        >
          {confirming.status === 'ACTIVE'
            ? `"${confirming.name}" is running. Its handler is asked to stop, and the job is cancelled once it returns.`
            : `"${confirming.name}" will not run.`}
        </ConfirmDialog>
      )}
    </>
  )
}

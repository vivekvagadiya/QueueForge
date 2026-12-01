import { useState } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { jobsApi, queuesApi } from '../../api/endpoints.js'
import { useToast } from '../../components/Toasts.jsx'
import { EmptyState, ErrorState, Pagination, Spinner } from '../../components/ui.jsx'
import { useApiQuery } from '../../hooks/useApiQuery.js'
import { useDebouncedUrlValue, useUrlParams } from '../../hooks/useUrlParams.js'
import { useLiveRefresh } from '../../realtime/useLiveRefresh.js'
import { JobFilters, JobsTable } from './JobsTable.jsx'
import { SubmitJobModal } from './SubmitJobModal.jsx'

const PAGE_SIZE = 20

/** Every job across the user's queues (GET /jobs), filtered by queue, status and search via the URL. */
export function JobsExplorerPage() {
  const toast = useToast()
  const { params, page, update } = useUrlParams()
  const search = params.get('search') ?? ''
  const status = params.get('status') ?? ''
  const queueId = params.get('queue') ?? ''
  const [searchInput, setSearchInput] = useDebouncedUrlValue(search, (value) => update({ search: value, page: 1 }))
  const [submitting, setSubmitting] = useState(false)

  // Up to 100 queues for the filter and the submit dialog (one list page).
  const queues = useApiQuery('explorer-queues', (signal) => queuesApi.list({ page: 1, limit: 100 }, { signal }))
  const jobs = useApiQuery(
    JSON.stringify(['all-jobs', queueId, page, status, search]),
    (signal) => jobsApi.listAll({ page, limit: PAGE_SIZE, status, search, queueId }, { signal }),
    {
      onResult: (body) => {
        if (body.meta.totalPages > 0 && page > body.meta.totalPages) {
          update({ page: body.meta.totalPages })
          return false
        }
        return true
      },
    }
  )
  useLiveRefresh((e) => e.type === 'job' && (!queueId || e.queueId === queueId), jobs.refresh)
  useLiveRefresh((e) => e.type === 'queue', queues.refresh)

  const allQueues = queues.data ?? []
  const submittable = allQueues.filter((q) => q.status !== 'ARCHIVED')
  const rows = jobs.data ?? []
  const filtered = Boolean(search || status || queueId)
  const clear = () => update({ search: '', status: '', queue: '', page: 1 })

  const onSubmitted = (job, queue) => {
    setSubmitting(false)
    toast.success(`Submitted ${job.name} to ${queue.name} (${job.status.toLowerCase()})`)
    jobs.reload()
  }

  return (
    <section>
      <div className="page-header">
        <div>
          <h1>Jobs</h1>
          <p className="muted">Every job across your queues, newest first.</p>
        </div>
        <div className="header-actions">
          <button type="button" className="button" onClick={jobs.reload} disabled={jobs.loading}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          <button
            type="button"
            className="button button-primary"
            disabled={submittable.length === 0}
            title={queues.data && submittable.length === 0 ? 'Create a queue first' : undefined}
            onClick={() => setSubmitting(true)}
          >
            <Plus size={15} aria-hidden="true" />
            Submit job
          </button>
        </div>
      </div>

      <JobFilters
        searchInput={searchInput}
        onSearch={setSearchInput}
        status={status}
        onStatus={(value) => update({ status: value, page: 1 })}
        queues={allQueues}
        queueId={queueId}
        onQueue={(value) => update({ queue: value, page: 1 })}
        onClear={clear}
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
              <button type="button" className="button" onClick={clear}>
                Clear filters
              </button>
            }
          >
            Nothing matches the current filters.
          </EmptyState>
        ) : (
          <EmptyState
            title="No jobs yet"
            action={
              submittable.length > 0 && (
                <button type="button" className="button button-primary" onClick={() => setSubmitting(true)}>
                  Submit the first job
                </button>
              )
            }
          >
            {allQueues.length === 0 ? 'Create a queue, then submit jobs to it.' : 'Submitted jobs appear here.'}
          </EmptyState>
        )
      ) : (
        <>
          <JobsTable
            rows={rows}
            showQueue
            refreshing={jobs.loading}
            onJobChanged={(job) => jobs.setData((list) => list.map((j) => (j.id === job.id ? { ...j, ...job } : j)))}
            onConflict={jobs.reload}
          />
          <Pagination meta={jobs.meta} onPageChange={(p) => update({ page: p })} />
        </>
      )}

      {submitting && (
        <SubmitJobModal
          queues={submittable}
          initialQueueId={submittable.some((q) => q.id === queueId) ? queueId : undefined}
          onClose={() => setSubmitting(false)}
          onSubmitted={onSubmitted}
        />
      )}
    </section>
  )
}

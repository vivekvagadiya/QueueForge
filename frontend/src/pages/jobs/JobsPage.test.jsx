import { screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, test } from 'vitest'
import { tokenStore } from '../../api/client.js'
import { fail, mockApi, ok, queueFixture } from '../../test/mockApi.js'
import { renderApp } from '../../test/renderApp.jsx'

const USER = { id: 'u1', name: 'Ada', email: 'ada@example.com', status: 'ACTIVE' }
const QUEUE = queueFixture({ id: 'q1', name: 'emails', concurrency: 3 })
const meta = (total, page = 1, limit = 20) => ({ page, limit, total, totalPages: Math.ceil(total / limit) })

const jobFixture = (overrides = {}) => ({
  id: crypto.randomUUID(),
  queueId: QUEUE.id,
  name: 'system.echo',
  payload: { ok: true },
  status: 'WAITING',
  priority: 0,
  attemptsMade: 0,
  maxAttempts: 3,
  idempotencyKey: null,
  scheduledAt: null,
  startedAt: null,
  completedAt: null,
  cancelRequestedAt: null,
  result: null,
  lastError: null,
  createdAt: '2026-11-20T10:00:00.000Z',
  updatedAt: '2026-11-20T10:00:00.000Z',
  ...overrides,
})

function jobsServer(initialJobs = [], queue = QUEUE) {
  const jobs = [...initialJobs]
  const listCalls = []
  const routes = {
    'GET /auth/me': () => ok(USER),
    'GET /queues/:id': () => ok(queue),
    'GET /dashboard/queue-stats': () =>
      ok({
        [queue.id]: {
          waiting: jobs.filter((j) => j.status === 'WAITING').length,
          active: jobs.filter((j) => j.status === 'ACTIVE').length,
          delayed: jobs.filter((j) => j.status === 'SCHEDULED' || j.status === 'RETRYING').length,
          completed: jobs.filter((j) => j.status === 'COMPLETED').length,
          failed: jobs.filter((j) => j.status === 'FAILED' || j.status === 'DEAD').length,
        },
      }),
    'GET /workers': () => ok([], meta(0)),
    'GET /queues/:id/jobs': ({ query }) => {
      listCalls.push(Object.fromEntries(query))
      const status = query.get('status')
      const search = (query.get('search') ?? '').toLowerCase()
      const filtered = jobs.filter((j) => {
        const matchStatus = !status || status.split(',').includes(j.status)
        const matchSearch = !search || j.name.toLowerCase().includes(search) || j.id.toLowerCase() === search
        return matchStatus && matchSearch
      })
      const page = Number(query.get('page') ?? 1)
      const limit = Number(query.get('limit') ?? 20)
      return ok(filtered.slice((page - 1) * limit, page * limit), meta(filtered.length, page, limit))
    },
    'POST /jobs/:id/cancel': ({ path }) => {
      const id = path.split('/')[2]
      const job = jobs.find((j) => j.id === id)
      if (!job) return fail(404, 'NOT_FOUND', 'Job not found')
      if (job.status === 'ACTIVE') {
        job.cancelRequestedAt = '2026-11-20T10:05:00.000Z'
        return [202, ok({ ...job })]
      }
      job.status = 'CANCELLED'
      job.completedAt = '2026-11-20T10:05:00.000Z'
      return ok({ ...job })
    },
  }
  return { jobs, listCalls, routes }
}

const JOB_NAME = { selector: '.job-name-cell .cell-title' }
const rowFor = (name) => screen.getByText(name, JOB_NAME).closest('tr')

beforeEach(() => tokenStore.set('tok'))

describe('Jobs page', () => {
  test('stores status filter and search in the URL and restores view on load', async () => {
    const server = jobsServer([
      jobFixture({ name: 'send-welcome', status: 'WAITING' }),
      jobFixture({ name: 'send-digest', status: 'COMPLETED', completedAt: '2026-11-20T10:01:00.000Z' }),
      jobFixture({ name: 'build-report', status: 'COMPLETED', completedAt: '2026-11-20T10:02:00.000Z' }),
    ])
    mockApi(server.routes)

    const { user, location } = renderApp(`/queues/${QUEUE.id}/jobs`)
    await screen.findByText('send-welcome', JOB_NAME)

    await user.selectOptions(screen.getByLabelText('Filter by status'), 'COMPLETED')
    await waitFor(() => expect(screen.queryByText('send-welcome', JOB_NAME)).not.toBeInTheDocument())
    await waitFor(() => expect(location().search).toBe('?status=COMPLETED'))

    await user.type(screen.getByRole('searchbox', { name: 'Search jobs by name or ID' }), 'digest')
    await waitFor(() => expect(screen.queryByText('build-report', JOB_NAME)).not.toBeInTheDocument())
    expect(screen.getByText('send-digest', JOB_NAME)).toBeInTheDocument()
    await waitFor(() => expect(new URLSearchParams(location().search).get('search')).toBe('digest'))
    expect(server.listCalls.at(-1)).toMatchObject({ status: 'COMPLETED', search: 'digest', page: '1' })
  })

  test('restores filters from URL query string', async () => {
    const server = jobsServer([
      jobFixture({ name: 'job-waiting', status: 'WAITING' }),
      jobFixture({ name: 'job-failed', status: 'FAILED', completedAt: '2026-11-20T10:01:00.000Z' }),
    ])
    mockApi(server.routes)

    renderApp(`/queues/${QUEUE.id}/jobs?status=FAILED&search=failed`)
    expect(await screen.findByText('job-failed', JOB_NAME)).toBeInTheDocument()
    expect(screen.queryByText('job-waiting', JOB_NAME)).not.toBeInTheDocument()
    expect(screen.getByRole('searchbox')).toHaveValue('failed')
    expect(screen.getByLabelText('Filter by status')).toHaveValue('FAILED')
  })

  test('paginates through jobs', async () => {
    const server = jobsServer(
      Array.from({ length: 25 }, (_, i) => jobFixture({ name: `job-${String(i).padStart(2, '0')}` }))
    )
    mockApi(server.routes)

    const { user, location } = renderApp(`/queues/${QUEUE.id}/jobs`)
    expect(await screen.findByText('Page 1 of 2 · 25 total')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('job-24', JOB_NAME)).toBeInTheDocument()
    await waitFor(() => expect(location().search).toBe('?page=2'))
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  test('cancels a WAITING job immediately and shows "Cancelling…" for an ACTIVE job', async () => {
    const waitingJob = jobFixture({ id: '11111111-1111-4111-8111-111111111111', name: 'wait-job', status: 'WAITING' })
    const activeJob = jobFixture({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'run-job',
      status: 'ACTIVE',
      startedAt: '2026-11-20T10:00:05.000Z',
    })
    const server = jobsServer([waitingJob, activeJob])
    mockApi(server.routes)

    const { user } = renderApp(`/queues/${QUEUE.id}/jobs`)
    await screen.findByText('wait-job', JOB_NAME)

    // Cancel WAITING job -> CANCELLED.
    await user.click(within(rowFor('wait-job')).getByRole('button', { name: /Cancel wait-job/i }))
    const waitDialog = screen.getByRole('dialog')
    await user.click(within(waitDialog).getByRole('button', { name: 'Cancel job' }))
    await waitFor(() => expect(within(rowFor('wait-job')).getByText('CANCELLED')).toBeInTheDocument())

    // Cancel ACTIVE job -> stays ACTIVE and displays "Cancelling…".
    await user.click(within(rowFor('run-job')).getByRole('button', { name: /Cancel run-job/i }))
    const activeDialog = screen.getByRole('dialog')
    await user.click(within(activeDialog).getByRole('button', { name: 'Request cancel' }))
    await waitFor(() => expect(within(rowFor('run-job')).getByText('Cancelling…')).toBeInTheDocument())
    expect(within(rowFor('run-job')).getByText('ACTIVE')).toBeInTheDocument()
    expect(within(rowFor('run-job')).queryByRole('button', { name: /Cancel run-job/i })).not.toBeInTheDocument()
  })
})

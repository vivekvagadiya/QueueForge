import { act, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { tokenStore } from '../api/client.js'
import { mockApi, ok, queueFixture } from '../test/mockApi.js'
import { renderApp } from '../test/renderApp.jsx'

const USER = { id: 'u1', name: 'Ada', email: 'ada@example.com', status: 'ACTIVE' }
const meta = (total, statusCounts, page = 1, limit = 20) => ({
  page,
  limit,
  total,
  totalPages: Math.ceil(total / limit),
  statusCounts,
})

const workerFixture = (overrides = {}) => ({
  id: crypto.randomUUID(),
  name: 'worker-1',
  hostname: 'host-1',
  processId: 1001,
  status: 'RUNNING',
  concurrency: 4,
  activeJobs: 1,
  consumesAllQueues: true,
  queueIds: [],
  lastHeartbeatAt: '2026-11-20T10:00:00.000Z',
  heartbeatAgeMs: 3000,
  startedAt: '2026-11-20T09:50:00.000Z',
  stoppedAt: null,
  ...overrides,
})

beforeEach(() => tokenStore.set('tok'))
afterEach(() => vi.useRealTimers())

describe('WorkersPage', () => {
  test('renders status tab counts, cluster/worker capacity bars, and filters by status tab', async () => {
    const q1 = queueFixture({ id: 'q1', name: 'emails' })
    const workers = [
      workerFixture({ name: 'w-run', status: 'RUNNING', activeJobs: 3, concurrency: 4, consumesAllQueues: true }),
      workerFixture({
        name: 'w-drain',
        status: 'DRAINING',
        activeJobs: 1,
        concurrency: 2,
        consumesAllQueues: false,
        queueIds: [q1.id],
      }),
      workerFixture({ name: 'w-bad', status: 'UNHEALTHY', activeJobs: 0, concurrency: 2, heartbeatAgeMs: 40_000 }),
      workerFixture({
        name: 'w-stop',
        status: 'STOPPED',
        activeJobs: 2,
        concurrency: 4,
        stoppedAt: '2026-11-20T09:55:00.000Z',
      }),
    ]
    const statusCounts = { RUNNING: 1, DRAINING: 1, UNHEALTHY: 1, STOPPED: 1 }

    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /queues': () => ok([q1], { page: 1, limit: 100, total: 1, totalPages: 1 }),
      'GET /dashboard/summary': () =>
        ok({
          jobs: { total: 0, byStatus: {} },
          queues: { total: 1, byStatus: { ACTIVE: 1, PAUSED: 0, ARCHIVED: 0 }, busiest: [] },
          workers: { total: 4, byStatus: statusCounts, activeJobs: 4, concurrency: 8 },
          recentFailures: [],
          generatedAt: '2026-11-20T10:00:00.000Z',
        }),
      'GET /workers': ({ query }) => {
        const st = query.get('status')
        const rows = st ? workers.filter((w) => st.split(',').includes(w.status)) : workers
        return ok(rows, meta(rows.length, statusCounts))
      },
    })

    const { user, location } = renderApp('/workers')

    expect(await screen.findByText('w-run')).toBeInTheDocument()

    // Status tab counts.
    const tabs = within(screen.getByRole('group', { name: 'Filter by status' }))
    expect(within(tabs.getByRole('button', { name: /All workers/ })).getByText('4')).toBeInTheDocument()
    expect(within(tabs.getByRole('button', { name: /Running/ })).getByText('1')).toBeInTheDocument()
    expect(within(tabs.getByRole('button', { name: /Draining/ })).getByText('1')).toBeInTheDocument()
    expect(within(tabs.getByRole('button', { name: /Unhealthy/ })).getByText('1')).toBeInTheDocument()
    expect(within(tabs.getByRole('button', { name: /Stopped/ })).getByText('1')).toBeInTheDocument()

    // Cluster capacity card & per-worker capacity bar.
    const clusterCard = screen.getByLabelText('Cluster capacity')
    expect(within(clusterCard).getByText('4 / 8')).toBeInTheDocument()
    expect(clusterCard.querySelector('.capacity-bar-wide > span')).toHaveStyle({ width: '50%' })

    const runRow = screen.getByText('w-run').closest('tr')
    expect(within(runRow).getByText('3/4')).toBeInTheDocument()
    expect(runRow.querySelector('.capacity-bar > span')).toHaveStyle({ width: '75%' })

    // Queue chips.
    expect(within(runRow).getByText('All queues')).toBeInTheDocument()
    const drainRow = screen.getByText('w-drain').closest('tr')
    expect(within(drainRow).getByText('emails')).toBeInTheDocument()

    // Status filter tab updates URL and table.
    await user.click(tabs.getByRole('button', { name: /Unhealthy/ }))
    await waitFor(() => expect(location().search).toBe('?status=UNHEALTHY'))
    expect(screen.getByText('w-bad')).toBeInTheDocument()
    expect(screen.queryByText('w-run')).not.toBeInTheDocument()
  })

  test('advances heartbeat age locally between reloads', async () => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'Date'],
      now: new Date('2026-11-20T10:00:00.000Z'),
    })

    let workerFetches = 0
    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /queues': () => ok([], { page: 1, limit: 100, total: 0, totalPages: 0 }),
      'GET /dashboard/summary': () =>
        ok({
          jobs: { total: 0, byStatus: {} },
          queues: { total: 0, byStatus: { ACTIVE: 0, PAUSED: 0, ARCHIVED: 0 }, busiest: [] },
          workers: { total: 1, byStatus: { RUNNING: 1 }, activeJobs: 0, concurrency: 4 },
          recentFailures: [],
          generatedAt: '2026-11-20T10:00:00.000Z',
        }),
      'GET /workers': () => {
        workerFetches += 1
        return ok(
          [workerFixture({ name: 'w-tick', status: 'RUNNING', heartbeatAgeMs: 6000 })],
          meta(1, { RUNNING: 1 })
        )
      },
    })

    renderApp('/workers')
    expect(await screen.findByText('6s ago')).toBeInTheDocument()
    expect(workerFetches).toBe(1)

    // Advance 10 s (two 5 s ticks, below the 15 s poll interval): age climbs to 16s ago + "late" without refetching.
    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })

    const tickRow = screen.getByText('w-tick').closest('tr')
    expect(within(tickRow).getByText(/16s ago/)).toBeInTheDocument()
    expect(within(tickRow).getByText('late')).toBeInTheDocument()
    expect(workerFetches).toBe(1)
  })
})

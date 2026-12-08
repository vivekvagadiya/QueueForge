import { screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, test } from 'vitest'
import { tokenStore } from '../api/client.js'
import { fail, mockApi, ok } from '../test/mockApi.js'
import { renderApp } from '../test/renderApp.jsx'

const USER = { id: 'u1', name: 'Ada', email: 'ada@example.com', status: 'ACTIVE' }

const emptySummary = () => ({
  jobs: {
    total: 0,
    byStatus: {
      SCHEDULED: 0,
      WAITING: 0,
      ACTIVE: 0,
      RETRYING: 0,
      COMPLETED: 0,
      FAILED: 0,
      DEAD: 0,
      CANCELLED: 0,
    },
  },
  queues: { total: 0, byStatus: { ACTIVE: 0, PAUSED: 0, ARCHIVED: 0 }, busiest: [] },
  workers: { total: 0, byStatus: { STARTING: 0, RUNNING: 0, DRAINING: 0, STOPPED: 0, UNHEALTHY: 0 }, activeJobs: 0, concurrency: 0 },
  recentFailures: [],
  generatedAt: '2026-11-20T10:00:00.000Z',
})

const throughputFixture = (window = '1h') => ({
  window,
  bucketSeconds: window === '24h' ? 1800 : 60,
  points: [
    { at: '2026-11-20T09:58:00.000Z', completed: 4, failed: 1, submitted: 5 },
    { at: '2026-11-20T09:59:00.000Z', completed: 6, failed: 0, submitted: 7 },
  ],
  totals: { completed: 10, failed: 1, submitted: 12 },
})

beforeEach(() => tokenStore.set('tok'))

describe('OverviewPage', () => {
  test('renders empty state when the account has no queues', async () => {
    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /dashboard/summary': () => ok(emptySummary()),
    })

    renderApp('/')
    expect(await screen.findByText('Your system is ready')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Create your first queue' })).toHaveAttribute('href', '/queues')
  })

  test('renders error state on summary failure and recovers on retry', async () => {
    let attempts = 0
    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /dashboard/summary': () => {
        attempts += 1
        return attempts === 1
          ? fail(500, 'INTERNAL_ERROR', 'Database temporarily unavailable')
          : ok(emptySummary())
      },
    })

    const { user } = renderApp('/')
    expect(await screen.findByText('Database temporarily unavailable')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Your system is ready')).toBeInTheDocument()
  })

  test('renders loaded KPIs, throughput, busiest queues, workers, and recent failures', async () => {
    const throughputWindows = []
    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /dashboard/summary': () =>
        ok({
          jobs: {
            total: 18,
            byStatus: {
              SCHEDULED: 1,
              WAITING: 4,
              ACTIVE: 2,
              RETRYING: 1,
              COMPLETED: 8,
              FAILED: 1,
              DEAD: 1,
              CANCELLED: 0,
            },
          },
          queues: {
            total: 3,
            byStatus: { ACTIVE: 1, PAUSED: 1, ARCHIVED: 1 },
            busiest: [
              {
                id: 'q1',
                name: 'emails',
                status: 'ACTIVE',
                concurrency: 5,
                counts: { waiting: 4, active: 2, delayed: 2, completed: 8, failed: 2 },
              },
            ],
          },
          workers: {
            total: 2,
            byStatus: { STARTING: 0, RUNNING: 2, DRAINING: 0, STOPPED: 0, UNHEALTHY: 0 },
            activeJobs: 2,
            concurrency: 10,
          },
          recentFailures: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              queueId: 'q1',
              queueName: 'emails',
              name: 'send-receipt',
              status: 'DEAD',
              attemptsMade: 3,
              maxAttempts: 3,
              lastError: { code: 'SMTP_DOWN', message: 'Connection refused' },
              updatedAt: '2026-11-20T09:59:00.000Z',
            },
          ],
          generatedAt: '2026-11-20T10:00:00.000Z',
        }),
      'GET /dashboard/throughput': ({ query }) => {
        const w = query.get('window') ?? '1h'
        throughputWindows.push(w)
        return ok(throughputFixture(w))
      },
      'GET /workers': () =>
        ok(
          [
            {
              id: 'w1',
              name: 'worker-1',
              hostname: 'app-1',
              processId: 4242,
              status: 'RUNNING',
              concurrency: 10,
              activeJobs: 2,
              consumesAllQueues: true,
              queueIds: [],
              heartbeatAgeMs: 1000,
            },
          ],
          { page: 1, limit: 5, total: 1, totalPages: 1, statusCounts: { RUNNING: 1 } }
        ),
    })

    const { user } = renderApp('/')

    const kpis = within(await screen.findByRole('region', { name: 'Key numbers' }))
    expect(kpis.getByText('1 active · 1 paused')).toBeInTheDocument()
    expect(kpis.getByText('2 / 10 worker slots busy')).toBeInTheDocument()
    expect(kpis.getByText('1 dead · 1 retrying')).toBeInTheDocument()
    expect(kpis.getByText('All healthy')).toBeInTheDocument()

    // Busiest queues card.
    const queuesCard = within(screen.getByRole('region', { name: 'Queues' }))
    expect(queuesCard.getByRole('link', { name: 'emails' })).toBeInTheDocument()

    // Workers card.
    const workersCard = within(screen.getByRole('region', { name: 'Workers' }))
    expect(await workersCard.findByText(/app-1/)).toBeInTheDocument()
    expect(workersCard.getByText(/2\/10 slots/)).toBeInTheDocument()

    // Recent failures card.
    const failuresCard = within(screen.getByRole('region', { name: 'Recent failures' }))
    expect(failuresCard.getByText('send-receipt')).toBeInTheDocument()
    expect(failuresCard.getByText('Connection refused')).toBeInTheDocument()

    // Throughput card and window switch.
    const tpCard = within(screen.getByRole('region', { name: 'Throughput' }))
    expect(await tpCard.findByText('9.1%')).toBeInTheDocument()
    await user.click(tpCard.getByRole('button', { name: '24h' }))
    await waitFor(() => expect(throughputWindows).toContain('24h'))
    expect(tpCard.getByText(/per 30 minutes/)).toBeInTheDocument()
  })
})

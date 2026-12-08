import { screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, test } from 'vitest'
import { tokenStore } from '../../api/client.js'
import { mockApi, ok, queueFixture } from '../../test/mockApi.js'
import { renderApp } from '../../test/renderApp.jsx'

const USER = { id: 'u1', name: 'Ada', email: 'ada@example.com', status: 'ACTIVE' }
const QUEUE = queueFixture({ id: 'q1', name: 'billing' })

beforeEach(() => tokenStore.set('tok'))

describe('JobDetailPage', () => {
  test('renders lifecycle timeline, attempts table, result, and error details while never showing error stacks', async () => {
    const jobId = '11111111-1111-4111-8111-111111111111'
    const job = {
      id: jobId,
      queueId: QUEUE.id,
      name: 'charge.card',
      payload: { orderId: 'ord-42', amount: 1999 },
      status: 'FAILED',
      priority: 10,
      attemptsMade: 2,
      maxAttempts: 3,
      idempotencyKey: 'idem-42',
      scheduledAt: null,
      startedAt: '2026-11-20T10:01:00.000Z',
      completedAt: '2026-11-20T10:01:05.000Z',
      cancelRequestedAt: null,
      result: null,
      lastError: {
        code: 'CARD_DECLINED',
        message: 'Insufficient funds',
        attempt: 2,
        stack: 'SecretStackFrame: Insufficient funds\n    at /internal/secret-handler.js:99:13',
      },
      createdAt: '2026-11-20T10:00:00.000Z',
      updatedAt: '2026-11-20T10:01:05.000Z',
      attempts: [
        {
          id: 'att-1',
          attemptNumber: 1,
          workerId: 'w1',
          worker: { name: 'worker-a', hostname: 'node-a', processId: 101 },
          status: 'INTERRUPTED',
          startedAt: '2026-11-20T10:00:10.000Z',
          finishedAt: '2026-11-20T10:00:40.000Z',
          durationMs: 30000,
          errorCode: 'LEASE_EXPIRED',
          errorMessage: 'Worker lease expired',
          errorStack: 'SecretStackFrame: lease expired\n    at /internal/secret-worker.js:12:5',
          result: null,
        },
        {
          id: 'att-2',
          attemptNumber: 2,
          workerId: 'w2',
          worker: { name: 'worker-b', hostname: 'node-b', processId: 202 },
          status: 'FAILED',
          startedAt: '2026-11-20T10:01:00.000Z',
          finishedAt: '2026-11-20T10:01:05.000Z',
          durationMs: 5000,
          errorCode: 'CARD_DECLINED',
          errorMessage: 'Insufficient funds',
          errorStack: 'SecretStackFrame: Insufficient funds\n    at /internal/secret-handler.js:99:13',
          result: null,
        },
      ],
    }

    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /jobs/:id': () => ok(job),
      'GET /queues/:id': () => ok(QUEUE),
    })

    renderApp(`/jobs/${jobId}`)

    expect(await screen.findByRole('heading', { name: /charge\.card/i })).toBeInTheDocument()
    expect(screen.getByText('2 of 3')).toBeInTheDocument()
    expect(screen.getByText('idem-42')).toBeInTheDocument()

    // Last error panel.
    const errorPanel = screen.getByRole('region', { name: 'Last error' })
    expect(within(errorPanel).getByText('CARD_DECLINED')).toBeInTheDocument()
    expect(within(errorPanel).getByText('Insufficient funds')).toBeInTheDocument()
    expect(within(errorPanel).getByText('attempt 2')).toBeInTheDocument()

    // Payload & Result panels.
    const payloadPanel = screen.getByRole('region', { name: 'Payload' })
    expect(payloadPanel.querySelector('pre')).toHaveTextContent(/"orderId":\s*"ord-42"/)
    expect(screen.getByText('No result yet.')).toBeInTheDocument()

    // Lifecycle timeline.
    const timeline = screen.getByRole('region', { name: 'Lifecycle' })
    expect(within(timeline).getByText('Created')).toBeInTheDocument()
    expect(within(timeline).getByText('Attempt 1')).toBeInTheDocument()
    expect(within(timeline).getByText('Recovered and requeued')).toBeInTheDocument()
    expect(within(timeline).getByText('Attempt 2')).toBeInTheDocument()
    expect(within(timeline).getByText('Failed')).toBeInTheDocument()

    // Attempts table.
    const attemptsSection = screen.getByRole('region', { name: 'Attempts' })
    expect(within(attemptsSection).getByText('node-a · pid 101')).toBeInTheDocument()
    expect(within(attemptsSection).getByText('node-b · pid 202')).toBeInTheDocument()
    expect(within(attemptsSection).getByText('LEASE_EXPIRED: Worker lease expired')).toBeInTheDocument()
    expect(within(attemptsSection).getByText('CARD_DECLINED: Insufficient funds')).toBeInTheDocument()

    // Error stacks are never exposed anywhere in the DOM.
    expect(document.body.textContent).not.toContain('SecretStackFrame')
    expect(document.body.textContent).not.toContain('/internal/secret-handler.js')
    expect(document.body.textContent).not.toContain('/internal/secret-worker.js')
  })

  test('renders job result JSON when completed', async () => {
    const jobId = '22222222-2222-4222-8222-222222222222'
    mockApi({
      'GET /auth/me': () => ok(USER),
      'GET /jobs/:id': () =>
        ok({
          id: jobId,
          queueId: QUEUE.id,
          name: 'system.echo',
          payload: { msg: 'hi' },
          status: 'COMPLETED',
          priority: 0,
          attemptsMade: 1,
          maxAttempts: 3,
          idempotencyKey: null,
          scheduledAt: null,
          startedAt: '2026-11-20T10:00:01.000Z',
          completedAt: '2026-11-20T10:00:02.000Z',
          cancelRequestedAt: null,
          result: { echoed: 'hi' },
          lastError: null,
          createdAt: '2026-11-20T10:00:00.000Z',
          updatedAt: '2026-11-20T10:00:02.000Z',
          attempts: [
            {
              id: 'att-ok',
              attemptNumber: 1,
              workerId: 'w1',
              worker: { name: 'w1', hostname: 'host-1', processId: 55 },
              status: 'SUCCEEDED',
              startedAt: '2026-11-20T10:00:01.000Z',
              finishedAt: '2026-11-20T10:00:02.000Z',
              durationMs: 1000,
              errorCode: null,
              errorMessage: null,
              result: { echoed: 'hi' },
            },
          ],
        }),
      'GET /queues/:id': () => ok(QUEUE),
    })

    renderApp(`/jobs/${jobId}`)
    const resultPanel = await screen.findByRole('region', { name: 'Result' })
    expect(resultPanel.querySelector('pre')).toHaveTextContent(/"echoed":\s*"hi"/)
    expect(screen.getByText('Completed')).toBeInTheDocument()
  })
})

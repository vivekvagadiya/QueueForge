import { act, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { tokenStore } from '../api/client.js'
import { AuthProvider } from '../auth/AuthContext.jsx'
import { Layout } from '../components/Layout.jsx'
import { ToastProvider } from '../components/Toasts.jsx'
import { mockApi, ok } from '../test/mockApi.js'
import { RealtimeProvider } from './RealtimeProvider.jsx'
import { useLiveRefresh } from './useLiveRefresh.js'

// Controllable fake Socket.IO client instance for RealtimeProvider tests.
const listeners = new Map()
const fakeSocket = {
  on: vi.fn((event, handler) => {
    if (!listeners.has(event)) listeners.set(event, new Set())
    listeners.get(event).add(handler)
  }),
  removeAllListeners: vi.fn(() => listeners.clear()),
  disconnect: vi.fn(),
}

function emitSocket(event, ...args) {
  for (const handler of listeners.get(event) ?? []) {
    handler(...args)
  }
}

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => fakeSocket),
}))

const USER = { id: 'u1', name: 'Ada', email: 'ada@example.com', status: 'ACTIVE' }

function Probe({ match, onRefresh }) {
  useLiveRefresh(match, onRefresh, { delayMs: 300 })
  return <div>probe</div>
}

function renderWithRealtime({ match = () => true, onRefresh = () => {} } = {}) {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <AuthProvider>
        <RealtimeProvider>
          <ToastProvider>
            <Routes>
              <Route element={<Layout />}>
                <Route index element={<Probe match={match} onRefresh={onRefresh} />} />
              </Route>
            </Routes>
          </ToastProvider>
        </RealtimeProvider>
      </AuthProvider>
    </MemoryRouter>
  )
}

beforeEach(() => {
  listeners.clear()
  fakeSocket.on.mockClear()
  fakeSocket.removeAllListeners.mockClear()
  fakeSocket.disconnect.mockClear()
  tokenStore.set('tok')
  mockApi({ 'GET /auth/me': () => ok(USER) })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('RealtimeProvider and useLiveRefresh', () => {
  test('top-bar live indicator reflects connecting, live, reconnecting, and off states', async () => {
    renderWithRealtime()
    expect(await screen.findByText('Connecting…')).toBeInTheDocument()

    await act(async () => emitSocket('connect'))
    expect(screen.getByText('Live')).toBeInTheDocument()

    await act(async () => emitSocket('disconnect', 'transport close'))
    expect(screen.getByText('Reconnecting…')).toBeInTheDocument()

    await act(async () => emitSocket('connect'))
    expect(screen.getByText('Live')).toBeInTheDocument()

    await act(async () => emitSocket('disconnect', 'io server disconnect'))
    expect(screen.getByText('Live updates off')).toBeInTheDocument()

    await act(async () => emitSocket('connect_error', { message: 'UNAUTHORIZED' }))
    expect(screen.getByText('Live updates off')).toBeInTheDocument()
  })

  test('shows "Live updates off" when signed out', () => {
    tokenStore.clear()
    render(
      <MemoryRouter initialEntries={['/']}>
        <AuthProvider>
          <RealtimeProvider>
            <ToastProvider>
              <Routes>
                <Route element={<Layout />}>
                  <Route index element={<div>signed out</div>} />
                </Route>
              </Routes>
            </ToastProvider>
          </RealtimeProvider>
        </AuthProvider>
      </MemoryRouter>
    )
    expect(screen.getByText('Live updates off')).toBeInTheDocument()
  })

  test('useLiveRefresh debounces bursts, ignores non-matching events, and reloads on resync or reconnect', async () => {
    const onRefresh = vi.fn()

    renderWithRealtime({
      match: (e) => e.type === 'job' && e.queueId === 'q1',
      onRefresh,
    })

    // Wait for AuthProvider /auth/me microtask & socket effect on real timers.
    await screen.findByText('Connecting…')
    await act(async () => emitSocket('connect'))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    // Non-matching events do not schedule a refresh.
    await act(async () => {
      emitSocket('events', [
        { type: 'job', id: 'j9', queueId: 'q-other', status: 'COMPLETED' },
        { type: 'worker', id: 'w1', status: 'RUNNING' },
      ])
      vi.advanceTimersByTime(500)
    })
    expect(onRefresh).not.toHaveBeenCalled()

    // Burst of matching events within 300ms debounces into a single reload.
    await act(async () => {
      emitSocket('events', [{ type: 'job', id: 'j1', queueId: 'q1', status: 'ACTIVE' }])
      vi.advanceTimersByTime(150)
      emitSocket('events', [{ type: 'job', id: 'j1', queueId: 'q1', status: 'COMPLETED' }])
      vi.advanceTimersByTime(150)
      // Total 300ms since first, only 150ms since second: not fired yet.
      expect(onRefresh).not.toHaveBeenCalled()
      vi.advanceTimersByTime(150)
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)

    // Server 'resync' triggers a reload.
    await act(async () => {
      emitSocket('resync')
      vi.advanceTimersByTime(300)
    })
    expect(onRefresh).toHaveBeenCalledTimes(2)

    // Reconnecting (disconnect followed by connect) triggers a resync reload.
    await act(async () => {
      emitSocket('disconnect', 'transport close')
      emitSocket('connect')
      vi.advanceTimersByTime(300)
    })
    expect(onRefresh).toHaveBeenCalledTimes(3)
  })
})

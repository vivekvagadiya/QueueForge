import { API_BASE_URL, ApiError, apiRequest } from './client.js'

export const authApi = {
  login: (credentials) => apiRequest('/auth/login', { method: 'POST', body: credentials, auth: false }),
  register: (input) => apiRequest('/auth/register', { method: 'POST', body: input, auth: false }),
  me: (options) => apiRequest('/auth/me', options),
}

export const queuesApi = {
  /** `{ page, limit, status: string[], search }` → `{ data, meta }` */
  list: (query, options) => apiRequest('/queues', { query, ...options }),
  get: (queueId, options) => apiRequest(`/queues/${queueId}`, options),
  create: (input) => apiRequest('/queues', { method: 'POST', body: input }),
  update: (queueId, changes) => apiRequest(`/queues/${queueId}`, { method: 'PATCH', body: changes }),
  pause: (queueId) => apiRequest(`/queues/${queueId}/pause`, { method: 'POST' }),
  resume: (queueId) => apiRequest(`/queues/${queueId}/resume`, { method: 'POST' }),
}

export const jobsApi = {
  /** Jobs across all of the caller's queues. `{ page, limit, status, search, queueId }` → `{ data (with queueName), meta }` */
  listAll: (query, options) => apiRequest('/jobs', { query, ...options }),
  /** `{ page, limit, status, search }` → `{ data, meta }` */
  list: (queueId, query, options) => apiRequest(`/queues/${queueId}/jobs`, { query, ...options }),
  /** Job with `attempts`. */
  get: (jobId, options) => apiRequest(`/jobs/${jobId}`, options),
  submit: (queueId, input) => apiRequest(`/queues/${queueId}/jobs`, { method: 'POST', body: input }),
  /** Waiting/scheduled/retrying jobs come back CANCELLED; running ones stay ACTIVE with cancelRequestedAt. */
  cancel: (jobId) => apiRequest(`/jobs/${jobId}/cancel`, { method: 'POST' }),
}

export const workersApi = {
  /** `{ page, limit, status }` → `{ data, meta: { ..., statusCounts } }` */
  list: (query, options) => apiRequest('/workers', { query, ...options }),
}

export const dashboardApi = {
  /** Overview aggregates for the caller's queues, plus shared worker counts. */
  summary: (options) => apiRequest('/dashboard/summary', options),
  /** Job counts per queue for the given IDs → `{ [queueId]: { waiting, active, delayed, completed, failed } }`. */
  queueStats: (queueIds, options) => apiRequest('/dashboard/queue-stats', { query: { queueIds }, ...options }),
  /** `window`: '15m' | '1h' | '24h' → `{ window, bucketSeconds, points, totals }` */
  throughput: (window, options) => apiRequest('/dashboard/throughput', { query: { window }, ...options }),
}

export const healthApi = {
  /**
   * Readiness report `{ status, checks: { name: { status, critical, latencyMs, error? } }, timestamp }`.
   * The API answers 503 with the same body when a critical check is down, so the
   * body is returned for both 200 and 503; only an unreachable API or another
   * error throws.
   */
  async ready({ signal } = {}) {
    let res
    try {
      res = await fetch(`${API_BASE_URL}/health/ready`, { headers: { Accept: 'application/json' }, signal })
    } catch (err) {
      if (err?.name === 'AbortError') throw err
      throw new ApiError({ status: 0, code: 'NETWORK_ERROR', message: 'Cannot reach the QueueForge API. Is it running?' })
    }
    const body = await res.json().catch(() => null)
    if ((res.ok || res.status === 503) && body?.data?.checks) return { success: res.ok, data: body.data }
    throw new ApiError({
      status: res.status,
      code: body?.error?.code ?? `HTTP_${res.status}`,
      message: body?.error?.message ?? `Health check failed (${res.status})`,
    })
  },
}

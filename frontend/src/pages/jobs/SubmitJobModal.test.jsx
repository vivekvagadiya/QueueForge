import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { fail, mockApi, ok, queueFixture } from '../../test/mockApi.js'
import { SubmitJobModal } from './SubmitJobModal.jsx'

const QUEUE = queueFixture({
  id: 'q1',
  name: 'emails',
  defaultJobOptions: { priority: 5, maxAttempts: 7 },
})

function renderModal(overrides = {}) {
  const onClose = vi.fn()
  const onSubmitted = vi.fn()
  const user = userEvent.setup()
  render(<SubmitJobModal queue={QUEUE} onClose={onClose} onSubmitted={onSubmitted} {...overrides} />)
  return { user, onClose, onSubmitted }
}

describe('SubmitJobModal', () => {
  test('validates JSON object payload and rejects invalid JSON or non-object values', async () => {
    const fetchSpy = mockApi({})
    const { user } = renderModal()

    await user.type(screen.getByLabelText('Job name'), 'system.echo')

    const payloadBox = screen.getByLabelText('Payload (JSON object)')
    fireEvent.change(payloadBox, { target: { value: '{bad json' } })
    await user.click(screen.getByRole('button', { name: 'Submit job' }))
    expect(await screen.findByText(/Invalid JSON:/i)).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()

    fireEvent.change(payloadBox, { target: { value: '[1, 2, 3]' } })
    await user.click(screen.getByRole('button', { name: 'Submit job' }))
    expect(await screen.findByText(/Payload must be a JSON object/i)).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('sends delay in seconds as delayMs and omits blank priority/maxAttempts to use queue defaults', async () => {
    let sentBody = null
    mockApi({
      'POST /queues/:id/jobs': ({ body }) => {
        sentBody = body
        return [201, ok({ id: 'j1', name: body.name, status: 'SCHEDULED' })]
      },
    })

    const { user, onSubmitted } = renderModal()
    expect(screen.getByText(/Blank = 5/)).toBeInTheDocument()
    expect(screen.getByText(/Blank = queue default \(7\)/)).toBeInTheDocument()

    await user.type(screen.getByLabelText('Job name'), 'system.echo')
    fireEvent.change(screen.getByLabelText('Payload (JSON object)'), { target: { value: '' } })
    await user.click(screen.getByRole('radio', { name: 'After a delay' }))
    await user.type(screen.getByLabelText('Delay (seconds)'), '12.5')

    await user.click(screen.getByRole('button', { name: 'Submit job' }))
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1))

    expect(sentBody).toEqual({
      name: 'system.echo',
      payload: {},
      delayMs: 12_500,
    })
    expect('priority' in sentBody).toBe(false)
    expect('maxAttempts' in sentBody).toBe(false)
  })

  test('sends local date and time as an ISO scheduledAt string', async () => {
    let sentBody = null
    mockApi({
      'POST /queues/:id/jobs': ({ body }) => {
        sentBody = body
        return [201, ok({ id: 'j2', name: body.name, status: 'SCHEDULED' })]
      },
    })

    const { user, onSubmitted } = renderModal()
    await user.type(screen.getByLabelText('Job name'), 'system.sleep')
    await user.click(screen.getByRole('radio', { name: 'At a time' }))

    const futureLocal = '2099-06-15T14:30'
    fireEvent.change(screen.getByLabelText('Run at (your local time)'), { target: { value: futureLocal } })
    await user.click(screen.getByRole('button', { name: 'Submit job' }))

    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1))
    expect(sentBody.scheduledAt).toBe(new Date(futureLocal).toISOString())
    expect('delayMs' in sentBody).toBe(false)
  })

  test('shows IDEMPOTENCY_KEY_CONFLICT on the idempotency key field', async () => {
    mockApi({
      'POST /queues/:id/jobs': () =>
        fail(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key was already used for a different job', {
          jobId: 'existing-1',
        }),
    })

    const { user, onSubmitted } = renderModal()
    await user.type(screen.getByLabelText('Job name'), 'system.echo')
    await user.type(screen.getByLabelText('Idempotency key (optional)'), 'dup-key-1')
    await user.click(screen.getByRole('button', { name: 'Submit job' }))

    expect(await screen.findByText('Idempotency key was already used for a different job')).toBeInTheDocument()
    const keyInput = screen.getByLabelText('Idempotency key (optional)')
    expect(keyInput.closest('.field')).toHaveClass('field-invalid')
    expect(keyInput.closest('.field').querySelector('#job-idempotency-key-error')).toHaveTextContent(
      'Idempotency key was already used for a different job'
    )
    expect(onSubmitted).not.toHaveBeenCalled()
  })
})

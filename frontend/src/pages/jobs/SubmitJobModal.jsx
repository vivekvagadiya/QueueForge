import { useState } from 'react'
import { jobsApi } from '../../api/endpoints.js'
import { Modal } from '../../components/Modal.jsx'
import { Field } from '../../components/ui.jsx'
import { BUILTIN_HANDLERS } from './jobConstants.js'
import { buildSubmitPayload, EMPTY_FORM, SERVER_FIELD } from './submitJobForm.js'

/** Example payloads for the built-in handlers (src/worker/handlers/builtin.js). */
const PRESETS = {
  'system.echo': { message: 'Hello from QueueForge' },
  'system.sleep': { ms: 5000 },
  'system.fail': { message: 'Intentional failure', retryable: true },
}
const PRESET_HELP = {
  'system.echo': 'Returns the payload',
  'system.sleep': 'Waits payload.ms',
  'system.fail': 'Always fails',
}

const SCHEDULES = [
  ['now', 'Now'],
  ['delay', 'After a delay'],
  ['at', 'At a time'],
]

/** Live JSON check for the payload editor (the submit validation stays authoritative). */
function jsonState(text) {
  if (!text.trim()) return { ok: true, message: 'Empty: sends {}' }
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, message: 'Must be a JSON object' }
    return { ok: true, message: 'Valid JSON object', value }
  } catch (err) {
    return { ok: false, message: err.message }
  }
}

/**
 * Submits a job. Pass `queue` for a fixed queue, or `queues` (+ optional
 * `initialQueueId`) to let the user pick one. Calls onSubmitted with the persisted job.
 */
export function SubmitJobModal({ queue: fixedQueue, queues, initialQueueId, onClose, onSubmitted }) {
  const [queueId, setQueueId] = useState(fixedQueue?.id ?? initialQueueId ?? queues?.[0]?.id ?? '')
  const queue = fixedQueue ?? queues?.find((q) => q.id === queueId) ?? null
  const [values, setValues] = useState(EMPTY_FORM)
  const [errors, setErrors] = useState({})
  const [formError, setFormError] = useState(null)
  const [saving, setSaving] = useState(false)
  const set = (key) => (e) => setValues((v) => ({ ...v, [key]: e.target.value }))
  const defaults = queue?.defaultJobOptions ?? {}
  const payloadCheck = jsonState(values.payload)

  const applyPreset = (name) => {
    setValues((v) => ({ ...v, name, payload: JSON.stringify(PRESETS[name], null, 2) }))
    setErrors((e) => ({ ...e, name: undefined, payload: undefined }))
  }

  const formatPayload = () => {
    if (payloadCheck.ok && payloadCheck.value) {
      setValues((v) => ({ ...v, payload: JSON.stringify(payloadCheck.value, null, 2) }))
    }
  }

  const submit = async (event) => {
    event.preventDefault()
    const { errors: clientErrors, payload } = buildSubmitPayload(values)
    if (!queue) clientErrors.queue = 'Choose a queue'
    setErrors(clientErrors)
    setFormError(null)
    if (!payload || !queue) return

    setSaving(true)
    try {
      const res = await jobsApi.submit(queue.id, payload)
      onSubmitted(res.data, queue)
    } catch (err) {
      const fieldErrors = {}
      for (const [path, message] of Object.entries(err.fieldErrors?.() ?? {})) {
        const field = SERVER_FIELD[path.split('.')[0]]
        if (field && !fieldErrors[field]) fieldErrors[field] = message
      }
      if (err.code === 'IDEMPOTENCY_KEY_CONFLICT') fieldErrors.idempotencyKey = err.message
      setErrors(fieldErrors)
      if (Object.keys(fieldErrors).length === 0) setFormError(err.message)
      setSaving(false)
    }
  }

  return (
    <Modal
      title={fixedQueue ? `Submit job to ${fixedQueue.name}` : 'Submit job'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="submit-job-form" className="button button-primary" disabled={saving || !queue}>
            {saving ? 'Submitting…' : 'Submit job'}
          </button>
        </>
      }
    >
      {queue?.status === 'PAUSED' && (
        <div className="alert alert-info">This queue is paused: the job will wait until the queue is resumed.</div>
      )}
      {formError && (
        <div className="alert alert-error" role="alert">
          {formError}
        </div>
      )}
      <form id="submit-job-form" onSubmit={submit} noValidate className="form-sections">
        <fieldset className="form-section">
          <legend>Job</legend>
          {!fixedQueue && (
            <Field label="Queue" htmlFor="job-queue" error={errors.queue}>
              <select id="job-queue" value={queueId} onChange={(e) => setQueueId(e.target.value)}>
                {queues.length === 0 && <option value="">No queues accept jobs</option>}
                {queues.map((q) => (
                  <option key={q.id} value={q.id}>
                    {q.name}
                    {q.status === 'PAUSED' ? ' (paused)' : ''}
                  </option>
                ))}
              </select>
            </Field>
          )}

          <div className="preset-row" role="group" aria-label="Built-in handlers">
            <span className="preset-label">Quick start</span>
            {BUILTIN_HANDLERS.map((h) => (
              <button
                key={h}
                type="button"
                className={`preset${values.name === h ? ' active' : ''}`}
                onClick={() => applyPreset(h)}
                title={PRESET_HELP[h]}
              >
                <span className="mono">{h}</span>
              </button>
            ))}
          </div>

          <Field label="Job name" htmlFor="job-name" error={errors.name} hint="The registered handler that runs this job.">
            <input
              id="job-name"
              className="mono-input"
              list="job-handlers"
              value={values.name}
              onChange={set('name')}
              autoComplete="off"
              placeholder="e.g. system.echo"
            />
            <datalist id="job-handlers">
              {BUILTIN_HANDLERS.map((h) => (
                <option key={h} value={h} />
              ))}
            </datalist>
          </Field>

          <div className={`field${errors.payload ? ' field-invalid' : ''}`}>
            <div className="field-label-row">
              <label htmlFor="job-payload">Payload (JSON object)</label>
              <span className={`json-status ${payloadCheck.ok ? 'json-ok' : 'json-bad'}`} aria-live="polite">
                {payloadCheck.message}
              </span>
              <button
                type="button"
                className="button button-ghost button-small"
                onClick={formatPayload}
                disabled={!payloadCheck.ok || !payloadCheck.value}
              >
                Format
              </button>
            </div>
            <textarea
              id="job-payload"
              className="code-input"
              rows={7}
              spellCheck={false}
              value={values.payload}
              onChange={set('payload')}
              aria-describedby={errors.payload ? 'job-payload-error' : undefined}
            />
            {errors.payload && (
              <p className="field-error" id="job-payload-error">
                {errors.payload}
              </p>
            )}
          </div>
        </fieldset>

        <fieldset className="form-section">
          <legend>When</legend>
          <div className="choice-group" role="radiogroup" aria-label="When to run">
            {SCHEDULES.map(([value, label]) => (
              <label key={value} className={`choice${values.schedule === value ? ' selected' : ''}`}>
                <input
                  type="radio"
                  name="schedule"
                  value={value}
                  checked={values.schedule === value}
                  onChange={set('schedule')}
                />
                {label}
              </label>
            ))}
          </div>
          {values.schedule === 'delay' && (
            <Field label="Delay (seconds)" htmlFor="job-delay" error={errors.delaySeconds} hint="Up to 365 days.">
              <input id="job-delay" inputMode="decimal" value={values.delaySeconds} onChange={set('delaySeconds')} />
            </Field>
          )}
          {values.schedule === 'at' && (
            <Field label="Run at (your local time)" htmlFor="job-run-at" error={errors.runAt}>
              <input id="job-run-at" type="datetime-local" value={values.runAt} onChange={set('runAt')} />
            </Field>
          )}
        </fieldset>

        <fieldset className="form-section">
          <legend>Options</legend>
          <div className="field-row">
            <Field
              label="Priority"
              htmlFor="job-priority"
              error={errors.priority}
              hint={`Higher runs first. Blank = ${defaults.priority ?? 0}`}
            >
              <input id="job-priority" inputMode="numeric" value={values.priority} onChange={set('priority')} />
            </Field>
            <Field
              label="Max attempts"
              htmlFor="job-max-attempts"
              error={errors.maxAttempts}
              hint={`Blank = queue default (${defaults.maxAttempts ?? 3})`}
            >
              <input id="job-max-attempts" inputMode="numeric" value={values.maxAttempts} onChange={set('maxAttempts')} />
            </Field>
          </div>
          <Field
            label="Idempotency key (optional)"
            htmlFor="job-idempotency-key"
            error={errors.idempotencyKey}
            hint="Submitting the same key again returns the original job instead of creating a duplicate."
          >
            <input
              id="job-idempotency-key"
              className="mono-input"
              value={values.idempotencyKey}
              onChange={set('idempotencyKey')}
              autoComplete="off"
            />
          </Field>
        </fieldset>
      </form>
    </Modal>
  )
}

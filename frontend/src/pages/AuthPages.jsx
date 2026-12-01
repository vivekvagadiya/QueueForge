import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Activity, Database, Eye, EyeOff, Moon, RotateCcw, Sun, Zap } from 'lucide-react'
import { useAuth } from '../auth/AuthContext.jsx'
import { Logo } from '../components/Logo.jsx'
import { Field } from '../components/ui.jsx'
import { useTheme } from '../theme/ThemeProvider.jsx'

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const FEATURES = [
  { icon: Database, title: 'Durable by design', text: 'PostgreSQL is the source of truth for every job, attempt and worker.' },
  { icon: Zap, title: 'Fast delivery', text: 'Redis Streams hand work to workers, acknowledged only after state commits.' },
  { icon: RotateCcw, title: 'Retries and scheduling', text: 'Delays, priorities, exponential backoff and idempotency keys.' },
  { icon: Activity, title: 'Live visibility', text: 'Watch queues, workers and failures update in real time.' },
]

function AuthThemeToggle() {
  const { theme, toggleTheme } = useTheme()
  const label = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
  const Icon = theme === 'dark' ? Sun : Moon
  return (
    <button type="button" className="icon-button auth-theme-toggle" onClick={toggleTheme} aria-label={label} title={label}>
      <Icon size={16} aria-hidden="true" />
    </button>
  )
}

function AuthCard({ title, subtitle, children, footer }) {
  return (
    <div className="auth-page">
      <aside className="auth-aside" aria-label="About QueueForge">
        <Logo size={32} className="brand-large" />
        <div className="auth-pitch">
          <h2>Background jobs you can trust.</h2>
          <p>A distributed job queue with durable state, retries and a live operations dashboard.</p>
        </div>
        <ul className="auth-features">
          {FEATURES.map(({ icon: Icon, title: featureTitle, text }) => (
            <li key={featureTitle}>
              <span className="auth-feature-icon" aria-hidden="true">
                <Icon size={16} />
              </span>
              <span>
                <strong>{featureTitle}</strong>
                <span>{text}</span>
              </span>
            </li>
          ))}
        </ul>
      </aside>

      <main className="auth-main">
        <AuthThemeToggle />
        <div className="auth-card">
          <Logo size={32} className="brand-large auth-card-logo" />
          <h1>{title}</h1>
          <p className="muted">{subtitle}</p>
          {children}
          <p className="auth-footer">{footer}</p>
        </div>
      </main>
    </div>
  )
}

/** Password input with a show/hide toggle. The label stays on the input itself. */
function PasswordInput({ id, autoComplete, value, onChange }) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="password-field">
      <input id={id} type={visible ? 'text' : 'password'} autoComplete={autoComplete} value={value} onChange={onChange} />
      <button
        type="button"
        className="password-toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        title={visible ? 'Hide password' : 'Show password'}
      >
        {visible ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
      </button>
    </div>
  )
}

/** Shared submit handling: client validation, then server errors mapped to fields. */
function useAuthForm(validate, submit) {
  const [errors, setErrors] = useState({})
  const [formError, setFormError] = useState(null)
  const [submitting, setSubmitting] = useState(false)

  const onSubmit = async (event, values) => {
    event.preventDefault()
    const clientErrors = validate(values)
    setErrors(clientErrors)
    setFormError(null)
    if (Object.keys(clientErrors).length) return
    setSubmitting(true)
    try {
      await submit(values) // on success the PublicOnly guard redirects
    } catch (err) {
      setErrors(err.fieldErrors?.() ?? {})
      setFormError(err.code === 'VALIDATION_ERROR' ? null : err.message)
      setSubmitting(false)
    }
  }
  return { errors, formError, submitting, onSubmit }
}

export function LoginPage() {
  const { login, sessionExpired } = useAuth()
  const [values, setValues] = useState({ email: '', password: '' })
  const { errors, formError, submitting, onSubmit } = useAuthForm(
    (v) => ({
      ...(EMAIL.test(v.email.trim()) ? {} : { email: 'Enter a valid email address' }),
      ...(v.password ? {} : { password: 'Enter your password' }),
    }),
    (v) => login({ email: v.email.trim(), password: v.password })
  )
  const set = (key) => (e) => setValues((v) => ({ ...v, [key]: e.target.value }))

  return (
    <AuthCard
      title="Sign in"
      subtitle="Manage your queues and jobs."
      footer={
        <>
          No account? <Link to="/register">Create one</Link>
        </>
      }
    >
      {sessionExpired && !formError && (
        <div className="alert alert-info">Your session has ended. Please sign in again.</div>
      )}
      {formError && (
        <div className="alert alert-error" role="alert">
          {formError}
        </div>
      )}
      <form onSubmit={(e) => onSubmit(e, values)} noValidate>
        <Field label="Email" htmlFor="email" error={errors.email}>
          <input id="email" type="email" autoComplete="email" value={values.email} onChange={set('email')} />
        </Field>
        <Field label="Password" htmlFor="password" error={errors.password}>
          <PasswordInput id="password" autoComplete="current-password" value={values.password} onChange={set('password')} />
        </Field>
        <button type="submit" className="button button-primary button-block" disabled={submitting}>
          {submitting ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthCard>
  )
}

export function RegisterPage() {
  const { register } = useAuth()
  const [values, setValues] = useState({ name: '', email: '', password: '' })
  const { errors, formError, submitting, onSubmit } = useAuthForm(
    (v) => ({
      ...(v.name.trim() ? {} : { name: 'Enter your name' }),
      ...(EMAIL.test(v.email.trim()) ? {} : { email: 'Enter a valid email address' }),
      ...(v.password.length >= 8 ? {} : { password: 'Password must be at least 8 characters' }),
    }),
    (v) => register({ name: v.name.trim(), email: v.email.trim(), password: v.password })
  )
  const set = (key) => (e) => setValues((v) => ({ ...v, [key]: e.target.value }))

  return (
    <AuthCard
      title="Create your account"
      subtitle="Start running background jobs."
      footer={
        <>
          Already have an account? <Link to="/login">Sign in</Link>
        </>
      }
    >
      {formError && (
        <div className="alert alert-error" role="alert">
          {formError}
        </div>
      )}
      <form onSubmit={(e) => onSubmit(e, values)} noValidate>
        <Field label="Name" htmlFor="name" error={errors.name}>
          <input id="name" autoComplete="name" value={values.name} onChange={set('name')} />
        </Field>
        <Field label="Email" htmlFor="email" error={errors.email}>
          <input id="email" type="email" autoComplete="email" value={values.email} onChange={set('email')} />
        </Field>
        <Field label="Password" htmlFor="password" error={errors.password} hint="At least 8 characters.">
          <PasswordInput id="password" autoComplete="new-password" value={values.password} onChange={set('password')} />
        </Field>
        <button type="submit" className="button button-primary button-block" disabled={submitting}>
          {submitting ? 'Creating account…' : 'Create account'}
        </button>
      </form>
    </AuthCard>
  )
}

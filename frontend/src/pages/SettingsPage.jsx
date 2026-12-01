import { Monitor, Moon, Sun } from 'lucide-react'
import { useAuth } from '../auth/AuthContext.jsx'
import { useTheme } from '../theme/ThemeProvider.jsx'

const THEME_OPTIONS = [
  { value: 'dark', label: 'Dark', icon: Moon, hint: 'Default' },
  { value: 'light', label: 'Light', icon: Sun, hint: 'Bright surfaces' },
  { value: 'system', label: 'System', icon: Monitor, hint: 'Follows your OS' },
]

/** Settings that actually exist: appearance (saved in this browser) and the signed-in account. */
export function SettingsPage() {
  const { preference, theme, setPreference } = useTheme()
  const { user, logout } = useAuth()

  return (
    <section className="settings">
      <div className="page-header">
        <div>
          <h1>Settings</h1>
          <p className="muted">Preferences are saved in this browser.</p>
        </div>
      </div>

      <section className="card settings-section" aria-labelledby="appearance-title">
        <h2 id="appearance-title">Appearance</h2>
        <p className="card-sub">Choose how QueueForge looks. The header toggle switches between dark and light.</p>
        <fieldset className="theme-options">
          <legend className="sr-only">Theme</legend>
          {THEME_OPTIONS.map(({ value, label, icon: Icon, hint }) => (
            <label key={value} className={`theme-option${preference === value ? ' selected' : ''}`}>
              <input
                type="radio"
                name="theme"
                value={value}
                checked={preference === value}
                onChange={() => setPreference(value)}
              />
              <span className={`theme-preview theme-preview-${value}`} aria-hidden="true">
                <Icon size={18} />
              </span>
              <span className="theme-option-text">
                <span className="theme-option-label">{label}</span>
                <span className="theme-option-hint">
                  {value === 'system' && preference === 'system' ? `Currently ${theme}` : hint}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      </section>

      <section className="card settings-section" aria-labelledby="account-title">
        <h2 id="account-title">Account</h2>
        <dl className="details">
          <div className="detail">
            <dt>Name</dt>
            <dd>{user?.name}</dd>
          </div>
          <div className="detail">
            <dt>Email</dt>
            <dd>{user?.email}</dd>
          </div>
        </dl>
        <div className="settings-actions">
          <button type="button" className="button button-danger" onClick={logout}>
            Sign out
          </button>
        </div>
      </section>
    </section>
  )
}

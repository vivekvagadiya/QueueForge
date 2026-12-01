import { useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import {
  Activity,
  Cpu,
  LayoutDashboard,
  Layers,
  ListChecks,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Sun,
  X,
} from 'lucide-react'
import { useAuth } from '../auth/AuthContext.jsx'
import { useRealtime } from '../realtime/RealtimeProvider.jsx'
import { useTheme } from '../theme/ThemeProvider.jsx'
import { Logo } from './Logo.jsx'

const LIVE_LABELS = {
  live: ['Live', 'Updates appear automatically.'],
  connecting: ['Connecting…', 'Connecting for live updates.'],
  reconnecting: ['Reconnecting…', 'Live updates paused; data reloads when the connection returns.'],
  off: ['Live updates off', 'Use Refresh to load the latest data.'],
}

/** Real-time connection state. Pages always work without it (Refresh / reload). */
function LiveIndicator() {
  const { status } = useRealtime()
  const [label, help] = LIVE_LABELS[status] ?? LIVE_LABELS.off
  return (
    <span className={`live-indicator live-${status}`} title={help} role="status">
      <span className="live-dot" aria-hidden="true" />
      <span className="live-label">{label}</span>
    </span>
  )
}

function ThemeToggle() {
  const { theme, toggleTheme } = useTheme()
  const label = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
  const Icon = theme === 'dark' ? Sun : Moon
  return (
    <button type="button" className="icon-button" onClick={toggleTheme} aria-label={label} title={label}>
      <Icon size={16} aria-hidden="true" />
    </button>
  )
}

/** Sidebar entries. */
const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/queues', label: 'Queues', icon: Layers },
  { to: '/jobs', label: 'Jobs', icon: ListChecks },
  { to: '/workers', label: 'Workers', icon: Cpu },
  { to: '/health', label: 'System health', icon: Activity },
  { to: '/settings', label: 'Settings', icon: Settings },
]

/** Header title for the current route. */
function sectionFor(pathname) {
  if (pathname.startsWith('/jobs/')) return 'Job detail'
  if (/^\/queues\/[^/]+\/jobs/.test(pathname)) return 'Jobs'
  return NAV.find((item) => (item.end ? pathname === item.to : pathname.startsWith(item.to)))?.label ?? 'QueueForge'
}

const initials = (name = '') =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('') || '?'

const SIDEBAR_KEY = 'queueforge-sidebar'
const readCollapsed = () => {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === 'collapsed'
  } catch {
    return false
  }
}

/** Authenticated app shell: sidebar navigation, header with status, theme and the user. */
export function Layout() {
  const { user, logout } = useAuth()
  const { pathname } = useLocation()
  const [navOpen, setNavOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(readCollapsed)

  const toggleCollapsed = () => {
    setCollapsed((was) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, was ? 'expanded' : 'collapsed')
      } catch {
        // Preference just isn't remembered.
      }
      return !was
    })
  }

  // The mobile drawer closes with Escape.
  useEffect(() => {
    if (!navOpen) return undefined
    const onKey = (event) => event.key === 'Escape' && setNavOpen(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navOpen])

  const CollapseIcon = collapsed ? PanelLeftOpen : PanelLeftClose
  const collapseLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar'

  return (
    <div className={`shell${navOpen ? ' nav-open' : ''}${collapsed ? ' sidebar-collapsed' : ''}`}>
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <aside className="sidebar" aria-label="Sidebar">
        <div className="sidebar-top">
          <Logo />
          <button
            type="button"
            className="icon-button drawer-close"
            aria-label="Close navigation"
            onClick={() => setNavOpen(false)}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <nav aria-label="Main" className="sidebar-nav">
          {NAV.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
              title={collapsed ? label : undefined}
              onClick={() => setNavOpen(false)}
            >
              <Icon size={17} aria-hidden="true" className="nav-icon" />
              <span className="nav-label">{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-footer">
          <p className="sidebar-product">
            <span className="sidebar-product-name">QueueForge</span>
            <span>Distributed job queue</span>
          </p>
          <button
            type="button"
            className="icon-button collapse-toggle"
            onClick={toggleCollapsed}
            aria-label={collapseLabel}
            title={collapseLabel}
            aria-expanded={!collapsed}
          >
            <CollapseIcon size={16} aria-hidden="true" />
          </button>
        </div>
      </aside>

      {navOpen && <button type="button" className="drawer-backdrop" aria-label="Close navigation" onClick={() => setNavOpen(false)} />}

      <div className="main">
        <header className="topbar">
          <button
            type="button"
            className="icon-button nav-toggle"
            aria-label="Toggle navigation"
            aria-expanded={navOpen}
            onClick={() => setNavOpen((open) => !open)}
          >
            <Menu size={18} aria-hidden="true" />
          </button>
          <span className="topbar-title">{sectionFor(pathname)}</span>
          <div className="topbar-actions">
            <LiveIndicator />
            <ThemeToggle />
            <span className="topbar-divider" aria-hidden="true" />
            <div className="topbar-user" title={user?.email}>
              <span className="avatar" aria-hidden="true">
                {initials(user?.name)}
              </span>
              <span className="user-text">
                <span className="user-name">{user?.name}</span>
                <span className="user-email">{user?.email}</span>
              </span>
            </div>
            <button type="button" className="icon-button" onClick={logout} aria-label="Log out" title="Log out">
              <LogOut size={16} aria-hidden="true" />
            </button>
          </div>
        </header>
        <main className="content" id="main-content" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  )
}

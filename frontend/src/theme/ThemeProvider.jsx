import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'

/** localStorage key; index.html reads the same key before first paint to avoid a theme flash. */
const THEME_STORAGE_KEY = 'queueforge-theme'
const THEME_PREFERENCES = ['dark', 'light', 'system']
const DEFAULT_PREFERENCE = 'dark'

function readPreference() {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY)
    return THEME_PREFERENCES.includes(value) ? value : DEFAULT_PREFERENCE
  } catch {
    return DEFAULT_PREFERENCE
  }
}

/** `prefers-color-scheme: light` query, or null where matchMedia is unavailable (e.g. jsdom). */
const lightQuery = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: light)')
    : null

// Outside a provider (e.g. component tests) the app is simply dark.
const ThemeContext = createContext({
  theme: 'dark',
  preference: DEFAULT_PREFERENCE,
  setPreference: () => {},
  toggleTheme: () => {},
})

/**
 * Theme state: `preference` is what the user picked (dark | light | system);
 * `theme` is what is applied (dark | light), set as `data-theme` on <html>.
 */
export function ThemeProvider({ children }) {
  const [preference, setPreferenceState] = useState(readPreference)
  const [systemTheme, setSystemTheme] = useState(() => (lightQuery()?.matches ? 'light' : 'dark'))

  // Follow OS changes; only matters while preference is 'system'.
  useEffect(() => {
    const query = lightQuery()
    if (!query) return undefined
    const onChange = (event) => setSystemTheme(event.matches ? 'light' : 'dark')
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  const theme = preference === 'system' ? systemTheme : preference

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  const setPreference = useCallback((next) => {
    if (!THEME_PREFERENCES.includes(next)) return
    setPreferenceState(next)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // Storage unavailable (private mode, blocked): the choice lasts for this session only.
    }
  }, [])

  const toggleTheme = useCallback(() => setPreference(theme === 'dark' ? 'light' : 'dark'), [theme, setPreference])

  const value = useMemo(
    () => ({ theme, preference, setPreference, toggleTheme }),
    [theme, preference, setPreference, toggleTheme],
  )
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useTheme() {
  return useContext(ThemeContext)
}

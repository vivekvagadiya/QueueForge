import { useEffect, useEffectEvent } from 'react'

/**
 * Calls `fn` every `ms` while the tab is visible. A safety net next to live
 * updates: useLiveRefresh debounces, so a steady stream of events could delay
 * a refresh indefinitely, and some data (time buckets, heartbeat ages) changes
 * without any event.
 */
export function usePolling(fn, ms) {
  const run = useEffectEvent(() => fn())
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) run()
    }, ms)
    return () => clearInterval(timer)
  }, [ms])
}

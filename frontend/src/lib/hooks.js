import { useCallback, useEffect, useRef, useState } from 'react'

// Loads data now, then again every `every` ms while the tab is visible, and whenever any screen
// announces that visits changed (a registration, a check-out, an approval).
export function useLive(fetcher, { every = 15000, deps = [] } = {}) {
  const [state, setState] = useState({ data: null, error: '', at: null, loading: true })
  const fetchRef = useRef(fetcher)
  fetchRef.current = fetcher

  const load = useCallback(async () => {
    try {
      const data = await fetchRef.current()
      setState({ data, error: '', at: new Date(), loading: false })
    } catch (e) {
      setState((s) => ({ ...s, error: e.message, loading: false }))
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(() => { if (!document.hidden) load() }, every)
    window.addEventListener('visits-changed', load)
    return () => { clearInterval(timer); window.removeEventListener('visits-changed', load) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, every, ...deps])

  return { ...state, reload: load }
}

export const announceChange = () => window.dispatchEvent(new Event('visits-changed'))

// Small display helpers (pure functions, so they can be unit-tested without a browser).

export function fmtDuration(min) {
  if (min == null) return '-'
  if (min < 1) return '<1 min'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m ? `${h} h ${String(m).padStart(2, '0')} m` : `${h} h`
}

export function timeAgo(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  return `${Math.floor(h / 24)} d ago`
}

export function clock(iso, tz = 'Asia/Kolkata') {
  if (!iso) return '-'
  return new Date(iso).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' })
}

// Which hours the bar chart shows: at least 08:00-18:00, wider if there were earlier/later arrivals.
export function visibleHours(hourly) {
  const busy = hourly.filter((h) => h.count > 0).map((h) => h.hour)
  return { from: Math.min(8, ...(busy.length ? busy : [8])), to: Math.max(18, ...(busy.length ? busy : [18])) }
}

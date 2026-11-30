import React from 'react'

export const STATUS_STYLE = {
  ok: 'bg-go-soft text-go',
  unverified: 'bg-warn-soft text-warn',
  ungrounded: 'bg-stop-soft text-stop',
  missing: 'bg-paper text-muted',
}
export const STATUS_LABEL = {
  ok: 'matches your words', unverified: 'please check', ungrounded: 'not in your sentence - removed', missing: 'not said',
}

export function Badge({ status, children }) {
  return <span className={`inline-block rounded px-2 py-0.5 text-xs font-bold ${STATUS_STYLE[status] || STATUS_STYLE.missing}`}>{children ?? STATUS_LABEL[status]}</span>
}

export function Button({ kind = 'plain', className = '', ...p }) {
  const base = 'rounded-md px-4 py-2.5 text-sm font-bold disabled:opacity-40 disabled:cursor-not-allowed min-h-11'
  const kinds = {
    primary: 'bg-ink text-white hover:bg-black',
    go: 'bg-go text-white hover:brightness-110',
    plain: 'border border-line bg-white hover:bg-paper',
    danger: 'border border-stop text-stop bg-white hover:bg-stop-soft',
  }
  return <button type="button" className={`btn btn-${kind} ${base} ${kinds[kind]} ${className}`} {...p} />
}

export function Field({ label, children, hint }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-bold uppercase tracking-wide text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  )
}

export const inputCls = 'form-control w-full rounded-md border border-line bg-white px-3 py-2.5 min-h-11'

export function fmtTime(iso) {
  if (!iso) return '-'
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

export function Card({ title, right, children, className = '' }) {
  return (
    <section className={`panel rounded-lg border border-line bg-white p-4 ${className}`}>
      {(title || right) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="panel-title text-base font-bold">{title}</h2>
          {right}
        </div>
      )}
      {children}
    </section>
  )
}

const STAT_TONE = {
  neutral: 'border-line bg-white', go: 'border-go bg-go-soft', warn: 'border-warn bg-warn-soft', stop: 'border-stop bg-stop-soft',
}
export function StatCard({ label, value, tone = 'neutral', hint }) {
  return (
    <div className={`stat-panel ${tone !== 'neutral' ? STAT_TONE[tone] : ''}`}>
      <div className="stat-value digits text-3xl font-bold leading-none">{value}</div>
      <div className="stat-label mt-1 text-sm font-bold">{label}</div>
      {hint && <div className="text-xs text-muted">{hint}</div>}
    </div>
  )
}

export function Empty({ children }) {
  return <p className="rounded-md bg-paper p-3 text-sm text-muted">{children}</p>
}

// Two-step button: the first press asks "Sure?", the second does it. Prevents accidental taps on an action
// that cannot be undone (check-out, reject).
export function ConfirmButton({ label, confirmLabel = 'Sure?', onConfirm, kind = 'plain', disabled }) {
  const [armed, setArmed] = React.useState(false)
  React.useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(false), 3500)
    return () => clearTimeout(t)
  }, [armed])
  return (
    <Button kind={armed ? 'danger' : kind} disabled={disabled}
      onClick={() => (armed ? (setArmed(false), onConfirm()) : setArmed(true))}>
      {armed ? confirmLabel : label}
    </Button>
  )
}

export function useBusy() {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const run = async (fn) => {
    setBusy(true); setError('')
    try { return await fn() } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  return { busy, error, run }
}

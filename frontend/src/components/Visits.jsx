import React, { useMemo, useState } from 'react'
import { api, downloadCsv } from '../lib/api.js'
import { fmtDuration } from '../lib/format.js'
import { announceChange, useLive } from '../lib/hooks.js'
import { Badge, Button, ConfirmButton, fmtTime, inputCls, useBusy } from '../lib/ui.jsx'

const PERIODS = [['today', 'Today'], ['7d', 'Last 7 days'], ['all', 'All time']]
const STATUSES = [['', 'All'], ['checked_in', 'Inside'], ['pending_approval', 'Waiting approval'], ['checked_out', 'Left'], ['rejected', 'Rejected'], ['auto_closed', 'Auto-closed']]
const TONE = { checked_in: 'ok', pending_approval: 'unverified', rejected: 'ungrounded', checked_out: 'missing', auto_closed: 'missing' }
const LABEL = { checked_in: 'inside', pending_approval: 'waiting approval', rejected: 'rejected', checked_out: 'left', auto_closed: 'auto-closed' }
const LIMIT = 200

export default function Visits({ session }) {
  const [period, setPeriod] = useState('today')
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const { data, error, reload } = useLive(() => api.visits(period), { every: 20000, deps: [period] })
  const { busy, error: actionError, run } = useBusy()
  const admin = session.role === 'admin'
  const rows = data || []

  const counts = useMemo(() => rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {}), [rows])
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return rows.filter((r) => (!status || r.status === status) &&
      (!needle || [r.visitor, r.phone, r.host, r.purpose].some((x) => (x || '').toLowerCase().includes(needle))))
  }, [rows, status, q])

  const act = (fn) => run(async () => { await fn(); announceChange() })

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-48 flex-1">
          <span className="mb-1 block text-xs font-bold uppercase tracking-wide text-muted">Search</span>
          <input className={inputCls} value={q} onChange={(e) => setQ(e.target.value)} placeholder="name, phone, person, purpose" />
        </label>
        <label>
          <span className="mb-1 block text-xs font-bold uppercase tracking-wide text-muted">Period</span>
          <select className={inputCls} value={period} onChange={(e) => setPeriod(e.target.value)}>
            {PERIODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <Button onClick={reload}>Refresh</Button>
        {admin && <Button onClick={() => run(() => downloadCsv(period))}>Download CSV</Button>}
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by status">
        {STATUSES.map(([v, l]) => (
          <Button key={v} kind={status === v ? 'primary' : 'plain'} aria-pressed={status === v} onClick={() => setStatus(v)}>
            {l}{v ? ` (${counts[v] || 0})` : ` (${rows.length})`}
          </Button>
        ))}
      </div>
      {(error || actionError) && <p role="alert" className="text-sm font-bold text-stop">{error || actionError}</p>}
      {rows.length >= LIMIT && <p className="text-sm text-warn">Showing the latest {LIMIT} visits. Choose a shorter period to see everything.</p>}
      <p className="text-xs text-muted" aria-live="polite">{shown.length} {shown.length === 1 ? 'record' : 'records'} shown · {rows.length} in this period</p>

      <div className="table-wrap">
        <table className="w-full text-left text-sm">
          <thead className="bg-paper text-xs uppercase text-muted"><tr>
            {['Visitor', 'Phone', 'Meeting', 'Purpose', 'Arrived', 'Time inside', 'Status', ''].map((h) => <th key={h} className="px-3 py-2">{h}</th>)}</tr></thead>
          <tbody>
            {shown.length === 0 && <tr><td colSpan={8} className="px-3 py-6 text-center text-muted">{rows.length ? 'No visit matches your filters.' : 'No visits in this period.'}</td></tr>}
            {shown.map((r) => (
              <tr key={r.id} className="border-t border-line align-top">
                <td className="px-3 py-2 font-bold">{r.visitor}</td>
                <td className="digits px-3 py-2">{r.phone || '-'}</td>
                <td className="px-3 py-2">{r.host}</td>
                <td className="px-3 py-2">{r.purpose}{r.warnings?.length > 0 && <div className="text-xs text-warn">{r.warnings.join('; ')}</div>}</td>
                <td className="digits px-3 py-2">{fmtTime(r.arrived_at)}</td>
                <td className="digits px-3 py-2">{r.status === 'pending_approval' ? '-' : fmtDuration(r.minutes)}{r.overstay && <div className="text-xs font-bold text-warn">overstaying</div>}</td>
                <td className="px-3 py-2"><Badge status={TONE[r.status]}>{LABEL[r.status]}</Badge>{r.decided_by && <div className="text-xs text-muted">by {r.decided_by}</div>}</td>
                <td className="px-3 py-2">
                  {r.status === 'checked_in' && <ConfirmButton label="Check out" disabled={busy} onConfirm={() => act(() => api.checkout(r.id))} />}
                  {r.status === 'pending_approval' && admin && (
                    <span className="flex gap-1">
                      <Button kind="go" disabled={busy} onClick={() => act(() => api.decide(r.id, true))}>Approve</Button>
                      <ConfirmButton label="Reject" kind="danger" disabled={busy} onConfirm={() => act(() => api.decide(r.id, false))} />
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!admin && <p className="text-xs text-muted">Phone numbers are partly hidden for guards.</p>}
    </section>
  )
}

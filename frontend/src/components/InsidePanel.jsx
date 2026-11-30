import React from 'react'
import { api } from '../lib/api.js'
import { clock, fmtDuration } from '../lib/format.js'
import { announceChange } from '../lib/hooks.js'
import { Badge, Card, ConfirmButton, Empty, StatCard, useBusy } from '../lib/ui.jsx'

// The guard's side panel: today's counters, who is inside right now (with one-tap check-out) and who is waiting.
// Data comes from the Gate screen's single live connection, so the page asks the server only once per refresh.
export default function InsidePanel({ data, error }) {
  const { busy, error: actionError, run } = useBusy()
  if (!data) return <Card title="Today">{error ? <p role="alert" className="text-sm font-bold text-stop">{error}</p> : <Empty>Loading...</Empty>}</Card>
  const t = data.today
  const checkout = (id) => run(async () => { await api.checkout(id); announceChange() })

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        <StatCard label="Inside" value={t.inside} tone="go" />
        <StatCard label="Waiting" value={t.pending} tone={t.pending ? 'warn' : 'neutral'} />
        <StatCard label="Left today" value={t.left} />
      </div>
      {actionError && <p role="alert" className="text-sm font-bold text-stop">{actionError}</p>}

      {data.pending.length > 0 && (
        <Card title={`Waiting for approval (${data.pending.length})`}>
          <ul className="space-y-2">
            {data.pending.map((v) => (
              <li key={v.id} className="rounded-md bg-warn-soft p-2 text-sm">
                <b>{v.visitor}</b> to meet {v.host}
                <div className="text-xs text-warn">waiting {fmtDuration(v.minutes)} - do not let in yet</div>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">This list checks for the admin's answer every few seconds.</p>
        </Card>
      )}

      <Card title={`Inside now (${data.inside.length})`}>
        {data.inside.length === 0 ? <Empty>Nobody is inside.</Empty> : (
          <ul className="space-y-2">
            {data.inside.map((v) => (
              <li key={v.id} className="rounded-md border border-line p-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-bold">{v.visitor}</div>
                    <div className="text-sm text-muted">to meet {v.host}</div>
                    <div className="digits text-xs text-muted">since {clock(v.arrived_at, data.timezone)} - {fmtDuration(v.minutes)}</div>
                  </div>
                  <ConfirmButton label="Check out" confirmLabel="Sure?" disabled={busy} onConfirm={() => checkout(v.id)} />
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {v.decided_by && <Badge status="ok">approved by {v.decided_by}</Badge>}
                  {v.overstay && <Badge status="unverified">inside longer than {fmtDuration(data.overstay_minutes)}</Badge>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  )
}

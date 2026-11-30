import React, { useState } from 'react'
import { api } from '../lib/api.js'
import { timeAgo } from '../lib/format.js'
import { useLive } from '../lib/hooks.js'
import { Button, Card, Empty, fmtTime } from '../lib/ui.jsx'

const EVENT_LABEL = {
  'visit.registered': 'REGISTRATION CREATED',
  'visit.approved': 'HOST APPROVED',
  'visit.rejected': 'HOST REJECTED',
  'visit.checked_out': 'VISITOR CHECKED OUT',
  'visits.auto_closed': 'VISITS AUTO-CLOSED',
  'proposal.blocked': 'REGISTRATION BLOCKED',
  'commit.refused': 'SAVE REFUSED',
}

export default function Activity() {
  const { data, error, reload } = useLive(
    () => Promise.all([api.activity(50), api.audit(50)]).then(([activity, audit]) => ({ activity, audit })),
    { every: 30000 },
  )
  const [verdict, setVerdict] = useState(null)
  const [verifyError, setVerifyError] = useState('')
  const [showHashes, setShowHashes] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const activityBySeq = new Map((data?.activity || []).map((item) => [item.seq, item]))

  async function verify() {
    setVerifying(true)
    setVerifyError('')
    try { setVerdict(await api.verifyAudit()) }
    catch (e) { setVerifyError(e.message) }
    finally { setVerifying(false) }
  }

  return (
    <div className="space-y-4">
      <Card title="Last 50 events · Immutable operational history" right={<Button onClick={reload}>Refresh</Button>}>
        <p className="mb-4 text-sm text-muted">Newest first. Each event shows what happened, when, who acted, and its visit reference where available.</p>
        {error && <p role="alert" className="mb-3 text-sm font-bold text-stop">{error}</p>}
        {!data ? <Empty>Loading audit events…</Empty> : data.audit.length === 0 ? <Empty>Nothing has been recorded yet.</Empty> : (
          <ol className="space-y-0">
            {data.audit.slice(0, 50).map((event) => {
              const info = activityBySeq.get(event.seq)
              const visitId = event.payload?.visit_id || event.payload?.visit_ids?.join(', ')
              return (
                <li key={event.seq} className="timeline-item pb-5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-[10px] font-bold tracking-[.13em] text-warn">{EVENT_LABEL[event.event_type] || event.event_type.replace(/[._]/g, ' ').toUpperCase()}</p>
                      <p className="mt-1 text-sm font-bold">{info?.text || event.event_type.replace(/[._]/g, ' ')}</p>
                      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                        <span>Actor: <b className="text-ink">{event.actor}</b></span>
                        {visitId && <span>Visit: <code className="digits">{visitId}</code></span>}
                        {!visitId && <span>Event #{event.seq}</span>}
                      </div>
                    </div>
                    <span className="digits whitespace-nowrap text-right text-xs text-muted" title={fmtTime(event.ts)}>{timeAgo(event.ts)}<span className="block">{fmtTime(event.ts)}</span></span>
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </Card>

      <Card title="Audit integrity">
        <p className="text-sm text-muted">Each entry carries a fingerprint linked to the preceding event. Verify the chain to check whether the stored history is intact.</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button kind="primary" disabled={verifying} onClick={verify}>{verifying ? 'Verifying…' : 'Verify integrity'}</Button>
          <Button onClick={() => setShowHashes(!showHashes)}>{showHashes ? 'Hide' : 'Show'} technical fingerprints</Button>
          {verdict && <span role="status" className={`font-bold ${verdict.ok ? 'text-go' : 'text-stop'}`}>
            {verdict.ok ? `Intact — ${verdict.checked} entries checked` : `BROKEN at entry ${verdict.broken_at ?? 'end'}: ${verdict.reason}`}</span>}
          {verifyError && <span role="alert" className="text-sm font-bold text-stop">{verifyError}</span>}
        </div>
        {showHashes && data?.audit && (
          <div className="table-wrap mt-4 max-h-80">
            <table className="w-full text-left text-sm">
              <thead><tr><th className="px-3 py-2">#</th><th className="px-3 py-2">When</th><th className="px-3 py-2">Event</th><th className="px-3 py-2">Fingerprint</th></tr></thead>
              <tbody>{data.audit.slice(0, 50).map((event) => (
                <tr key={event.seq} className="border-t border-line"><td className="digits px-3 py-2">{event.seq}</td><td className="digits px-3 py-2">{fmtTime(event.ts)}</td>
                  <td className="px-3 py-2 font-bold">{event.event_type}</td><td className="digits px-3 py-2 text-xs text-muted">{event.hash.slice(0, 16)}…</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}

import React from 'react'
import { api } from '../lib/api.js'
import { clock, fmtDuration, timeAgo } from '../lib/format.js'
import { announceChange, useLive } from '../lib/hooks.js'
import { Badge, Button, Card, ConfirmButton, Empty, StatCard, useBusy } from '../lib/ui.jsx'

const STATUS_TONE = { checked_in: 'ok', pending_approval: 'unverified', rejected: 'ungrounded', checked_out: 'missing', auto_closed: 'missing' }
const STATUS_TEXT = { checked_in: 'inside', pending_approval: 'waiting approval', rejected: 'rejected', checked_out: 'left', auto_closed: 'auto-closed' }

export default function Dashboard({ onOpen }) {
  const [question, setQuestion] = React.useState('')
  const { data, error, at, reload } = useLive(api.dashboard, { every: 15000 })
  const week = useLive(() => api.visits('7d'), { every: 30000 })
  const { busy, error: actionError, run } = useBusy()
  if (!data) return <Card>{error ? <p role="alert" className="font-bold text-stop">{error}</p> : <Empty>Loading dashboard...</Empty>}</Card>

  const t = data.today
  const weekStart = Date.parse(data.generated_at) - 7 * 24 * 60 * 60 * 1000
  const weekRows = (week.data || []).filter((visit) => new Date(visit.arrived_at).getTime() >= weekStart)
  const decide = (id, ok) => run(async () => { await api.decide(id, ok); announceChange() })
  const checkout = (id) => run(async () => { await api.checkout(id); announceChange() })
  const attention = data.pending.length + data.overstaying.length + (data.blocked_recent?.length || 0) + (data.host_requests?.length || 0)
  const openAsk = () => {
    if (question.trim()) sessionStorage.setItem('checkin-question-draft', question.trim())
    onOpen('ask')
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xl font-bold">Today</h2>
          <p className="text-xs text-muted">Updates by itself every 15 seconds{at ? ` - last ${at.toLocaleTimeString('en-GB')}` : ''}</p>
        </div>
        <Button onClick={reload}>Refresh now</Button>
      </div>
      {(error || actionError) && <p role="alert" className="text-sm font-bold text-stop">{error || actionError}</p>}

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatCard label="Visits this week" value={week.data ? weekRows.length : '—'} hint="Rolling 7 days" />
        <StatCard label="Currently inside" value={t.inside} tone="go" />
        <StatCard label="Need a decision" value={t.pending} tone={t.pending ? 'warn' : 'neutral'} />
        <StatCard label="Denied today" value={t.rejected} tone={t.rejected ? 'stop' : 'neutral'} />
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 px-1 text-xs text-muted">
        <span>Arrived today: <b className="digits text-ink">{t.registered}</b>{t.returning ? ` · ${t.returning} returning` : ''}</span>
        <span>Blocked attempts: <b className="digits text-ink">{t.blocked_attempts}</b></span>
        <span>Average stay: <b className="digits text-ink">{t.avg_minutes == null ? '—' : fmtDuration(t.avg_minutes)}</b></span>
      </div>

      <Card title="Needs your attention" right={attention ? <Badge status="unverified">{attention}</Badge> : null}>
        {attention === 0 ? <p className="rounded-md bg-go-soft p-3 text-sm font-bold text-go">All clear: nothing is waiting for you.</p> : (
          <div className="space-y-4">
            {data.pending.length > 0 && (
              <div>
                <h3 className="mb-1 text-xs font-bold uppercase tracking-wide text-muted">Waiting for your approval</h3>
                <ul className="space-y-2">
                  {data.pending.map((v) => (
                    <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warn-soft p-3">
                      <div>
                        <b>{v.visitor}</b> <span className="digits text-sm text-muted">{v.phone}</span> to meet <b>{v.host}</b>
                        <div className="text-sm">{v.purpose} <span className="text-muted">- {timeAgo(v.arrived_at)}</span></div>
                        {v.warnings?.length > 0 && <div className="text-xs font-bold text-warn">{v.warnings.join('; ')}</div>}
                      </div>
                      <span className="flex gap-2">
                        <Button kind="go" disabled={busy} onClick={() => decide(v.id, true)}>Approve</Button>
                        <ConfirmButton label="Reject" kind="danger" disabled={busy} onConfirm={() => decide(v.id, false)} />
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {data.host_requests?.length > 0 && (
              <div>
                <h3 className="mb-1 text-xs font-bold uppercase tracking-wide text-muted">A visitor is waiting for someone who is not in the directory</h3>
                <ul className="space-y-2">
                  {data.host_requests.map((r) => (
                    <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warn-soft p-3">
                      <div><b>{r.name}</b>{r.department ? ` (${r.department})` : ''} <span className="text-sm text-muted">- asked by {r.requested_by}, {timeAgo(r.created_at)}</span>
                        {r.note && <div className="text-sm">"{r.note}"</div>}</div>
                      <Button kind="go" onClick={() => onOpen('directory')}>Open the directory to add</Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {data.overstaying.length > 0 && (
              <div>
                <h3 className="mb-1 text-xs font-bold uppercase tracking-wide text-muted">Inside longer than {fmtDuration(data.overstay_minutes)}</h3>
                <ul className="space-y-2">
                  {data.overstaying.map((v) => (
                    <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warn-soft p-3">
                      <div><b>{v.visitor}</b> to meet {v.host} <span className="text-sm text-warn">- inside {fmtDuration(v.minutes)}</span></div>
                      <ConfirmButton label="Check out" disabled={busy} onConfirm={() => checkout(v.id)} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {data.blocked_recent?.length > 0 && (
              <div>
                <h3 className="mb-1 text-xs font-bold uppercase tracking-wide text-muted">Blocked today</h3>
                <ul className="space-y-1">
                  {data.blocked_recent.map((b, i) => (
                    <li key={i} className="rounded-md bg-stop-soft p-2 text-sm"><b>{b.name || 'Someone'}</b>: {b.reasons.join('; ') || 'rule failed'} <span className="text-muted">- {timeAgo(b.ts)}</span></li>
                  ))}
                </ul>
                <button type="button" className="mt-1 text-sm font-bold underline" onClick={() => onOpen('activity')}>See the full activity feed</button>
              </div>
            )}
          </div>
        )}
      </Card>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(280px,.8fr)]">
        <Card title="Arrival rhythm · Arrivals by hour" right={<span className="rounded-full bg-[#f7f0e2] px-2.5 py-1 text-[10px] text-warn">Rolling 7 days</span>}>
          <ArrivalHeatmap visits={weekRows} timezone={data.timezone} loading={week.loading} error={week.error} />
        </Card>
        <Card title="Recent visits · Just registered" right={<button type="button" className="text-xs font-bold text-warn" onClick={() => onOpen('visits')}>All visits →</button>}>
          {data.recent.length === 0 ? <Empty>No arrivals yet today.</Empty> : (
            <ul className="divide-y divide-line">
              {data.recent.map((v) => (
                <li key={v.id} className="flex items-center justify-between gap-2 py-2">
                  <div><b>{v.visitor}</b> <span className="text-sm text-muted">to {v.host}</span><div className="text-xs text-muted">{timeAgo(v.arrived_at)} · {v.purpose}</div></div>
                  <Badge status={STATUS_TONE[v.status]}>{STATUS_TEXT[v.status]}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <section className="quick-question grid gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
          <div><p className="eyebrow">ASK THE VISIT LOG</p><h2 className="mt-1 text-lg font-bold">A quick question.<br />A grounded answer.</h2><p className="mt-1 text-xs text-[#b8afa3]">Read-only answers from recorded visits.</p></div>
          <div className="flex min-w-0 gap-2">
            <input id="dashboard-question" className="form-control min-h-11 min-w-0 flex-1 rounded-md border px-3 text-sm" placeholder="Who checked in last? Who is inside right now?"
              value={question} onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') openAsk() }} />
            <Button kind="primary" aria-label="Ask the visit log" onClick={openAsk}>Ask ↗</Button>
          </div>
        </section>
        <Card title="Busiest hosts today">
          {data.top_hosts.length === 0 ? <Empty>No visits yet.</Empty> : (
            <ol className="space-y-1">
              {data.top_hosts.map((h) => <li key={h.name} className="flex justify-between"><span>{h.name}</span><b className="digits">{h.n}</b></li>)}
            </ol>
          )}
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`Inside now (${data.inside.length})`}>
          {data.inside.length === 0 ? <Empty>Nobody is inside.</Empty> : (
            <ul className="divide-y divide-line">
              {data.inside.map((v) => (
                <li key={v.id} className="flex items-center justify-between gap-2 py-2">
                  <div><b>{v.visitor}</b> <span className="text-sm text-muted">to meet {v.host}</span></div>
                  <div className="digits text-right text-sm">{fmtDuration(v.minutes)}{v.overstay && <span className="ml-1 font-bold text-warn">!</span>}<div className="text-xs text-muted">since {clock(v.arrived_at, data.timezone)}</div></div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Today at a glance">
          <div className="grid grid-cols-2 gap-2">
            <StatCard label="Left today" value={t.left} />
            <StatCard label="Returning today" value={t.returning} />
          </div>
        </Card>
      </div>

    </div>
  )
}

function ArrivalHeatmap({ visits, timezone, loading, error }) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  const slots = [8, 10, 12, 14, 16, 18]
  const values = Object.fromEntries(slots.map((hour) => [hour, Object.fromEntries(days.map((day) => [day, 0]))]))
  const weekdayOf = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: timezone })
  const hourOf = new Intl.DateTimeFormat('en-US', { hour: '2-digit', hourCycle: 'h23', timeZone: timezone })
  for (const visit of visits) {
    const date = new Date(visit.arrived_at)
    if (Number.isNaN(date.getTime())) continue
    const day = weekdayOf.format(date)
    const hour = Number(hourOf.format(date))
    const slot = Math.max(8, Math.min(18, Math.floor(hour / 2) * 2))
    if (values[slot]?.[day] !== undefined) values[slot][day] += 1
  }
  const maximum = Math.max(0, ...slots.flatMap((hour) => days.map((day) => values[hour][day])))
  const peak = maximum ? slots.flatMap((hour) => days.map((day) => ({ hour, day, count: values[hour][day] }))).find((cell) => cell.count === maximum) : null
  if (loading) return <Empty>Loading arrivals…</Empty>
  if (error) return <p role="alert" className="rounded-md bg-stop-soft p-3 text-sm font-bold text-stop">{error}</p>
  if (!visits.length) return <Empty>No visits recorded in the last seven days.</Empty>

  return (
    <div>
      <div className="heatmap-grid" role="img" aria-label={`Arrival rhythm by weekday and hour over the last seven days. Arrivals per hour. ${maximum ? `Peak: ${peak.day} ${peak.hour}:00 with ${maximum} visits.` : 'No arrival counts available.'}`}>
        <span />
        {days.map((day) => <span className="heatmap-label" key={day}>{day}</span>)}
        {slots.map((hour) => (
          <React.Fragment key={hour}>
            <span className="heatmap-hour">{hour}:00</span>
            {days.map((day) => {
              const count = values[hour][day]
              const level = count === 0 ? 0 : count === maximum ? 3 : count / maximum > .6 ? 2 : 1
              return <span key={day} className={`heatmap-cell level-${level} ${count === maximum && count ? 'is-peak' : ''}`} title={`${day} ${hour}:00 — ${count} visits`} />
            })}
          </React.Fragment>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted">
        <span>{peak ? `Peak slot · ${peak.day} ${peak.hour}:00–${String(peak.hour + 2).padStart(2, '0')}:00 · ${peak.count} visits` : 'No peak slot yet'}</span>
        <span className="flex items-center gap-1"><span>Quiet</span>{[0, 1, 2, 3].map((level) => <i key={level} className={`heatmap-cell level-${level}`} style={{ width: 13, minHeight: 10 }} />)}<span>Busy</span></span>
      </div>
      <p className="mt-2 text-[10px] text-muted">Arrival counts are based on the latest visit-log records available to this view.</p>
    </div>
  )
}

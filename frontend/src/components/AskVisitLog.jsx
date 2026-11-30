import React, { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { fmtTime } from '../lib/ui.jsx'
import { Button, Card, Empty, inputCls } from '../lib/ui.jsx'

const SUGGESTIONS = [
  'Who checked in last?',
  'Who is inside right now?',
  'How many visits were registered today?',
  'What is the busiest arrival hour?',
]
const HISTORY_KEY = 'checkin-question-history'
const DRAFT_KEY = 'checkin-question-draft'
const SR = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null

function readHistory() {
  try { return JSON.parse(sessionStorage.getItem(HISTORY_KEY)) || [] } catch { return [] }
}

function localTime(value, timezone) {
  if (!value) return 'time unavailable'
  return new Date(value).toLocaleString('en-IN', {
    timeZone: timezone || 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function answerQuestion(question, dashboard, visits) {
  const q = question.toLowerCase()
  const tz = dashboard.timezone
  if (q.includes('inside') || q.includes('on site') || q.includes('right now')) {
    const inside = visits.filter((v) => v.status === 'checked_in')
    return {
      summary: inside.length
        ? `${inside.length} ${inside.length === 1 ? 'visitor is' : 'visitors are'} currently inside.`
        : 'No visitors are currently marked as inside.',
      detail: inside.map((v) => `${v.visitor} — meeting ${v.host}; arrived ${localTime(v.arrived_at, tz)}.`),
      source: `Visit log · ${inside.length} checked-in ${inside.length === 1 ? 'record' : 'records'}`,
    }
  }
  if ((q.includes('last') || q.includes('most recent')) && (q.includes('check') || q.includes('arriv'))) {
    const arrived = visits.filter((v) => ['checked_in', 'checked_out', 'auto_closed'].includes(v.status))
      .sort((a, b) => new Date(b.arrived_at) - new Date(a.arrived_at))
    const v = arrived[0]
    return {
      summary: v ? `${v.visitor} checked in at ${localTime(v.arrived_at, tz)} to meet ${v.host}.` : 'There are no completed check-ins in the visit log.',
      detail: v ? [`Purpose: ${v.purpose || 'not recorded'}.`, `Current state: ${v.status.replaceAll('_', ' ')}.`] : [],
      source: 'Visit log · latest recorded check-in',
    }
  }
  if (q.includes('how many') && (q.includes('today') || q.includes('registered'))) {
    return {
      summary: `${dashboard.today.registered} ${dashboard.today.registered === 1 ? 'visit was' : 'visits were'} registered today.`,
      detail: [`${dashboard.today.inside} currently inside · ${dashboard.today.pending} awaiting a decision · ${dashboard.today.rejected} denied today.`],
      source: `Dashboard metric · organization timezone (${tz})`,
    }
  }
  if (q.includes('busiest') || q.includes('arrival hour') || q.includes('peak hour')) {
    const peak = dashboard.hourly.reduce((best, item) => item.count > best.count ? item : best, { hour: null, count: 0 })
    return {
      summary: peak.count
        ? `The busiest arrival hour today is ${peak.hour}:00–${String((peak.hour + 1) % 24).padStart(2, '0')}:00, with ${peak.count} ${peak.count === 1 ? 'visit' : 'visits'}.`
        : 'No arrivals have been recorded today, so there is no busiest hour yet.',
      detail: [],
      source: `Dashboard metric · today · organization timezone (${tz})`,
    }
  }
  const terms = q.split(/[^a-z0-9]+/).filter((word) => word.length > 2 && !['who', 'what', 'when', 'where', 'were', 'the', 'for', 'with', 'from', 'visit', 'visits'].includes(word))
  const matches = visits.filter((v) => terms.some((term) => [v.visitor, v.host, v.purpose].some((value) => (value || '').toLowerCase().includes(term))))
  if (terms.length && matches.length) {
    return {
      summary: `Found ${matches.length} matching ${matches.length === 1 ? 'visit' : 'visits'} in the log.`,
      detail: matches.slice(0, 5).map((v) => `${v.visitor} — ${v.purpose || 'visit'} with ${v.host}; ${v.status.replaceAll('_', ' ')} · ${fmtTime(v.arrived_at)}.`),
      source: 'Visit log · matching visitor, host, or purpose',
    }
  }
  return {
    summary: 'I could not match that to a supported visit-log question.',
    detail: ['Try asking who is inside, who checked in last, how many visits were registered today, the busiest arrival hour, or search for a visitor, host, or purpose.'],
    source: 'No metric was used',
  }
}

export default function AskVisitLog() {
  const [question, setQuestion] = useState(() => {
    const draft = sessionStorage.getItem(DRAFT_KEY) || ''
    sessionStorage.removeItem(DRAFT_KEY)
    return draft
  })
  const [history, setHistory] = useState(readHistory)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [listening, setListening] = useState(false)
  const recognition = useRef(null)
  const listenTimer = useRef(null)

  useEffect(() => () => {
    window.clearTimeout(listenTimer.current)
    recognition.current?.stop()
  }, [])

  async function ask(value = question) {
    const query = value.trim()
    if (!query || busy) return
    setQuestion(query)
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const [dashboard, visits] = await Promise.all([api.dashboard(), api.visits('all')])
      setResult(answerQuestion(query, dashboard, visits))
      const next = [query, ...history.filter((item) => item !== query)].slice(0, 6)
      setHistory(next)
      sessionStorage.setItem(HISTORY_KEY, JSON.stringify(next))
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  function toggleMic() {
    if (!SR) return
    if (listening) { recognition.current?.stop(); return }
    const rec = new SR()
    rec.lang = 'en-IN'
    rec.interimResults = true
    rec.continuous = false
    rec.onresult = (event) => setQuestion(Array.from(event.results).map((item) => item[0].transcript).join(' '))
    rec.onerror = (event) => { window.clearTimeout(listenTimer.current); setError(`Microphone: ${event.error}`); setListening(false) }
    rec.onend = () => { window.clearTimeout(listenTimer.current); setListening(false) }
    recognition.current = rec
    setListening(true)
    rec.start()
    listenTimer.current = window.setTimeout(() => rec.stop(), 29000)
  }

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(250px,.8fr)]">
      <div className="space-y-4">
        <Card title="What do you need to know?">
          <p className="mb-4 text-sm text-muted">Ask a question about visits, approvals, or occupancy. Answers are calculated from the recorded visit log.</p>
          <label htmlFor="visit-question" className="mb-2 block text-[10px] font-bold uppercase tracking-[.15em] text-warn">Your question</label>
          <textarea id="visit-question" className={`${inputCls} min-h-28 resize-y`} value={question} onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask() } }}
            placeholder="e.g. Who checked in last?" />
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted">Press Enter to ask · Shift + Enter for a new line</span>
            <div className="flex gap-2">
              {SR && <Button kind={listening ? 'danger' : 'plain'} onClick={toggleMic} aria-pressed={listening}>{listening ? 'Stop speaking' : 'Speak'}</Button>}
              <Button kind="primary" disabled={busy || !question.trim()} onClick={() => ask()}>{busy ? 'Looking…' : 'Ask question'}</Button>
            </div>
          </div>
          <p className="mt-3 text-[10px] text-muted">Visit searches use up to the latest 200 records returned by the API. Dashboard counters use organization-wide metrics.</p>
        </Card>
        {error && <p role="alert" className="rounded-lg bg-stop-soft p-3 text-sm font-bold text-stop">{error}</p>}
        {result && (
          <section className="ask-answer p-4" aria-live="polite">
            <p className="eyebrow">ANSWER</p>
            <p className="mt-1 text-base font-bold">{result.summary}</p>
            {result.detail.length > 0 && <ul className="mt-3 space-y-2 text-sm text-muted">{result.detail.map((line, index) => <li key={index}>{line}</li>)}</ul>}
            <p className="mt-4 border-t border-[#e9ddc7] pt-3 text-xs text-muted">Metric used: {result.source}</p>
          </section>
        )}
        {!result && !busy && <Empty>Answers are read-only: the assistant explains recorded activity and never changes visit status or edits the audit trail.</Empty>}
      </div>
      <aside className="space-y-4">
        <Card title="Try asking">
          <div className="space-y-2">
            {SUGGESTIONS.map((suggestion) => (
              <button key={suggestion} type="button" className="suggestion-row" onClick={() => ask(suggestion)}>
                <span>{suggestion}</span><span aria-hidden="true">→</span>
              </button>
            ))}
          </div>
        </Card>
        <Card title="Recent questions" right={history.length > 0 && <button className="text-xs text-muted underline" type="button" onClick={() => { setHistory([]); sessionStorage.removeItem(HISTORY_KEY) }}>Clear</button>}>
          {history.length === 0 ? <p className="text-sm text-muted">Questions you ask will appear here for this session.</p> : (
            <ul className="space-y-2">{history.map((item) => (
              <li key={item}><button type="button" className="history-question" onClick={() => ask(item)}>{item}</button></li>
            ))}</ul>
          )}
        </Card>
        <p className="rounded-xl border border-[#e9ddc7] bg-[#f7f0e2] p-3 text-xs leading-relaxed text-muted"><strong className="text-ink">Read-only answers.</strong> Results come from the visit log and dashboard metrics. They do not update a visit or alter the audit trail.</p>
      </aside>
    </div>
  )
}

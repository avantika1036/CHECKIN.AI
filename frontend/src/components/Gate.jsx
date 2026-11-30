import React, { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { announceChange, useLive } from '../lib/hooks.js'
import { Button, inputCls } from '../lib/ui.jsx'
import DecisionAlerts from './DecisionAlerts.jsx'
import InsidePanel from './InsidePanel.jsx'
import ManualForm from './ManualForm.jsx'
import ReviewCard from './ReviewCard.jsx'

const LANGS = [['en-IN', 'English'], ['hi-IN', 'Hindi'], ['pa-Guru-IN', 'Punjabi']]
const SR = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null

export default function Gate({ session }) {
  const [text, setText] = useState('')
  const [run, setRun] = useState(null)           // latest answer from the server
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [manual, setManual] = useState(null)     // null = closed, object = open with prefill
  const [extractor, setExtractor] = useState('default')
  const [lang, setLang] = useState('en-IN')
  const [listening, setListening] = useState(false)
  const rec = useRef(null)
  const listenTimer = useRef(null)
  // One live connection for the whole screen. While anyone is waiting for approval we ask every 4 seconds
  // (so an approval shows up almost at once); otherwise every 15 seconds.
  const [fast, setFast] = useState(false)
  const live = useLive(api.dashboard, { every: fast ? 4000 : 15000, deps: [fast] })
  useEffect(() => { setFast((live.data?.pending?.length || 0) > 0) }, [live.data])
  useEffect(() => () => { window.clearTimeout(listenTimer.current); rec.current?.stop() }, [])

  async function call(fn) {
    setBusy(true); setError('')
    try {
      const r = await fn()
      setRun(r)
      if (r.status === 'done') {
        const s = r.result?.status
        if (s === 'manual_needed' || s === 'too_many_edits') setManual(r.result.prefill || {})
        if (s === 'registered' || s === 'checked_out') { setText(''); announceChange() }
      }
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const send = () => { setManual(null); call(() => api.startRun({ text, extractor })) }
  const submitForm = (fields) => { setManual(null); call(() => api.startRun({ fields })) }
  const answer = (body) => call(() => api.answer(run.run_id, body))

  function toggleMic() {
    if (listening) { rec.current?.stop(); return }
    const r = new SR()
    r.lang = lang; r.interimResults = true; r.continuous = false
    r.onresult = (e) => setText(Array.from(e.results).map((x) => x[0].transcript).join(' '))
    r.onerror = (e) => { setError(`Microphone: ${e.error}`); setListening(false) }
    r.onend = () => { window.clearTimeout(listenTimer.current); setListening(false) }
    rec.current = r; setListening(true); r.start()
    listenTimer.current = window.setTimeout(() => r.stop(), 29000)
  }

  const done = run?.status === 'done' ? run.result : null
  const reviewPending = run?.status === 'awaiting'
  const tone = done && ['registered', 'checked_out'].includes(done.status) ? 'bg-go-soft text-go' : 'bg-warn-soft text-warn'

  return (
    <div className="space-y-4">
      <DecisionAlerts decisions={live.data?.decisions} />
      {(error || done) && <p role={error ? 'alert' : 'status'} className={`rounded-lg p-3 text-sm font-bold ${error ? 'bg-stop-soft text-stop' : tone}`}>{error || done.message}</p>}

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <section className="panel rounded-lg border border-line bg-white p-5">
          <p className="eyebrow">ONE REQUEST, STRUCTURED DETAILS</p>
          <h2 className="mt-1 text-lg font-bold">What brings your visitor in?</h2>
          <p className="mb-4 mt-1 text-sm text-muted">Say or type what you heard. Review the extracted details before anything is saved.</p>
          <label htmlFor="sentence" className="mb-1 block text-xs font-bold uppercase tracking-wide text-muted">Visitor request</label>
          <textarea id="sentence" rows={5} className={inputCls} value={text} disabled={busy || reviewPending} onChange={(e) => setText(e.target.value)}
            placeholder="Maya Chen from Northstar Labs is here to meet Professor Reed for a project review..." />
          <p className="mt-1 text-xs text-muted">{reviewPending
            ? 'This request is locked while its details are awaiting review. Cancel the review before starting a different request.'
            : 'Speech appears here first so you can correct it before extraction.'}</p>
          <fieldset className="mt-3 rounded-lg border border-line p-3" disabled={busy || reviewPending}>
            <legend className="px-1 text-xs font-bold uppercase tracking-wide text-muted">Extraction method</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md bg-paper px-3 text-sm">
                <input type="radio" name="extractor" value="default" checked={extractor === 'default'} onChange={() => setExtractor('default')} />
                <span><b>Current AI</b><span className="block text-xs text-muted">Existing provider setup</span></span>
              </label>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md bg-paper px-3 text-sm">
                <input type="radio" name="extractor" value="ollama" checked={extractor === 'ollama'} onChange={() => setExtractor('ollama')} />
                <span><b>Local model · Ollama</b><span className="block text-xs text-muted">Requires a running local Ollama server</span></span>
              </label>
            </div>
            <p className="mt-2 text-xs text-muted">These are separate choices. If Ollama is selected but unavailable, the app will not switch to the current AI.</p>
          </fieldset>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button kind="primary" disabled={busy || reviewPending || !text.trim()} onClick={send}>{busy ? 'Extracting…' : 'Extract details'}</Button>
            {SR && (
              <>
                <select aria-label="Speech language" className="form-control min-h-11 rounded-md border bg-white px-2" value={lang} onChange={(e) => setLang(e.target.value)}>
                  {LANGS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
                <Button kind={listening ? 'danger' : 'plain'} disabled={reviewPending} onClick={toggleMic} aria-pressed={listening}>{listening ? 'Stop recording' : 'Record request'}</Button>
              </>
            )}
            <Button className="ml-auto" disabled={reviewPending} onClick={() => setManual({})}>Use plain form</Button>
          </div>
          {SR && <p className="mt-2 text-xs text-muted">Voice recording stops automatically after 29 seconds.</p>}
          {!SR && <p className="mt-2 text-xs text-muted">Voice input needs Chrome or Edge; typing works everywhere.</p>}
        </section>

        <div className="space-y-4">
          {manual && <ManualForm prefill={manual} hostLabel={session.host_label} busy={busy} onSubmit={submitForm} onClose={() => setManual(null)} />}
          {run?.status === 'awaiting' && !manual
            ? <ReviewCard card={run.card} busy={busy} onAnswer={answer} />
            : done && ['registered', 'checked_out'].includes(done.status) && !manual
              ? <section className="panel rounded-lg border border-line bg-white p-5" aria-live="polite">
                <p className="eyebrow">{done.status === 'registered' ? 'VISIT ADDED TO THE LOG' : 'CHECK-OUT RECORDED'}</p>
                <h2 className="mt-1 text-lg font-bold">{done.status === 'registered' ? 'Visit saved successfully.' : 'Visitor checked out.'}</h2>
                <p className="mt-2 text-sm text-muted">{done.status === 'registered'
                  ? 'Approval and physical arrival remain separate steps and will be reflected in the visit log.'
                  : 'The visit status has been updated in the log.'}</p>
              </section>
            : !manual && <section className="panel rounded-lg border border-line bg-white p-5" aria-label="Review before saving">
              <p className="eyebrow">REVIEW BEFORE SAVING</p>
              <h2 className="mt-1 text-lg font-bold">Confirm visit details</h2>
              <p className="mt-2 text-sm text-muted">Extracted visitor details will appear here for review. Nothing enters the visit log until you confirm.</p>
              <div className="mt-5 grid gap-2 sm:grid-cols-2">
                {['Visitor name', session.host_label || 'Person to meet', 'Phone', 'Purpose'].map((label) => (
                  <div key={label} className="rounded-lg border border-dashed border-line bg-paper p-3">
                    <span className="block text-[10px] font-bold uppercase tracking-wide text-muted">{label}</span>
                    <span className="mt-2 block text-sm text-muted">Waiting for request</span>
                  </div>
                ))}
              </div>
            </section>}
        </div>
      </div>

      {run?.trace?.length > 0 && (
        <details className="panel rounded-lg border border-line bg-white p-4 text-sm">
          <summary className="cursor-pointer font-bold">How this was processed</summary>
          <ol className="mt-2 space-y-1">
            {run.trace.map((t, i) => (
              <li key={i} className="digits flex gap-3"><span className="w-28 font-bold">{t.step}</span><span className="w-14 text-muted">{t.ms} ms</span>
                <span className="text-muted">{Object.entries(t).filter(([k]) => !['step', 'ms'].includes(k)).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(',') || '-' : v}`).join('  ')}</span></li>
            ))}
          </ol>
        </details>
      )}
      <aside aria-label="Who is inside"><InsidePanel data={live.data} error={live.error} /></aside>
    </div>
  )
}

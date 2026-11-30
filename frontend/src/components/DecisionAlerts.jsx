import React, { useEffect, useRef, useState } from 'react'
import { fmtTime } from '../lib/ui.jsx'
import { timeAgo } from '../lib/format.js'
import { Button } from '../lib/ui.jsx'

const KEY = 'dismissed_decisions'
const readDismissed = () => { try { return JSON.parse(sessionStorage.getItem(KEY)) || [] } catch { return [] } }

function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    const ctx = new Ctx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = 880
    gain.gain.value = 0.08
    osc.connect(gain); gain.connect(ctx.destination)
    osc.start()
    setTimeout(() => { osc.stop(); ctx.close() }, 250)
  } catch { /* sound is a nicety; never break the screen for it */ }
}

// Big, impossible-to-miss messages when an admin approves or rejects someone: "let them in" / "do not admit".
export default function DecisionAlerts({ decisions = [] }) {
  const [dismissed, setDismissed] = useState(readDismissed)
  const [sound, setSound] = useState(true)
  const seen = useRef(null)
  const keyOf = (d) => `${d.id}:${d.decided_at}`
  const open = decisions.filter((d) => !dismissed.includes(keyOf(d)))

  useEffect(() => {                                   // a NEW decision arrived since the last look -> beep + tab title
    const keys = open.map(keyOf)
    if (seen.current !== null && keys.some((k) => !seen.current.includes(k)) && sound) beep()
    seen.current = keys
    document.title = open.length ? `(${open.length}) Decision - checkIn.ai` : 'checkIn.ai'
  }, [open.map(keyOf).join('|')]) // eslint-disable-line react-hooks/exhaustive-deps

  function dismiss(d) {
    const next = [...dismissed, keyOf(d)]
    setDismissed(next)
    sessionStorage.setItem(KEY, JSON.stringify(next))
  }

  if (open.length === 0) return null
  return (
    <div className="space-y-2" role="alert" aria-live="assertive">
      {open.map((d) => {
        const ok = d.status === 'checked_in'
        return (
          <div key={keyOf(d)} className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border-2 p-4 ${ok ? 'border-go bg-go-soft' : 'border-stop bg-stop-soft'}`}>
            <div>
              <div className={`text-xl font-bold ${ok ? 'text-go' : 'text-stop'}`}>{ok ? 'APPROVED - let them in' : 'REJECTED - do not admit'}</div>
              <div className="text-base"><b>{d.visitor}</b> to meet <b>{d.host}</b></div>
              <div className="text-xs text-muted" title={fmtTime(d.decided_at)}>by {d.decided_by} - {timeAgo(d.decided_at)}</div>
            </div>
            <Button kind={ok ? 'go' : 'danger'} onClick={() => dismiss(d)}>{ok ? 'Done, let in' : 'Understood'}</Button>
          </div>
        )
      })}
      <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} /> Sound alert</label>
    </div>
  )
}

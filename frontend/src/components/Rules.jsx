import React, { useEffect, useState } from 'react'
import { api } from '../lib/api.js'
import { fmtDuration } from '../lib/format.js'
import { Badge, Button, Card, Empty, Field, fmtTime, inputCls, useBusy } from '../lib/ui.jsx'

const FIELD_OPTIONS = ['name', 'phone', 'host', 'purpose']
const RULE_TYPES = [
  ['regex', 'Format check'],
  ['enum', 'Allowed values'],
  ['blacklist', 'Blacklist'],
  ['host_must_exist', 'Host must exist'],
  ['time_window', 'Visiting hours'],
  ['purpose_triggers', 'Purpose keywords'],
]
const SEVERITY_TEXT = { block: 'blocks the visit', needs_approval: 'needs approval', warn: 'shows a warning' }
const SEVERITY_TONE = { block: 'ungrounded', needs_approval: 'unverified', warn: 'unverified' }

function makeDraft(config) {
  return {
    ...config,
    admin_notification_email: config.admin_notification_email || '',
    autoclose_time: config.autoclose_time || '',
    required_fields: [...(config.required_fields || [])],
    rules: (config.rules || []).map(({ plain, ...rule }) => ({
      ...rule,
      allowed: Array.isArray(rule.allowed) ? rule.allowed.join(', ') : '',
      keywords: Array.isArray(rule.keywords) ? rule.keywords.join(', ') : '',
    })),
  }
}

function serializeDraft(draft) {
  return {
    ...draft,
    admin_notification_email: draft.admin_notification_email.trim() || null,
    autoclose_time: draft.autoclose_time || null,
    rules: draft.rules.map((rule) => {
      const common = { id: rule.id.trim(), type: rule.type, severity: rule.severity, message: rule.message.trim() }
      if (rule.type === 'regex') return { ...common, field: rule.field, pattern: rule.pattern }
      if (rule.type === 'enum') return { ...common, field: rule.field, allowed: rule.allowed.split(',').map((x) => x.trim()).filter(Boolean) }
      if (rule.type === 'time_window') return { ...common, start: rule.start, end: rule.end }
      if (rule.type === 'purpose_triggers') return { ...common, keywords: rule.keywords.split(',').map((x) => x.trim()).filter(Boolean) }
      return common
    }),
  }
}

function newRule() {
  return {
    id: `custom_${Date.now()}`, type: 'host_must_exist', severity: 'warn',
    message: 'A listed host is required.',
  }
}

function typeDefaults(type) {
  if (type === 'regex') return { field: 'phone', pattern: '' }
  if (type === 'enum') return { field: 'purpose', allowed: '' }
  if (type === 'time_window') return { start: '08:00', end: '18:00' }
  if (type === 'purpose_triggers') return { keywords: '' }
  return {}
}

function deliveryStatus(note, configured) {
  if (note.status === 'sent') return ['Sent', 'ok']
  if (note.status === 'waiting_for_config') return configured ? ['Queued for delivery', 'unverified'] : ['Waiting for SMTP setup', 'unverified']
  if (note.status === 'queued') return ['Retry scheduled', 'unverified']
  if (note.status === 'failed') return ['Delivery failed', 'ungrounded']
  if (note.status === 'logged') return ['Log only', 'missing']
  return [note.status || 'Unknown', 'missing']
}

export default function Rules({ session }) {
  const [cfg, setCfg] = useState(null)
  const [draft, setDraft] = useState(null)
  const [editing, setEditing] = useState(false)
  const [notes, setNotes] = useState([])
  const [loadError, setLoadError] = useState('')
  const [notesError, setNotesError] = useState('')
  const [msg, setMsg] = useState('')
  const { busy, error, run } = useBusy()

  useEffect(() => {
    let active = true
    api.config().then((config) => {
      if (!active) return
      setCfg(config)
      setDraft(makeDraft(config))
    }).catch((e) => { if (active) setLoadError(e.message) })
    api.notifications().then((messages) => { if (active) setNotes(messages) }).catch((e) => { if (active) setNotesError(e.message) })
    return () => { active = false }
  }, [])

  const autoclose = () => run(async () => { const r = await api.autoclose(); setMsg(`${r.closed} open visit(s) closed.`) })
  const setProfile = (key, value) => setDraft((current) => ({ ...current, [key]: value }))
  const setRule = (index, key, value) => setDraft((current) => ({
    ...current,
    rules: current.rules.map((rule, i) => i === index ? { ...rule, [key]: value } : rule),
  }))
  const saveProfile = () => run(async () => {
    const saved = await api.updateConfig(serializeDraft(draft))
    setCfg(saved)
    setDraft(makeDraft(saved))
    setEditing(false)
    setMsg('Organization profile and validation rules saved.')
  })

  if (!cfg) return <Card>{loadError ? <p role="alert" className="font-bold text-stop">{loadError}</p> : <Empty>Loading organization profile…</Empty>}</Card>

  const isAdmin = session?.role === 'admin'
  return (
    <div className="space-y-4">
      {error && <p role="alert" className="rounded-md bg-stop-soft p-3 text-sm font-bold text-stop">{error}</p>}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(280px,.9fr)]">
        <Card title="Organization profile" right={isAdmin && !editing && <Button onClick={() => { setDraft(makeDraft(cfg)); setMsg(''); setEditing(true) }}>Edit profile</Button>}>
          <p className="mb-4 text-sm text-muted">This profile supplies the rules and labels used across the visit workflow.</p>
          {editing ? (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Organization name"><input className={inputCls} value={draft.display_name} onChange={(e) => setProfile('display_name', e.target.value)} /></Field>
                <Field label="Assigned host label"><input className={inputCls} value={draft.host_label} onChange={(e) => setProfile('host_label', e.target.value)} /></Field>
                <Field label="Organization timezone"><input className={inputCls} value={draft.timezone} onChange={(e) => setProfile('timezone', e.target.value)} /></Field>
                <Field label="End-of-day auto-close"><input className={inputCls} type="time" value={draft.autoclose_time} onChange={(e) => setProfile('autoclose_time', e.target.value)} /></Field>
                <Field label="Overstay alert threshold (minutes)"><input className={inputCls} type="number" min="1" max="1440" value={draft.overstay_minutes} onChange={(e) => setProfile('overstay_minutes', Number(e.target.value))} /></Field>
                <Field label="Admin email for approvals and overstays"><input className={inputCls} type="email" value={draft.admin_notification_email} onChange={(e) => setProfile('admin_notification_email', e.target.value)} placeholder="admin@example.org" /></Field>
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wide text-muted">Required details</h3>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {FIELD_OPTIONS.map((field) => (
                    <label key={field} className="flex min-h-11 items-center gap-2 rounded-lg border border-line px-3 text-sm">
                      <input type="checkbox" checked={draft.required_fields.includes(field)}
                        onChange={(e) => setProfile('required_fields', e.target.checked
                          ? [...draft.required_fields, field] : draft.required_fields.filter((x) => x !== field))} />
                      <span>{field[0].toUpperCase() + field.slice(1)} is required</span>
                    </label>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button kind="primary" disabled={busy} onClick={saveProfile}>Save profile</Button>
                <Button disabled={busy} onClick={() => { setDraft(makeDraft(cfg)); setEditing(false) }}>Cancel</Button>
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <ProfileValue label="Organization name" value={cfg.display_name} />
                <ProfileValue label="Assigned host label" value={cfg.host_label} />
                <ProfileValue label="Organization timezone" value={cfg.timezone} />
                <ProfileValue label="End-of-day auto-close" value={`${cfg.autoclose_time || 'Off'} · ${cfg.timezone}`} />
                <ProfileValue label="Overstay notice after" value={fmtDuration(cfg.overstay_minutes)} />
                <ProfileValue label="Admin alert email" value={cfg.admin_notification_email || 'Not set'} />
              </div>
              <div className="mt-4">
                <h3 className="text-xs font-bold uppercase tracking-wide text-muted">Required details</h3>
                <div className="mt-2 flex flex-wrap gap-2">{cfg.required_fields.map((field) => (
                  <span key={field} className="rounded-full bg-[#f7f0e2] px-3 py-1 text-xs font-bold text-warn">{field.replaceAll('_', ' ')}</span>
                ))}</div>
              </div>
            </>
          )}
          <p className="mt-4 rounded-lg bg-paper p-3 text-xs leading-relaxed text-muted">
            {cfg.email_delivery_configured
              ? 'SMTP is configured. Approval and overstay alerts go to the admin email above; host arrival emails use the addresses in People.'
              : 'Email alerts are queued until SMTP is configured in the server environment. Host arrival emails use the addresses in People.'}
            {' '}Blocked attempts remain dashboard-only.
          </p>
          {msg && <p role="status" className="mt-3 text-sm font-bold text-go">{msg}</p>}
        </Card>

        <div className="space-y-4">
          <Card title="Signed-in role">
            <p className="text-sm text-muted">Permissions come from the account that signed in; this screen cannot switch or elevate roles.</p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <RoleCard active={session?.role === 'guard'} title="Front desk / guard" detail="Register visits · check out visitors" />
              <RoleCard active={session?.role === 'admin'} title="Administrator" detail="Review decisions · manage rules and people" />
            </div>
            <p className="mt-3 text-xs text-muted">Current account: <b className="text-ink">{session?.username}</b>. To change accounts, sign out and use another demo login.</p>
          </Card>
          <section className="rounded-2xl bg-[#29231f] p-5 text-[#fffaf0]">
            <p className="eyebrow">THE VISIT WORKFLOW</p>
            <h2 className="mt-2 text-xl font-bold">Designed for the moment at the door.</h2>
            <div className="mt-4 grid grid-cols-4 gap-1">
              {['Request', 'Validate', 'Decide', 'Arrive'].map((step, index) => (
                <div key={step} className="text-center">
                  <span className="mx-auto grid h-8 w-8 place-items-center rounded-full bg-[#453a2d] text-xs font-bold text-[#e2b55e]">{index + 1}</span>
                  <span className="mt-1 block text-[10px] text-[#d3c9bb]">{step}</span>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      <Card title={`Validation rules · ${cfg.rules.length}`} right={editing && <Button onClick={() => setDraft({ ...draft, rules: [...draft.rules, newRule()] })}>Add rule</Button>}>
        {editing ? (
          <ul className="space-y-3">
            {draft.rules.map((rule, index) => (
              <li key={`${rule.id}-${index}`} className="rounded-xl border border-line bg-white p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Rule identifier"><input className={inputCls} value={rule.id} onChange={(e) => setRule(index, 'id', e.target.value)} /></Field>
                  <Field label="Rule type"><select className={inputCls} value={rule.type} onChange={(e) => {
                    const type = e.target.value
                    setDraft((current) => ({ ...current, rules: current.rules.map((item, i) => i === index
                      ? { id: item.id, severity: item.severity, message: item.message, type, ...typeDefaults(type) }
                      : item) }))
                  }}>{RULE_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
                  <Field label="When it fails"><select className={inputCls} value={rule.severity} onChange={(e) => setRule(index, 'severity', e.target.value)}><option value="block">Block the visit</option><option value="needs_approval">Require approval</option><option value="warn">Show a warning</option></select></Field>
                  <Field label="Message for the guard"><input className={inputCls} value={rule.message} onChange={(e) => setRule(index, 'message', e.target.value)} /></Field>
                  {['regex', 'enum'].includes(rule.type) && <Field label="Visit detail"><select className={inputCls} value={rule.field} onChange={(e) => setRule(index, 'field', e.target.value)}>{FIELD_OPTIONS.map((field) => <option key={field} value={field}>{field}</option>)}</select></Field>}
                  {rule.type === 'regex' && <Field label="Required format (regular expression)"><input className={inputCls} value={rule.pattern} onChange={(e) => setRule(index, 'pattern', e.target.value)} /></Field>}
                  {rule.type === 'enum' && <Field label="Allowed values (comma-separated)"><input className={inputCls} value={rule.allowed} onChange={(e) => setRule(index, 'allowed', e.target.value)} /></Field>}
                  {rule.type === 'time_window' && <><Field label="Window starts"><input className={inputCls} type="time" value={rule.start} onChange={(e) => setRule(index, 'start', e.target.value)} /></Field><Field label="Window ends"><input className={inputCls} type="time" value={rule.end} onChange={(e) => setRule(index, 'end', e.target.value)} /></Field></>}
                  {rule.type === 'purpose_triggers' && <Field label="Purpose keywords (comma-separated)"><input className={inputCls} value={rule.keywords} onChange={(e) => setRule(index, 'keywords', e.target.value)} /></Field>}
                </div>
                <Button kind="danger" className="mt-3" onClick={() => setDraft({ ...draft, rules: draft.rules.filter((_, i) => i !== index) })}>Remove rule</Button>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="grid gap-2 md:grid-cols-2">
            {cfg.rules.map((rule) => (
              <li key={rule.id} className="flex items-start justify-between gap-3 rounded-xl border border-line bg-white p-3">
                <span className="text-sm">{rule.plain}</span>
                <Badge status={SEVERITY_TONE[rule.severity]}>{SEVERITY_TEXT[rule.severity]}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="End-of-day operations">
          <p className="text-sm text-muted">Close every visit still marked inside when the day is over. This action is recorded in the audit trail.</p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button disabled={busy} onClick={autoclose}>Close all open visits</Button>
            {msg && <span role="status" className="text-sm font-bold text-go">{msg}</span>}
          </div>
        </Card>
        <Card title={`Notification outbox · ${notes.length}`}>
          <p className="mb-2 text-sm text-muted">Approval requests and overstays go to the organization admin email. Approved arrivals go to the host's People email. Blocked attempts are dashboard-only.</p>
          {notesError && <p role="alert" className="mb-2 text-sm font-bold text-stop">{notesError}</p>}
          <ul className="space-y-2 text-sm">
            {notes.length === 0 && <li className="text-muted">No notification records yet.</li>}
            {notes.map((note, index) => {
              const [label, tone] = deliveryStatus(note, cfg.email_delivery_configured)
              return <li key={`${note.created_at}-${index}`} className="border-t border-line pt-2">
                <div className="flex flex-wrap items-center gap-2"><b>{note.subject || note.recipient}</b><Badge status={tone}>{label}</Badge><span className="text-xs text-muted">{fmtTime(note.created_at)}</span></div>
                <p className="mt-1 text-muted">{note.recipient}: {note.body}</p>
                {note.sent_at && <p className="text-xs text-muted">Sent {fmtTime(note.sent_at)}</p>}
                {note.last_error && <p className="text-xs font-bold text-stop">Delivery error: {note.last_error}</p>}
              </li>
            })}
          </ul>
        </Card>
      </div>
    </div>
  )
}

function ProfileValue({ label, value }) {
  return <div className="rounded-xl bg-paper p-3"><span className="block text-[10px] font-bold uppercase tracking-wide text-muted">{label}</span><span className="mt-1 block text-sm font-bold">{value}</span></div>
}

function RoleCard({ active, title, detail }) {
  return <div className={`rounded-xl border p-3 ${active ? 'border-[#dfb45e] bg-[#f7f0e2]' : 'border-line bg-white'}`}>
    <span className="block text-xs font-bold">{title}</span>
    <span className="mt-1 block text-[10px] leading-relaxed text-muted">{detail}</span>
    {active && <span className="mt-2 inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wide text-warn"><i className="status-dot" /> Current session</span>}
  </div>
}

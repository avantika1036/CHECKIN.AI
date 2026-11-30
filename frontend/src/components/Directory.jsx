import React, { useMemo, useState } from 'react'
import { api } from '../lib/api.js'
import { timeAgo } from '../lib/format.js'
import { announceChange, useLive } from '../lib/hooks.js'
import { Badge, Button, Card, ConfirmButton, Empty, Field, inputCls, useBusy } from '../lib/ui.jsx'

const blank = { name: '', department: '', email: '', aliases: '' }
const toAliases = (text) => text.split(',').map((a) => a.trim()).filter(Boolean)

export default function Directory() {
  const people = useLive(api.directory, { every: 30000 })
  const requests = useLive(api.hostRequests, { every: 15000 })
  const { busy, error, run } = useBusy()
  const [form, setForm] = useState(blank)
  const [requestId, setRequestId] = useState(null)
  const [dupes, setDupes] = useState(null)         // candidates shown when the name already exists
  const [editing, setEditing] = useState(null)     // { id, form }
  const [filter, setFilter] = useState('')
  const [note, setNote] = useState('')

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return (people.data || []).filter((h) => !needle || [h.name, h.department, ...(h.aliases || [])].some((x) => (x || '').toLowerCase().includes(needle)))
  }, [people.data, filter])

  const refresh = () => { people.reload(); requests.reload(); announceChange() }

  async function add(force = false) {
    setDupes(null); setNote('')
    await run(async () => {
      try {
        const h = await api.addHost({ name: form.name, department: form.department || null, email: form.email || null,
                                      aliases: toAliases(form.aliases), force, request_id: requestId })
        setNote(`${h.name} added. Guards can now register visitors for them.`)
        setForm(blank); setRequestId(null); refresh()
      } catch (e) {
        if (e.data?.code === 'duplicate') setDupes(e.data.candidates)
        else throw e
      }
    })
  }

  function useRequest(r) {
    setForm({ name: r.name, department: r.department || '', email: '', aliases: '' })
    setRequestId(r.id); setDupes(null); setNote('')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  async function save() {
    await run(async () => {
      try {
        await api.editHost(editing.id, { name: editing.form.name, department: editing.form.department || null,
                                         email: editing.form.email || null, aliases: toAliases(editing.form.aliases), force: editing.force })
        setEditing(null); refresh()
      } catch (e) {
        if (e.data?.code === 'duplicate') setEditing({ ...editing, dupes: e.data.candidates })
        else throw e
      }
    })
  }

  return (
    <div className="space-y-4">
      {error && <p role="alert" className="rounded-md bg-stop-soft p-3 text-sm font-bold text-stop">{error}</p>}

      {requests.data?.length > 0 && (
        <Card title={`Requests from guards (${requests.data.length})`}>
          <ul className="space-y-2">
            {requests.data.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warn-soft p-3">
                <div><b>{r.name}</b>{r.department ? ` (${r.department})` : ''}
                  <div className="text-xs text-muted">asked by {r.requested_by} - {timeAgo(r.created_at)}{r.note ? ` - "${r.note}"` : ''}</div></div>
                <span className="flex gap-2">
                  <Button kind="go" onClick={() => useRequest(r)}>Add to directory</Button>
                  <ConfirmButton label="Dismiss" disabled={busy} onConfirm={() => run(async () => { await api.dismissRequest(r.id); refresh() })} />
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title={requestId ? 'Add the person a guard asked for' : 'Add a person'}>
        <p className="mb-3 text-sm text-muted">Anyone a visitor can come to meet must be listed here. Add their name in Hindi or Punjabi as an alias (comma separated) so typing or speaking it in those languages finds them.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Full name"><input className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Department"><input className={inputCls} value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} /></Field>
          <Field label="Email (for arrival messages)"><input className={inputCls} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
          <Field label="Other names / aliases"><input className={inputCls} value={form.aliases} onChange={(e) => setForm({ ...form, aliases: e.target.value })} placeholder="mehra sir, मेहरा सर, ਮਹਿਰਾ" /></Field>
        </div>
        {dupes && (
          <div role="alert" className="mt-3 rounded-md border border-warn bg-warn-soft p-3 text-sm">
            <b>This looks like someone already listed:</b> {dupes.map((d) => `${d.name}${d.active ? '' : ' (inactive)'}`).join(', ')}.
            <div className="mt-2 flex gap-2"><Button disabled={busy} onClick={() => add(true)}>It is a different person - add anyway</Button><Button onClick={() => setDupes(null)}>Cancel</Button></div>
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button kind="primary" disabled={busy || !form.name.trim()} onClick={() => add(false)}>Add person</Button>
          {requestId && <Button onClick={() => { setForm(blank); setRequestId(null) }}>Clear</Button>}
          {note && <span role="status" className="text-sm font-bold text-go">{note}</span>}
        </div>
      </Card>

      <Card title={`People (${rows.length})`} right={<input className={`${inputCls} max-w-56`} placeholder="Search..." value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Search people" />}>
        {!people.data ? <Empty>Loading...</Empty> : rows.length === 0 ? <Empty>No one matches.</Empty> : (
          <ul className="divide-y divide-line">
            {rows.map((h) => (
              <li key={h.id} className="py-3">
                {editing?.id === h.id ? (
                  <div className="space-y-2">
                    <div className="grid gap-2 sm:grid-cols-2">
                      {['name', 'department', 'email', 'aliases'].map((k) => (
                        <Field key={k} label={k[0].toUpperCase() + k.slice(1)}><input className={inputCls} value={editing.form[k]} onChange={(e) => setEditing({ ...editing, form: { ...editing.form, [k]: e.target.value } })} /></Field>
                      ))}
                    </div>
                    {editing.dupes && <p role="alert" className="text-sm font-bold text-warn">That name matches {editing.dupes.map((d) => d.name).join(', ')}. <button type="button" className="underline" onClick={() => { setEditing({ ...editing, force: true }); }}>Allow it</button>, then Save again.</p>}
                    <div className="flex gap-2"><Button kind="primary" disabled={busy} onClick={save}>Save</Button><Button onClick={() => setEditing(null)}>Cancel</Button></div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="font-bold">{h.name} {!h.active && <Badge status="missing">inactive</Badge>}</div>
                      <div className="text-sm text-muted">{[h.department, h.email].filter(Boolean).join(' - ') || 'no department or email'} - {h.visit_count} visit(s)</div>
                      {h.aliases?.length > 0 && <div className="mt-1 flex flex-wrap gap-1">{h.aliases.map((a) => <span key={a} className="rounded bg-paper px-2 py-0.5 text-xs">{a}</span>)}</div>}
                    </div>
                    <span className="flex gap-2">
                      <Button onClick={() => setEditing({ id: h.id, form: { name: h.name, department: h.department || '', email: h.email || '', aliases: (h.aliases || []).join(', ') } })}>Edit</Button>
                      {h.active
                        ? <ConfirmButton label="Deactivate" confirmLabel="Sure?" disabled={busy} onConfirm={() => run(async () => { await api.editHost(h.id, { active: false }); refresh() })} />
                        : <Button disabled={busy} onClick={() => run(async () => { await api.editHost(h.id, { active: true }); refresh() })}>Reactivate</Button>}
                    </span>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-muted">People are never deleted, because old visits refer to them. Deactivated people cannot be chosen for new visits.</p>
      </Card>
    </div>
  )
}

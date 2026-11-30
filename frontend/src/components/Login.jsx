import React, { useState } from 'react'
import { api } from '../lib/api.js'
import { Button, Field, inputCls } from '../lib/ui.jsx'

export default function Login({ onLogin }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e) {
    e.preventDefault()
    setBusy(true); setError('')
    try { onLogin(await api.login(username.trim(), password)) }
    catch (err) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <main className="login-page">
      <section className="login-story">
        <div className="brand login-brand"><span className="brand-mark" aria-hidden="true">c</span><span><strong>checkIn.ai</strong><small>FRONT DESK CONTROL</small></span></div>
        <div className="login-copy">
          <p className="eyebrow">WELCOME DESK · CAMPUS ACCESS</p>
          <h1>A calmer way<br />to welcome visitors.</h1>
          <p>Every arrival, approval, and check-out — clear, accountable, and in one place.</p>
        </div>
        <div className="login-flow" aria-label="Visit workflow">
          <span>Request</span><i>→</i><span>Validate</span><i>→</i><span>Decide</span><i>→</i><span>Arrive</span>
        </div>
      </section>
      <section className="login-form-area">
        <form onSubmit={submit} className="login-card">
          <div className="login-card-mark" aria-hidden="true">✦</div>
          <p className="eyebrow">YOUR FRONT DESK, READY</p>
          <h2>Sign in</h2>
          <p className="mb-6 text-sm text-muted">Use your organization account to continue.</p>
          <div className="space-y-4">
            <Field label="Username"><input className={inputCls} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus /></Field>
            <Field label="Password"><input className={inputCls} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></Field>
          </div>
          {error && <p role="alert" className="mt-4 text-sm font-bold text-stop">{error}</p>}
          <Button kind="primary" className="mt-5 w-full" disabled={busy || !username || !password} onClick={submit}>{busy ? 'Signing in...' : 'Continue'}</Button>
          <p className="mt-4 text-center text-xs text-muted">Your role and organization access are managed securely by your account.</p>
        </form>
      </section>
    </main>
  )
}

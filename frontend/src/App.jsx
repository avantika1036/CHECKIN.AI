import React, { useEffect, useState } from 'react'
import { setToken } from './lib/api.js'
import Activity from './components/Activity.jsx'
import AskVisitLog from './components/AskVisitLog.jsx'
import Dashboard from './components/Dashboard.jsx'
import Directory from './components/Directory.jsx'
import Gate from './components/Gate.jsx'
import Login from './components/Login.jsx'
import Rules from './components/Rules.jsx'
import Visits from './components/Visits.jsx'

const load = () => { try { return JSON.parse(sessionStorage.getItem('session')) } catch { return null } }

const ADMIN_TABS = [
  ['dashboard', 'Overview', '01'],
  ['gate', 'Register a visit', '02'],
  ['visits', 'Visit log', '03'],
  ['ask', 'Ask the visit log', '04'],
  ['activity', 'Audit trail', '05'],
  ['directory', 'People', '06'],
  ['rules', 'Configuration', '07'],
]
const GUARD_TABS = [
  ['gate', 'Register a visit', '01'],
  ['visits', 'Visit log', '02'],
  ['ask', 'Ask the visit log', '03'],
]
const PAGE_COPY = {
  dashboard: ['The front desk, at a glance.', 'Campus visitor intake, approvals, and occupancy — all in one live view.'],
  gate: ['Register a visit.', 'Capture the request, review what was understood, then save it to the visit log.'],
  visits: ['Every visit, accounted for.', 'Search the record. Approval and physical arrival are separate steps.'],
  ask: ['Ask the visit log.', 'Plain-language answers from recorded activity — read-only and grounded in your data.'],
  activity: ['A record that holds up.', 'Every important action, in order. Decisions and arrival events stay visible.'],
  directory: ['Your people directory.', 'Manage the faculty, staff, and hosts visitors can come to meet.'],
  rules: ['The rules behind the welcome.', 'Manage the organization profile, visit policies, and email alert routing.'],
}

export default function App() {
  const [session, setSession] = useState(load)
  const [tab, setTab] = useState(() => (load()?.role === 'admin' ? 'dashboard' : 'gate'))

  useEffect(() => {
    const out = () => { sessionStorage.removeItem('session'); setSession(null) }
    window.addEventListener('auth-expired', out)
    return () => window.removeEventListener('auth-expired', out)
  }, [])

  function login(s) {
    setToken(s.token)
    const { token, ...rest } = s
    sessionStorage.setItem('session', JSON.stringify(rest))
    setSession(rest)
    setTab(rest.role === 'admin' ? 'dashboard' : 'gate')
  }
  function logout() { setToken(null); sessionStorage.removeItem('session'); setSession(null) }

  if (!session) return <Login onLogin={login} />
  const admin = session.role === 'admin'
  const tabs = admin ? ADMIN_TABS : GUARD_TABS
  const [title, subtitle] = PAGE_COPY[tab] || PAGE_COPY.gate

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#" onClick={(e) => { e.preventDefault(); setTab(admin ? 'dashboard' : 'gate') }}>
          <span className="brand-mark" aria-hidden="true">c</span>
          <span><strong>checkIn.ai</strong><small>FRONT DESK CONTROL</small></span>
        </a>
        <div className="location-switcher">
          <span className="eyebrow">ACTIVE LOCATION</span>
          <strong><span aria-hidden="true">⌂</span> {session.display_name}</strong>
          <span className="location-caret" aria-hidden="true">⌄</span>
        </div>
        <nav className="side-nav" aria-label="Sections">
          {tabs.map(([key, label, number]) => (
            <button key={key} type="button" className={`nav-item ${tab === key ? 'is-active' : ''}`}
              aria-current={tab === key ? 'page' : undefined} onClick={() => setTab(key)}>
              <span className="nav-number">{number}</span><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="user-card">
            <span className="avatar">{(session.display_name || 'F').slice(0, 1)}</span>
            <span className="user-meta"><strong>{session.username}</strong><small>{admin ? 'Administrator' : 'Front desk · Guard'}</small></span>
          </div>
          <button className="signout-button" type="button" onClick={logout}>Sign out</button>
          <div className="role-label"><span className="status-dot" /> Signed in as {admin ? 'Admin' : 'Guard'}</div>
        </div>
      </aside>

      <main className="main-area">
        <header className="page-header">
          <div className="page-heading">
            <p className="eyebrow">{session.display_name} <span>/</span> {String(tabs.findIndex(([key]) => key === tab) + 1).padStart(2, '0')}</p>
            <h1>{title}</h1>
            <p className="page-subtitle">{subtitle}</p>
          </div>
          <div className="header-status">
            <span className="status-dot" /> Session active <span className="header-divider" /> <span className="role-chip">{admin ? 'Admin view' : 'Guard view'}</span>
            <button className="mobile-signout" type="button" onClick={logout}>Sign out</button>
          </div>
        </header>
        <div className="page-content">
          {tab === 'dashboard' && admin && <Dashboard onOpen={setTab} />}
          {tab === 'gate' && <Gate session={session} />}
          {tab === 'visits' && <Visits session={session} />}
          {tab === 'ask' && <AskVisitLog />}
          {tab === 'directory' && admin && <Directory />}
          {tab === 'activity' && admin && <Activity />}
          {tab === 'rules' && admin && <Rules session={session} />}
        </div>
        <footer className="page-footer"><span>checkIn.ai</span><span>Visitor activity should be clear, accountable, and quick.</span></footer>
      </main>
    </div>
  )
}

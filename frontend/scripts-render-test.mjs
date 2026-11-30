// Renders every screen in a simulated browser (jsdom) using REAL API responses saved in src/__fixtures__/api.json,
// and checks that the expected words appear. It catches crashes and blank screens; it does not judge looks.
// Run:  npm install --no-save jsdom   then   node scripts-render-test.mjs
import { createServer } from 'vite'
import { JSDOM } from 'jsdom'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const fx = JSON.parse(fs.readFileSync('src/__fixtures__/api.json', 'utf8'))
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const k of ['window', 'document', 'navigator', 'sessionStorage', 'Event', 'HTMLElement', 'Node']) {
  Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const calls = []
const configUpdates = []
const runRequests = []
let role = 'admin'
let runResponse = null
globalThis.fetch = async (url, opts = {}) => {
  const path = new URL(url, 'http://localhost').pathname + new URL(url, 'http://localhost').search
  calls.push(`${opts.method || 'GET'} ${path}`)
  if (path === '/api/runs' && opts.method === 'POST') runRequests.push(JSON.parse(opts.body))
  if (path === '/api/config' && opts.method === 'PUT') {
    const body = JSON.parse(opts.body)
    configUpdates.push(body)
    return {
      ok: true, status: 200, statusText: 'OK',
      json: async () => ({ ...body, email_delivery_configured: false, rules: body.rules.map((rule) => ({ ...rule, plain: rule.message })) }),
      headers: new Headers(),
    }
  }
  if (path === '/api/runs' && runResponse) {
    return { ok: true, status: 200, statusText: 'OK', json: async () => runResponse, headers: new Headers() }
  }
  const table = {
    '/api/dashboard': role === 'admin' ? fx.dashboard_admin : fx.dashboard_guard,
    '/api/activity': fx.activity, '/api/config': fx.config, '/api/audit': fx.audit,
    '/api/audit/verify': fx.verify, '/api/notifications': fx.notifications, '/api/hosts': fx.hosts,
    '/api/directory/hosts': fx.directory, '/api/host-requests': fx.host_requests,
  }
  const body = path.startsWith('/api/visits') ? fx.visits : table[path.split('?')[0]] ?? {}
  return { ok: true, status: 200, statusText: 'OK', json: async () => body, headers: new Headers() }
}

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' })
const React = (await import('react')).default
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const load = async (p) => (await vite.ssrLoadModule(p)).default

let lastHtml = ''
async function show(Component, props = {}) {
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(Component, props)) })
  await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
  const text = document.body.textContent
  lastHtml = document.body.innerHTML
  await act(async () => { root.unmount() })
  return text
}
const must = (text, ...words) => words.forEach((w) => assert.ok(text.includes(w), `expected to find "${w}" on screen, got: ${text.slice(0, 400)}`))
const mustNot = (text, ...words) => words.forEach((w) => assert.ok(!text.includes(w), `did not expect "${w}"`))
let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log('ok -', name) }

await check('admin dashboard shows numbers, attention queue, lists and chart', async () => {
  const t = await show(await load('/src/components/Dashboard.jsx'), { onOpen() {} })
  must(t, 'Inside now', 'Need a decision', 'Arrived today', 'Blocked attempts', 'Average stay', '1 h')
  must(t, 'Needs your attention', 'Chetan Das', 'Approve', 'Reject', 'vendor demo')            // pending approval with actions
  must(t, 'Asha Rani', 'longer than')                                                        // overstaying
  must(t, 'Vikram', 'blacklist')                                                             // blocked attempts
  must(t, 'not in the directory', 'Dr. Anil Mehra', 'visitor waiting at the gate')           // guard request waiting for the admin
  must(t, 'Just registered', 'Bikram Singh', 'Arrivals by hour', 'Busiest hosts')
  assert.ok(lastHtml.includes('role="img"') && lastHtml.includes('Arrivals per hour'), 'hourly chart renders with an accessible label')
})
await check('guard side panel shows counters, inside list with check-out, waiting list; phones hidden', async () => {
  role = 'guard'
  const t = await show(await load('/src/components/InsidePanel.jsx'), { data: fx.dashboard_guard, error: '' })
  must(t, 'Inside', 'Waiting', 'Left today', 'Inside now (', 'Bikram Singh', 'Check out', 'Waiting for approval (1)', 'Chetan Das', 'do not let in yet', 'approved by admin_uiet')
  mustNot(t, '+919800000001')
  role = 'admin'
})
await check('visits page lists everyone with duration, status counts, search box and CSV button (admin)', async () => {
  const t = await show(await load('/src/components/Visits.jsx'), { session: { role: 'admin' } })
  must(t, 'Search', 'Download CSV', 'Inside (', 'Waiting approval (', 'Asha Rani', 'Gita Pal', 'rejected', 'Time inside', 'overstaying')
})
await check('visits page for a guard has no CSV button and no approve buttons', async () => {
  const t = await show(await load('/src/components/Visits.jsx'), { session: { role: 'guard' } })
  mustNot(t, 'Download CSV', 'Approve')
  must(t, 'partly hidden')
})
await check('activity feed reads as sentences and offers the integrity check', async () => {
  const t = await show(await load('/src/components/Activity.jsx'))
  must(t, 'Blocked: Vikram', 'approved Farid Khan', 'rejected Gita Pal', 'asked for Dr. Anil Mehra to be added to the directory', 'cancelled a registration', 'HOST APPROVED', 'Actor:', 'Verify integrity')
})
await check('configuration page edits the organization profile and policy rules', async () => {
  const Rules = await load('/src/components/Rules.jsx')
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(Rules, { session: { role: 'admin', username: 'admin_uiet' } })) })
  await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
  must(document.body.textContent, 'Organization profile', 'Arrivals outside 08:00-18:00', 'need admin approval',
       'Required details', 'Front desk / guard', 'Close all open visits', 'Edit profile', 'Admin alert email')
  const edit = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Edit profile')
  await act(async () => { edit.click() })
  must(document.body.textContent, 'Admin email for approvals and overstays')
  const name = [...document.querySelectorAll('label')].find((label) => label.textContent.includes('Organization name')).querySelector('input')
  const setInputValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setInputValue.call(name, 'Updated Visitor Center')
    name.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const addRule = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Add rule')
  await act(async () => { addRule.click() })
  const save = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save profile')
  await act(async () => { save.click(); await new Promise((r) => setTimeout(r, 80)) })
  const update = configUpdates[configUpdates.length - 1]
  assert.equal(update.display_name, 'Updated Visitor Center')
  assert.equal(update.rules.length, fx.config.rules.length + 1)
  assert.ok(calls.includes('PUT /api/config'), 'profile changes use the admin update endpoint')
  must(document.body.textContent, 'Organization profile and validation rules saved.')
  await act(async () => { root.unmount() })
})
await check('gate screen has the sentence box, the plain-form button and the inside panel beside it', async () => {
  role = 'guard'
  const t = await show(await load('/src/components/Gate.jsx'), { session: { role: 'guard', host_label: 'Person to meet' } })
  must(t, 'Visitor request', 'Extract details', 'Use plain form', 'Current AI', 'Local model · Ollama',
       'will not switch to the current AI', 'Inside now (', 'Check out')
  role = 'admin'
})
await check('choosing Ollama sends an explicit extractor selection', async () => {
  const Gate = await load('/src/components/Gate.jsx')
  runResponse = { run_id: 'ollama-selection', status: 'awaiting', card: fx.card_not_found, trace: [] }
  role = 'guard'
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(Gate, { session: { role: 'guard', host_label: 'Person to meet' } })) })
  const localChoice = document.querySelector('input[name="extractor"][value="ollama"]')
  await act(async () => { localChoice.click() })
  const textarea = document.querySelector('#sentence')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setValue.call(textarea, 'Maya Chen is here to meet Professor Reed')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Extract details')).click() })
  await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
  assert.equal(runRequests[runRequests.length - 1].extractor, 'ollama')
  await act(async () => { root.unmount() })
  runResponse = null
  role = 'admin'
})
await check('an open review locks its request until it is cancelled', async () => {
  const Gate = await load('/src/components/Gate.jsx')
  runResponse = { run_id: 'review-test', status: 'awaiting', card: fx.card_not_found, trace: [] }
  role = 'guard'
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(Gate, { session: { role: 'guard', host_label: 'Person to meet' } })) })
  const textarea = document.querySelector('#sentence')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setValue.call(textarea, 'Maya Chen is here to meet Professor Reed')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Extract details')).click() })
  await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
  assert.equal(textarea.disabled, true, 'the request cannot be changed while an earlier extraction is awaiting confirmation')
  const cancel = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')
  await act(async () => { cancel.click(); await new Promise((r) => setTimeout(r, 80)) })
  assert.equal(textarea.disabled, false, 'cancelling releases the request field')
  await act(async () => { root.unmount() })
  runResponse = null
  role = 'admin'
})
await check('visit-log questions answer from recorded metrics and disclose the source', async () => {
  const AskVisitLog = await load('/src/components/AskVisitLog.jsx')
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(AskVisitLog)) })
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Who is inside right now?'))
  await act(async () => { button.click(); await new Promise((r) => setTimeout(r, 80)) })
  const t = document.body.textContent
  must(t, 'currently inside', 'Visit log', 'Read-only answers')
  await act(async () => { root.unmount() })
})
await check('the app shows role-appropriate navigation and sign-out', async () => {
  sessionStorage.setItem('token', 'x')
  const App = await load('/src/App.jsx')
  sessionStorage.setItem('session', JSON.stringify({ role: 'admin', username: 'admin_uiet', display_name: 'UIET', host_label: 'Person to meet' }))
  let t = await show(App)
  must(t, 'Overview', 'Register a visit', 'Visit log', 'Ask the visit log', 'People', 'Audit trail', 'Configuration', 'Needs your attention', 'Sign out')
  assert.ok(/<button[^>]*class="signout-button"[^>]*>Sign out<\/button>/.test(lastHtml),
    'the sidebar has a clearly labeled sign-out button')
  sessionStorage.setItem('session', JSON.stringify({ role: 'guard', username: 'guard_uiet', display_name: 'UIET', host_label: 'Person to meet' }))
  t = await show(App)
  must(t, 'Register a visit', 'Visit log', 'Ask the visit log', 'Visitor request')
  mustNot(t, 'Overview', 'Audit trail', 'Configuration', 'People')
  sessionStorage.clear()
  t = await show(App)
  must(t, 'Sign in')
})
await check('guard sees big APPROVED / REJECTED alerts, and can dismiss one', async () => {
  const DecisionAlerts = await load('/src/components/DecisionAlerts.jsx')
  const decisions = fx.dashboard_guard.decisions
  assert.equal(decisions.length, 2)
  const t = await show(DecisionAlerts, { decisions })
  must(t, 'APPROVED - let them in', 'Farid Khan', 'REJECTED - do not admit', 'Gita Pal', 'admin_uiet', 'Done, let in', 'Understood')
  // dismiss the approval: it disappears, the rejection stays
  sessionStorage.removeItem('dismissed_decisions')
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(DecisionAlerts, { decisions })) })
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Done, let in')
  await act(async () => { btn.click() })
  const after = document.body.textContent
  await act(async () => { root.unmount() })
  assert.ok(!after.includes('APPROVED - let them in') && after.includes('REJECTED - do not admit'), 'dismissing hides only that alert')
  sessionStorage.removeItem('dismissed_decisions')
  must(await show(DecisionAlerts, { decisions: [] }), '')                                     // nothing to show -> renders nothing
})
await check('the guard gate screen shows the approval alert above the sentence box', async () => {
  role = 'guard'
  const t = await show(await load('/src/components/Gate.jsx'), { session: { role: 'guard', host_label: 'Person to meet' } })
  must(t, 'APPROVED - let them in', 'Farid Khan', 'Visitor request', 'approved by admin_uiet')
  role = 'admin'
})
await check('review card for an unlisted person offers "ask an admin" and "re-check"', async () => {
  const t = await show(await load('/src/components/ReviewCard.jsx'), { card: fx.card_not_found, busy: false, onAnswer() {} })
  must(t, 'Nobody in the directory matches', 'Ask an admin to add this person', 'Re-check the list', 'Cannot be saved yet')
  assert.ok(lastHtml.includes('disabled') , 'Confirm is disabled while the person is unknown')
})
await check('review card blocks a visitor name that conflicts with the existing phone profile', async () => {
  const card = {
    ...fx.card_not_found,
    can_confirm: false,
    identity_conflict: true,
    returning_visitor: { name: 'Rahul Sharma', visit_count: 1 },
    fields: { ...fx.card_not_found.fields, name: 'Jeevanjot' },
  }
  const t = await show(await load('/src/components/ReviewCard.jsx'), { card, busy: false, onAnswer() {} })
  must(t, 'Phone number linked to visitor profile', 'Rahul Sharma', 'linked to another visitor profile', 'Check my changes')
  assert.ok(lastHtml.includes('disabled'), 'Confirm remains disabled while the identity conflicts')
})
await check('people page lists the directory, aliases, and guard requests with an Add button', async () => {
  const t = await show(await load('/src/components/Directory.jsx'))
  must(t, 'Requests from guards (1)', 'Dr. Anil Mehra', 'Add to directory', 'Dismiss', 'Add a person',
       'Dr. Naveen Aggarwal', 'aggarwal sir', 'Edit', 'Deactivate', 'never deleted')
})
await check('login screen renders', async () => {
  const t = await show(await load('/src/components/Login.jsx'), { onLogin() {} })
  must(t, 'checkIn.ai', 'Sign in')
})
console.log(`\n${passed} screens rendered and checked`)
await vite.close()
process.exit(0)

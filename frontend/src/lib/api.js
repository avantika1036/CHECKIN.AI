// One small wrapper around fetch. The login token lives in sessionStorage (cleared when the tab closes).
let token = sessionStorage.getItem('token')

export function setToken(t) {
  token = t
  t ? sessionStorage.setItem('token', t) : sessionStorage.removeItem('token')
}

async function req(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401 && path !== '/auth/login') {
    setToken(null)
    window.dispatchEvent(new Event('auth-expired'))
  }
  if (!res.ok) {
    let message = res.statusText
    let data = null
    try {
      const j = await res.json()
      data = j.detail
      message = Array.isArray(j.detail) ? j.detail.map((d) => d.msg).join('; ')
        : j.detail && typeof j.detail === 'object' ? j.detail.message || message : j.detail || message
    } catch { /* body was not JSON */ }
    const err = new Error(message)
    err.status = res.status
    err.data = data          // structured details, e.g. { code: 'duplicate', candidates: [...] }
    throw err
  }
  return res.json()
}

export const api = {
  login: (username, password) => req('POST', '/auth/login', { username, password }),
  startRun: (body) => req('POST', '/runs', body),
  answer: (id, body) => req('POST', `/runs/${id}/answer`, body),
  hosts: () => req('GET', '/hosts'),
  dashboard: () => req('GET', '/dashboard'),
  visits: (period = 'today', status) => req('GET', `/visits?period=${period}` + (status ? `&status=${status}` : '')),
  checkout: (id) => req('POST', `/visits/${id}/checkout`),
  decide: (id, approve) => req('POST', `/visits/${id}/decision`, { approve }),
  autoclose: () => req('POST', '/visits/autoclose'),
  activity: (limit = 50) => req('GET', `/activity?limit=${limit}`),
  config: () => req('GET', '/config'),
  updateConfig: (body) => req('PUT', '/config', body),
  audit: (limit = 50) => req('GET', `/audit?limit=${limit}`),
  verifyAudit: () => req('GET', '/audit/verify'),
  notifications: () => req('GET', '/notifications'),
  directory: () => req('GET', '/directory/hosts'),
  addHost: (body) => req('POST', '/directory/hosts', body),
  editHost: (id, body) => req('PATCH', `/directory/hosts/${id}`, body),
  requestHost: (body) => req('POST', '/host-requests', body),
  hostRequests: () => req('GET', '/host-requests'),
  dismissRequest: (id) => req('POST', `/host-requests/${id}/dismiss`),
}

// A file download needs the login token too, so we fetch it ourselves and hand the browser the result.
export async function downloadCsv(period) {
  const res = await fetch(`/api/visits/export.csv?period=${period}`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error('Export failed')
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'visits.csv'
  const url = URL.createObjectURL(await res.blob())
  const a = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
}

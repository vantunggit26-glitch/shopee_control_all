import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.js'

const env = {
  ALLOWED_ORIGINS: 'https://shopeetung.web.app,http://localhost:5173',
  ALLOWED_EMAIL: 'tungtv@account.com',
  FIREBASE_WEB_API_KEY: 'public-key',
  GITHUB_OWNER: 'owner',
  GITHUB_REPOSITORY: 'repository',
  GITHUB_WORKFLOW_ID: 'workflow.yml',
  GITHUB_TOKEN: 'secret-token',
}
const scheduledEvent = { scheduledTime: Date.parse('2026-11-19T03:47:00Z') }
const oldQueueTime = new Date(scheduledEvent.scheduledTime - 31 * 60_000).toISOString()
const staleRun = { id: 123, status: 'queued', created_at: oldQueueTime, updated_at: oldQueueTime }

function triggerRequest(token = 'firebase-token') {
  return new Request('https://worker.example/trigger', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      origin: 'https://shopeetung.web.app',
    },
  })
}

test('rejects requests without a Firebase ID token', async () => {
  const response = await worker.fetch(triggerRequest(''), env)
  assert.equal(response.status, 401)
})

test('rejects a signed-in user who is not the configured administrator', async (context) => {
  const originalFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => Response.json({ users: [{ email: 'other@example.com' }] })

  const response = await worker.fetch(triggerRequest(), env)
  assert.equal(response.status, 403)
})

test('does not queue another run while the workflow is running', async (context) => {
  const originalFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = originalFetch })
  let requestCount = 0
  globalThis.fetch = async () => {
    requestCount += 1
    if (requestCount === 1) return Response.json({ users: [{ email: env.ALLOWED_EMAIL }] })
    return Response.json({ workflow_runs: [{ status: 'in_progress', html_url: 'https://github.test/run' }] })
  }

  const response = await worker.fetch(triggerRequest(), env)
  assert.equal(response.status, 409)
  assert.equal(requestCount, 2)
})

test('dispatches the workflow for the configured administrator', async (context) => {
  const originalFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = originalFetch })
  const requests = []
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options })
    if (requests.length === 1) return Response.json({ users: [{ email: env.ALLOWED_EMAIL }] })
    if (requests.length === 2) return Response.json({ workflow_runs: [{ status: 'completed' }] })
    return new Response(null, { status: 204 })
  }

  const response = await worker.fetch(triggerRequest(), env)
  assert.equal(response.status, 202)
  assert.equal(requests.length, 3)
  assert.match(requests[2].url, /\/dispatches$/)
  assert.equal(requests[2].options.method, 'POST')
  assert.equal(requests[2].options.headers.authorization, `Bearer ${env.GITHUB_TOKEN}`)
})

test('dispatches to main directly from the Cloudflare schedule', async (context) => {
  const requests = []
  context.mock.method(console, 'info', () => {})
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options })
    if (requests.length === 1) return Response.json({ workflow_runs: [] })
    return new Response(null, { status: 204 })
  })

  await worker.scheduled(scheduledEvent, env)

  assert.equal(requests.length, 2)
  assert.match(requests[0].url, /^https:\/\/api\.github\.com\/.*\/runs\?/)
  assert.match(requests[1].url, /\/dispatches$/)
  assert.equal(requests[1].options.method, 'POST')
  assert.equal(requests[1].options.headers.authorization, `Bearer ${env.GITHUB_TOKEN}`)
  assert.deepEqual(JSON.parse(requests[1].options.body), { ref: 'main' })
})

test('skips the schedule when an earlier run is still queued', async (context) => {
  const log = context.mock.method(console, 'info', () => {})
  const fetchMock = context.mock.method(globalThis, 'fetch', async () => Response.json({
    workflow_runs: [{ status: 'completed' }, { status: 'queued' }],
  }))

  await worker.scheduled(scheduledEvent, env)

  assert.equal(fetchMock.mock.callCount(), 1)
  assert.equal(log.mock.calls[0].arguments[0].outcome, 'skipped')
})

for (const source of ['schedule', 'manual']) {
  test(`${source}: dispatches past stale queued runs only after confirming they have no jobs`, async (context) => {
    context.mock.method(Date, 'now', () => scheduledEvent.scheduledTime)
    const log = context.mock.method(console, 'info', () => {})
    const paths = []
    context.mock.method(globalThis, 'fetch', async (url, options) => {
      const { hostname, pathname, search } = new URL(url)
      if (hostname === 'identitytoolkit.googleapis.com') return Response.json({ users: [{ email: env.ALLOWED_EMAIL }] })
      paths.push(`${options.method || 'GET'} ${pathname}${search}`)
      if (pathname.endsWith('/jobs')) return Response.json({ total_count: 0, jobs: [] })
      if (pathname.endsWith('/runs')) return Response.json({ workflow_runs: [{ status: 'completed' }, staleRun] })
      return new Response(null, { status: 204 })
    })
    const writes = new Map()
    const bindings = { ...env, SYNC_STATUS: { put: async (key, value) => writes.set(key, JSON.parse(value)) } }

    if (source === 'schedule') {
      await worker.scheduled(scheduledEvent, bindings)
    } else {
      assert.equal((await worker.fetch(triggerRequest(), bindings)).status, 202)
    }

    assert.deepEqual(paths, [
      'GET /repos/owner/repository/actions/workflows/workflow.yml/runs?per_page=10',
      'GET /repos/owner/repository/actions/runs/123/jobs?filter=latest&per_page=1',
      'POST /repos/owner/repository/actions/workflows/workflow.yml/dispatches',
    ])
    assert.deepEqual(log.mock.calls[0].arguments[0].runIds, [123])
    assert.equal(writes.get('telegram:dispatch:latest').outcome, 'sent')
    assert.equal(writes.get('telegram:dispatch:latest').source, source)
  })
}

for (const [description, run] of [
  ['recently created', { ...staleRun, created_at: new Date(scheduledEvent.scheduledTime - 60_000).toISOString() }],
  ['recently updated', { ...staleRun, updated_at: new Date(scheduledEvent.scheduledTime - 60_000).toISOString() }],
  ['missing its update timestamp', { ...staleRun, updated_at: undefined }],
  ['in progress', { ...staleRun, status: 'in_progress' }],
  ['pending', { ...staleRun, status: 'pending' }],
]) {
  test(`keeps blocking when another run is ${description}`, async (context) => {
    context.mock.method(Date, 'now', () => scheduledEvent.scheduledTime)
    const log = context.mock.method(console, 'info', () => {})
    const fetchMock = context.mock.method(globalThis, 'fetch', async () => Response.json({
      workflow_runs: [staleRun, { ...run, id: 456 }],
    }))

    await worker.scheduled(scheduledEvent, env)

    assert.equal(fetchMock.mock.callCount(), 1)
    assert.equal(log.mock.calls[0].arguments[0].outcome, 'skipped')
  })
}

test('keeps blocking when any stale queued run has a job', async (context) => {
  context.mock.method(Date, 'now', () => scheduledEvent.scheduledTime)
  const log = context.mock.method(console, 'info', () => {})
  const fetchMock = context.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith('/123/jobs')) return Response.json({ total_count: 0, jobs: [] })
    if (path.endsWith('/456/jobs')) return Response.json({ total_count: 1, jobs: [{ status: 'queued' }] })
    return Response.json({ workflow_runs: [staleRun, { ...staleRun, id: 456 }] })
  })

  await worker.scheduled(scheduledEvent, env)

  assert.equal(fetchMock.mock.callCount(), 3)
  assert.equal(log.mock.calls[0].arguments[0].outcome, 'skipped')
})

for (const [description, jobsResponse, error] of [
  ['unavailable', () => new Response(null, { status: 503 }), /HTTP 503/],
  ['malformed', () => Response.json({ total_count: 0 }), /Không thể kết nối GitHub Actions/],
]) {
  test(`does not dispatch when the stale jobs check is ${description}`, async (context) => {
    context.mock.method(Date, 'now', () => scheduledEvent.scheduledTime)
    const fetchMock = context.mock.method(globalThis, 'fetch', async (url) => (
      new URL(url).pathname.endsWith('/jobs') ? jobsResponse() : Response.json({ workflow_runs: [staleRun] })
    ))

    await assert.rejects(worker.scheduled(scheduledEvent, env), error)
    assert.equal(fetchMock.mock.callCount(), 2)
  })
}

test('fails the scheduled invocation if GitHub rejects the status check', async (context) => {
  const fetchMock = context.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 401,
    headers: { 'x-github-request-id': 'request-id' },
  }))

  await assert.rejects(worker.scheduled(scheduledEvent, env), /HTTP 401 \(request-id\)/)
  assert.equal(fetchMock.mock.callCount(), 1)
})

test('status requires an authorized administrator and returns bounded operational metadata', async (context) => {
  const headers = { Origin: 'https://shopeetung.web.app' }
  const path = 'https://worker.example/status'
  assert.equal((await worker.fetch(new Request(path, { headers }), env)).status, 401)
  const fetchMock = context.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('googleapis.com')) return Response.json({ users: [{ email: env.ALLOWED_EMAIL }] })
    return Response.json({ workflow_runs: [{ id: 123, status: 'queued', internal: 'omit' }] })
  })
  const response = await worker.fetch(new Request(path, {
    headers: { ...headers, authorization: 'Bearer firebase-token' },
  }), {
    ...env, SYNC_STATUS: { get: async () => null },
  })
  assert.equal(response.status, 200)
  const status = await response.json()
  assert.equal(status.github.status, 'queued')
  assert.equal(status.github.internal, undefined)
  assert.equal(fetchMock.mock.callCount(), 2)
})

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import worker from '../src/index.js'

const issuer = 'https://token.actions.githubusercontent.com'
const audience = 'https://shopee-website-vouchers.vantunggit26.workers.dev/telegram-alert-feed'
const repository = 'vantunggit26-glitch/shopee_control_all'
const ref = 'refs/heads/main'
const channel = 'vouchersan-authenticated'
const url = audience + '/' + channel
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

test('only the signed Telegram sync workflow can publish private Telegram records', async (context) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = 'test-key'
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid }
  context.mock.method(globalThis, 'fetch', async (href) => {
    assert.equal(href, issuer + '/.well-known/jwks')
    return Response.json({ keys: [jwk] })
  })
  const now = Math.floor(Date.now() / 1000)
  const token = (claims = {}) => {
    const input = encode({ alg: 'RS256', kid }) + '.' + encode({
      iss: issuer, aud: audience, repository, ref, event_name: 'workflow_dispatch',
      workflow_ref: repository + '/.github/workflows/telegram-hourly-sync.yml@' + ref,
      exp: now + 300, nbf: now - 5, ...claims,
    })
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')
  }

  const storage = new Map()
  const env = { VOUCHER_HISTORY: {
    get: async (key) => storage.get(key),
    put: async (key, value) => storage.set(key, JSON.parse(value)),
  } }
  const storedKey = 'telegram-alert-feed:v1:' + channel
  const item = { id: '42_123', title: 'Voucher 100K', publishedAt: now - 60, sourceLink: 'https://t.me/vouchersan/123' }
  const publish = (jwt, records = [item]) => worker.fetch(new Request(url, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify(records),
  }), env)

  assert.equal((await publish('')).status, 401)
  assert.equal((await publish(token({ workflow_ref: repository + '/.github/workflows/another.yml@' + ref }))).status, 401)
  assert.equal((await publish(token({ exp: now - 1 }))).status, 401)
  assert.equal((await publish(token().replace(/\.[^.]+$/, '.eA'))).status, 401)
  assert.equal((await publish(token(), [{ ...item, sourceLink: 'https://elsewhere.example/123' }])).status, 400)
  assert.equal(storage.size, 0)
  assert.equal((await publish(token())).status, 204)
  const first = storage.get(storedKey)
  assert.equal(first.records.length, 1)
  assert.ok(first.activatedAt > item.publishedAt)
  assert.equal((await publish(token(), [item, { ...item, id: '42_124', publishedAt: now }])).status, 204)
  assert.equal(storage.get(storedKey).records.length, 2)
  assert.equal(storage.get(storedKey).activatedAt, first.activatedAt)
  const replacement = { ...item, id: '42_124', publishedAt: now, codes: ['100KHSDECW1CBIGB'] }
  assert.equal((await publish(token(), { records: [replacement], removedIds: [item.id] })).status, 204)
  assert.deepEqual(storage.get(storedKey).records, [replacement])
  assert.equal((await worker.fetch(new Request(url), env)).status, 404)
  assert.equal((await worker.fetch(new Request(new URL('/vouchers', url)), env)).status, 410)
})

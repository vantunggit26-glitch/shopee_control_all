const channels = new Map([
  ['voucher-public', 'Săn Voucher Shopee - Lazada'],
  ['sale-zero-authenticated', 'Săn Sale 0 đồng'],
  ['vouchersan-authenticated', 'VoucherSan.com'],
])
const issuer = 'https://token.actions.githubusercontent.com'
const repository = 'vantunggit26-glitch/shopee_control_all'
const audience = 'https://shopee-website-vouchers.vantunggit26.workers.dev/telegram-alert-feed'
const ref = 'refs/heads/main'
const workflow = `${repository}/.github/workflows/telegram-hourly-sync.yml@${ref}`
const retention = 5 * 24 * 60 * 60
const maxRecords = 600
const maxBodyBytes = 20 * 1024 * 1024
const decoder = new TextDecoder()
const encoder = new TextEncoder()

const feedKey = (channel) => `telegram-alert-feed:v1:${channel}`
const normalize = (value) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

function decodeBase64Url(value) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (byte) => byte.charCodeAt(0))
}

async function isSyncWorkflow(request) {
  const token = /^Bearer ([A-Za-z0-9._-]{1,12000})$/i.exec(request.headers.get('Authorization') || '')?.[1]
  if (!token) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [header, payload, signature] = parts
  let metadata, claims, signatureBytes
  try {
    metadata = JSON.parse(decoder.decode(decodeBase64Url(header)))
    claims = JSON.parse(decoder.decode(decodeBase64Url(payload)))
    signatureBytes = decodeBase64Url(signature)
  } catch {
    return false
  }
  const now = Date.now() / 1000
  if (metadata?.alg !== 'RS256' || typeof metadata.kid !== 'string' || claims?.iss !== issuer
    || claims.aud !== audience || claims.repository !== repository || claims.ref !== ref
    || claims.workflow_ref !== workflow || claims.event_name !== 'workflow_dispatch'
    || !Number.isFinite(claims.exp) || claims.exp <= now
    || !Number.isFinite(claims.nbf) || claims.nbf > now) return false

  const response = await fetch(`${issuer}/.well-known/jwks`, { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error('Không đọc được khóa xác thực GitHub Actions.')
  const { keys } = await response.json()
  const jwk = keys.find((key) => key.kid === metadata.kid && key.kty === 'RSA')
  if (!jwk) return false
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify'])
  return crypto.subtle.verify(algorithm, key, signatureBytes, encoder.encode(`${header}.${payload}`))
}

function validRecord(record) {
  return typeof record?.id === 'string' && /^[\w-]{1,150}$/.test(record.id)
    && typeof record.title === 'string' && record.title.length > 0 && record.title.length <= 10000
    && Number.isSafeInteger(record.publishedAt)
    && typeof record.sourceLink === 'string' && /^https:\/\/t\.me\/[\w]{1,100}\/\d{1,20}$/.test(record.sourceLink)
}

export async function writeTelegramAlertFeed(request, env, headers) {
  const channel = new URL(request.url).pathname.split('/').at(-1)
  const fail = (status) => Response.json({ error: 'Không thể ghi tin Telegram.' }, { status, headers })
  if (request.method !== 'PUT' || !channels.has(channel)) return fail(404)
  try {
    if (!(await isSyncWorkflow(request))) return fail(401)
    if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return fail(413)
    const body = await request.arrayBuffer()
    if (body.byteLength > maxBodyBytes) return fail(413)
    const incoming = JSON.parse(decoder.decode(body))
    if (!Array.isArray(incoming) || incoming.length > maxRecords || !incoming.every(validRecord)) return fail(400)

    const now = Math.floor(Date.now() / 1000)
    const key = feedKey(channel)
    const previous = await env.VOUCHER_HISTORY.get(key, 'json')
    const byId = new Map()
    for (const record of [...(previous?.records ?? []), ...incoming]) {
      if (record.publishedAt >= now - retention && record.publishedAt <= now + 60) {
        const { id, title, publishedAt, sourceLink } = record
        byId.set(id, { id, title, publishedAt, sourceLink })
      }
    }
    const records = [...byId.values()].sort((a, b) => b.publishedAt - a.publishedAt).slice(0, maxRecords)
    const snapshot = { activatedAt: previous?.activatedAt ?? now, records }
    await env.VOUCHER_HISTORY.put(key, JSON.stringify(snapshot), { expirationTtl: retention })
    return new Response(null, { status: 204, headers })
  } catch (error) {
    return fail(error instanceof SyntaxError ? 400 : 503)
  }
}

export async function readTelegramAlertFeed(kv, keyword) {
  const needle = normalize(keyword)
  const cutoff = Math.floor(Date.now() / 1000) - retention
  const snapshots = await Promise.all([...channels].map(async ([channel, channelName]) => {
    const snapshot = await kv.get(feedKey(channel), 'json')
    return (snapshot?.records ?? [])
      .filter(({ publishedAt, title }) => publishedAt >= cutoff && normalize(title).includes(needle))
      .map(({ id, title, publishedAt, sourceLink }) => ({
        id: `telegram:${id}`, title, publishedAt, links: [sourceLink], channelName,
        notificationEligible: publishedAt >= snapshot.activatedAt,
      }))
  }))
  return snapshots.flat().sort((a, b) => b.publishedAt - a.publishedAt)
}

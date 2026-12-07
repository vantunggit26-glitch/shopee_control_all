import { timingSafeEqual } from 'node:crypto'
import { readTelegramAlertFeed } from './telegram-alert-feed.js'

const encoder = new TextEncoder()
const uidPattern = /^[A-Za-z0-9_-]{1,128}$/
const gmailPattern = /^[\w.+-]+@(?:gmail|googlemail)\.com$/i
const maxRecipients = 10
const maxKeywords = 20
const maxSettingsBytes = 16 * 1024

function bearerToken(request) {
  return /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1] || ''
}

async function accountUid(token, env) {
  if (!token || token.length > 10000) return ''
  let claims
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (byte) => byte.charCodeAt(0))))
  } catch {
    return ''
  }
  if (!claims || claims.aud !== env.FIREBASE_PROJECT_ID
    || claims.iss !== `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`
    || typeof claims.sub !== 'string' || !uidPattern.test(claims.sub)
    || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000
    || claims.firebase?.sign_in_provider === 'anonymous') return ''

  // Claims above are only a precheck. Firebase authenticates the signed token.
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY)}`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
    signal: AbortSignal.timeout(8000),
  })
  if (response.status === 400 || response.status === 401 || response.status === 403) return ''
  if (!response.ok) throw new Error('Firebase authentication unavailable')
  const { users } = await response.json()
  const user = users?.[0]
  return user?.localId === claims.sub && !user.disabled ? claims.sub : ''
}

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function tokenHash(secret) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(secret))))
}

function settingsKey(uid) {
  return `website-alert:v1:${uid}`
}

function publicSettings(settings) {
  if (!settings) return null
  const { emails, enabled, startsAt } = settings
  const keywords = settings.keywords ?? [settings.keyword]
  return { keyword: keywords[0], keywords, emails, enabled, startsAt }
}

async function readSettings(request) {
  if (!request.body || Number(request.headers.get('Content-Length')) > maxSettingsBytes) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxSettingsBytes) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

function normalizeSettings(input) {
  const values = input?.keywords ?? [input?.keyword]
  if (!Array.isArray(values) || !values.length || values.length > maxKeywords
    || values.some((value) => typeof value !== 'string') || !Array.isArray(input?.emails)
    || typeof input.enabled !== 'boolean' || input.emails.length > maxRecipients
    || input.emails.some((email) => typeof email !== 'string')) return null
  const keywords = []
  const seen = new Set()
  for (const value of values) {
    const keyword = value.normalize('NFKC').trim().replace(/\s+/g, ' ')
    if (keyword.length < 3 || keyword.length > 120) return null
    const folded = keyword.toLowerCase()
    if (!seen.has(folded)) keywords.push(keyword)
    seen.add(folded)
  }
  const emails = [...new Set(input.emails.map((email) => email.trim().toLowerCase()
    .replace(/@googlemail\.com$/, '@gmail.com')))]
  if (!emails.length
    || emails.some((email) => email.length > 254 || !gmailPattern.test(email))) return null
  return { keywords, emails, enabled: input.enabled }
}

const keywordSet = (keywords) => JSON.stringify(keywords.map((keyword) => keyword.toLowerCase()).sort())

export async function handleVoucherAlerts(request, env, headers) {
  const path = new URL(request.url).pathname
  const origin = request.headers.get('Origin')
  const reply = (body, status = 200) => Response.json(body, { status, headers })
  const fail = (error, status) => reply({ error }, status)
  const token = bearerToken(request)

  try {
    if (path === '/voucher-alerts/runner' && request.method === 'GET') {
      const match = /^([A-Za-z0-9_-]{1,128})\.([a-f0-9]{64})$/.exec(token)
      if (!match) return fail('Mã kết nối không hợp lệ.', 401)
      const [, uid, secret] = match
      const settings = await env.VOUCHER_HISTORY.get(settingsKey(uid), 'json')
      if (!settings || !/^[a-f0-9]{64}$/.test(settings.tokenHash)
        || !timingSafeEqual(encoder.encode(settings.tokenHash), encoder.encode(await tokenHash(secret)))) {
        return fail('Mã kết nối không hợp lệ hoặc đã được cấp lại.', 401)
      }
      const isTelegram = new URL(request.url).searchParams.get('source') === 'telegram'
      return reply({
        settings: publicSettings(settings),
        ...(isTelegram && { feed: await readTelegramAlertFeed(env.VOUCHER_HISTORY, publicSettings(settings).keywords) }),
      })
    }

    const isSettings = path === '/voucher-alerts' && ['GET', 'PUT'].includes(request.method)
    const isRotate = path === '/voucher-alerts/connect' && request.method === 'POST'
    if (!isSettings && !isRotate) return fail('Không tìm thấy chức năng này.', 404)
    if (!origin || !headers['Access-Control-Allow-Origin']) return fail('Nguồn yêu cầu không được phép.', 403)
    const uid = await accountUid(token, env)
    if (!uid) return fail('Phiên đăng nhập không hợp lệ. Hãy đăng nhập lại.', 401)
    const key = settingsKey(uid)
    const old = await env.VOUCHER_HISTORY.get(key, 'json')

    if (request.method === 'GET') return reply({ settings: publicSettings(old) })
    if (isRotate && !old) return fail('Hãy lưu thông báo trước khi tạo mã kết nối.', 409)
    const input = isRotate ? publicSettings(old) : normalizeSettings(await readSettings(request))
    if (!input) return fail('Nhập 1–20 từ khóa dài 3–120 ký tự và 1–10 địa chỉ Gmail hợp lệ.', 400)

    const changed = !old || old.enabled !== input.enabled || keywordSet(publicSettings(old).keywords) !== keywordSet(input.keywords)
      || [...old.emails].sort().join(',') !== [...input.emails].sort().join(',')
    const sameKeywords = JSON.stringify(publicSettings(old)?.keywords) === JSON.stringify(input.keywords)
    if (!changed && sameKeywords && !isRotate) return reply({ settings: publicSettings(old) })
    const secret = !old || isRotate ? hex(crypto.getRandomValues(new Uint8Array(32))) : ''
    const settings = {
      ...input,
      startsAt: changed ? Math.ceil(Date.now() / 1000) : old.startsAt,
      tokenHash: secret ? await tokenHash(secret) : old.tokenHash,
    }
    await env.VOUCHER_HISTORY.put(key, JSON.stringify(settings))
    return reply({
      settings: publicSettings(settings),
      ...(secret && { connectionCode: `${uid}.${secret}` }),
    })
  } catch {
    return fail('Chưa thể truy cập cấu hình thông báo. Hãy thử lại sau.', 503)
  }
}

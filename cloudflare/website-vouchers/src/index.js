import { writeTelegramAlertFeed } from './telegram-alert-feed.js'
import { handleVoucherAlerts } from './voucher-alerts.js'

const allowedOrigins = new Set(['https://shopeetung.web.app', 'http://localhost:5173', 'http://localhost:4173'])

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin')
    const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' }
    if (allowedOrigins.has(origin)) headers['Access-Control-Allow-Origin'] = origin
    const path = new URL(request.url).pathname

    if (path.startsWith('/telegram-alert-feed/')) return writeTelegramAlertFeed(request, env, headers)
    if (path === '/voucher-alerts' || path.startsWith('/voucher-alerts/')) {
      if (request.method === 'OPTIONS' && headers['Access-Control-Allow-Origin']) {
        return new Response(null, { status: 204, headers: {
          ...headers,
          'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        } })
      }
      return handleVoucherAlerts(request, env, headers)
    }
    if (path === '/vouchers') {
      return Response.json({ error: 'Tải lại mã Apps Script để chuyển thông báo sang Telegram.' }, { status: 410, headers })
    }
    return Response.json({ error: 'Not found' }, { status: 404, headers })
  },
}

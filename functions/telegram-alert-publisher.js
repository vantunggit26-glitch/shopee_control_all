const workerOrigin = 'https://shopee-website-vouchers.vantunggit26.workers.dev'
const audience = `${workerOrigin}/telegram-alert-feed`
const maxRecords = 600

async function getWorkflowToken() {
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL)
  url.searchParams.set('audience', audience)
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Không lấy được mã xác thực GitHub Actions (HTTP ${response.status}).`)
  const { value } = await response.json()
  if (!value) throw new Error('GitHub Actions chưa cấp mã xác thực.')
  return value
}

export function createTelegramAlertPublisher() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/main') return null

  return async (channel, records, removedIds = []) => {
    const token = await getWorkflowToken()
    const feed = records.sort((a, b) => b.publishedAt - a.publishedAt).slice(0, maxRecords)
    const response = await fetch(`${audience}/${channel}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: feed, removedIds }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`Không đồng bộ được dữ liệu thông báo Gmail (HTTP ${response.status}).`)
  }
}

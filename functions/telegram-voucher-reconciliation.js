import { extractVoucherCodes } from './telegram-voucher-codes.js'

const collections = ['todo', 'todoAuthenticated']
const retention = 5 * 24 * 60 * 60 * 1000
const duplicateWindow = 60 * 60 * 1000
const urlPattern = /https?:\/\/[^\s<>"']+/giu

function linkTypes(text) {
  let shopee = false
  let intermediary = false
  let other = false
  for (const link of text.match(urlPattern) ?? []) {
    try {
      const url = new URL(link)
      if (/^(?:[\w-]+\.)*(?:shopee\.vn|shp\.ee)$/i.test(url.hostname)) shopee = true
      else if (/^(?:www\.)?vouchersan\.com$/i.test(url.hostname) && url.pathname.startsWith('/link/')) intermediary = true
      else other = true
    } catch {
      other = true
    }
  }
  return { shopee, intermediary: intermediary && !other }
}

function duplicateSignature(text) {
  return text.replace(urlPattern, ' [link] ').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

export function findTelegramDuplicates(records) {
  const direct = new Map()
  const intermediaries = []
  for (const record of records) {
    const types = linkTypes(record.title)
    if (!types.shopee && !types.intermediary) continue
    const signature = duplicateSignature(record.title)
    if (signature.replaceAll('[link]', '').trim().length < 24) continue
    if (types.shopee) {
      if (!direct.has(signature)) direct.set(signature, [])
      direct.get(signature).push(record)
    } else {
      intermediaries.push({ record, signature })
    }
  }

  const duplicates = []
  for (const { record: duplicate, signature } of intermediaries) {
    const candidates = (direct.get(signature) ?? []).filter((candidate) => (
      duplicate.channel !== candidate.channel
      && Math.abs(candidate.publishedAt - duplicate.publishedAt) * 1000 <= duplicateWindow
      && (duplicate.codes ?? []).every((code) => candidate.codes?.includes(code))
    ))
    candidates.sort((a, b) => Math.abs(a.publishedAt - duplicate.publishedAt) - Math.abs(b.publishedAt - duplicate.publishedAt)
      || a.id.localeCompare(b.id))
    if (candidates.length) duplicates.push({ duplicate, canonical: candidates[0] })
  }
  return duplicates
}

function readRecord(snapshot) {
  const data = snapshot.data()
  if (data?.source !== 'telegram' || typeof data.text !== 'string' || !data.text) return null
  const date = data.messageDate?.toMillis?.()
  if (!Number.isFinite(date)) return null
  const links = [...(Array.isArray(data.links) ? data.links : []), ...(Array.isArray(data.resolvedLinks) ? data.resolvedLinks : [])]
  const storedCodes = Array.isArray(data.detectedCodes) ? data.detectedCodes : []
  const codes = [...new Set([...extractVoucherCodes(data.text, links), ...storedCodes])]
    .filter((code) => typeof code === 'string' && /^[A-Z0-9]{5,40}$/.test(code)).slice(0, 20)
  return {
    id: snapshot.id, ref: snapshot.ref, title: data.text, sourceLink: data.sourceLink,
    publishedAt: Math.floor(date / 1000), codes, publiclyVisible: data.publiclyVisible,
    channel: data.channelKey || (snapshot.ref.parent.id === 'todo' ? 'voucher-public' : 'sale-zero-authenticated'),
  }
}

export async function prepareVoucherReconciliation(firestore, freshRecords) {
  const migrationRef = firestore.collection('_syncState').doc('telegram_voucher_publication_v1')
  const migration = await migrationRef.get()
  const needsMigration = !migration.exists
  if (!needsMigration && !freshRecords.length) return { complete: async () => 0, duplicates: [], history: [] }

  const now = Date.now()
  const from = needsMigration ? now - retention
    : Math.max(now - retention, Math.min(now, ...freshRecords.map((record) => record.publishedAt * 1000)) - duplicateWindow)
  const snapshots = await Promise.all(collections.map((collection) => firestore.collection(collection)
    .where('messageDate', '>=', new Date(from)).get()))
  const records = snapshots.flatMap((snapshot) => snapshot.docs.map(readRecord).filter(Boolean))
  const duplicates = findTelegramDuplicates(records)

  async function complete() {
    let deletedCount = 0
    for (const { duplicate, canonical } of duplicates) {
      const deleted = await firestore.runTransaction(async (transaction) => {
        const [candidate, preferred] = (await transaction.getAll(duplicate.ref, canonical.ref)).map(readRecord)
        if (!candidate || !preferred || !findTelegramDuplicates([candidate, preferred]).some((pair) => pair.duplicate.id === candidate.id)) return false
        if (candidate.publiclyVisible === false && preferred.publiclyVisible !== false) {
          transaction.update(preferred.ref, { publiclyVisible: false })
        }
        transaction.delete(candidate.ref)
        return true
      })
      if (deleted) deletedCount += 1
    }

    if (needsMigration) {
      const missing = records.filter((record) => record.publiclyVisible === undefined)
      for (let offset = 0; offset < missing.length; offset += 200) {
        const refs = missing.slice(offset, offset + 200).map(({ ref }) => ref)
        await firestore.runTransaction(async (transaction) => {
          const batch = await transaction.getAll(...refs)
          for (const snapshot of batch) {
            if (snapshot.get('source') === 'telegram' && snapshot.get('publiclyVisible') === undefined) {
              transaction.update(snapshot.ref, { publiclyVisible: true })
            }
          }
        })
      }
      await migrationRef.set({ completedAt: new Date() })
    }
    return deletedCount
  }

  const history = needsMigration ? records.filter(({ sourceLink }) => /^https:\/\/t\.me\/[\w]{1,100}\/\d{1,20}$/.test(sourceLink)) : []
  return { complete, duplicates, history }
}

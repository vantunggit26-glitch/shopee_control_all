import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deleteApp as deleteAdmin, initializeApp as initializeAdmin } from 'firebase-admin/app'
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore'
import { deleteApp, initializeApp } from 'firebase/app'
import {
  collection, connectFirestoreEmulator, deleteDoc, deleteField, doc, getDocFromServer, getDocsFromServer,
  getFirestore, limit, orderBy, query, setDoc, terminate, updateDoc, where,
} from 'firebase/firestore'
import { findTelegramDuplicates, prepareVoucherReconciliation } from '../functions/telegram-voucher-reconciliation.js'

const emulator = /^127\.0\.0\.1:(\d+)$/.exec(process.env.FIRESTORE_EMULATOR_HOST ?? '')
const projectId = 'demo-voucher-publication'
const denied = { code: 'permission-denied' }

const advisory = (first, second) => `CHUẨN BỊ SẴN ĐƠN 17H LÊN MÃ TOÀN SÀN 30% MỚI
🔥 17H: Mã toàn sàn Shopee giảm 30% tối đa 100K/0Đ tại ô tìm kiếm: ${first}
⇒ Áp list: ${second}`
const canonicalText = advisory('https://s.shopee.vn/8fUVdtkpN6', 'https://s.shopee.vn/3qPFt147Zi')
const duplicateText = advisory('https://vouchersan.com/link/oqikwa/', 'https://vouchersan.com/link/bfv2lk/')

test('deduplication prefers the Shopee copy and keeps distinct codes, times, and content', () => {
  const canonical = { id: 'direct', title: canonicalText, publishedAt: 10000, channel: 'voucher-public', codes: ['SAVE100'] }
  const duplicate = { id: 'copy', title: duplicateText, publishedAt: 10660, channel: 'vouchersan-authenticated', codes: [] }
  assert.deepEqual(findTelegramDuplicates([duplicate, canonical]), [{ duplicate, canonical }])
  assert.deepEqual(findTelegramDuplicates([
    canonical,
    { ...duplicate, title: duplicateText.replace('17H', '18H') },
    { ...duplicate, publishedAt: 15000 },
    { ...duplicate, codes: ['UNIQUE50'] },
    { ...duplicate, channel: canonical.channel },
    { ...duplicate, title: duplicateText.replace('https://vouchersan.com/link/oqikwa/', 'https://shopee.vn.example.com/search') },
  ]), [])
})

test('Firestore enforces guest opt-in and admin-only publication for both Telegram collections', {
  skip: !emulator && 'Requires a local Firestore emulator at 127.0.0.1',
  timeout: 30_000,
}, async (context) => {
  const seedApp = initializeAdmin({ projectId }, 'publication-test-seed')
  const seedDb = getAdminFirestore(seedApp)
  const clients = []
  const connect = (name, mockUserToken) => {
    const app = initializeApp({ projectId }, name)
    const db = getFirestore(app)
    connectFirestoreEmulator(db, '127.0.0.1', Number(emulator[1]), { mockUserToken })
    clients.push({ app, db })
    return db
  }
  context.after(async () => {
    await Promise.all(clients.map(async ({ app, db }) => {
      await terminate(db)
      await deleteApp(app)
    }))
    await deleteAdmin(seedApp)
  })
  const guest = connect('publication-test-guest')
  const member = connect('publication-test-member', { sub: 'member', email: 'member@example.com' })
  const admin = connect('publication-test-admin', { sub: 'admin', email: 'tungtv@account.com' })
  const messageDate = new Date()

  for (const channel of ['todo', 'todoAuthenticated']) {
    const hidden = `hidden-${messageDate.getTime()}`
    const published = `published-${messageDate.getTime()}`
    const record = { source: 'telegram', text: 'Test voucher', messageDate }
    await Promise.all([
      seedDb.collection(channel).doc(hidden).set(record),
      seedDb.collection(channel).doc(published).set({ ...record, publiclyVisible: true }),
    ])

    const visibleToGuests = query(collection(guest, channel), where('publiclyVisible', '==', true),
      where('messageDate', '>=', messageDate), orderBy('messageDate', 'desc'), limit(40))
    const guestIds = async () => (await getDocsFromServer(visibleToGuests)).docs.map(({ id }) => id).sort()
    assert.deepEqual(await guestIds(), [published])
    await assert.rejects(getDocsFromServer(collection(guest, channel)), denied)
    await assert.rejects(getDocFromServer(doc(guest, channel, hidden)), denied)
    assert.equal((await getDocFromServer(doc(member, channel, hidden))).exists(), true)
    await assert.rejects(updateDoc(doc(member, channel, hidden), { publiclyVisible: true }), denied)

    const adminHidden = doc(admin, channel, hidden)
    await assert.rejects(updateDoc(adminHidden, { publiclyVisible: 'true' }), denied)
    await assert.rejects(updateDoc(adminHidden, { publiclyVisible: true, text: 'Changed' }), denied)
    await assert.rejects(setDoc(doc(admin, channel, 'new-voucher'), { ...record, publiclyVisible: true }), denied)
    await assert.rejects(deleteDoc(adminHidden), denied)
    await updateDoc(adminHidden, { publiclyVisible: true })
    assert.deepEqual(await guestIds(), [hidden, published])
    await assert.rejects(updateDoc(adminHidden, { publiclyVisible: deleteField() }), denied)
    await updateDoc(adminHidden, { publiclyVisible: false })
    assert.deepEqual(await guestIds(), [published])
    await assert.rejects(getDocFromServer(doc(guest, channel, hidden)), denied)
  }
})

test('publication migration removes confirmed duplicates and preserves explicit hides', {
  skip: !emulator && 'Requires a local Firestore emulator at 127.0.0.1',
  timeout: 30_000,
}, async (context) => {
  const app = initializeAdmin({ projectId: 'demo-voucher-reconciliation' }, 'publication-migration-test')
  const db = getAdminFirestore(app)
  context.after(() => deleteAdmin(app))
  const makeMessage = (text, channelKey, messageId) => ({
    source: 'telegram', channelKey, text, messageDate: new Date(), sourceLink: `https://t.me/vouchersan/${messageId}`,
  })
  const direct = db.collection('todo').doc('42_1')
  const intermediary = db.collection('todoAuthenticated').doc('43_2')
  const defaultPublic = db.collection('todoAuthenticated').doc('43_3')
  await Promise.all([
    direct.set(makeMessage(canonicalText, 'voucher-public', 1)),
    intermediary.set({ ...makeMessage(duplicateText, 'vouchersan-authenticated', 2), publiclyVisible: false }),
    defaultPublic.set({ ...makeMessage('Ưu đãi khách mới, chỉ có link', 'vouchersan-authenticated', 3),
      resolvedLinks: ['https://shopee.vn/search?keyword=100KHSDECW1CBIGB'] }),
  ])
  const reconciliation = await prepareVoucherReconciliation(db, [])
  assert.deepEqual(reconciliation.duplicates.map(({ duplicate, canonical }) => [duplicate.id, canonical.id]), [['43_2', '42_1']])
  assert.deepEqual(reconciliation.history.find(({ id }) => id === defaultPublic.id).codes, ['100KHSDECW1CBIGB'])
  assert.equal(await reconciliation.complete(), 1)
  assert.equal((await intermediary.get()).exists, false)
  assert.equal((await direct.get()).get('publiclyVisible'), false)
  assert.equal((await defaultPublic.get()).get('publiclyVisible'), true)
  assert.equal(await (await prepareVoucherReconciliation(db, [])).complete(), 0)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deleteApp as deleteAdmin, initializeApp as initializeAdmin } from 'firebase-admin/app'
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore'
import { deleteApp, initializeApp } from 'firebase/app'
import {
  collection, connectFirestoreEmulator, deleteDoc, deleteField, doc, getDocFromServer, getDocsFromServer,
  getFirestore, limit, orderBy, query, setDoc, terminate, updateDoc, where,
} from 'firebase/firestore'

const emulator = /^127\.0\.0\.1:(\d+)$/.exec(process.env.FIRESTORE_EMULATOR_HOST ?? '')
const projectId = 'demo-voucher-publication'
const denied = { code: 'permission-denied' }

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

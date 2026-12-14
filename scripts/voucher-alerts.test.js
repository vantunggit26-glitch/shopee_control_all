import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const code = readFileSync(new URL('../public/voucher-alerts.gs', import.meta.url), 'utf8')

test('scheduled emails contain only valid, matching codes and deduplicate per Gmail', () => {
  const props = { ACCOUNT_VAULT_ALERT_CODE: 'test-token', 'sent:first@gmail.com:legacy': String(Date.now() / 1000) }
  const settings = {
    startsAt: 200, enabled: true, keyword: 'Mã người mới giảm', emails: ['first@gmail.com', 'second@gmail.com'],
    keywords: ['Mã người mới giảm', '100KHSDECW1', 'CBIGB'],
  }
  const sent = []
  const feed = [
    { publishedAt: 199, id: 'old', title: 'Mã người mới giảm cũ', codes: ['OLDER1'], notificationEligible: true },
    { publishedAt: 201, id: 'match', title: '📌 MÃ Người mới  giảm 100K', links: ['https://t.me/vouchersan/42'],
      channelName: 'VoucherSan.com', codes: ['TITLE100K', '123456', '<script>', 'TITLE100K'], notificationEligible: true },
    { publishedAt: 202, id: 'other', title: 'Mã cho mọi tài khoản', codes: ['OTHER1'], notificationEligible: true },
    { publishedAt: 203, id: 'backfilled', title: 'Mã người mới giảm lịch sử', codes: ['HISTORY1'], notificationEligible: false },
    { publishedAt: 204, id: 'code-from-link', title: 'Ưu đãi chỉ có link', codes: ['100KHSDECW1CBIGB', 'OTHER2'], notificationEligible: true },
    { publishedAt: 205, id: 'duplicate', title: 'Bản đăng lại', codes: ['100KHSDECW1CBIGB'], notificationEligible: true },
    { publishedAt: 206, id: 'legacy', title: 'Mã người mới giảm', codes: ['LEGACY50K'], notificationEligible: true },
    { publishedAt: 207, id: 'no-code', title: 'Mã người mới giảm nhưng chưa tìm được mã', notificationEligible: true },
  ]
  const app = runInNewContext(code + '\n;({ checkVouchers, installAlerts })', {
    console: { log() {} },
    UrlFetchApp: {
      fetch(url, options) {
        assert.match(url, /\/runner\?source=telegram$/)
        assert.equal(options.headers.Authorization, 'Bearer test-token')
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ settings, feed }) }
      },
    },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => props[key], getProperties: () => ({ ...props }),
      setProperties: values => Object.assign(props, values), deleteProperty: key => delete props[key],
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ScriptApp: { getProjectTriggers: () => [{ getHandlerFunction: () => 'checkVouchers' }] },
    MailApp: { getRemainingDailyQuota: () => 100, sendEmail: (...args) => sent.push(args) },
  })

  app.installAlerts()
  app.checkVouchers()
  app.checkVouchers()
  const messages = sent.map(([message]) => message)
  assert.deepEqual(messages.map(message => message.to), settings.emails)
  const block = value => `${value}\nSao chép mã: https://shopeetung.web.app/copy-voucher.html#${value}`
  assert.equal(messages[0].body, [block('TITLE100K'), block('100KHSDECW1CBIGB')].join('\n\n'))
  assert.equal(messages[1].body, [block('TITLE100K'), block('100KHSDECW1CBIGB'), block('LEGACY50K')].join('\n\n'))
  assert.match(messages[0].htmlBody,
    /<span[^>]*font-family:Arial,sans-serif;font-size:22px;font-weight:700[^>]*>100KHSDECW1CBIGB<\/span><a href="https:\/\/shopeetung\.web\.app\/copy-voucher\.html#100KHSDECW1CBIGB"[^>]*>Sao chép mã<\/a>/)
  assert.match(messages[0].htmlBody, /<h1[^>]*>Mã giảm giá<\/h1>/)
  assert.equal(messages[0].htmlBody.match(/border:1px solid #d8e1eb/g).length, 2)
  assert.doesNotMatch(messages[0].htmlBody, /monospace/)
  assert.doesNotMatch(messages[0].htmlBody, /VoucherSan|t\.me|Ưu đãi|OTHER[12]|123456|<script>/)
  assert.equal(props['sent-code:first@gmail.com:100KHSDECW1CBIGB'], '1')

  settings.enabled = false
  feed.push({ publishedAt: 204, id: 'muted', title: 'Mã người mới giảm 20K', codes: ['MUTED20K'], notificationEligible: true })
  app.checkVouchers()
  assert.equal(sent.length, 2)
})

test('scheduled alerts keep old sent codes when a different post repeats them', () => {
  const oldMarker = String(Math.floor(Date.now() / 1000) - 60 * 86400)
  const props = { 'sent-code:first@gmail.com:REPEAT100K': oldMarker }
  const settings = { startsAt: 100, enabled: true, keywords: ['deal'], emails: ['first@gmail.com', 'second@gmail.com'] }
  const feed = [{ id: 'new-post', title: 'Deal', publishedAt: 101, notificationEligible: true, codes: ['REPEAT100K', 'FRESH100K'] }]
  const sent = []
  const checkVouchers = runInNewContext(code + '\n;checkVouchers', {
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ settings, feed }) }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: () => 'test-token', getProperties: () => ({ ...props }),
      setProperties: values => Object.assign(props, values), deleteProperty: key => delete props[key],
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    MailApp: { getRemainingDailyQuota: () => 100, sendEmail: message => sent.push(message) },
  })

  checkVouchers()
  feed.push({ ...feed[0], id: 'another-post', publishedAt: 102 })
  checkVouchers()
  assert.equal(sent.length, 2)
  assert.equal(sent[0].to, 'first@gmail.com')
  assert.match(sent[0].body, /FRESH100K/)
  assert.doesNotMatch(sent[0].body, /REPEAT100K/)
  assert.equal(sent[1].to, 'second@gmail.com')
  assert.match(sent[1].body, /REPEAT100K/)
  assert.equal(props['sent-code:first@gmail.com:REPEAT100K'], oldMarker)
})

test('scheduled alerts reserve code history before sending and undo the reservation if email fails', () => {
  const props = {}
  const settings = { startsAt: 100, enabled: true, keywords: ['deal'], emails: ['first@gmail.com'] }
  const feed = [{ id: 'post', title: 'Deal', publishedAt: 101, notificationEligible: true, codes: ['MATCH100K'] }]
  const marker = 'sent-code:first@gmail.com:MATCH100K'
  let storageError = true
  let mailError = true
  let mailAttempts = 0
  const checkVouchers = runInNewContext(code + '\n;checkVouchers', {
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ settings, feed }) }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: () => 'test-token', getProperties: () => ({ ...props }),
      setProperties: values => {
        if (storageError) throw new Error('storage quota')
        Object.assign(props, values)
      },
      deleteProperty: key => delete props[key],
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    MailApp: { getRemainingDailyQuota: () => 100, sendEmail: () => {
      mailAttempts++
      assert.equal(props[marker], '1')
      if (mailError) throw new Error('mail failed')
    } },
  })

  assert.throws(checkVouchers, /storage quota/)
  assert.equal(mailAttempts, 0)
  storageError = false
  assert.throws(checkVouchers, /mail failed/)
  assert.equal(props[marker], undefined)
  mailError = false
  checkVouchers()
  checkVouchers()
  assert.equal(mailAttempts, 2)
  assert.equal(props[marker], '1')
})

function setupManualTest(feed, quota = 100) {
  const settings = {
    startsAt: 300, enabled: false, keyword: 'Mã người mới giảm', emails: ['first@gmail.com', 'second@gmail.com'],
  }
  const sent = []
  const logs = []
  const sendLatestVoucherTest = runInNewContext(code + '\n;sendLatestVoucherTest', {
    console: { log: line => logs.push(line) },
    UrlFetchApp: {
      fetch(url, options) {
        assert.match(url, /\/runner\?source=telegram$/)
        assert.equal(options.headers.Authorization, 'Bearer test-token')
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ settings, feed }) }
      },
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'test-token' }) },
    MailApp: { getRemainingDailyQuota: () => quota, sendEmail: (...args) => sent.push(args) },
  })
  return { sendLatestVoucherTest, settings, sent, logs }
}

test('manual test emails only codes from the latest usable match even if alerts are off', () => {
  const { sendLatestVoucherTest, settings, sent, logs } = setupManualTest([
    { publishedAt: 250, id: 'older', title: 'Mã người mới giảm 50K', codes: ['OLDER50K'] },
    { publishedAt: 299, id: 'other', title: 'Mã cho mọi tài khoản' },
    { publishedAt: 295, id: 'no-code', title: 'Mã người mới giảm' },
    { publishedAt: 280, id: 'latest', title: '📌 MÃ Người mới  giảm 100K', codes: ['LATEST100K', '12345'],
      links: ['https://t.me/vouchersan/42'], notificationEligible: false },
    { publishedAt: 201, id: 'oldest', title: 'Mã người mới giảm 20K', codes: ['OLDEST20K'] },
  ])

  sendLatestVoucherTest()
  assert.deepEqual(sent.map(([message]) => message.to), settings.emails)
  for (const [{ subject, body, htmlBody }] of sent) {
    assert.match(subject, /Gửi thử mã giảm giá/)
    assert.equal(body, 'LATEST100K\nSao chép mã: https://shopeetung.web.app/copy-voucher.html#LATEST100K')
    assert.match(htmlBody, /copy-voucher\.html#LATEST100K/)
    assert.doesNotMatch(htmlBody, /t\.me|50K|20K|người mới/)
  }
  assert.match(logs[0], /2 địa chỉ Gmail/)
})

test('manual test sends no mail when no voucher matches or quota is insufficient', () => {
  const noMatch = setupManualTest([{ publishedAt: 280, id: 'other', title: 'Mã cho mọi tài khoản' }])
  noMatch.sendLatestVoucherTest()
  assert.equal(noMatch.sent.length, 0)
  assert.match(noMatch.logs[0], /Không tìm thấy mã hợp lệ/)

  const lowQuota = setupManualTest([{ publishedAt: 280, id: 'match', title: 'Mã người mới giảm 100K', codes: ['MATCH100K'] }], 1)
  assert.throws(lowQuota.sendLatestVoucherTest, /Hạn mức gửi email/)
  assert.equal(lowQuota.sent.length, 0)
})

const copyPage = readFileSync(new URL('../public/copy-voucher.html', import.meta.url), 'utf8')
const copyScript = copyPage.match(/<script>([\s\S]*?)<\/script>/)[1]

function loadCopyPage(hash, writeText) {
  const field = { select() { this.selected = true }, focus() {} }
  const status = {}
  const controls = { hidden: true }
  const copy = { addEventListener: (_, handler) => { copy.click = handler } }
  const elements = { code: field, status, controls, copy }
  runInNewContext(copyScript, {
    location: { hash }, navigator: { clipboard: { writeText } },
    document: { getElementById: id => elements[id], execCommand: () => false },
  })
  return elements
}

test('copy page copies a valid URL fragment and refuses malformed content', async () => {
  const writes = []
  const writeText = async value => { writes.push(value) }
  const page = loadCopyPage('#LATEST100K', writeText)
  await Promise.resolve()
  assert.equal(page.status.textContent, 'Đã sao chép mã.')
  assert.equal(page.code.value, 'LATEST100K')
  assert.equal(loadCopyPage('#%3Cscript%3E', writeText).controls.hidden, true)
  assert.deepEqual(writes, ['LATEST100K'])
})

test('copy page provides a button and manual selection when clipboard access is denied', async () => {
  const attempts = []
  const page = loadCopyPage('#LATEST100K', async value => { attempts.push(value); throw new Error('not allowed') })
  await page.copy.click()
  assert.deepEqual(attempts, ['LATEST100K', 'LATEST100K'])
  assert.equal(page.code.selected, true)
  assert.match(page.status.textContent, /Ctrl\+C/)
})

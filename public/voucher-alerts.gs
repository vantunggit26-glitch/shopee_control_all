// Replace the old Code.gs in the existing project. Keep its checkVouchers trigger.
const VOUCHER_WORKER = 'https://shopee-website-vouchers.vantunggit26.workers.dev';
const CONNECTION_PROPERTY = 'ACCOUNT_VAULT_ALERT_CODE';

function readVoucherJson_(path, token) {
  const response = UrlFetchApp.fetch(VOUCHER_WORKER + path, {
    followRedirects: false,
    muteHttpExceptions: true,
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  const status = response.getResponseCode();
  if (status === 401 && token) {
    throw new Error('Mã kết nối chưa có hiệu lực hoặc đã được cấp lại. Kiểm tra Cài đặt dự án.');
  }
  if (status !== 200) throw new Error('Cloudflare trả mã HTTP ' + status);
  return JSON.parse(response.getContentText());
}

function loadVoucherSettings_(props, includeFeed = false) {
  const token = (props.getProperty(CONNECTION_PROPERTY) || '').trim();
  if (!token) throw new Error('Thêm ACCOUNT_VAULT_ALERT_CODE trong Cài đặt dự án.');
  const path = includeFeed ? '/voucher-alerts/runner?source=telegram' : '/voucher-alerts/runner';
  const result = readVoucherJson_(path, token);
  const { settings } = result;
  const keywords = settings?.keywords ?? [settings?.keyword];
  if (!settings || !Array.isArray(settings.emails) || !settings.emails.length
    || !Array.isArray(keywords) || !keywords.length
    || keywords.some(value => typeof value !== 'string' || !value.trim()) || !Number.isFinite(settings.startsAt)) {
    throw new Error('Chưa đọc được cấu hình thông báo.');
  }
  if (includeFeed && !Array.isArray(result.feed)) throw new Error('Chưa đọc được tin Telegram.');
  return { ...result, settings: { ...settings, keywords } };
}

function matchedVoucherKeywords_(item, keywords) {
  const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const searchable = [item.title, ...(item.codes || [])].map(normalize);
  return keywords.filter(keyword => searchable.some(value => value.includes(normalize(keyword))));
}

function formatVoucherAlert_(item, keywords) {
  const link = (item.links || []).find(url => /^https:\/\//i.test(url));
  return [item.channelName, item.title,
    item.codes?.length ? `Mã: ${item.codes.join(', ')}` : '',
    `Từ khóa khớp: ${keywords.join(', ')}`, link].filter(Boolean).join('\n');
}

function installAlerts() {
  verifyAlertConnection();
  if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === 'checkVouchers')) {
    ScriptApp.newTrigger('checkVouchers').timeBased().everyMinutes(5).create();
  }
}

function verifyAlertConnection() {
  loadVoucherSettings_(PropertiesService.getScriptProperties(), true);
  console.log('Đã kết nối Account Vault và đọc được tin Telegram.');
}

function sendTestEmail() {
  const { settings } = loadVoucherSettings_(PropertiesService.getScriptProperties());
  for (const email of settings.emails) {
    MailApp.sendEmail(email, '[Account Vault] Gửi thử',
      'Apps Script đã đọc được cấu hình thông báo từ Account Vault.');
  }
}

function checkVouchers() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const { settings, feed } = loadVoucherSettings_(props, true);
    if (!settings.enabled) return;
    const matched = feed.filter(item => item.id && item.notificationEligible === true && item.publishedAt >= settings.startsAt)
      .map(item => ({ item, keywords: matchedVoucherKeywords_(item, settings.keywords) }))
      .filter(({ keywords }) => keywords.length > 0);

    const now = Math.floor(Date.now() / 1000);
    const sent = props.getProperties();
    for (const [key, createdAt] of Object.entries(sent)) {
      if (key.startsWith('sent:') && now - Number(createdAt) > 6 * 86400) props.deleteProperty(key);
    }
    const sentKey = (email, item) => `sent:${email}:${item.id}`;
    for (const email of settings.emails) {
      const pending = matched.filter(({ item }) => !sent[sentKey(email, item)]).slice(0, 20);
      if (!pending.length) continue;
      if (MailApp.getRemainingDailyQuota() < 1) return;
      const lines = pending.map(({ item, keywords }) => formatVoucherAlert_(item, keywords));
      MailApp.sendEmail(email, `[Account Vault] ${pending.length} tin Telegram khớp từ khóa`, lines.join('\n\n'));
      props.setProperties(Object.fromEntries(pending.map(({ item }) => [sentKey(email, item), String(now)])));
    }
  } finally {
    lock.releaseLock();
  }
}

// Manual test only: use the full available feed without changing the scheduled job's state.
function sendLatestVoucherTest() {
  const { settings, feed } = loadVoucherSettings_(PropertiesService.getScriptProperties(), true);

  let latest;
  for (const item of feed) {
    if (item?.id && Number.isFinite(item.publishedAt) && matchedVoucherKeywords_(item, settings.keywords).length
      && (!latest || item.publishedAt > latest.publishedAt)) latest = item;
  }
  if (!latest) {
    console.log('Không tìm thấy tin hoặc mã khớp từ khóa. Không gửi email.');
    return;
  }
  if (MailApp.getRemainingDailyQuota() < settings.emails.length) {
    throw new Error('Hạn mức gửi email còn lại không đủ cho danh sách Gmail đã lưu.');
  }

  const keywords = matchedVoucherKeywords_(latest, settings.keywords);
  const body = 'Đây là email gửi thử với tin Telegram khớp gần nhất:\n\n' + formatVoucherAlert_(latest, keywords);
  for (const email of settings.emails) {
    MailApp.sendEmail(email, `[Account Vault] Gửi thử: ${keywords[0]}`, body);
  }
  console.log(`Đã gửi thử tin mới nhất tới ${settings.emails.length} địa chỉ Gmail.`);
}

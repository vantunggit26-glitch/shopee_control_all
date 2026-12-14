// Replace the old Code.gs in the existing project. Keep its checkVouchers trigger.
const VOUCHER_WORKER = 'https://shopee-website-vouchers.vantunggit26.workers.dev';
const CONNECTION_PROPERTY = 'ACCOUNT_VAULT_ALERT_CODE';
const VOUCHER_COPY_PAGE = 'https://shopeetung.web.app/copy-voucher.html';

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

function normalizeVoucherText_(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function matchingVoucherCodes_(item, keywords) {
  if (!Array.isArray(item.codes)) return [];
  const codes = [...new Set(item.codes.filter(code => typeof code === 'string'
    && /^[A-Z0-9]{5,40}$/.test(code) && /[A-Z]/.test(code)))];
  const needles = keywords.map(normalizeVoucherText_).filter(Boolean);
  const direct = codes.filter(code => needles.some(needle => code.toLowerCase().includes(needle)));
  if (direct.length) return direct;
  const title = normalizeVoucherText_(item.title);
  return needles.some(needle => title.includes(needle)) ? codes : [];
}

function sendVoucherCodes_(email, subject, codes) {
  // codes contain only validated ASCII alphanumerics. No Telegram text or links enter the email.
  const entries = codes.map(code => ({ code, href: `${VOUCHER_COPY_PAGE}#${encodeURIComponent(code)}` }));
  const cards = entries.map(({ code, href }) =>
    '<div style="margin:0 0 12px;padding:16px;border:1px solid #d8e1eb;border-radius:12px;background-color:#ffffff">'
    + `<span dir="ltr" style="display:block;margin:0 0 12px;font-family:Arial,sans-serif;font-size:22px;font-weight:700;line-height:1.35;letter-spacing:0.04em;word-break:break-all;color:#14243b">${code}</span>`
    + `<a href="${href}" title="Sao chép ${code}" style="display:inline-block;padding:10px 16px;border-radius:8px;background-color:#1555a0;font-family:Arial,sans-serif;font-size:14px;font-weight:700;line-height:20px;color:#ffffff;text-decoration:none">Sao chép mã</a>`
    + '</div>').join('');
  const htmlBody = '<div lang="vi" style="max-width:560px;margin:0 auto;padding:12px 0;font-family:Arial,sans-serif;color:#14243b">'
    + '<p style="margin:0 0 4px;font-size:13px;line-height:18px;font-weight:700;color:#455b74">Account Vault</p>'
    + '<h1 style="margin:0 0 16px;font-size:20px;line-height:26px;font-weight:700">Mã giảm giá</h1>'
    + cards + '</div>';
  const body = entries.map(({ code, href }) => `${code}\nSao chép mã: ${href}`).join('\n\n');
  MailApp.sendEmail({ to: email, subject, body, htmlBody });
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
      .map(item => ({ id: item.id, codes: matchingVoucherCodes_(item, settings.keywords) }))
      .filter(({ codes }) => codes.length > 0);

    const now = Math.floor(Date.now() / 1000);
    const sent = props.getProperties();
    // Only legacy message IDs expire. Code markers have no TTL and are per recipient.
    for (const [key, createdAt] of Object.entries(sent)) {
      if (key.startsWith('sent:') && now - Number(createdAt) > 6 * 86400) props.deleteProperty(key);
    }
    const sentKey = (email, code) => `sent-code:${email}:${code}`;
    for (const email of settings.emails) {
      const candidates = matched.filter(({ id }) => !sent[`sent:${email}:${id}`]).flatMap(({ codes }) => codes);
      const pending = [...new Set(candidates)].filter(code => !sent[sentKey(email, code)]).slice(0, 20);
      if (!pending.length) continue;
      if (MailApp.getRemainingDailyQuota() < 1) return;
      // Refuse to send if the storage quota prevents recording this delivery.
      const keys = pending.map(code => sentKey(email, code));
      props.setProperties(Object.fromEntries(keys.map(key => [key, '1'])));
      try {
        sendVoucherCodes_(email, `[Account Vault] ${pending.length} mã giảm giá mới`, pending);
      } catch (error) {
        for (const key of keys) props.deleteProperty(key);
        throw error;
      }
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
    if (!item?.id || !Number.isFinite(item.publishedAt) || (latest && item.publishedAt <= latest.publishedAt)) continue;
    const codes = matchingVoucherCodes_(item, settings.keywords);
    if (codes.length) latest = { publishedAt: item.publishedAt, codes };
  }
  if (!latest) {
    console.log('Không tìm thấy mã hợp lệ khớp từ khóa. Không gửi email.');
    return;
  }
  if (MailApp.getRemainingDailyQuota() < settings.emails.length) {
    throw new Error('Hạn mức gửi email còn lại không đủ cho danh sách Gmail đã lưu.');
  }

  for (const email of settings.emails) {
    sendVoucherCodes_(email, '[Account Vault] Gửi thử mã giảm giá', latest.codes);
  }
  console.log(`Đã gửi thử ${latest.codes.length} mã tới ${settings.emails.length} địa chỉ Gmail.`);
}

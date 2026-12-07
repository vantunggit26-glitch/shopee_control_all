const urlPattern = /https?:\/\/[^\s<>"']+/giu
const labeledCodePattern = /(?:^|[^\p{L}\p{N}_])(?:code(?:[ \t]+|[ \t]*[:：=][ \t]*)|mã[ \t]*[:：=][ \t]*)[`"'“‘*]*([a-z0-9]{5,24})(?![\p{L}\p{N}_-])/giu
const inferredCodePattern = /\b(?=[A-Z0-9]{5,24}\b)(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*[0-9])[A-Z0-9]+\b/g

const isUppercaseCode = (value) => /^[A-Z0-9]{5,40}$/.test(value) && /[A-Z]/.test(value)
const shopeeSearchHosts = new Set(['shopee.vn', 'www.shopee.vn'])

function isShopeeNewUserCode(url, parameter, candidate) {
  // Shopee puts these codes in the search keyword, alongside ordinary search terms.
  return parameter === 'keyword' && shopeeSearchHosts.has(url.hostname)
    && (url.pathname === '/search' || url.pathname === '/search/') && /^NEWUSER[A-Z0-9]{3,}$/.test(candidate)
}

export function extractVoucherCodes(text, links = []) {
  const textWithoutLinks = String(text ?? '').replace(urlPattern, ' ')
  const codes = new Set()
  for (const [, candidate] of textWithoutLinks.matchAll(labeledCodePattern)) {
    if (isUppercaseCode(candidate)) codes.add(candidate)
  }
  for (const candidate of textWithoutLinks.match(inferredCodePattern) ?? []) codes.add(candidate)

  for (const link of new Set(links)) {
    try {
      const url = new URL(link)
      for (const parameter of ['voucherCode', 'code', 'keyword']) {
        const candidate = url.searchParams.get(parameter)?.trim() ?? ''
        if (isUppercaseCode(candidate) && (parameter === 'voucherCode' || /[0-9]/.test(candidate)
          || isShopeeNewUserCode(url, parameter, candidate))) {
          codes.add(candidate)
        }
      }
    } catch {
      continue
    }
  }
  return [...codes].slice(0, 20)
}

// Maps prefixes the postcode and inserts the 里; captions leave both out.
export function normalizeAddress(address = '') {
  return address.replace(/\s+/g, '').replace(/^\d{3,6}/, '').replace(/臺/g, '台')
    .replace(/(?<=[區鄉鎮市])[^區鄉鎮市路街道段巷弄號]{1,4}[里村]/, '');
}

// Same street address, different name: usually the shop renamed or the post
// uses a longer name than Maps. A floor in either address means a mall or a
// food court, where one street address holds many shops — never retry there.
export function sameStreetAddress(a = '', b = '') {
  if (!a || !b || /\d+\s*(樓|[Ff]\b)|B\d|地下/.test(`${a} ${b}`)) return false;
  return normalizeAddress(a) === normalizeAddress(b);
}

// Maps's address for the open place, and whether it is the expected one once
// formatting is set aside. null means there was nothing to compare.
export async function readAddress(page, expectedAddress = '') {
  const shownAddress = (await page.locator('button[data-item-id="address"]').first()
    .getAttribute('aria-label', { timeout: 1000 }).catch(() => '') || '').replace(/^(地址|Address)[:：]\s*/, '').trim();
  const addressMatches = shownAddress && expectedAddress
    ? normalizeAddress(shownAddress) === normalizeAddress(expectedAddress)
    : null;
  return { shownAddress, addressMatches };
}

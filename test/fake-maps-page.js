// The Playwright calls savePlace, unsavePlace and resolveCandidate make,
// answered from plain data, so a test can assert what would have been clicked
// without a browser. It knows which element a selector is after, not whether
// the selector would match on the real page.
export function fakeMaps({ place = null, list = '', nearby = '', results = [], places = {}, signIn = false } = {}) {
  const clicks = [];
  let current = place;
  let menuOpen = false;
  let url = 'about:blank';

  const kindOf = (selector) => {
    if (selector === 'body') return 'body';
    if (/Sign in|登入/.test(selector)) return 'signIn';
    if (/\/maps\/place/.test(selector)) return 'results';
    if (/^input/.test(selector)) return 'searchBox';
    if (/(^| )h1$/.test(selector)) return 'heading';
    if (/data-item-id\*?="address"/.test(selector)) return 'address';
    if (/新增清單|New list/.test(selector)) return 'none';
    if (/menuitemradio/.test(selector)) return 'row';
    if (/儲存|Save/.test(selector)) {
      // The left-rail 已儲存 button has text but no aria-label, and is on every page.
      if (!selector.startsWith('div[role="main"]') && /has-text/.test(selector)) return 'rail';
      if (/已儲存|Saved/.test(selector)) return 'savedButton';
      return /\^=/.test(selector) ? 'unsavedButton' : 'saveButton';
    }
    return 'none';
  };
  const visible = {
    body: () => true,
    searchBox: () => true,
    signIn: () => signIn,
    results: () => !current && results.length > 0,
    heading: () => Boolean(current) || results.length > 0,
    address: () => Boolean(current?.address),
    row: () => menuOpen,
    rail: () => !signIn,
    savedButton: () => Boolean(current?.saved),
    unsavedButton: () => Boolean(current && !current.saved),
    saveButton: () => Boolean(current),
    none: () => false,
  };
  const text = {
    body: () => [current?.name, current?.address, current?.saved ? `已儲存於「${list}」` : '', nearby,
      ...(current ? [] : results.map((r) => r.name))].filter(Boolean).join('\n'),
    heading: () => current?.name ?? '結果',
    address: () => current.address,
  };

  function locator(selector) {
    const kind = kindOf(selector);
    const self = {
      first: () => self,
      filter: () => self,
      isVisible: async () => visible[kind](),
      waitFor: async () => { if (!visible[kind]()) throw new Error(`timeout: ${selector}`); },
      innerText: async () => {
        if (!visible[kind]()) throw new Error(`timeout: ${selector}`);
        return text[kind]?.() ?? '';
      },
      getAttribute: async (name) => {
        if (name === 'aria-checked') return String(Boolean(current?.saved));
        return kind === 'address' ? `地址: ${current.address}` : null;
      },
      evaluateAll: async () => (visible[kind]() ? results : []),
      fill: async () => {},
      click: async () => {
        clicks.push(kind);
        if (kind === 'row') { current.saved = !current.saved; menuOpen = false; }
        if (/[sS]ave(d)?Button/.test(kind) || kind === 'unsavedButton') menuOpen = true;
      },
    };
    return self;
  }

  const page = {
    locator,
    goto: async (target) => {
      url = target;
      const known = Object.keys(places).find((key) => target.startsWith(key));
      if (known) current = places[known];
    },
    url: () => url,
    title: async () => `${current?.name ?? '搜尋'} - Google 地圖`,
    keyboard: { press: async () => {} },
    setDefaultTimeout: () => {},
    waitForLoadState: async () => {},
    waitForTimeout: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
    screenshot: async () => {},
  };
  const context = { pages: () => [page], newPage: async () => page, close: async () => {} };
  return { launch: async () => context, clicks };
}

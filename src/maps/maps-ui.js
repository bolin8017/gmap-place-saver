export const NOTE_FIELD = 'textarea[aria-label="附註"]';

export function chainText(candidate, depth = candidate.chain?.length || 0) {
  return (candidate.chain || [])
    .slice(0, depth)
    .map((x) => `${x.aria || ''}\n${x.text || ''}`)
    .join('\n');
}

export function scoreNoteCandidate(candidate, criteria = {}) {
  const {
    expectedName = '',
    expectedAddress = '',
    targetList = '',
    negativeNames = [],
    threshold = 8,
  } = criteria;
  const nearText = chainText(candidate, 5);
  const allText = chainText(candidate);
  let score = 0;

  if (expectedName && nearText.includes(expectedName)) score += 12;
  if (expectedAddress && nearText.includes(expectedAddress)) score += 8;
  if (targetList && allText.includes(`已儲存於「${targetList}」`)) score += 3;

  for (const name of negativeNames.filter(Boolean)) {
    if (nearText.includes(name) && !(expectedName && nearText.includes(expectedName))) score -= 20;
  }

  if (nearText.includes('清單說明')) score -= 15;

  return score >= threshold && expectedName && !nearText.includes(expectedName) ? score - threshold : score;
}

// The card around a note field reads 「name⏎rating⏎type」.
function cardName(candidate) {
  const card = (candidate.chain || []).slice(0, 5).at(-1)?.text || '';
  return card.trim().split('\n')[0].trim();
}

// Several branches can carry the expected name, and nothing on a card tells
// them apart. A whole-name match settles it; otherwise all of them are refused,
// because picking one writes to or clears another place's note.
export function rankNoteCandidates(candidates, criteria = {}) {
  const threshold = criteria.threshold ?? 8;
  const scored = candidates.map((candidate) => {
    const score = scoreNoteCandidate(candidate, { ...criteria, threshold });
    return { ...candidate, score, accepted: score >= threshold };
  });
  const matches = scored.filter((c) => c.accepted);
  const exact = matches.filter((c) => cardName(c) === criteria.expectedName);
  const targets = exact.length ? exact : matches;
  return scored
    .map((c) => ({
      ...c,
      accepted: targets.length === 1 && targets[0] === c,
      ambiguous: targets.length > 1 && targets.includes(c),
    }))
    .sort((a, b) => Number(b.accepted) - Number(a.accepted) || b.score - a.score);
}

// Every loaded place has a field; one without a note is there but hidden.
// Ancestor 5 is the whole list, so the chain stops short of it.
export async function readNoteFields(page, { ancestorDepth = 5 } = {}) {
  return page.locator(NOTE_FIELD).evaluateAll((fields, depth) => fields.map((field, i) => {
    const chain = [];
    for (let p = field, d = 0; p && d < depth; d++, p = p.parentElement) {
      chain.push({
        tag: p.tagName,
        aria: p.getAttribute('aria-label'),
        role: p.getAttribute('role'),
        text: (p.innerText || p.textContent || '').trim().slice(0, 800),
      });
    }
    return { i, visible: field.checkVisibility(), value: field.value || '', chain };
  }), ancestorDepth);
}

export async function selectExactNoteTextarea(page, criteria = {}) {
  const ranked = rankNoteCandidates(await readNoteFields(page), criteria);
  return { ranked, best: ranked[0] || null, ambiguous: ranked.some((c) => c.ambiguous) };
}

export async function waitForBodyIncludes(page, needle, { timeout = 15000, interval = 300 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const body = await page.locator('body').innerText({ timeout: Math.min(1500, interval + 500) }).catch(() => '');
    if (body.includes(needle)) return body;
    await page.waitForTimeout(interval).catch(() => new Promise((r) => setTimeout(r, interval)));
  }
  return page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
}

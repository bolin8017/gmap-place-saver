import test from 'node:test';
import assert from 'node:assert/strict';
import { rankNoteCandidates, scoreNoteCandidate } from '../src/maps/maps-ui.js';

const expected = {
  expectedName: '小熊菓子 新北斗店',
  expectedAddress: '521彰化縣北斗鎮七星里民族路82號',
  targetList: '彰化',
  negativeNames: ['溪湖阿枝羊肉店'],
};

function candidate(i, y, chainTexts, value = '') {
  return {
    i,
    box: { x: 88, y, width: 376, height: 32 },
    value,
    chain: chainTexts.map((text, idx) => ({ tag: idx === 0 ? 'TEXTAREA' : 'DIV', aria: idx === 0 ? '附註' : null, role: null, text })),
  };
}

test('scoreNoteCandidate rewards expected place in nearest ancestors', () => {
  const item = candidate(0, 441, ['', '新增附註', '新增附註', '小熊菓子 新北斗店\n4.4\n餅店\n新增附註']);
  assert.equal(scoreNoteCandidate(item, expected) >= 8, true);
});

test('scoreNoteCandidate rejects sibling-only outer panel matches', () => {
  const item = candidate(1, 345, [
    '',
    '',
    '',
    '溪湖阿枝羊肉店\n4.0\n餐廳\n新增附註',
    '溪湖阿枝羊肉店\n4.0\n餐廳\n新增附註',
    '小熊菓子 新北斗店\n4.4\n餅店\n溪湖阿枝羊肉店\n4.0\n餐廳\n新增附註',
  ]);
  assert.equal(scoreNoteCandidate(item, expected) < 8, true);
});

test('rankNoteCandidates picks exact target over sibling item', () => {
  const wrong = candidate(0, 345, ['', '', '', '溪湖阿枝羊肉店\n4.0\n餐廳\n新增附註']);
  const right = candidate(1, 441, ['', '新增附註', '新增附註', '小熊菓子 新北斗店\n4.4\n餅店\n新增附註']);
  const ranked = rankNoteCandidates([wrong, right], expected);
  assert.equal(ranked[0].i, 1);
  assert.equal(ranked[0].accepted, true);
  assert.equal(ranked[1].accepted, false);
});

// Live cards read 「name⏎rating⏎type」 from the third ancestor up.
const card = (i, name) => candidate(i, 300 + i * 200, ['', '新增附註', '新增附註', `${name}\n4.1\n速食餐廳`, `${name}\n4.1\n速食餐廳`]);
const accepted = (cards, expectedName) => rankNoteCandidates(cards, { expectedName }).filter((c) => c.accepted).map((c) => c.i);

test('two branches that share the expected name are both refused', () => {
  // The first card used to win, or whichever sat lower on the screen, so a
  // note could be written to or cleared from the other branch.
  const cards = [card(0, '麥當勞-苗栗頭份餐廳'), card(1, '麥當勞-頭份自強餐廳')];
  assert.deepEqual(accepted(cards, '麥當勞'), []);
  assert.deepEqual(accepted([card(0, '麥當勞'), card(1, '麥當勞')], '麥當勞'), []);
});

test('the place whose whole name matches wins over a longer one', () => {
  const cards = [card(0, '麥當勞-頭份自強餐廳'), card(1, '麥當勞')];
  assert.deepEqual(accepted(cards, '麥當勞'), [1]);
  assert.equal(rankNoteCandidates(cards, { expectedName: '麥當勞' })[0].i, 1);
});

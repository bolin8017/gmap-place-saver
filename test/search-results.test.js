import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as save from '../src/maps/save.js';
import { resolveCandidate } from '../src/resolve/candidate.js';
import { fakeMaps } from './fake-maps-page.js';

const { savePlace } = save;
const here = path.dirname(fileURLToPath(import.meta.url));
const config = {
  profile: '/tmp/gmap-profile',
  failureDir: '/tmp/gmap-failures',
  regionConfig: path.join(here, '..', 'config', 'region-lists.taiwan.json'),
};
const base = 'https://www.google.com/maps/place/';
const result = (name, id) => ({ name, text: name, href: `${base}${id}?data=!1s0x1:0x${id}!8m2` });
const searchPage = () => {
  const target = { name: '麥當勞-頭份自強餐廳', address: '351苗栗縣頭份市東庄里自強路230號' };
  const other = { name: '麥當勞-苗栗頭份餐廳', address: '351苗栗縣頭份市中華路1335號' };
  return {
    target,
    other,
    list: '苗栗縣',
    results: [result(other.name, 'a1'), result(target.name, 'b2')],
    places: { [`${base}a1`]: other, [`${base}b2`]: target },
  };
};

// The left-rail 已儲存 button used to pass for a place's save button, so a
// results page counted as a place page and no result was ever opened.
for (const [label, where] of [
  ['a search URL', { placeUrl: 'https://www.google.com/maps/search/?api=1&query=x' }],
  ['a text query', { placeQuery: '麥當勞 頭份' }],
]) {
  test(`savePlace opens the expected place from the results of ${label}`, async () => {
    const maps = searchPage();
    const { launch, clicks } = fakeMaps(maps);
    const saved = await savePlace({ ...where, listName: maps.list, expectedName: maps.target.name }, { config, launch });
    assert.equal(saved.successLikely, true);
    assert.equal(maps.target.saved, true);
    assert.equal(maps.other.saved, undefined);
    assert.ok(!clicks.includes('rail'));
  });
}

test('resolveCandidate returns a place from the results, not the query text', async () => {
  const maps = searchPage();
  const candidate = await resolveCandidate({ query: '麥當勞 苗栗縣頭份市' }, { config, launch: fakeMaps(maps).launch, useCache: false, writeCache: false });
  assert.equal(candidate.placeName, maps.other.name);
  assert.equal(candidate.address, maps.other.address);
  assert.equal(candidate.targetList, '苗栗縣');
});

test('pickResult opens a result only when it can be one place', () => {
  const { pickResult } = save;
  const [a, b] = [result('麥當勞-苗栗頭份餐廳', 'a1'), result('麥當勞-頭份自強餐廳', 'b2')];
  assert.equal(pickResult([a, b], b.name), b);
  assert.equal(pickResult([a, b], '麥當勞'), null);
  assert.equal(pickResult([b], '麥當勞'), b);
  // A sponsored result repeats the same place, so it is not a second one.
  assert.equal(pickResult([a, { ...a, href: `${a.href}?ad` }], a.name), a);
  const exact = result('麥當勞', 'c3');
  assert.equal(pickResult([a, exact], '麥當勞'), exact);
  assert.equal(pickResult([a, b], '摩斯漢堡'), null);
});

test('a refusal on a signed-out page says the session expired', async () => {
  const { launch } = fakeMaps({ signIn: true });
  const refused = await savePlace({ placeUrl: `${base}x`, listName: '苗栗縣', expectedName: '麥當勞' }, { config, launch });
  assert.equal(refused.refused, 'expected-name-not-on-page');
  assert.equal(refused.signInVisible, true);
  assert.match(refused.hint, /log in again/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { assessUnsaveSuccess, savedButtonSelectors, listRemovalVerified, unsavePlace } from '../src/maps/unsave.js';
import { fakeMaps } from './fake-maps-page.js';

const config = { profile: '/tmp/gmap-profile', failureDir: '/tmp/gmap-failures' };

test('unsave succeeds only with verified facts and no sign-in wall', () => {
  const ok = { placeFoundLikely: true, dialogOpened: true, listUnchecked: true, signInVisible: false };
  assert.equal(assessUnsaveSuccess(ok), true);
  assert.equal(assessUnsaveSuccess({ ...ok, placeFoundLikely: false }), false);
  assert.equal(assessUnsaveSuccess({ ...ok, dialogOpened: false }), false);
  assert.equal(assessUnsaveSuccess({ ...ok, listUnchecked: false }), false);
  assert.equal(assessUnsaveSuccess({ ...ok, signInVisible: true }), false);
});

test('list removal verified only from read-back state', () => {
  // Menu still open: only the row's own aria-checked counts.
  assert.equal(listRemovalVerified({ rowVisible: true, ariaChecked: 'false', bodyText: '', listName: '苗栗' }), true);
  assert.equal(listRemovalVerified({ rowVisible: true, ariaChecked: 'true', bodyText: '', listName: '苗栗' }), false);
  assert.equal(listRemovalVerified({ rowVisible: true, ariaChecked: null, bodyText: '', listName: '苗栗' }), false);
  // Menu closed on click: the saved-to-list banner must be gone from the body.
  assert.equal(listRemovalVerified({ rowVisible: false, ariaChecked: null, bodyText: '穩飲茶府 已儲存於「苗栗」', listName: '苗栗' }), false);
  assert.equal(listRemovalVerified({ rowVisible: false, ariaChecked: null, bodyText: '穩飲茶府 苗栗縣竹南鎮', listName: '苗栗' }), true);
});

test('saved-button selectors stay scoped to the place detail panel', () => {
  // The left-rail nav button is also labeled 已儲存 and sits earlier in the
  // DOM; an unscoped selector clicks it and navigates away from the place.
  assert.ok(savedButtonSelectors.length > 0);
  for (const selector of savedButtonSelectors) {
    assert.match(selector, /^div\[role="main"\] /, selector);
  }
});

test('unsavePlace never touches a page that is another place', async () => {
  // A search URL can open a neighbour that is in the same list, with the
  // expected name still somewhere on the page. Unchecking the list there
  // removed the neighbour, and the result only said successLikely false.
  const neighbour = { name: '韓灶 HANJIP', address: '600嘉義市東區大雅路一段730號', saved: true };
  const { launch, clicks } = fakeMaps({ place: neighbour, list: '嘉義行', nearby: '台灣Twozzim嘉義店' });
  const result = await unsavePlace({ placeUrl: 'https://www.google.com/maps/search/?api=1&query=x', listName: '嘉義行', expectedName: '台灣Twozzim嘉義店' }, { config, launch });
  assert.deepEqual(clicks, []);
  assert.equal(neighbour.saved, true);
  assert.equal(result.refused, 'expected-name-not-on-page');
  assert.equal(result.shownName, '韓灶 HANJIP');
  assert.equal(result.successLikely, false);
});

test('unsavePlace still removes the expected place', async () => {
  const place = { name: '韓灶 HANJIP', saved: true };
  const { launch, clicks } = fakeMaps({ place, list: '嘉義行' });
  const result = await unsavePlace({ placeUrl: 'https://www.google.com/maps/place/x', listName: '嘉義行', expectedName: '韓灶 HANJIP' }, { config, launch });
  assert.deepEqual(clicks, ['savedButton', 'row']);
  assert.equal(place.saved, false);
  assert.equal(result.successLikely, true);
});

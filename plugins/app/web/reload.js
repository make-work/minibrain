// After an update, an open page loads itself again and comes back to the same place. Each module says beside its own
// state what a reload would lose, and how to get back to what was on screen.

import { store } from './util.js';

const PLACE_KEY = 'agents-map.place.v1', DONE_KEY = 'agents-map.reloads.v1';
const LOOK_MS = 30_000, READY_MS = 5_000;   // between checks, and while an update waits for a quiet moment
const QUIET_MS = 30_000;                    // without a key, a click or a move of the pointer, while the page is in view
const APART_MS = 5 * 60_000;
const TELL_MS = 60 * 60_000;                // an update that has waited this long for something unsent says so
const MARK = /^[0-9a-f]+-[0-9a-f]+$/;
// Journeys' page in its frame loads this module too: it says there what it holds, and the page around it reloads both.
const framed = window.parent !== window;
const own = !framed && document.querySelector('meta[name="agents-map-page"]')?.content || '';

const holds = [], written = [], places = new Map(), pages = [];
const closedItems = new Set();
// Read once. What no module has asked for yet goes along with the next automatic reload.
const kept = !framed && store('session', PLACE_KEY) || {};
if (!framed) store('session', PLACE_KEY, null);
if (kept.manual && performance.getEntriesByType('navigation')[0]?.type !== 'reload') delete kept.map;
delete kept.manual;

// Track cards whose source item closed underneath the user while Focus was open.
export function noteClosedUnderFocus(keys) {
  for (const key of keys || []) if (key) closedItems.add(key);
}
export function pruneClosedUnderFocus(liveKeys) {
  if (!closedItems.size) return;
  for (const key of closedItems) if (liveKeys?.has(key)) closedItems.delete(key);
}
export function clearClosedUnderFocus() { closedItems.clear(); }
export const isClosedUnderFocus = key => !!key && closedItems.has(key);

// `fn` returns true while a reload would lose something the user has not sent or saved.
export function holdsReload(fn) { holds.push(fn); }
export const unsent = () => holds.some(fn => fn());
// The same for what he has written, pinned or pasted: the browser asks as well before he leaves the page himself.
export function holdsWritten(fn) { written.push(fn); holdsReload(fn); }
export const hasWritten = () => written.some(fn => fn());
// `fn` gets what reloads the page all the same once an update has waited too long, and null while there is nothing to tell.
let tell = () => {};
export function tellsUpdate(fn) { tell = fn; }
// `take` returns what brings `name` back to where it is now, or null. It is kept for one reload and never holds what was written.
export function keepsPlace(name, take) { places.set(name, take); }
export function placeOf(name) {
  const place = kept[name] ?? null;
  delete kept[name];
  return place;
}

let lastInput = Date.now(), pressed = false, pointerAt = '';
const typed = new WeakSet();   // the fields he has typed in: others can hold a name or a time to begin with
function onInput(e) {
  if (e.type === 'input' || e.type === 'paste' || e.type === 'change') typed.add(e.target);
  if (e.type.startsWith('pointer')) {
    pressed = e.buttons > 0;
    const at = e.screenX + ',' + e.screenY;
    if (e.type === 'pointermove' && at === pointerAt) return;   // the page moved, not the pointer
    pointerAt = at;
  }
  lastInput = Date.now();
}
// Also for the page in the frame, which has its own fields and gets its own input.
export function watchPage(win) {
  pages.push(win);
  for (const type of ['keydown', 'input', 'change', 'paste', 'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel', 'touchmove']) {
    win.addEventListener(type, onInput, {capture: true, passive: true});
  }
}

const NOT_WORDS = /^(?:button|checkbox|hidden|radio|range|reset|submit)$/;
const editable = node => !!node?.matches?.('textarea, select, [contenteditable]') ||
  (node?.tagName === 'INPUT' && !NOT_WORDS.test(node.type));

// Words in any field, whoever owns it. The filter comes back by itself, and so does a draft (drafts.js).
const filled = ({document: doc}) =>
  [...doc.querySelectorAll('textarea, input:not(#search)')].filter(field => editable(field) && !('kept' in field.dataset) && field.value.trim());
// Protects unsent drafts/staged files on cards whose source item closed underneath the user while Focus was open.
function focusDraftPreserved(win) {
  const doc = win.document;
  const stage = doc?.querySelector('#popover.focus-stage');
  if (!stage || stage.hidden) return false;
  if (stage.querySelector('.fs-kept, .screenshot-attachment:not([hidden]), [data-staged-file]')) return true;
  if (closedItems.size > 0) {
    return [...stage.querySelectorAll('textarea, input:not(#search)')].some(field => {
      const card = field.closest('.fs-card');
      return closedItems.has(card?.dataset.cardKey || card?.dataset.itemKey) && editable(field) && field.value.trim();
    });
  }
  return false;
}
const pageHolds = win => !!win.document.querySelector('dialog[open]') || filled(win).length > 0 || focusDraftPreserved(win);
function inUse(win) {
  const doc = win.document;
  return doc.hasFocus() && editable(doc.activeElement);
}

const open = () => pages.filter(win => !win.closed && win.document);
const loses = () => open().some(pageHolds) || unsent();
const held = () => loses() ||
  (!document.hidden && (pressed || Date.now() - lastInput < QUIET_MS || open().some(inUse)));

async function served() {
  const res = await fetch('/api/page', {cache: 'no-store', signal: AbortSignal.timeout(READY_MS)});
  const page = res.ok && (await res.json())?.page;
  return typeof page === 'string' && MARK.test(page) ? page : '';
}
// A new page has nothing to show when the map can't be read, while this one still shows the last it got.
const mapLoads = async () => (await fetch('/api/graph', {cache: 'no-store', signal: AbortSignal.timeout(60_000)})).ok;

const reloads = () => {
  const done = store('session', DONE_KEY);
  return {mark: done?.mark, at: Number(done?.at) || 0};
};
// Once for each version, and never twice in a row, whatever the server answers.
function isNew(mark) {
  const {mark: last, at} = reloads();
  return !!mark && mark !== own && mark !== last && Math.abs(Date.now() - at) >= APART_MS;
}

let leaving = false;
function leave(mark) {
  const place = {...kept}, at = Date.now();
  for (const [name, take] of places) {
    const now = take();
    if (now) place[name] = now;
  }
  store('session', DONE_KEY, {mark, at});
  if (reloads().at !== at) return;   // a page that can't remember this could go on for ever
  store('session', PLACE_KEY, place);
  leaving = true;   // nothing is unsent, or he has said to reload anyway
  location.reload();
}

// The browser's own question before a reload by hand or a closed tab. A link to another app fires the same event, though
// the page stays.
let toApp = false;
function onLink(e) {
  const href = e.target.closest?.('a[href]')?.getAttribute('href');
  if (!/^(?!https?:)[a-z][a-z\d+.-]*:/i.test(href || '')) return;
  toApp = true;
  setTimeout(() => { toApp = false; });
}
function askFirst(e) {
  if (leaving || toApp || !(hasWritten() || open().some(win => focusDraftPreserved(win) || filled(win).some(field => typed.has(field))))) return;
  e.preventDefault();
  e.returnValue = true;
}

let timer = 0, looking = false, latest = '', since = 0;
// Resolves to whether the map can be read, and so whether the page is on its way.
const reloadAnyway = () => mapLoads().then(loads => { if (loads) leave(latest); return loads; }, () => false);
async function look() {
  if (looking) return;
  looking = true;
  clearTimeout(timer);
  let waiting = false;
  try {
    const mark = await served();
    waiting = isNew(mark);
    latest = mark;
    since = waiting ? since || Date.now() : 0;
    tell(waiting && Date.now() - since >= TELL_MS && loses() ? reloadAnyway : null);
    // Asked again at the last moment: the server has to be there, and to stand by its answer.
    if (waiting && !held() && await mapLoads() && await served() === mark && !held()) leave(mark);
  } catch { /* not reachable, or something can't be told: the next check decides */ }
  looking = false;
  timer = setTimeout(look, waiting ? READY_MS : LOOK_MS);
}

if (!framed) {
  watchPage(window);
  window.addEventListener('click', onLink, true);
  window.addEventListener('beforeunload', askFirst);
  window.addEventListener('pagehide', () => {
    if (leaving) return;   // automatic reload already captured every registered surface
    // Manual refresh preserves the map scope and camera, without saving open transient panels.
    const map = places.get('map')?.();
    if (map) store('session', PLACE_KEY, {map, manual: true});
  });
}
if (own) {
  document.addEventListener('visibilitychange', () => {
    lastInput = Date.now();   // someone who comes back to the page is about to use it
    if (document.hidden) look();
  });
  timer = setTimeout(look, LOOK_MS);
}

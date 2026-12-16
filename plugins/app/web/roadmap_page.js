// Standalone roadmap page bootstrap (used by both tasks.py serve and agents_map.py /roadmap/<id>).
import { mountRoadmap } from './roadmap_view.js';

const THEME_KEY = 'agents-map.theme.v1';
const OBFUSCATE_KEY = 'agents-map.obfuscate.v1';
const TEXT_SIZE_KEY = 'agents-map.text-size.v1';   // Agents Map's Display > Text size (util.js)
const TEXT_SIZES = ['100', '115', '130', '145'];

function readPref(key) {
  try { return JSON.parse(localStorage.getItem(key)); }
  catch (e) { return null; }
}

function applyTheme() {
  const saved = readPref(THEME_KEY);
  if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
  else delete document.documentElement.dataset.theme;
}
applyTheme();

function applyTextSize() {
  const saved = String(readPref(TEXT_SIZE_KEY));
  const size = TEXT_SIZES.includes(saved) ? saved : '100';
  const root = document.documentElement;
  if (size === '100') delete root.dataset.textSize; else root.dataset.textSize = size;
  root.style.setProperty('--ui-scale', String(Number(size) / 100));
}
applyTextSize();

const brandName = document.querySelector('meta[name=agents-map-brand]')?.content || '';
let obfuscated = false;
function syncObfuscation() {
  obfuscated = obfuscated || readPref(OBFUSCATE_KEY) === true;
  document.documentElement.toggleAttribute('data-obfuscate', obfuscated);
  document.title = !obfuscated && brandName ? 'Roadmap · ' + brandName : 'Roadmap';
  return obfuscated;
}
syncObfuscation();

const parts = location.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
const urlId = parts[0] === 'roadmap' && parts[1] ? decodeURIComponent(parts[1]) : null;
const params = new URLSearchParams(location.search);
const initialLane = params.get('lane') || null;
const initialNode = params.get('node') || null;

let roadmaps = [];
let collectionsCount = null;
let listFailed = false;
const fromMap = parts[0] === 'roadmap';
if (fromMap) {
  try {
    const r = await fetch('/api/roadmaps', { cache: 'no-store' });
    if (r.ok) {
      const data = await r.json();
      roadmaps = data.roadmaps || [];
      collectionsCount = typeof data.collections === 'number' ? data.collections : null;
    } else listFailed = true;
  } catch (e) {
    listFailed = true;
  }
}

const resolvedId = fromMap
  ? (urlId || (roadmaps.length ? roadmaps[0].id : null))
  : 'default';

const ctrl = mountRoadmap(document.getElementById('rm-page-root'), {
  roadmaps,
  roadmapId: resolvedId,
  collectionsCount,
  listUrl: fromMap ? '/api/roadmaps' : null,
  listFailed,
  lane: initialLane,
  nodeId: initialNode,
  obfuscate: syncObfuscation(),
  standalone: true,
  apiBase: '/api/roadmap',
  apiUrl: fromMap ? null : '/api/roadmap',
  mapHref: fromMap ? '/' : null,
  onSwitchRoadmap(id) {
    if (fromMap) window.history.replaceState(null, '', '/roadmap/' + encodeURIComponent(id));
  },
});

window.addEventListener('storage', e => {
  if ((e.key === OBFUSCATE_KEY || e.key === null) && !obfuscated && readPref(OBFUSCATE_KEY) === true) {
    ctrl.setObfuscate(syncObfuscation());
  }
  if (e.key === THEME_KEY || e.key === null) applyTheme();
  if (e.key === TEXT_SIZE_KEY || e.key === null) applyTextSize();
});

// Every 5 s while visible: paused when hidden, refreshed at once on return.
let timer = 0;
function schedule() {
  clearTimeout(timer);
  timer = document.hidden ? 0 : setTimeout(() => { ctrl.refresh(); schedule(); }, 5000);
}
schedule();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) ctrl.refresh();
  schedule();
});

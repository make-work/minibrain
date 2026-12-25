// Only loaded by the server when Journeys is mounted. Keep both documents alive,
// but do not start either view until it is visited.
import { holdsReload, holdsWritten, keepsPlace, placeOf, watchPage } from '/static/reload.js';

const isJourneys = () => /^\/journeys\/?$/.test(location.pathname);
const plainClick = e => !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
const nav = document.createElement('nav');
nav.className = 'view-switch';
nav.setAttribute('aria-label', 'Workspace view');
const agents = document.createElement('a'), journeys = document.createElement('a');
agents.href = '/'; agents.textContent = 'Agents'; agents.setAttribute('aria-current', 'page');
journeys.href = '/journeys'; journeys.textContent = 'Journeys';
nav.append(agents, journeys);
document.getElementById('bar-left').prepend(nav);

const brandName = document.querySelector('meta[name=agents-map-brand]')?.content || '';
const map = new URLSearchParams(location.search).get('map');
let agentsURL = '/', journeysURL = placeOf('journeys-url') || '/journeys' + (map ? '?' + new URLSearchParams({map}) : '');
let frame, startedAgents, agentsModule;
// Journeys puts what its own page holds on the frame, once it has loaded, and finds its place there.
holdsReload(() => !!frame && (!frame.journeys || frame.journeys.unsent()));
holdsWritten(() => !!frame?.journeys?.hasWritten());
keepsPlace('journeys', () => frame?.journeys.place());
keepsPlace('journeys-url', () => journeysURL);
let showingJourneys, viewSwitchTurn = 0;
const obfuscationKey = 'agents-map.obfuscate.v1';
const root = document.documentElement;
function syncTitle() {
  document.title = (showingJourneys ? 'Journeys' : 'Agents Map') +
    (!root.hasAttribute('data-obfuscate') && brandName ? ' · ' + brandName : '');
}
function readObfuscate() {
  try { return localStorage.getItem(obfuscationKey) === 'true'; }
  catch { return false; }
}
function syncObfuscation() {
  if (readObfuscate()) root.setAttribute('data-obfuscate', '');
  syncTitle();
}
window.addEventListener('agents-obfuscate-change', () => {
  syncTitle();
  frame?.dispatchEvent(new CustomEvent('journeys-obfuscate-change', {
    detail: {obfuscate: root.hasAttribute('data-obfuscate')},
  }));
});
window.addEventListener('storage', e => {
  if (e.key === obfuscationKey || e.key === null) syncObfuscation();
});
function go(url) {
  history.pushState(null, '', url);
  showView(true);
}
async function switchToAgentsView(index) {
  const turn = ++viewSwitchTurn;
  const available = agentsModule?.hasViewIndex(index) ?? null;
  if (available === false) return false;
  if (available === null) {
    try {
      const response = await fetch('/api/arrangement', {cache: 'no-store'});
      if (!response.ok) return false;
      const doc = await response.json();
      if (turn !== viewSwitchTurn || !showingJourneys || !Array.isArray(doc?.layouts) || !doc.layouts[index]) return false;
    } catch {
      return false;
    }
  }
  if (showingJourneys) go(agentsURL);
  startedAgents?.then(mod => mod?.selectViewIndex(index));
  return true;
}
function showView(moveFocus = false) {
  const next = isJourneys();
  const url = location.pathname + location.search + location.hash;
  if (next) journeysURL = url;
  else agentsURL = url;
  agents.href = agentsURL;
  journeys.href = journeysURL;
  if (next === showingJourneys) return;
  showingJourneys = next;
  viewSwitchTurn++;
  document.documentElement.classList.toggle('show-journeys', next);
  syncObfuscation();
  for (const el of document.body.children) {
    if (el !== frame && el.tagName !== 'SCRIPT') el.inert = next;
  }
  window.dispatchEvent(new Event('agents-view-change'));

  if (next && !frame) {
    frame = document.createElement('iframe');
    frame.id = 'journeys-frame';
    frame.title = 'Journeys';
    frame.dataset.active = 'true';
    frame.src = '/journeys/embedded' + location.search;
    frame.place = placeOf('journeys');
    frame.addEventListener('show-agents', e => {
      if (Number.isInteger(e.detail?.viewIndex)) {
        void switchToAgentsView(e.detail.viewIndex);
      } else if (showingJourneys) go(agentsURL);
    });
    frame.addEventListener('load', () => {
      watchPage(frame.contentWindow);
      if (showingJourneys) focusJourneys();
    });
    document.body.append(frame);
  }
  if (frame) {
    frame.dataset.active = String(next);
    frame.dataset.agentsUrl = agentsURL;
    frame.dataset.journeysUrl = journeysURL;
    frame.inert = !next;
    frame.dispatchEvent(new Event('journeys-view-change'));
  }
  if (!next) {
    startedAgents ??= import('/static/main.js').then(mod => {
      agentsModule = mod;
      return mod;
    }).catch(error => {
      const note = document.createElement('div');
      note.id = 'empty';
      note.textContent = 'Agents Map did not load. Try reloading the page.';
      document.getElementById('stage').append(note);
      console.error(error);
    });
    if (moveFocus) agents.focus();
  } else if (moveFocus) focusJourneys();
}
function focusJourneys() {
  frame.contentDocument?.querySelector('[aria-current="page"]')?.focus({preventScroll: true});
}
nav.addEventListener('click', e => {
  if (!plainClick(e) || ![agents, journeys].includes(e.target)) return;
  e.preventDefault();
  if (e.target === journeys) {
    agentsURL = location.pathname + location.search + location.hash;
    go(journeysURL);
  }
});
document.addEventListener('keydown', e => {
  if (!showingJourneys) return;
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing || !/^[1-9]$/.test(e.key)) return;
  e.preventDefault();
  if (!e.repeat) void switchToAgentsView(+e.key - 1);
});
window.addEventListener('agents-url-change', () => showView());
window.addEventListener('popstate', () => showView(true));
showView();

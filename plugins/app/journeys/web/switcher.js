// Only loaded by the server when Journeys is mounted. Keep both documents alive,
// but do not start either view until it is visited.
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
document.getElementById('bar-right').append(document.getElementById('btn-sent'));

// A brand profile makes the server title the page 'Agents Map · <name>'; keep that suffix on both views.
const titleSuffix = document.title.startsWith('Agents Map') ? document.title.slice('Agents Map'.length) : '';
const map = new URLSearchParams(location.search).get('map');
let agentsURL = '/', journeysURL = '/journeys' + (map ? '?' + new URLSearchParams({map}) : '');
let frame, startedAgents, agentsModule;
let showingJourneys, viewSwitchTurn = 0;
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
  document.title = (next ? 'Journeys' : 'Agents Map') + titleSuffix;
  const sent = document.getElementById('sent-log');
  if (next && sent?.open) sent.dispatchEvent(new Event('cancel', {cancelable: true}));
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
    frame.addEventListener('show-agents', e => {
      if (Number.isInteger(e.detail?.viewIndex)) {
        void switchToAgentsView(e.detail.viewIndex);
      } else if (showingJourneys) go(agentsURL);
    });
    frame.addEventListener('load', () => {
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

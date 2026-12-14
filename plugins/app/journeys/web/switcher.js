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

const map = new URLSearchParams(location.search).get('map');
let agentsURL = '/', journeysURL = '/journeys' + (map ? '?' + new URLSearchParams({map}) : '');
let frame, startedAgents;
let showingJourneys;
function go(url) {
  history.pushState(null, '', url);
  showView(true);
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
  document.documentElement.classList.toggle('show-journeys', next);
  document.title = next ? 'Journeys' : 'Agents Map';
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
    frame.addEventListener('show-agents', () => { if (showingJourneys) go(agentsURL); });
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
    startedAgents ??= import('/static/main.js').catch(error => {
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
window.addEventListener('agents-url-change', () => showView());
window.addEventListener('popstate', () => showView(true));
showView();

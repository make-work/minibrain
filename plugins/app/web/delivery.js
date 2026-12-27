// What a send came to, in words, for the map and Journeys. An accepted FYI reply in Journeys has words of its own.
import { hostTitle, withHost } from './util.js';
import { messageTag } from './message.js';
import { app } from './state.js';

// Estimate with the XML tag as before. Only the server labels the actual message.
export function messageTooLong(text, host, tagged = false) {
  const bytes = value => new TextEncoder().encode(value).length;
  if (!tagged && host === 't3code') {
    const clean = text.trim();
    if (!clean || /^(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u.test(clean)) return bytes(clean) > 8192;
    text = messageTag({from: 'user'}, text);
    tagged = true;
  }
  const extra = tagged ? bytes(app.settings.your_name || 'user') - bytes('user') : 0;
  return bytes(text) + extra > 8192;
}

export const bridgeOutcomes = {delivered: 'Delivered', queued: 'Queued', saved_not_started: 'Saved, did not start', refused: 'Refused', uncertain: 'Uncertain'};
export const taskStaleNotice = 'Task changed; review before sending';
const notices = new Map([
  [taskStaleNotice, ['task_stale']],
  ['Waiting for approval in RepoPrompt', ['protected_prompt', 'provider_review', 'needs_approval']],
  ['Approval required in RepoPrompt', ['manual_approval_required']],
  ['RepoPrompt needs to be reconnected', ['invalid_bearer_token']],
  ['RepoPrompt is not connected', ['not_connected']],
  ['Approve connection in RepoPrompt', ['connection_approval_required']],
  ['Session changed', ['target_changed']],
  ['Session not open in RepoPrompt', ['closed_or_missing', 'target_unavailable', 'target_not_resident',
    'workspace_not_active', 'ambiguous_target', 'epoch_mismatch']],
  ['Window tools disabled in RepoPrompt', ['window_tools_disabled']],
  ['Session busy', ['busy', 'not_sendable', 'ledger_full']],
  ['Thread stopped', ['thread_stopped']],
  ['RepoPrompt unavailable', ['app_unavailable', 'connection_denied', 'unauthorized']],
  ['Could not reach RepoPrompt', ['transport_not_sent']],
  ['RepoPrompt could not save the message', ['persistence_failed']],
  ['Saved in RepoPrompt; agent did not start', ['dispatch_failed']],
  ['RepoPrompt version does not support direct send', ['unsupported_method', 'unsupported_version']],
  ['Access level too low for this thread', ['access_level_denied']],
  ['Read-only connection; reconnect T3 Code', ['capability_denied']],
  ['RepoPrompt rejected the message', ['invalid_request']],
  ['Message changed; try sending again', ['request_id_reused', 'key_conflict']],
  ['Could not record your answer; not sent', ['not_recorded']],
  ['Still delivering...', ['in_progress']],
  ['Delivery uncertain', ['outcome_unknown']],
  ['Delivery status unavailable', ['receipt_unavailable']],
].flatMap(([notice, codes]) => codes.map(code => [code, notice])));
// Where the same word means something else for T3 Code's own sign-in.
const t3Notices = new Map([
  ['not_connected', 'T3 Code is not connected'],
  ['unauthorized', 'T3 Code needs to be reconnected'],
  ['epoch_mismatch', 'Connection changed; try sending again'],
  ['env_mismatch', 'T3 Code environment changed'],
  ['project_not_found', 'Project not available in T3 Code'],
  ['unsupported', 'T3 Code version does not support starting sessions'],
]);
// The notice for a refusal's code, naming the app it came from; undefined for an unknown code.
export function sendNotice(code, host) {
  return host === 't3code' && t3Notices.get(code) || withHost(notices.get(code), 'RepoPrompt', host);
}
const launchNotices = new Map([
  ['invalid_request', 'RepoPrompt rejected the launch'],
  ['unsupported', 'RepoPrompt version does not support starting sessions'],
  ['outcome_unknown', 'Launch status uncertain'],
  ['in_progress', 'Starting session...'],
]);
export function launchNotice(code, host = 't3code') {
  return withHost(launchNotices.get(code), 'RepoPrompt', host) || sendNotice(code, host);
}

const stopNotices = new Map([
  ['Turn already ended', ['not_running', 'no_active_run', 'completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']],
  ['Newer turn is running', ['turn_changed', 'run_not_found']],
  ['Stop unavailable', ['unsupported', 'thread_not_interruptible']],
  ['Stopping...', ['in_progress']],
  ['Stop status uncertain', ['outcome_unknown']],
  ['App is off in Sources', ['source_off']],
].flatMap(([notice, codes]) => codes.map(code => [code, notice])));

export function stopNotice(code, host) {
  return stopNotices.get(code) || sendNotice(code, host);
}

const promoteNotices = new Map([
  ['No longer queued', ['not_queued']],
  ['Turn already ended', ['not_running']],
  ['Newer turn is running', ['turn_changed']],
  ['Cannot send now', ['cannot_promote', 'unsupported']],
  ['Sending now...', ['in_progress']],
  ['Status uncertain', ['outcome_unknown']],
  ['App is off in Sources', ['source_off']],
].flatMap(([notice, codes]) => codes.map(code => [code, notice])));

export function promoteNotice(code, host) {
  return promoteNotices.get(code) || sendNotice(code, host);
}

// Refusals of a bridge itself, and those of an app that sendNotice words for the user who is sending:
// an agent sent this one, so its row only states what is so.
const bridgeNotices = new Map([
  ['rate_limited', 'Rate-limited'], ['muted', 'Muted'], ['paused', 'Paused'], ['bridges_off', 'Bridges are off'],
  ['env_mismatch', 'Environment changed'], ['denied', 'Denied'], ['bridge_removed', 'Bridge removed'],
  ['bridge_pending', 'Waiting for approval'], ['body_too_large', 'Message too large'],
  ['source_disabled', 'App is off in Sources'],
  ['not_connected', 'T3 Code is not connected'],   // also when it is the sender's app, and the target is in another
  ['capability_denied', 'Read-only T3 Code connection'],
  ['request_id_reused', 'Duplicate message key'], ['key_conflict', 'Duplicate message key'],
]);
const t3BridgeNotices = new Map([
  ['unauthorized', 'T3 Code authorization required'], ['epoch_mismatch', 'T3 Code connection changed'],
]);
// Why a bridged message was refused; undefined for an unknown code.
export function bridgeNotice(code, host) {
  if (code === 'connection_approval_required') return 'Connection awaiting approval in ' + hostTitle(host);
  return host === 't3code' && t3BridgeNotices.get(code) || bridgeNotices.get(code) || sendNotice(code, host);
}

// A notice as it is shown: while names are masked, the app in it goes unnamed too.
export function noticeText(text, masked) {
  return masked ? (text || '').replace(/RepoPrompt(?: CE)?|[Mm]inibrain Agent|T3 Code/g, 'the app').replace(/^the/, 'The') : text || '';
}

// The message is in the agent's chat, but the agent did not start on it: neither sent on, nor to be sent again.
export const isSavedNotStarted = result => result?.accepted === true && result.persisted === true &&
  result.dispatched === false && result.status !== 'queued';

// An accepted send, as Sent keeps it.
export const sentStatus = result => result?.status === 'queued' ? 'queued' : isSavedNotStarted(result) ? 'not_started' : 'sent';

// An accepted send, as its sender is told.
export function acceptedText(result, name, host) {
  return (isSavedNotStarted(result) ? `Saved in ${hostTitle(host)}; ${name} did not start`
    : (result.status === 'queued' ? 'Queued for ' : 'Sent to ') + name + (result.read === false ? ', not read yet' : '')) +
    (result.recorded === false ? '; not on record' : '');
}

const inboxNotices = new Map([
  ['newer_reply', 'Updated meanwhile'],
  ['revision_mismatch', 'Updated meanwhile'],
  ['op_id_conflict', 'Updated meanwhile'],
  ['delivery_sending', 'Cannot settle right now'],
  ['delivery_queued', 'Cannot settle right now'],
  ['delivery_uncertain', 'Cannot settle right now'],
  ['delivery_failed', 'Cannot settle right now'],
  ['open_obligation', 'Cannot settle right now'],
  ['threads_unreadable', 'Inbox unavailable'],
]);
export function inboxNotice(reason) {
  return inboxNotices.get(reason) || '';
}

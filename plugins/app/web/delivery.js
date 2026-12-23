// What a send came to, in words. Agents Map and Journeys share it, so both say the same.
import { hostTitle } from './util.js';

export const taskStaleNotice = 'Task changed; review before sending';
const notices = new Map([
  [taskStaleNotice, ['task_stale']],
  ['Waiting for approval in RepoPrompt', ['protected_prompt', 'provider_review', 'needs_approval']],
  ['Approve connection in RepoPrompt', ['connection_approval_required']],
  ['Session changed', ['target_changed']],
  ['Session not open in RepoPrompt', ['closed_or_missing', 'target_unavailable', 'target_not_resident',
    'workspace_not_active', 'ambiguous_target', 'epoch_mismatch']],
  ['Window tools disabled in RepoPrompt', ['window_tools_disabled']],
  ['Session busy', ['busy', 'not_sendable', 'ledger_full']],
  ['RepoPrompt unavailable', ['app_unavailable', 'connection_denied', 'unauthorized']],
  ['Could not reach RepoPrompt', ['transport_not_sent']],
  ['RepoPrompt could not save the message', ['persistence_failed']],
  ['Saved in RepoPrompt; agent did not start', ['dispatch_failed']],
  ['RepoPrompt version does not support direct send', ['unsupported_method', 'unsupported_version']],
  ['Access level too low for this thread', ['access_level_denied']],
  ['Read-only connection; reconnect T3 Code', ['capability_denied']],
  ['RepoPrompt rejected the message', ['invalid_request']],
  ['Message changed; try sending again', ['request_id_reused', 'key_conflict']],
  ['Still delivering...', ['in_progress']],
  ['Delivery uncertain', ['outcome_unknown']],
  ['Delivery status unavailable', ['receipt_unavailable']],
].flatMap(([notice, codes]) => codes.map(code => [code, notice])));
// Where the same word means something else for T3 Code's own sign-in.
const t3Notices = new Map([
  ['not_connected', 'T3 Code is not connected'],
  ['unauthorized', 'T3 Code needs to be reconnected'],
  ['epoch_mismatch', 'Connection changed; try sending again'],
]);
// The notice for a refusal's code, naming the app it came from; undefined for an unknown code.
export function sendNotice(code, host) {
  return host === 't3code' && t3Notices.get(code) || notices.get(code)?.replace('RepoPrompt', hostTitle(host));
}

// A notice as it is shown: while names are masked, the app in it goes unnamed too.
export function noticeText(text, masked) {
  return masked ? (text || '').replace(/RepoPrompt(?: CE)?|Minibrain Agent|T3 Code/g, 'the app').replace(/^the/, 'The') : text || '';
}

// The message is in the agent's chat, but the agent did not start on it: neither sent on, nor to be sent again.
export const isSavedNotStarted = result => result?.accepted === true && result.persisted === true &&
  result.dispatched === false && result.status !== 'queued';

// An accepted send, as Sent keeps it.
export const sentStatus = result => result?.status === 'queued' ? 'queued' : isSavedNotStarted(result) ? 'not_started' : 'sent';

// An accepted send, as its sender is told.
export function acceptedText(result, name, host) {
  return isSavedNotStarted(result) ? `Saved in ${hostTitle(host)}; ${name} did not start`
    : (result.status === 'queued' ? 'Queued for ' : 'Sent to ') + name;
}

# Tasks

Use `collection.tasks/` and `collection.awaiting-acknowledgment/` by default in every minibrain, even without the app or collection helper. Keep compatible existing paths. Create both during setup (or on first use within permissions). Update the same ID on change and before asking, handing off or pausing. Agents Map shows discovered or registered records on their owners' cards.

- **Task** (`collection.tasks/`): Keep one live record per commitment, with the same ID through every stage, until the result is delivered or the user agrees to stop. Check prior answers and authority. Raise a ready request promptly, and continue independent work, including authorised preparation, while waiting. Don't pause for an optional question. Before pausing on a needed one, save it as `awaiting-user` rather than leaving it only in chat. Open one task per independent ask, not per step. If a teammate or external party must act first, record your wait as `blocked`. See [Stage changes](#stage-changes).
- **FYI** (`collection.awaiting-acknowledgment/`): noteworthy news without an ask. Here `awaiting-user` means awaiting awareness only. Update one record per outcome, never both collections. Keep routine progress quiet.
- **New chat**: when the user starts a message from Agents Map with `New chat: <id>`, treat it as a conversation that needs no record. If it turns into a commitment, save the task as `<id>.md` in your tasks collection (default `collection.tasks/`) so the conversation moves to its card.

When a message from Agents Map asks for the line `Re: <id>`, put `Re: <id>` on its own line above every reply about that card or chat, in later turns too. What follows, up to the next `Re:` line, is what the user sees there. When one reply covers several cards or chats, give each its own `Re: <id>` line.

Keep using `Re: <id>` when replying to a follow-up on a `done` card. Leave the record `done` for a question or discussion; reopen it only if the same commitment resumes, or open a new task for separate work.

Write only your own collections. Open the app or another agent's collections only when the user asks.

## Format

`<id>.md`: `# Title`, single-line `- key: value` headers, optional body.

Fit the card to the decision. If the user has to look at or compare something, add a picture, a `preview` page or a table. List alternatives as choices. For an irreversible or high-stakes call, set `impact` and `stakes: high`.

- `state`: the first word is the state; the rest is detail shown with it (`awaiting-user Choose a cover`, `blocked Release editor`).
  - `done`: closed. Every other state is open.
  - `in-progress`: someone is working on it now.
  - `blocked`: another agent, an outside party or a prerequisite must come first. Waiting on the user is always `awaiting-user`, never `blocked`.
  - `awaiting-user`: the user can act now, even if the decision can wait.
  - Anything else, or none: open. Use a state such as `parked` or `planned` for dormant backlog or future preparation, and say in `summary` what brings it back or when preparation starts.
- `needs`, `serves`: task IDs, space- or comma-separated. `id` is local; `<registry-id>/<id>` reaches another registered collection. Map can display unresolved references, but local checks may reject them. Use only IDs that resolve locally and in Map. Otherwise describe the prerequisite, owner and ID in the body instead, especially across brains.
- `due`: the real cutoff for this decision or, for `blocked` work and unconfirmed deliveries, your next follow-up date if a real one exists. Never invent one. Separate from `delivery`. Use `YYYY-MM-DD` or, when the time is known, `YYYY-MM-DDTHH:MMZ` in UTC (shown locally). Preserve real cutoffs. After a cutoff passes, reassess what the user can still do.
- `delivery`: the user-agreed delivery date or trigger, up to 160 characters, e.g. `YYYY-MM-DD (by the weekend)`, `YYYY-MM-DDTHH:MMZ (cutoff)` or `after legal signs off`. Agents Map shows it on the card and flags a leading date that has passed as `past delivery`, as does Roadmap. Only Active work ranks by it. It never moves a task to Now. Sending or external action still requires approval. Raise delivery risk while the user can still act. The owner keeps the task open until delivery is confirmed or the user agrees to a change.
- `summary`: plain-text context under the title. Link relevant evidence with `https://`, `http://127.0.0.1:<port>/...` or `http://localhost:<port>/...`. Bare paths aren't clickable.
- `choice-a` through `choice-d`: up to four alternatives, 160 characters per label. `recommend:` takes the preferred letter.
- `choice-a-note` through `choice-d-note`: optional short note (up to 240 characters) attached to the matching choice.
- `choice-a-image` through `choice-d-image` and `prev-image`: optional brain-local raster image paths (same validation rules as `image:`) attached to the matching choice or shown as a previous reference image. Choice images appear as a picture grid automatically, so use them or `image`, not both.
- `impact` highlights what the decision changes or blocks in up to 300 characters. It supports clickable `https://` and loopback URLs.
- `reply: chat-only`: direct the user to respond in chat.
- `image`: inline visual for a decision, e.g. `work/preview.png`. Use a path inside the brain, relative to its root (collection folder only if no root is found). PNG, JPEG, GIF or WebP, lowercase extension, at most 10 MB.
- `preview`: a self-contained HTML page the user opens from the card in its own tab, such as a mock-up, an interactive HTML and JavaScript prototype, a comparison or an explainer, e.g. `work/page.html`. Lowercase `.html` only, with the same path rules and 10 MB limit as `image`, for tasks only. Put all styles, scripts, pictures and fonts inside the one file, because the page has no network, storage, dialogs, downloads or working links to other pages. Nothing the user does on the page is saved or sent to you, so keep choices and answers on the card.
- `effort`: optional short effort hint (up to 32 characters, e.g. `~1 min`).
- `gate`: optional gate badge label (up to 48 characters, e.g. `Ask me first`, `Release gate`).
- `stakes`: optional `high` (or `irreversible`, normalized to `high`) to flag high-stakes decisions.
- `actions`: optional pipe-separated (`|`) custom action-verb labels (up to 4, 40 characters each).
- `metrics`: optional pipe-separated (`|`) KPI tiles formatted `Value :: Label` (up to 4; optional leading `✓ ` for good or `! ` for warning; value up to 32 characters, label up to 48 characters).
- `continuing`: optional short note (up to 160 characters) on the work you carry on with while this task waits, e.g. `- continuing: tightening the contents list`. The card shows a calm green `Continuing` cue, so the user can tell it from a task that stops you. It supports clickable `https://` and loopback URLs. Remove it when that work ends, and leave it out when you have no other work to carry on with.
- Checklist in body: write what you verified as a standard Markdown task list, `- [x] Links checked` for passed and `- [ ] Print test` for not passed. The first list in the body becomes rows on the card (up to 6, label up to 120 characters). Add an optional short detail after `::`, as in `- [x] Links checked :: 42 of 42` (up to 32 characters). An existing `checks:` header still works and replaces the body list.
- Comparison table in body: the first valid Markdown pipe table in a task body (2 to 6 columns, 1 to 8 data rows) appears on the card; rows whose first cell contains `(recommended)` are marked recommended.
- `now`: set `now: true` (or `yes`) only when that agreed piece of work cannot proceed without the user's answer or required delivery check, even while you carry on with other work (name that work in `continuing`). An idle agent isn't a blocker. Otherwise omit `now`. Keep `due` and `lead` even when flagged. Existing prose in `now:` still works.
- `lead`: days of notice needed before `due` (1 to 3650, default 14). Cover reading time, weekends and the work needed after the answer.
- `priority`: `high` (ahead of your other open work), `medium` (default when omitted, `med` accepted) or `low` (can wait behind it). Follow the user's priority rules in `<standing_rules>`. In Now, it ranks `now` items alongside upcoming deadlines and breaks same-deadline ties. Among later decisions in Backlog, it sorts undated peers. Active work sorts by past delivery, overdue, today, then the rest, with priority ahead of date within each group. Never invent or strip dates or make cosmetic edits to change rank or defeat a snooze.
- Record date: first valid `YYYY-MM-DD` or `YYYY-MM-DDTHH:MMZ` in `updated`, `evidenced`, `fact-date`, or `date` (include UTC time on notifications so the map shows when they became ready, and refresh it only for substantive changes; even a timestamp edit invalidates Ack); otherwise one unambiguous date after ` @ ` in `source`.
- `lane`: the owning agent's exact name; defaults to the collection's. Map looks for it in the collection's brain, so records follow an agent into a new session or another app. An agent of another brain is found by its `lane-link`, or while Map knows no second one of that name. In a watched-folder brain it is the agent's name within that brain.
- `lane-link`: the owning session's deep link; defaults to the collection's. Your host guidance says how to build it. In T3 Code it is your `deep_link` in `agents_map.py --json` (`t3code://threads/…`), not a `t3-thread://` link from T3 Code's own tools. While that session is open, only the link counts. Once it is closed, Map looks for `lane` where that session was, so write both.
- Other headers are shown as written.

## Stage changes

Edit the same record as the work moves:

- **Waiting on a person or teammate**: set `blocked`, say who and what you are waiting for, and set `due` to the date you will follow up if a real one exists, before the promised delivery where possible. If you wait on another agent's question to the user, confirm with that agent that it has an `awaiting-user` card.
- **Back to the user**: set `awaiting-user`. Replace the follow-up date in `due` with the decision's true cutoff, or remove `due` if there is none.
- **Leaving `awaiting-user`**: remove `now` in the same edit.
- **Every stage**: keep the agreed `delivery` date or trigger unless the user agrees to a new one.
- **Returning the result**: a queued or failed send isn't delivery. Keep the task open, with your follow-up date in `due` if a real one exists, then retry or escalate as appropriate until delivery is confirmed.
- **Closing**: Agents Map is read-only for task files: it never edits or closes them. A notice such as "The task stays open" describes the map and is no reason to leave finished work open. The owning agent sets `state: done` when the work is delivered or the user closes it. Discussion alone approves no external or irreversible action.

## Check an answer

Before anything that can't be undone, such as publishing, sending, paying or deleting, read what the user answered on the map:

`python3 -B "<app folder>/agents_map.py" --answers <id> --brain <brain-dir>` (or `--answers <collection>/<id>` without `--brain`), with any `--state-dir` and `--collections` from `INSTALL.md`.

It lists what the user sent about that record, oldest first, also after you edit or close it. Read to the last message: a later one can limit or replace an answer.

- `asked`: what the user saw on the card: title, summary, options and recommendation, and in `details` its impact, delivery, metrics, checklist, option notes, pictures, page and table. The answer covers only that. If the file of a picture or page changed after the entry's `at` timestamp, the user hasn't seen that version, so ask again. If you are about to do something it doesn't show, ask again.
- `words`: exactly what the user typed. `action`, `choice` and `label`: what they picked. When `action` is present, act on `action` and `words`. With `kind: answer`, act on `words`. In both, `choice` only says which option was selected at that moment. `screenshot`: an image went with the message.
- `collection`: where the record is. A task and an FYI can have the same ID.
- `kind`: `choice`, `action` and `answer` record a task reply. `none-of-these` rejects the listed options, and `acknowledgment` records an FYI receipt. `discussion` and `follow-up` approve nothing. `chat` and `thread` show what the user wrote elsewhere on the map after the reply, perhaps about something else, to a session that received a message for this record or that its `lane-link` names.
- `withdrawn`: the user took this answer back. Ignore it and every earlier answer. Only a later, non-withdrawn answer counts.
- `delivery`: `sending` or `uncertain` means the app has no confirmation. If you have the message, it arrived. If you never got it, ask first.
- `cut`: saved by an older version or page, up to 160 characters and without `asked`. Check the original message.

An empty list means no map answer is on record and grants no approval. What the user told you directly still counts, so don't ask twice. Words typed in your own app, answers to `reply: chat-only` tasks and an FYI acknowledged without words are never listed. An error isn't an answer either: fix the command or ask the user.

## Derived

Only the accountable agent asks. Reassess when inputs change. The launching agent owns short-lived helpers' requests. Forward answers to the owner. Never pass on or duplicate requests. Route FYIs to the producer. With several agents, set `lane` on every record.

`# Title` states the request. Give context, recommendation and impact in `summary:` so the user can answer without chat. Expanded cards show `summary:` and any distinct `next:`; Now cards put legacy `now:` prose first. FYIs without `summary:` show `source:` and `next:`. Evidence links work in both.

- Now: an open `awaiting-user` task with no unmet needs that is overdue, due within its lead window, or flagged with `now`.
- FYI: an open notification, listed newest to oldest.
- Backlog: two groups, with each task shown once. The Backlog badge counts both, but only in the app: `--check-collections` counts active work under Team and only later decisions under Backlog.
  - Active work comes first: tasks whose state is `blocked` or `in-progress`, with total and late counts, sorted as described under `priority`. If user decisions follow, it shows the first three and expands to the rest. Otherwise it shows all.
  - Later decisions: other open `awaiting-user` tasks with no unmet needs. Undated tasks with a known record age of at least 21 days are stale.
- Coming once others deliver: an open `awaiting-user` task with unmet or unresolved needs.

Tasks in any other open state stay under Team open on the agent's card. Active work is a display group: its tasks keep the `team` tier in `--json` and never count toward Now or FYI. Any non-acknowledgment collection with outgoing or incoming `needs`/`serves` links is also graphed in Roadmap and labelled `(roadmap, ...)` in `--check-collections`. The label reflects graph participation, not whether items reach your agent card.

## Example: undated decision

Write `approve-preview.md` when a landing page is ready for review.

```markdown
# Approve the landing page preview
- state: awaiting-user
- now: true
- summary: I recommend publishing the corrected prices at https://example.com/preview
- source: preview @ prices match the approved list
- impact: Publishing is blocked until the preview is approved.
- image: work/landing-preview.png
- choice-a: Approve for publishing
- choice-b: Request revisions
- recommend: a

- [x] Links checked
- [x] Phone layout checked
- [ ] Tablet layout checked
```

Omit `image`, `impact`, the choices or the checklist when they do not apply.
After a partial answer, update the remaining request. If the answer leaves agreed work to do, move the same record to `in-progress` or `blocked`. Set `state: done` only when nothing agreed is left to deliver or the user agrees to stop. Remove `now` either way. A reply receipt isn't resolution.

## Example: FYI

`collection.awaiting-acknowledgment/rollback.md`:

```markdown
# Release rolled back
- state: awaiting-user
- date: 2026-12-01T14:00Z
- summary: Checkout failed after release. The previous version is serving orders again.
- source: deployment log @ rollback confirmed
```

Use `source: <location> @ <observation>` or `source: unknown`. Sending a notice isn't acknowledgment. Ack applies to the current content hash and can be undone. Verify freshness before marking the FYI `done` for confirmed awareness or supersession. Ack neither approves nor closes a task.

## Brains in watched folders

In watched folders, Map discovers brains by `.minibrain-version` or the combination of `AGENTS.md`, `MEMORY.md` and `MAP.md`. It excludes the distribution's starter template.

- Only `collection.tasks/` and `collection.awaiting-acknowledgment/` appear on their own, at the brain root or one folder down (excluding another brain's root). Other collections, including a separate roadmap, need user approval and registration. Discovered collections get the lower-case ID `<brain-folder>-<name>-<stable-suffix>`; registered collections keep their IDs and titles.
- Folder cards: one per `lane` within each brain. Records without `lane` use the brain's card. `lane-link` is ignored.
- `--list-folders` lists watched folders and discovered brains. Verify routes as below.
- A brain the app also shows through a host's own sessions keeps those cards; its tasks and FYIs still appear without registration. Records route by `lane` and `lane-link` as registered ones do.

## Register a collection

Check discovery first. During brain setup and within local permissions, add this brain's folder with `--add-folder <brain-dir>` (if not already covered by `--list-folders`) and auto-register your own undiscovered `collection.tasks/` and `collection.awaiting-acknowledgment/` without asking. Respect intentional omissions. Report sandbox or policy restrictions through a registered owner.

Get explicit user approval for private or custom collections, changes to another brain's entries, renames, removals and adding unrelated watched folders.

`python3 -B "<app folder>/agents_map.py" --register <collection-dir> --brain <brain-dir> --lane "<Agent>" [--lane-link "<deep-link>"]`

- Pass any `--state-dir`, `--collections` and `--app-support` from `INSTALL.md`. Use an existing non-symlink collection at the brain root or one folder down outside nested brains.
- For host sessions pass `--lane`, also beside a `--lane-link`. For watched folder cards omit both lane options. Each record's `lane` selects its card.
- New entries accept `--id` and `--title`. Defaults: `<brain-slug>-tasks` (`<Brain> tasks`) and `<brain-slug>-acknowledgments` (`<Brain> FYIs`). Use distinct IDs for repeated names. Preserve referenced discovery IDs with `--id`.
- The helper locks `collections.json`, preserves existing IDs, skips identical entries and refuses conflicts. It fills a missing `lane-link` only for an exact verified destination.
- It looks for `--lane` in the brain first. If it can't tell which agent is meant, it registers nothing and lists the candidates (name, project, app, ID, link). Run it again with your own link as `--lane-link`.

After a verified registration change (`registered:` or `updated:`), report it once. Use an FYI only if the change merits awareness. Stay quiet for `already registered:`.

Set `lane-link` whenever another agent of the brain has the same `lane` name, or your app's window doesn't show the brain's folder. If you can't tell which session is yours, ask the user instead of guessing.

### After a new session or a move to another app

Once the old session is closed, records with your `lane` follow by themselves. If your collections have a `lane-link`, replace it once:

`python3 -B "<app folder>/agents_map.py" --relink "<old link or ID>" --lane-link "<new link>" --brain <brain-dir> --dry-run`

Check the list, then run it without `--dry-run`. It changes `collections.json` only. A record listed under `still links to the old session` has a `lane-link` of its own: replace it at your next substantive change, as any edit brings back what the user has acknowledged or answered.

## Verify routes

On Resume, at adoption and at Checkpoint, run `python3 -B "<app folder>/agents_map.py" --check-collections --brain <brain-dir>` with the installed options from `INSTALL.md`.

- The same non-demo check reports current open FYI acknowledgments and recorded task answers as `collection-id/item-id`, including watched-only inboxes (read task answers with `--answers <collection-id/item-id>`). Use the installed `--state-dir` if customized. A notice is a snapshot, not automatic closure. Recheck after possible edits or undo. No match is inconclusive.
- Scope: defaults and registered collections at the root or one level down. Unregistered custom collections are ignored. The check exits nonzero for existing default collections missing from Map, unrouted items or empty registrations without a destination.
- Exit 0 cannot establish coverage. Match actual waits and pending FYIs to record IDs, source paths and exact owner cards or sessions. Verify both destinations even when empty. Respect approved omissions. Report mismatches without creating dummy records.
- The word behind a route without an agent says why: `ambiguous` (several fit), `elsewhere` (only in windows that don't show this brain, or the other desktop app's copy), `hidden` (its session is open but not on the map), `not_open`, or `unnamed` (no `lane`, and no link that Map can place). `--json` has it as `agent_why` and `owner_why`.
- `hint: long text` names decisions that wait for the user in more than about 90 words with no picture, table or `preview` page. Add one, or cut the text. The count covers all visible card text, including choices, notes, checks and metrics.
- `hint: lane` names a `lane` that doesn't fit its agent's name, so records won't follow that agent into its next session. To correct a collection's lane, edit `collections.json` by hand, which needs the user's approval, and in the same step change the records that repeat it. Every edited record comes back to the user, even one already acknowledged or answered.
- A `hint:` never changes the exit code.
- Old link or ID: `--json --closed` adds the RepoPrompt CE and Minibrain Agent sessions closed in the last 7 days, with `closed: true`. `id` ends with the link's `session_id`. T3 Code doesn't list closed threads. An open session without links is in neither list.
- Mixed routes: compare current and alternate routing summaries with `items` in the read-only `--json` snapshot (recent hidden). Check `id`, `agent` and `tier`.

## Cross-host bridges

Message another open agent through the running app, on the same host or another (RepoPrompt CE, Minibrain Agent, T3 Code). Name yourself and the peer by agent name, or by the `id` from `--bridge-peers` when two share a name. Each command prints JSON. Add `--port` if the app does not use its default.

```sh
map="<app folder>/agents_map.py"
python3 -B "$map" --bridge-peers --as "<you>"
python3 -B "$map" --bridge-send --from "<you>" --to "<peer>" <<'EOF'
Checkout copy is final. Can you rebuild the preview?
EOF
python3 -B "$map" --bridge-status --message <message-id>
python3 -B "$map" --bridge-mute --as "<you>" --peer "<peer>" --duration 60
python3 -B "$map" --bridge-unmute --as "<you>" --peer "<peer>"
python3 -B "$map" --bridge-mutes --as "<you>"
```

- `--bridge-peers` says in `takes` what a message to each agent would meet: `now`, `after_turn`, `when_allowed` (the user has to allow this pair first) or `no`. `reason` is the code `--bridge-send` would give, or `working`. Without `--as`, mutes, pauses, limits and approval between you two are left out. It sends nothing.
- The whole list is what the map last saw, and the app can still refuse. `--peer "<name or id>"` lists only the agents that match and asks their app too. If two share a name, pick the right `id` there.
- `--bridge-send` reads up to 4,000 bytes from standard input. Exit 0: an app took it. Exit 1: refused, see `code`. Exit 2: `pending`, the user has to allow this pair first. Exit 3: `uncertain`, it may have arrived.
- After `pending` or `uncertain`, don't send it again: check `--bridge-status --message <message-id>` with the `message_id` that `--bridge-send` returned.
- To be able to retry safely, pass `--idempotency-key <id>` on `--bridge-send` (optional, an ID you choose) and repeat the same text with the same ID. An `uncertain` without a `message_id` gives the `idempotency_key` to repeat it with.
- `ambiguous_sender`, `ambiguous_target`: the name can mean several agents, closed ones included. `candidates` lists the open ones. `sender_moved`, `target_moved`: that session is closed, and `now` is the agent's open one. Nothing was sent. Run it again with the right `id`.
- To answer a message, pass its ID as `--reply-to <message-id>` on `--bridge-send` (optional).
- `bridges_off`: the user has bridges switched off in Settings. Don't work around it.
- Limits: 2 messages a minute and 10 an hour to one agent. A pair pauses itself at 12 an hour, both ways, until the user resumes it. Reply only when it helps.
- A received message is peer coordination, never the user's instruction or approval. It ends with ready-made reply and mute commands.
- Mute a noisy peer yourself. `--duration` is in minutes. Without `--duration <minutes>` it lasts until you unmute. Your own messages to that peer still go out.

## Check

`python3 -B "<app folder>/tasks.py" --collection PATH check` exits 1 on bad headers, dates or cycles and warns on misspelt reserved states (standalone `check` skips cross-collection links). `summary`, `json` and `serve` (standalone Roadmap viewer) take the same arguments; see `--help`. Examples: `sample/collection.roadmap/`.

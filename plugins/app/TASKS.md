# Tasks

Use Markdown collections even without the app or collection helper. Keep compatible existing paths. Create each collection on first use within permissions. Update the same ID on change and before asking, handing off or pausing. Agents Map shows discovered or registered records on their owners' cards.

- **Task** (`collection.tasks/`): Check prior answers and authority. Raise a ready request promptly, and continue independent work, including authorised preparation, while waiting. Don't pause for an optional question. Before pausing on a needed one, save it as `awaiting-user` rather than leaving it only in chat. Keep one task open per active commitment across stages (`in-progress`, `blocked`, `awaiting-user`) until the outcome is delivered or the user agrees to stop, updating it instead of closing intermediate prep steps to `done`. Open separate `awaiting-user` tasks only for independent user asks. If a teammate or external party must act first, record your wait as `blocked` with a real follow-up `due:` date. Mark a handoff `done` only after delivery succeeds. If delivery fails or stays queued, keep it open with a follow-up `due:` time and retry or escalate.
- **FYI** (`collection.awaiting-acknowledgment/`): noteworthy news without an ask. Here `awaiting-user` means awaiting awareness only. Update one record per outcome, never both collections. Keep routine progress quiet.

Write only your own collections. Open the app or another agent's collections only when the user asks.

## Format

`<id>.md`: `# Title`, single-line `- key: value` headers, optional body.

- `state`: the first word is the state; the rest is detail shown with it (`awaiting-user Choose a cover`, `blocked Release editor`).
  - `done`: closed. Every other state is open.
  - `in-progress`: work underway.
  - `blocked`: work cannot proceed.
  - `awaiting-user`: the user can act now, even if the decision can wait.
  - Anything else, or none: open.
- `needs`, `serves`: task IDs, space- or comma-separated. `id` is local; `<registry-id>/<id>` reaches another registered collection. Map can display unresolved references, but local checks may reject them. Use only IDs that resolve locally and in Map. Otherwise describe the prerequisite, owner and ID in the body instead, especially across brains.
- `due`: the real cutoff, separate from `delivery`. On `awaiting-user` it is the decision cutoff, and on `blocked` waits it is the real follow-up or chase date (before `delivery` when a dated commitment exists). Use `YYYY-MM-DD` or, when the time is known, `YYYY-MM-DDTHH:MMZ` in UTC (shown locally). Clear or update a chase `due` when returning to `awaiting-user` unless it is the actual user cutoff. Preserve real dates and never invent dates to game rank. After a cutoff passes, reassess what the user can still do.
- `delivery`: the user-agreed delivery date or trigger (up to 160 characters), e.g. `YYYY-MM-DD (by the weekend)` or `after legal signs off`. Move a missed `delivery` date only when the user agrees. Shown on tasks only (omitted on FYIs), with no effect on tier or overdue status. When a leading date has passed, Focus Stage and Roadmap flag a past delivery. Backlog lists late active work first. Sending or external action still requires approval. Raise delivery risk while the user can still act. The owner keeps the task open until delivery is confirmed or the user agrees to a change.
- `summary`: plain-text context under the title. Link relevant evidence with `https://`, `http://127.0.0.1:<port>/...` or `http://localhost:<port>/...`. Bare paths aren't clickable.
- `choice-a` through `choice-d`: up to four alternatives, 160 characters per label. `recommend:` takes the preferred letter. Optional `choice-a-note` through `choice-d-note` add a short note of up to 240 characters to the matching choice.
- `impact` highlights what the decision changes or blocks in up to 300 characters. It supports clickable `https://` and loopback URLs.
- `reply: chat-only`: direct the user to respond in chat. The card displays a `Chat only` badge, keeps any listed choices read-only and provides a discussion composer.
- `image`: inline visual for a decision, e.g. `work/preview.png`. Use a path inside the brain, relative to its root (collection folder only if no root is found). PNG, JPEG, GIF or WebP, lowercase extension, at most 10 MB.
- `choice-a-image` through `choice-d-image` and `prev-image`: brain-local raster images attached to a choice or shown as a previous version, using the same path, format and 10 MB rules as `image:`. Choice images appear in a picture grid automatically. Use either choice images or `image:` on a given task.
- `effort`: optional short effort hint of up to 32 characters, e.g. `~1 min`.
- `continuing`: optional short note (up to 160 characters, supporting clickable `https://` and loopback URLs) on parallel work continuing while this ask waits. Omit when blocked and remove when that work ends.
- Body checklist and comparison table (separate the body from headers with a blank line): the first Markdown task list (`- [x]` / `- [ ]`) appears as verification rows (up to 6 rows, label up to 120 characters, optional detail after `::` up to 32 characters, e.g. `- [x] Links checked :: 42 of 42`). The first Markdown pipe table (2 to 6 columns, 1 to 8 data rows) appears as a comparison table, highlighting any row whose first cell contains `(recommended)`.
- `now`: set `now: true` (or `yes`) only when agreed work cannot proceed without the user's answer or required delivery check. An idle agent isn't a blocker. Otherwise omit `now`. Keep `due` and `lead` even when flagged. Existing prose in `now:` still works.
- `lead`: days of notice or preparation needed before `due` (1 to 3650, default 14).
- `priority`: `high`, `medium` (default, `med` accepted) or `low`. In Now, it ranks `now` items alongside upcoming deadlines and breaks same-deadline ties. In Backlog, it sorts undated peers. Never invent or strip dates or make cosmetic edits to change rank or defeat a snooze.
- Record date: first valid `YYYY-MM-DD` or `YYYY-MM-DDTHH:MMZ` in `updated`, `evidenced`, `fact-date`, or `date` (include UTC time on notifications so the map shows when they became ready, and refresh it only for substantive changes; even a timestamp edit invalidates Ack); otherwise one unambiguous date after ` @ ` in `source`.
- `lane`: the owning agent's name; defaults to the collection's. In a watched-folder brain it is the agent's name within that brain.
- `lane-link`: the owning session's deep link, on a host that has them (see your host guidance); defaults to the collection's.
- Other headers are shown as written.

## Derived

Only the accountable agent asks. Reassess when inputs change. The launching agent owns short-lived helpers' requests. Forward answers to the owner. Never relay or duplicate requests. Route FYIs to the producer. With several agents, set `lane` on every record.

`# Title` states the request. Give context, recommendation and impact in `summary:` so the user can answer without chat. Expanded cards show `summary:` and any distinct `next:`; Now cards put legacy `now:` prose first. FYIs without `summary:` show `source:` and `next:`. Evidence links work in both.

- Now: an open `awaiting-user` task with no unmet needs that is overdue, due within its lead window, or flagged with `now`.
- FYI: an open notification, listed newest to oldest.
- Backlog: explicit `blocked` and `in-progress` tasks plus other open `awaiting-user` tasks with no unmet needs. In Agents Map, Active work (`blocked` and `in-progress`) appears first with total and late counts (past deliveries and overdue checks first, previewing up to three items with inline expand when Backlog decisions follow, or showing all when none follow). Undated `awaiting-user` Backlog tasks with a known record age of at least 21 days are stale.
- Coming once others deliver: an open `awaiting-user` task with unmet or unresolved needs.

In `tasks.py` and `--json`, non-`awaiting-user` open tasks keep the `team` tier, while `--check-collections` reports their routes and counts. Other non-explicit open states remain reachable under Team open and Roadmap without counting toward Now, FYI or Backlog. Any non-acknowledgment collection with outgoing or incoming `needs`/`serves` links is also graphed in Roadmap and labelled `(roadmap, ...)` in `--check-collections`. The label reflects graph participation, not whether items reach your agent card.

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

- [x] Prices checked against approved list
- [ ] Mobile layout checked
```

After a partial answer or stage change, update the same file and remove `now` when leaving `awaiting-user`. Set `state: done` only when the commitment or independent ask is resolved or superseded. A reply receipt isn't resolution.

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

In user-approved watched folders, Map discovers brains by `.minibrain-version` or the combination of `AGENTS.md`, `MEMORY.md` and `MAP.md`. It excludes the distribution's starter template.

- Only `collection.tasks/` and `collection.awaiting-acknowledgment/` appear on their own, at the brain root or one folder down (excluding another brain's root). Other collections, including a separate roadmap, need user approval and registration. Discovered collections get the lower-case ID `<brain-folder>-<name>-<stable-suffix>`; registered collections keep their IDs and titles.
- Folder cards: one per `lane` within each brain. Records without `lane` use the brain's card. `lane-link` is ignored.
- `--list-folders` lists watched folders and discovered brains. Verify routes as below.
- A brain the app also shows through a host's own sessions keeps those cards; its tasks and FYIs still appear without registration. Records route by `lane` and `lane-link` as registered ones do.

## Register a collection

Check discovery first. Auto-register only your own undiscovered `collection.tasks/` and `collection.awaiting-acknowledgment/` when present or first created. Respect local permissions and intentional omissions. Report sandbox or policy restrictions through a registered owner.

Get explicit user approval for private or custom collections, changes to another brain's entries, renames, removals and new watched folders.

`python3 -B "<app folder>/agents_map.py" --register <collection-dir> --brain <brain-dir> --lane "<Agent>" [--lane-link "<deep-link>"]`

- Pass any `--state-dir`, `--collections` and `--app-support` from `INSTALL.md`. Use an existing non-symlink collection at the brain root or one folder down outside nested brains.
- Host sessions accept a verified `--lane-link` alone. For watched folder cards omit both lane options. Each record's `lane` selects its card.
- New entries accept `--id` and `--title`. Defaults: `<brain-slug>-tasks` (`<Brain> tasks`) and `<brain-slug>-acknowledgments` (`<Brain> FYIs`). Use distinct IDs for repeated names. Preserve referenced discovery IDs with `--id`.
- The helper locks `collections.json`, preserves existing IDs, skips identical entries and refuses conflicts or ambiguous routes. It fills a missing `lane-link` only for an exact verified destination.

After a verified registration change (`registered:` or `updated:`), report it once. Use an FYI only if the change merits awareness. Stay quiet for `already registered:`.

On a host with session deep links, set `lane-link` whenever more than one session shares the same `lane` name so items route to the exact card; your host guidance says how to build it. If multiple sessions share your name, confirm which is yours with the user instead of guessing.

## Verify routes

At adoption and checkpoints, run `python3 -B "<app folder>/agents_map.py" --check-collections --brain <brain-dir>` with the installed options from `INSTALL.md`.

- The same non-demo check reports current open FYI acknowledgments as `collection-id/item-id`, including watched-only inboxes. Use the installed `--state-dir` if customized. A notice is a snapshot, not automatic closure. Recheck after possible edits or undo. No match is inconclusive. If the installed app's `VERSION` predates 0.10.17, use `python3 tools/minibrain.py acknowledgments` in the brain for receipts. It checks only a registered root inbox in default state.
- Scope: defaults and registered collections at the root or one level down. Unregistered custom collections are ignored. The check exits nonzero for existing default collections missing from Map, unrouted items or empty registrations without a destination.
- Exit 0 cannot establish coverage. Match actual waits and pending FYIs to record IDs, source paths and exact owner cards or sessions. Verify both destinations even when empty. Respect approved omissions. Report mismatches without creating dummy records.
- Mixed routes: compare current and alternate routing summaries with `items` in the read-only `--json` snapshot (recent hidden). Check `id`, `agent` and `tier`.

## Check

`python3 -B "<app folder>/tasks.py" --collection PATH check` exits 1 on bad headers, dates or cycles and warns on misspelt reserved states (standalone `check` skips cross-collection links). `summary`, `json` and `serve` (standalone Roadmap viewer) take the same arguments; see `--help`. Examples: `sample/collection.roadmap/`.

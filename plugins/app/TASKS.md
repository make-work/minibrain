# Tasks

A task is a record in a `collection.<name>/` folder in your brain. Once the app shows them (through watched-folder discovery for tasks and FYIs, or through registration), these collections drive what the user sees on the live Agents Map (`Now`, `FYI` and `Backlog` counts, cards and alerts), not only your private memory. Keep titles and fields current and close resolved items so the user neither sees stale alerts nor misses active work. Write only your own collections. Open the app or another agent's collections only when the user asks.

## Format

`<id>.md`: `# Title`, single-line `- key: value` headers, optional body.

- `state`: the first word is the state; the rest is detail shown with it (`awaiting-user Ruth`, `blocked Release editor`).
  - `done`: closed. Every other state is open.
  - `in-progress`: work underway.
  - `blocked`: work cannot proceed.
  - `awaiting-user [who]`: needs a person; default the user.
  - Anything else, or none: open.
- `needs`, `serves`: task IDs, space- or comma-separated. `id` is local; `<registry-id>/<id>` reaches another registered collection. Unresolved references show as unresolved, not errors.
- `due`: `YYYY-MM-DD` or `YYYY-MM-DDTHH:MMZ` (include the time when a deadline has a cutoff hour; shown in local time).
- `summary`: optional plain-text context under the title.
- `now`: use `- now: true` (or `yes`) to promote an undated `awaiting-user` task to Now when its needs are met. Omit or remove `now` when the flag is off. Existing prose in `now:` still works.
- `lead`: optional positive integer days (1 to 3650, default 14).
- `priority`: optional `high`, `medium`, or `low` (`med` accepted; default `medium`) for sorting undated tasks. Use `high` only when actively blocking work or time-sensitive, `medium` for normal decisions, and `low` when it can wait.
- Record date: first valid `YYYY-MM-DD` or `YYYY-MM-DDTHH:MMZ` in `updated`, `evidenced`, `fact-date`, or `date` (include UTC time on notifications so the map shows when they became ready, and refresh it on updates); otherwise one unambiguous date after ` @ ` in `source`.
- `lane`: the owning agent's name; defaults to the collection's. In a watched-folder brain it is the agent's name within that brain.
- `lane-link`: the owning session's deep link, on a host that has them (see your host guidance); defaults to the collection's.
- Other headers are shown as written.

## Derived

One home per item: if the user needs to act, write a task. If it is news only, write it in `collection.awaiting-acknowledgment/`. Never record it in both. Hold each ask or notification on the card of the agent closest to or accountable for the matter (another agent waiting on the same answer links with `needs` instead of duplicating it, and for short-lived lanes the agent that started them records the ask).

Put the request in `# Title`. In a plain-text `summary:`, explain why it matters or what it unlocks, and include any recommendation. Use `now: true` only to signal urgency. Task cards show the title and an expandable body with `summary:` and any distinct `next:`. Legacy prose in `now:` appears first in the same body on Now cards. FYI details show `summary:` or fall back to `source:` and `next:`; a valid HTTPS source link can open from expanded details. Name the owning agent in `lane:`.

- Now: an open `awaiting-user` task with no unmet needs that is overdue, due within its lead window, or flagged with `now`.
- FYI: an open notification, listed newest to oldest.
- Backlog: other open `awaiting-user` tasks with no unmet needs. Undated tasks with a known record age of at least 21 days are stale.
- Coming once others deliver: an open `awaiting-user` task with unmet or unresolved needs.

Other open work, including `blocked` tasks with `needs`, appears under Team open and does not count toward Now, FYI, or Backlog. Any non-acknowledgment collection with outgoing or incoming `needs`/`serves` links is also graphed in Roadmap and labelled `(roadmap, ...)` in `--check-collections`. The label reflects graph participation, not whether items reach your agent card.

## Example: undated approval

Write `approve-preview.md` when work needs approval:
```markdown
# Approve the preview
- state: awaiting-user
- now: true
- summary: Approval is needed before publishing.
```
With no `due` or unmet `needs`, `now: true` puts the task in Now.
When the user approves, set `state: done` and remove `now` in the same file. The task leaves Now.

## Brains in watched folders

The user adds folders to the app (the map's **Folders** panel, or `agents_map.py --add-folder`). Every brain found under them appears on its own, with no registration: a brain is a folder with a `.minibrain-version` marker, or with `AGENTS.md`, `MEMORY.md` and `MAP.md` together (the source checkout's starter template is excluded).

- Only `collection.tasks/` and `collection.awaiting-acknowledgment/` appear on their own, at the brain root or one folder down (excluding another brain's root). Other collections, including a separate roadmap, need user approval and registration. Discovered collections get the lower-case ID `<brain-folder>-<name>-<stable-suffix>`; registered collections keep their IDs and titles. Use the ID shown by `--check-collections` in `needs` and `serves` from other collections.
- The brain gets one card per agent name: each distinct `lane` in its records, plus a card named after the brain for records without a `lane`. A record goes to the card whose name equals its `lane`, inside its own brain. `lane-link` is not needed and is ignored here.
- A brain with one agent can leave `lane` out. With several, set `lane` to the owning agent's name on every record.
- Verify with `python3 -B "<app folder>/agents_map.py" --check-collections --brain <brain-dir>`; it prints the card and brain each record reaches. `--list-folders` prints the watched folders and the brains found.
- A brain the app also shows through a host's own sessions keeps those cards; its tasks and FYIs still appear without registration. Records route by `lane` and `lane-link` as registered ones do.

## Register a collection

If the map does not already show them through a watched folder, automatically register only your own brain's `collection.tasks/` and `collection.awaiting-acknowledgment/` when present or first created. No approval is needed for those two registrations; report the verified change afterwards as an FYI. Get user approval before registering any other collection, changing another brain's entries, renaming or removing any entry, or adding a watched folder. Default guidance cannot override a real sandbox or explicit local prohibition; surface those exceptions via a registered owner.

`python3 -B "<app folder>/agents_map.py" --register <collection-dir> --brain <brain-dir> --lane "<Agent>" [--lane-link "<deep-link>"]` (pass any `--state-dir`, `--collections` or `--app-support` from `INSTALL.md`). The helper locks `collections.json`, preserves other entries, does not rewrite an identical registration, fills a missing `lane-link` only for a verified exact existing destination, and refuses conflicts or ambiguous routes. Defaults are `<brain-slug>-tasks` (`"<Brain> tasks"`) and `<brain-slug>-acknowledgments` (`"<Brain> FYIs"`); existing IDs are retained. Collections can be at the brain root or one folder down, in a folder that is not another brain. Optional `--id` and `--title` set new entries (use a distinct ID for repeated collection names). A verified `--lane-link` alone also works for host sessions. If the watched brain has its own folder cards, omit both `--lane` and `--lane-link`: the map uses each record's `lane` within the brain. Repeat the same registration flags at checkpoints. If other records already refer to a formerly discovered custom collection by ID, pass that ID with `--id` to keep those links working.

After a verified registration change (`registered:` or `updated:`), record one FYI for the user. Do not raise an FYI on repeat checkpoints (`already registered:`).

On a host with session deep links, set `lane-link` whenever more than one session shares the same `lane` name so items route to the exact card; your host guidance says how to build it. If multiple sessions share your name, confirm which is yours with the user instead of guessing.

At adoption and checkpoints, run `python3 -B "<app folder>/agents_map.py" --check-collections --brain <brain-dir>` (pass the same options from `INSTALL.md`). It checks for task and FYI collections at the brain root and one level down, plus registered collections there. It ignores unregistered custom collections. It exits non-zero if a task or FYI collection is missing from the map or items in a checked collection are unrouted; an empty registered collection also needs a default destination. Confirm each printed route matches your intended card/session. A task on another agent's card is insufficient unless that agent owns the request. For mixed routes, inspect the collection's `items` by `id`, `agent` and `tier` in the read-only `--json` snapshot (recent hidden); use the check's current and alternate routing summaries too. Report mismatches. A quiet brain needs no dummy records.

## Check

`python3 -B "<app folder>/tasks.py" --collection PATH check` exits 1 on bad headers, dates or cycles and warns on misspelt reserved states (standalone `check` skips cross-collection links). `summary`, `json` and `serve` (standalone Roadmap viewer) take the same arguments; see `--help`. Examples: `sample/collection.roadmap/`.

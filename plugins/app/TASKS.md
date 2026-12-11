# Tasks

A task is a record in a `collection.<name>/` folder in your brain. Once the app shows them (on its own for a brain in a watched folder, by registration otherwise), these collections drive what the user sees on the live Agents Map (`Now`, `FYI` and `Backlog` counts, cards and alerts), not only your private memory. Keep titles and fields current and close resolved items so the user neither sees stale alerts nor misses active work. Write only your own collections. Open the app or another agent's collections only when the user asks.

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
- `now`: optional one-line reason the task belongs in Now.
- `lead`: optional positive integer days (1 to 3650, default 14).
- `priority`: optional `high`, `medium`, or `low` (`med` accepted; default `medium`) for sorting undated tasks. Use `high` only when actively blocking work or time-sensitive, `medium` for normal decisions, and `low` when it can wait.
- Record date: first valid `YYYY-MM-DD` or `YYYY-MM-DDTHH:MMZ` in `updated`, `evidenced`, `fact-date`, or `date` (include UTC time on notifications so the map shows when they became ready, and refresh it on updates); otherwise one unambiguous date after ` @ ` in `source`.
- `lane`: the owning agent's name; defaults to the collection's. In a watched-folder brain it is the agent's name within that brain.
- `lane-link`: the owning session's deep link, on a host that has them (see your host guidance); defaults to the collection's.
- Other headers are shown as written.

## Derived

One home per item: if the user needs to act, write a task. If it is news only, write it in `collection.awaiting-acknowledgment/`. Never record it in both. Hold each ask or notification on the card of the agent closest to or accountable for the matter (another agent waiting on the same answer links with `needs` instead of duplicating it, and for short-lived lanes the agent that started them records the ask).

Write titles, `summary:` and `now:` for someone who hasn't read the chat: name what changed, why it matters or what they need to decide. Use plain text. Task cards show the title, `next:` if present (otherwise `summary:`), and the `now:` reason in Now. FYI details show `summary:` or fall back to `source:` and `next:`; a valid HTTPS source link can open from expanded details. Name the owning agent in `lane:`.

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
- now: Approval is needed before publishing
```
With no `due` or unmet `needs`, `now` puts the task in Now.
When the user approves, set `state: done` and remove `now` in the same file. The task leaves Now.

## Brains in watched folders

The user adds folders to the app (the map's **Folders** panel, or `agents_map.py --add-folder`). Every brain found under them appears on its own, with no registration: a brain is a folder with a `.minibrain-version` marker, or with `AGENTS.md`, `MEMORY.md` and `MAP.md` together.

- Each `collection.<name>/` folder at the brain's root or one level down is shown, with the id `<brain-folder>-<name>` in lower case (`keeper-tasks`; a clash adds a short suffix, shown by `--check-collections`). Use that id in `needs` and `serves` from other collections.
- The brain gets one card per agent name: each distinct `lane` in its records, plus a card named after the brain for records without a `lane`. A record goes to the card whose name equals its `lane`, inside its own brain. `lane-link` is not needed and is ignored here.
- A brain with one agent can leave `lane` out. With several, set `lane` to the owning agent's name on every record.
- Verify with `python3 -B "<app folder>/agents_map.py" --check-collections`; it prints the card and brain each record reaches. `--list-folders` prints the watched folders and the brains found.
- A brain the app also shows through a host's own sessions keeps those cards; its collections still appear without registration and route by `lane` and `lane-link` as registered ones do.

## Register a collection

For a collection outside the watched folders, or one that needs its own id, title or default lane. Only with the user's approval, add your entries to `collections.json` (path in `INSTALL.md`). Reread the file right before merging, preserve existing entries and write via a temp file in the same directory and atomic rename. The app rereads it on refresh.

```json
{"version": 1, "collections": [
  {"id": "studio-tasks", "collection": "/path/to/brain/collection.tasks", "title": "Studio tasks", "lane": "Studio lead"},
  {"id": "studio-acknowledgments", "collection": "/path/to/brain/collection.awaiting-acknowledgment", "title": "Studio FYIs", "lane": "Studio lead"}
]}
```

`id` is a unique slug, not `default`; `title`, `lane` and `lane-link` are optional. For new entries, prefer `<brain-slug>-tasks` (`"<Brain> tasks"`) and `<brain-slug>-acknowledgments` (`"<Brain> FYIs"`). Do not rename existing entries just to match.

On a host with session deep links, set `lane-link` whenever more than one session shares the same `lane` name so items route to the exact card; your host guidance says how to build it. If multiple sessions share your name, confirm which is yours with the user instead of guessing.

After editing, or anytime you need to verify routing without opening the app, run `python3 -B "<app folder>/agents_map.py" --check-collections` (passing any `--state-dir`, `--collections` or `--app-support` from `INSTALL.md`). At adoption and checkpoint, compare actual user waits and pending FYIs with the originating records you own. Match each collection's path in the registry to its ID in the routing report, then check its destination against the intended owner session. Exit status 0 covers the check itself; it does not cover records the app is not shown or missing tasks. A task on another agent's card is insufficient unless that agent owns the request. For mixed routes, inspect your collection's `items` by `id`, `agent` and `tier` in the read-only `--json` snapshot (recent hidden); check the current and alternate routing summaries too. Report missing or incorrect routes, ask before registering, and distinguish an intentionally absent FYI destination from one awaiting approval. Empty registered collections have a default destination; a quiet brain needs no dummy records.

## Check

`python3 -B "<app folder>/tasks.py" --collection PATH check` exits 1 on bad headers, dates or cycles and warns on misspelt reserved states (standalone `check` skips cross-collection links). `summary`, `json` and `serve` (standalone Roadmap viewer) take the same arguments; see `--help`. Examples: `sample/collection.roadmap/`.

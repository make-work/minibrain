# Journeys: record format

Create `<state-dir>/journeys.json` with absolute paths to the record folders. Restart the map server after editing the config. The page opens the first map by default, or use `/journeys?map=demo` to select a map by ID. Journeys is local and optional. It loads only when `journeys.json` exists in the configured state directory.

```json
{"version":1,"maps":[{"id":"demo","title":"Lantern Harbor journeys","steps":"/path/to/project/steps","walks":["/path/to/project/walks"],"notes":["/path/to/project/notes"],"people":[{"name":"Mira","role":"Product","workspace":"lantern-harbor-product"},{"name":"Sol","role":"Testing","workspace":"lantern-harbor-qa"}]}]}
```

Use plain UTF-8 Markdown: `# Title`, then contiguous `- key: value` headers, then a blank line and the body. The filename without `.md` is the ID; use unique basenames per record type across all configured folders, including subfolders. A journey and its steps share the `steps` folder and ID namespace. Invalid records are skipped and counted on the board.

**Map records** go under `steps`. For a journey, use the journey name as the title and set `kind: journey`, `audience` (text), `order` (number), and optional `audience-order` (number). For each step, use a short label and set `kind: step` (or `dead-end`), `journey` (journey ID), `order` (number), `actor` (text), `address` (display text, e.g. `Keeper J1 · 2`), and `built`, `reach-dev`, `reach-prod` (each `yes`, `no`, or `unknown`). Put the full step text in the body. Use a common address prefix before `·` if it should appear on the journey row.

**Walks** go under any `walks` folder, one record per result. The title is the screenshot caption. Set `step` (step ID), `result` (`pass`, `fail`, `blocked`, `dead-end`, `differs`, `not-applicable`, or `checked`), `env` (text), and `date` (`YYYY-MM-DD` or ISO date/time). Optional: `width` (`390`, `768`, or `1366` when the result applies to just one width; omit for all), `shot-390`, `shot-768`, `shot-1366` (image paths), `blocked-by`, `by` (person name), and `summary` (a short, plain user-facing finding exposed as `walk.summary`). Put detailed findings in the body. Walk results are derived from the newest walk at each width; `checked` and `not-applicable` are neutral.

**Notes** go under any `notes` folder. Set exactly one of `step` (step ID) and `journey` (journey ID), plus `kind` (`idea`, `issue`, or `question`), `by` (person name), and `date` (same format as walks). Optionally set `shot` (`walk-id@390`, `walk-id@768`, or `walk-id@1366`) and one `image` header per attachment. Put the note text in the body. Closing hides the current file contents; editing the record makes the note reappear.

Image paths are relative to the Markdown file and must resolve inside one of the map's configured folders, even through symlinks. Use PNG, JPG, JPEG, or WebP, at most 20 MiB each. Only referenced images are served. A configured person can receive messages only when direct send is available and there is exactly one open workspace of that name and one eligible open agent with that name in it. `people.open` reflects these checks, not a guarantee of delivery.

## Optional experience reviews

Independent functional QA checks whether the step works and records the result as a walk. An independent UX reviewer (not the implementer or the QA walk author) uses a separate polish record to assess usability, visual finish, and how interactions and motion feel. A polish review does not change QA status and cannot be used as a walk, screenshot, or note when sending.

Save the review as Markdown in an existing `walks` folder, with its own basename (unique among polish records):

```markdown
# The confirmation is easy to miss
- kind: polish
- walk: confirm-retest-02
- width: 390
- date: 2026-12-11T14:00:00Z
- by: Alex
- result: needs-work
```

Use `polished` or `needs-work` and exactly one width (`390`, `768`, or `1366`). The exact walk ID supplies the step and environment. Each retest must use a new walk ID: don't overwrite or reuse IDs, since reviews refer to the original QA evidence.

Each step exposes `polish` keyed by width (empty when no review applies), with `result`, `title`, `by`, `date`, `walk`, and `width` for the newest valid review. The newest applicable QA walk for that width must be a pass with a named author distinct from the reviewer (case-insensitive), and the review must not predate that walk. A new applicable QA walk invalidates old signoffs. A valid `needs-work` review supersedes an earlier approval and takes precedence over an approval at the same timestamp.

## Optional stories

By default, stories live in `<state-dir>/journeys-stories.json`. A map can set `"stories": "/absolute/path/to/stories.json"` in its `journeys.json` entry. Use an absolute physical path: neither the file nor any path component may be a symlink. The configured file is authoritative for both routes and `work` links; it never merges with or falls back to the default file. A missing or unreadable file, or one without the configured map ID, produces a warning. Use UTF-8 JSON (maximum 1 MiB). Story files are reread on refresh and send; changing their contents does not require a restart.

```json
{"version":1,"maps":{"demo":{"visit":[{"label":"One way through","path":[{"title":"First screen","ref":"browse","previewY":{"390":0.2}},"Continue",{"title":"Next state","ref":"choose","shotRef":null,"detail":"No direct screenshot for this state."}]}]}}}
```

Under `maps`, use the exact map ID, then the ID of the journey that displays the routes. Each `path` starts and ends with a node and alternates nodes with action strings. Node `ref` is an exact step ID anywhere in that map. Omit `shotRef` to use the node's `ref` for screenshots, set it to `null` for no direct screenshot, or set it to another step ID in the map. `previewY` is a fraction from 0 to 1, either shared across widths or keyed by `390`, `768`, and/or `1366`. Optional `detail` is display text. Walks, states, notes and screenshots still come from live records; story files do not set QA status.

A node can opt into exact QA evidence with `"walks":{"390":"choose-narrow"}`. Keys are device widths (`390`, `768`, `1366`); values are exact walk IDs for the node's `ref`. A walk must be unique in the map and either record that width or have no width. An all-width walk only applies at the widths explicitly mapped. `walks` takes precedence over `shotRef`; only the mapped walk's screenshot and polish review for the selected device can appear. A nonempty pin mapping shows **Not tested** and no screenshot on unpinned widths. If no valid pins remain, the box instead shows structural readiness (**Not built**, **Not known**, or **Built, not walked**). Structural dead ends remain **Dead end**. Notes and work links are unchanged, but note images not tied to the selected walk and width are not shown in scoped nodes. **Original** always uses the original records.

Without `walks`, a unique `ref` automatically matches walks. If the same `ref` appears in more than one story box anywhere in the map, each unpinned box is scoped to `"walks": {}` and ignores `shotRef`. It shows structural readiness rather than inheriting another box’s walks. References count even in routes later discarded. If malformed route structure makes the reference count unreliable, all unpinned boxes in that map are scoped to empty.

- Adding a second box for an existing ref? Pin the original box first if it should keep its evidence.
- Deleting a sibling so a ref becomes unique? Add `"walks": {}` to the survivor if the historical walks belong to the deleted branch.

GET `/api/journeys` adds `routes` to every journey (an empty array by default). Limits are 12 nodes per path and 12 valid unique routes per journey. Nonblank labels, node titles, actions and details are limited to 100, 150, 140 and 1000 characters respectively. Malformed routes, duplicate labels and excess routes are skipped and counted in aggregate warnings; original records are unchanged.

For `/api/journeys/send`, supply `storyJourney`, `story`, and `position` together: the displayed journey ID, exact route label, and zero-based node index as a decimal string (node `n` is `path[2*n]`). Send `step` as the node's `ref` and omit `journey`; add `walk` without `width` for QA context, or include both `walk` and `width` for a screenshot, which may instead use the node's string `shotRef` as `step`. The message includes both the displayed story and the actual source records. Send-and-close closes only after acceptance and only if the note still matches the submitted hash. If delivery was accepted but the note could not be closed, the response includes `close_failed: true`.

## Optional shared-work links

For newly created tasks or FYIs, use a single generic header: `- journey: map-id/step-or-journey-id`. Valid references appear as `journey` on graph collection items; they do not change task IDs, dependency handling, or the hash algorithm. The FYI hash still reflects the record text, so do not edit old FYIs just to add links.

To link existing work without editing or rehashing records, add an optional top-level `work` object alongside `maps` in the map’s stories file. Under `work`, use the map ID as the key and an object mapping `collection-id/item-id` to `step-or-journey-id` as its value. If there are no story routes, use `"maps": {"map-id": {}}` for a configured file, or `"maps": {}` for the default file. All IDs are exact and case-sensitive, 1–64 characters, starting with an ASCII letter or digit and continuing with ASCII letters, digits, dots, underscores, or hyphens. Use no paths. The destination must identify a unique existing step or journey on that map. Up to 512 valid links per map are returned as the flat `work` object on GET `/api/journeys`; invalid and excess links are counted in aggregate warnings without discarding valid story routes. The item header takes precedence over the private lookup.

GET also returns `demo` so the frontend can hide Sent in demo mode. Accepted sends return `recipient` with only the verified `session_id`, `workspace_id`, and `tab_id`, alongside the delivery result. For valid slug IDs the submitted text includes a `journey: map-id/step-or-journey-id` reference, not an instruction. For stories it identifies the displayed node's `ref`, even when the screenshot was borrowed via `shotRef`.

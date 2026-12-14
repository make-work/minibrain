# Enable Journeys

## Prerequisites

Read `INSTALL.md` for the installed minibrain app. The standard macOS location is `~/Library/Application Support/minibrain/INSTALL.md`, including for installs that use a custom `--state-dir`. Read the record for the installed app folder, loopback address (`http://127.0.0.1:<port>`), and exact start or restart command. Check that `<app-folder>/journeys/` exists. If the app is absent or the `journeys/` folder is missing, stop and report that minibrain needs to be installed or updated.

Use the command's `--state-dir` as `<state-dir>`. If the flag is omitted, use `~/Library/Application Support/minibrain` (the app's default when `--state-dir` is omitted).

## Activation

If `<state-dir>/journeys.json` already exists, append a new entry with a unique ASCII slug `id` to its `maps` array. Use the map entry below as a template and keep the existing entries. Otherwise, create `<state-dir>/journeys.json` with the configuration below. In either case, set `id` to an ASCII slug, set `title` to the map's display title, and replace the example paths with absolute paths to your existing project folders.

```json
{
  "version": 1,
  "maps": [
    {
      "id": "demo",
      "title": "Project journeys",
      "steps": "/path/to/project/steps",
      "walks": ["/path/to/project/walks"],
      "notes": ["/path/to/project/notes"],
      "people": []
    }
  ]
}
```

Put journey and step definitions in `steps`, QA walks and optional polish reviews in `walks`, and ideas, issues, or questions in `notes`. Keep `people` empty unless you want direct-send recipients. To store story routes in a separate file, add `"stories": "/path/to/project/stories.json"` to the map. The story file and every component of its path must be physical, with no symlinks.

See [JOURNEYS.md](JOURNEYS.md) for record, walk, note, polish review, story, and shared-work formats. Restart the app using the command in `INSTALL.md`. If the record gives a start command only, stop the running app before rerunning that command from the installed app folder.

## Verification

1. Send `GET http://127.0.0.1:<port>/api/journeys?map=<id>` using the configured port and the new map ID. Confirm the response returns that `id` and that `warnings` contains no unexpected entries or record parse warnings.
2. Give the user `http://127.0.0.1:<port>/journeys?map=<id>` so they can check that the board opens and the Agents / Journeys switcher appears in the top-left corner. Open it yourself only when the user asks.

## Privacy and storage

Journeys is served on `127.0.0.1` only and makes no external network requests. It reads configured Markdown, JSON, and referenced images read-only. It serves only images referenced by walks or notes that resolve inside the configured folders.

Keep project records outside the installed app folder. Closed-note state is written to `<state-dir>/journeys-closed.json`. If you use optional stories without a per-map `stories` path, save them in `<state-dir>/journeys-stories.json`. This file and every component of its path must also be physical, with no symlinks. Browser-local Sent history stays in the browser's IndexedDB.

## Disable without deleting data

Move or rename `<state-dir>/journeys.json`, for example to `<state-dir>/journeys.json.disabled`, and restart the app. Agents Map returns to its default single-view mode. All steps, walks, images, notes, stories, and closed-note state remain on disk.

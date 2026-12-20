# minibrain app (alpha)

**Agents Map** shows open tasks and FYIs from watched folders on macOS and Linux, plus live RepoPrompt CE sessions and oversight links on macOS. **Roadmap** shows cross-collection dependencies and runs standalone on any OS. Tasks are Markdown files in each agent's brain.

To install, ask your agent to follow [`SETUP.md`](SETUP.md).

To preview with sample data, run from this folder (Python 3.9+):

```sh
python3 -B agents_map.py --demo
python3 -B tasks.py --collection sample/collection.roadmap serve
```

The app runs locally on `http://127.0.0.1:47613/` and reads your agents' files read-only. Confirmed actions, such as watched folders and stale-link repairs, write only to the state folder and never to brain repositories. In Chrome, the install icon in the address bar adds it as an app. An organization can give the app its own name and icon with a [brand profile](SETUP.md#brand-the-app-optional) in the state folder.

**Message privacy.** Agents Map uses local storage in this browser to keep up to 100 of the most recent messages accepted as sent or queued. Anyone using the same browser profile can open **Sent** to see the text you typed, agent names and links, timestamps, status, reply type and task or FYI title. Queued does not mean delivered. Obfuscation hides this history without erasing it. Choose **Sent → Clear history** to delete the stored copies. Close any open Sent dialogs in other tabs, as they may still show the messages. Task card replies are also saved locally in `<state-dir>/replies.json`, keyed by collection, task ID and content hash. The file stores the reply kind, chosen option, timestamp and a short display summary of up to 160 characters so answered cards collapse and reopen if the task changes. Agents Map never writes to brain repositories. Undoing a reply or deleting `replies.json` removes the stored record. When a task sets `image:`, the server serves only that validated brain-local raster file over `127.0.0.1`.

For the task format, registry and CLI commands, see [`TASKS.md`](TASKS.md). To support another agent tool, add a module under `sources/` that returns the same graph document as `sources/repoprompt.py`.

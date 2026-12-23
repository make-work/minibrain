# minibrain app (alpha)

**Agents Map** shows open tasks and FYIs from watched folders on macOS and Linux, live RepoPrompt CE and Minibrain Agent sessions and oversight links on macOS, and optional local sessions from T3 Code. **Roadmap** shows cross-collection dependencies and runs standalone on any OS. Tasks are Markdown files in each agent's brain.

To install, ask your agent to follow [`SETUP.md`](SETUP.md).

To preview with sample data, run from this folder (Python 3.9+):

```sh
python3 -B agents_map.py --demo
python3 -B tasks.py --collection sample/collection.roadmap serve
```

The app runs locally on `http://127.0.0.1:47613/` and reads your agents' files read-only. Confirmed actions, such as watched folders and stale-link repairs, write only to the state folder and never to brain repositories. In Chrome, the install icon in the address bar adds it as an app. An organization can give the app its own name and icon with a [brand profile](SETUP.md#brand-the-app-optional) in the state folder.

**Message privacy.** Agents Map uses local storage in this browser to keep up to 100 recent messages accepted as sent, queued or saved without starting the agent (`not_started`), plus up to 100 Focus Stage Activity history entries (task replies and FYI acknowledgments, saved under `agents-map.history.v1`). Anyone using the same browser profile can open Mini Chat or Focus Stage **Activity** to see the text you typed, agent names and links, timestamps, status, reply type and task or FYI title. Queued does not mean delivered, and `not_started` means the host app saved the message without starting the agent. Obfuscation hides both histories while leaving them stored. Clear each history separately: open **Settings** and choose **Clear history** under **Sent history**, and choose **Clear** in **Activity**. When Focus Stage shows a single agent, **Clear** deletes only that agent's Activity history. Choose **Show all** first to delete the whole list. Reload other open Agents Map tabs, as they may still show earlier messages. Replies on task cards are also saved locally in `<state-dir>/replies.json`, keyed by collection, task ID and content hash. The file stores the reply kind, chosen option, timestamp and a short display summary of up to 160 characters so answered cards collapse and reopen if the task changes. Agents Map never writes to brain repositories. Undoing a reply or deleting `replies.json` removes the stored record. Pasted screenshots are validated as PNGs, saved privately in `<state-dir>/send-screenshots/` under an unguessable name and referenced by path in the submitted message. The app deletes a pasted screenshot immediately if the host app definitely refuses the send during the same run, and removes older files automatically after 7 days. Validated brain-local task images (`image:`, `prev-image:` and `choice-a-image` through `choice-d-image`) are served only over `127.0.0.1`. Connecting local T3 Code stores sign-in credentials in `<state-dir>/t3code.json`, and writes `<state-dir>/t3code-old-access.json` only while an older sign-in has an unconfirmed expiry notice.

For the task format, registry and CLI commands, see [`TASKS.md`](TASKS.md). To support another agent tool, add a module under `sources/` that returns the same graph document as `sources/repoprompt.py`.

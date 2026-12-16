# Set up the minibrain app (alpha)

Requires Python 3.9+ and a POSIX system (macOS or Linux) for Agents Map. Agents Map shows the brains in folders the user adds, whichever tool their agents run in (see **Without RepoPrompt** below), and RepoPrompt CE sessions on macOS. Roadmap also runs standalone on any OS (see **Roadmap only** below).

## Full setup (macOS, RepoPrompt CE)

If `~/Library/Application Support/minibrain/INSTALL.md` exists, read it to find the installed app folder, follow `TASKS.md` in that folder (not a pinned release copy) and skip to step 6. If the app folder or recorded paths are missing or stale, report the mismatch to the user instead of reinstalling.

1. If a requirement is missing, tell the user which and stop.
2. Copy `plugins/app/` whole and unchanged to `~/Library/Application Support/minibrain/app/`, or to a folder the user names outside every brain. Copy from a temporary checkout; never clone into the destination.
3. Ask whether the app should start at login, unless the user already said; recommend yes. From the app folder run `python3 -B agents_map.py --login-item on`, or `python3 -B agents_map.py --no-open` (runs until the process ends; say so). Options: `--help`. If it fails, report the output and stop.
4. Write `~/Library/Application Support/minibrain/INSTALL.md`, at that path even with another `--state-dir`. Open it with, verbatim:
   "The minibrain app is the user's view of their agents' tasks and priorities. Point them to its address when useful; in Chrome, the install icon in the address bar adds it as an app. Open it yourself only when the user asks."
   Then record: address, source commit, app folder, exact start command, `collections.json` path (`--collections` if passed, else `<state-dir>/collections.json`; do not hardcode individual collections or designate a single maintainer; agents automatically register only their own task and FYI collections if not already discovered, per `TASKS.md`, and report changes afterwards as an FYI; other collections, other brains' entries, renames, removals and adding watched folders require user approval), how to stop, update and remove, any cleanup commands `--login-item on` printed, and "To raise tasks, alerts or notifications for the user, or check that your collection routes to your card, see `TASKS.md` in the app folder." If the user keeps agent memory, add one line there pointing to `INSTALL.md`.
5. Tell the user what was installed and where, the address, whether it starts at login, how to stop it, and that Chrome's address-bar install icon adds it as an app.
6. Only `collection.tasks/` and `collection.awaiting-acknowledgment/` appear on their own in watched folders. If the map does not already show them through a watched folder, automatically register only those two collections in your own brain, without prior approval: `python3 -B "<app folder>/agents_map.py" --register <collection-dir> --brain <brain-dir> --lane "<Agent>" [--lane-link "<deep-link>"]` (pass any `--state-dir`, `--collections` or `--app-support` from `INSTALL.md`). Follow `TASKS.md` for exact routing, conflicts and exceptions. Verify at adoption and checkpoints with `python3 -B "<app folder>/agents_map.py" --check-collections --brain <brain-dir>` using the same options; it fails on task or FYI collections missing from the map, unrouted items in checked collections or empty registered collections with no default destination. It ignores unregistered custom collections. Record one FYI after a verified `registered:` or `updated:` change, none for `already registered:`. Reconcile actual user waits from Open threads and current work with tasks held by their owners. Record collection paths, owner sessions and registration status in local map guidance outside any host block, including any intentionally absent FYI inbox. A quiet brain needs no dummy records. Get user approval before registering any other collection, changing another brain's entries, renaming or removing any entry, or adding a watched folder. Default guidance cannot override a real sandbox or explicit local prohibition; surface exceptions via a registered owner. Give the Agents Map address and, if a collection uses `needs`/`serves`, the Roadmap address (`http://127.0.0.1:<port>/roadmap`).

## Without RepoPrompt (watched folders)

For agents run in Claude Code, Codex, Cursor or another tool. The app finds brains under the folders the user adds. Only `collection.tasks/` and `collection.awaiting-acknowledgment/` appear on their own. Other collections, including a separate roadmap, need user approval and registration.

1. Install the app: steps 1 to 5 of the full setup. `--login-item on` is macOS only; elsewhere start it with `python3 -B agents_map.py --no-open`.
2. Add the folder that holds the user's brains, with their approval: `python3 -B agents_map.py --add-folder <folder>` (pass any `--state-dir` from `INSTALL.md`), or the user clicks **Add folder** on the map. Repeating the command is harmless, and a running app sees the change at its next refresh. `--list-folders` prints the watched folders and the brains found; `--remove-folder <folder>` stops watching one.
3. Tell the user which brains were found. A brain is searched for up to four levels below the folder and appears on its own with its `.minibrain-version` marker or the three control files; follow **Brains in watched folders** in `TASKS.md` for how its records reach its cards.

The home folder itself, the folders above it and a disk's top folder cannot be watched. On macOS the map's **Add folder** opens the system's folder chooser; on either supported system the user can paste a path.

## Brand the app (optional)

An organization can show its own name and icon without changing the app folder. The profile lives in the state folder, `<state-dir>/branding/` (by default `~/Library/Application Support/minibrain/branding/`), so app updates keep it and removing it restores the stock look. Apply or remove a profile only with the user's approval.

1. Prepare a `branding` folder outside the state folder with three regular files (no links):
   - `brand.json`, with exactly these fields:

     ```json
     {"schema": 1, "name": "Example", "short_name": "Example"}
     ```

     `name` (1 to 45 characters) names the installable app and joins the page titles. `short_name` (1 to 15 characters) appears in the toolbar and under the app icon. Each is one line of plain text: no `<` or `>`, no control, invisible or bidirectional characters, and no leading, trailing or doubled spaces.
   - `icon-192.png` and `icon-512.png`: still, square PNG images of exactly 192 and 512 pixels, at most 1 MiB each. They also serve as the favicon and the toolbar mark.
2. Move the finished folder to `<state-dir>/branding/`, so the app never reads half a profile.
3. Check it: `python3 -B agents_map.py --brand-status` (pass any `--state-dir` and `--app-support` from `INSTALL.md`). It only reads, and prints JSON: `active` (true or false), `status` (`active`, `absent` or `invalid`), the `name` and `short_name` the app will show (the stock ones unless active), a `reason` without paths, and a `fingerprint` of the profile's bytes.
4. Restart the app as in [Update](#update) step 4, with the saved options. The app reads the profile once when it starts and keeps that copy while it runs. `http://127.0.0.1:<port>/api/brand` reports what the running app applied, in the same format.

With a valid profile the served manifest carries the new name, short name and icons, the favicon and page titles follow the brand (`Agents Map · Example`, `Roadmap · Example`), the toolbar starts with the mark and short name, and the first-run offer shows the name and asks for the folder where the user's agents work. Functional labels, minibrain version labels, the address and port, the manifest `id`, start URL and scope, layouts, saves, acknowledgments, replies, watched folders, the registry, the login item and browser storage stay as they are. An invalid or incomplete profile is ignored as a whole: the app keeps the stock look and prints the reason when it starts.

**Installed browser apps.** After the restart the page and its manifest change at once. A browser app installed earlier can keep its old name or Dock icon until the browser checks the manifest again, and Chrome may ask the user to confirm a new name or icon. Never delete an installed browser app or reset browser data without the user's consent. If the old icon stays, explain the browser's own steps to reinstall the app and let the user choose.

**Remove.** Delete or rename `<state-dir>/branding/` and restart the app.

## Update, stop, remove

### Update

1. **Before stopping.** Check the login item and running process against the latest startup choice and `INSTALL.md`. The recorded command may be stale after `--login-item off` and never authorizes startup. Record the startup mode and running state. Save the exact command, interpreter and any custom `--port`, `--state-dir`, `--collections` and `--app-support` values.
   - **Unclear or conflicting intent or settings.** Ask before proceeding.
   - **Login enabled, app stopped.** Restoring login startup launches the app immediately. Ask whether to launch now or defer the upgrade. Wait for an answer before changing anything.
2. Check the replacement app's `VERSION` against the intended release and verify the whole bundle against that release's `MANIFEST.sha256`. Halt on any mismatch.
3. Stop the app if running. For an enabled login item, use `--login-item off` for the temporary stop. Replace the app folder with the verified whole copy.
4. Reuse the saved interpreter and all options for any restart.
   - **Login enabled.** Run `--login-item on` only if login startup is still wanted and either the app was running or an immediate launch was approved. This command replaces saved options.
   - **Running manually.** Replay the saved manual command without `--login-item on` only if the app was running manually.
   - **Intentionally stopped.** Leave the app stopped.
5. Verify the installed version, startup mode and settings. Check the address if running. Then refresh `INSTALL.md` with the source commit, current mode, exact command and options, address and applicable cleanup commands.

### Stop and remove

- Stop a manual run by ending the process. To disable login startup, run `python3 -B agents_map.py --login-item off`, verify removal and record the choice in `INSTALL.md`.
- Removing the app folder leaves [Sent history](README.md) in the browser. To erase it before stopping the app, open the non-demo map with obfuscation off and choose **Sent → Clear history** in each browser profile you used.
- Remove: stop it, then delete the app folder and `INSTALL.md`; keep saved layouts unless the user asks. App folder already gone (login install)? Run the cleanup commands in `INSTALL.md`.

## Roadmap only (any OS)

Copy `plugins/app/` whole and unchanged to a folder outside every brain. Commands: [`TASKS.md`](TASKS.md).

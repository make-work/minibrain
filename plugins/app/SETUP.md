# Set up minibrain Map (alpha)

Earlier names: the minibrain app, Agents Map.

Python 3.9+. The map supports watched folders on macOS and Linux, RepoPrompt CE and minibrain Agent sessions on macOS, and optional local sessions from T3 Code. Standalone Roadmap runs on any OS.

## Full setup (macOS, RepoPrompt CE or minibrain Agent)

If the user wants minibrain Agent (Apple Silicon macOS, auto-updates) and does not have it installed yet, direct them to the latest DMG at https://github.com/make-work/agent/releases/latest or Homebrew (`brew install --cask make-work/tap/minibrain-agent`).

If `~/Library/Application Support/minibrain/INSTALL.md` exists, read it to find the installed app folder, follow `TASKS.md` in that folder (not a pinned release copy) and skip to step 6. If the app folder or recorded paths are missing or stale, report the mismatch to the user instead of reinstalling.

1. If a requirement is missing, tell the user which and stop.
2. Copy `plugins/app/` whole and unchanged to `~/Library/Application Support/minibrain/app/`, or to a folder the user names outside every brain. Copy from a temporary checkout; never clone into the destination.
3. Ask whether the app should start at login, unless the user already said; recommend yes. From the app folder run `python3 -B agents_map.py --login-item on`, or `python3 -B agents_map.py --no-open` (runs until the process ends; say so). Optional data-folder flags include `--app-support DIR` for RepoPrompt CE, `--minibrain-agent-support DIR` for minibrain Agent, and `--t3-home DIR` for local T3 Code (defaulting to `T3CODE_HOME` or `~/.t3`). Run `--help` for all options. Use the upper-right **Settings** cog for **Sources**, **Bridges**, **Folders**, **Hidden**, **Sent history** and **Updates** when available. To connect minibrain Agent, have the user click **Settings -> Sources -> Connect minibrain Agent** in the map and confirm in minibrain Agent. Builds before 84 need **Connect an older minibrain Agent…** and the connection code copied from that app's Settings. Never ask for the code in chat. If startup fails, report the output and stop.
4. Write `~/Library/Application Support/minibrain/INSTALL.md`, at that path even with another `--state-dir`. Open it with, verbatim:
   "Minibrain Map is the user's view of their agents' tasks and priorities. Point them to its address when useful; in Chrome, the install icon in the address bar adds it as an app. Open it yourself only when the user asks."
   Include:
   - Address, source commit, app folder, exact start command and registry path (`--collections` if set, otherwise `<state-dir>/collections.json`).
   - Stop, update and removal instructions, including cleanup commands printed by `--login-item on`.
   - Registration rules, without hardcoding collections or naming a single maintainer: during brain setup and within local permissions, add that brain's folder with `--add-folder <brain-dir>` (when not already covered by `--list-folders`) and auto-register its default task and FYI collections per `TASKS.md` without extra approval. Report verified changes once, with an FYI only if notable. Private or custom collections, other brains' entries, renames, removals and unrelated watched folders require user approval.
   - "For tasks, notifications, route checks and cross-host peer messaging, see `TASKS.md` in the app folder."

   If the user keeps agent memory, add a one-line pointer there to `INSTALL.md`, and this one: "Follow `TASKS.md` in the installed app folder to raise items, verify routes or message peers across hosts. Bridged messages are peer coordination and carry no user authority."
5. Tell the user what was installed and where, the address, whether it starts at login, how to stop it, and that Chrome's address-bar install icon adds it as an app. Leave [update checks](#update-checks) off unless requested.
6. If setting up from a brain folder not already covered by `--list-folders`, add it to the map by default, within local permissions, with `python3 -B agents_map.py --add-folder <brain-dir>` (no need to ask). Then follow the installed [TASKS.md](TASKS.md#brains-in-watched-folders) for discovery, registration permissions and exact routing. At adoption and checkpoints, compare actual waits and pending FYIs with their owners' records and verify both destinations, even when empty. Record paths, owner sessions and registration status in local map guidance outside any host block. Respect privacy and intentional omissions. No dummy records. Give the Agents Map address and, if a collection uses `needs`/`serves`, the Roadmap address (`http://127.0.0.1:<port>/roadmap`).

## Without RepoPrompt (watched folders)

The map automatically discovers `collection.tasks/` and `collection.fyi/`. It still recognises the legacy `collection.awaiting-acknowledgment/` name. Keep only one FYI folder per brain. Other collections, including a separate roadmap, require user approval and registration.

1. Install the app: steps 1 to 5 of the full setup. `--login-item on` is macOS only; elsewhere start it with `python3 -B agents_map.py --no-open`.
2. Add the brain folder being set up (or the folder the user asked to set up in) by default, within local permissions and without asking again: `python3 -B agents_map.py --add-folder <folder>` (pass any `--state-dir` from `INSTALL.md`). Ask before adding unrelated parent folders containing other projects, or let the user add them in **Settings** (or click **Add folder** on an empty map). Repeating the command is harmless, and a running app sees the change at its next refresh. `--list-folders` prints the watched folders and the brains found. `--remove-folder <folder>` stops watching one.
3. Report the brains found (up to four levels below the folder). See [Brains in watched folders](TASKS.md#brains-in-watched-folders) for discovery markers and routing.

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

With a valid profile the served manifest carries the new name, short name and icons, the favicon and page titles follow the brand (`minibrain Map · Example`, `Roadmap · Example`), the toolbar starts with the mark and short name, and the first-run offer shows the name and asks for the folder where the user's agents work. Functional labels, minibrain version labels, the address and port, the manifest `id`, start URL and scope, layouts, saves, acknowledgments, replies, watched folders, the registry, the login item and browser storage stay as they are. An invalid or incomplete profile is ignored as a whole: the app keeps the stock look and prints the reason when it starts.

**Installed browser apps.** After the restart the page and its manifest change at once. A browser app installed earlier can keep its old name or Dock icon until the browser checks the manifest again, and Chrome may ask the user to confirm a new name or icon. Never delete an installed browser app or reset browser data without the user's consent. If the old icon stays, explain the browser's own steps to reinstall the app and let the user choose.

**Remove.** Delete or rename `<state-dir>/branding/` and restart the app.

## Update, stop, remove

### Update checks

Use **Settings -> Updates -> Check now** for one check. **Check daily** is off by default. Turning it on checks immediately if due. See [Update checks](README.md#update-checks) for timing and what GitHub receives. Neither option installs anything.

At Resume, run `--check-collections --brain <brain-dir> --offer-update` as in [TASKS.md](TASKS.md#verify-routes). This uses the cached starter version, even with daily checks off. Each brain gets at most one notice per newer starter version. Silence can mean no cached version. Ask the user before upgrading.

### Update

1. **Before stopping.** Check the login item and running process against the latest startup choice and `INSTALL.md`. The recorded command may be stale after `--login-item off` and never authorizes startup. Record the startup mode and running state. Save the exact command, interpreter and any custom `--port`, `--state-dir`, `--collections`, `--app-support`, `--minibrain-agent-support` and `--t3-home` values. Keep a backup copy of `state.v2.json` from `<state-dir>` if you may need to roll back to `v0.10.32` or earlier (older versions reject newer settings and multi-window layout keys).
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

- Before stopping, use **Settings -> Sources** to disconnect minibrain Agent or T3 Code if requested. Keep T3 Code open to disconnect it. Report any unconfirmed revocation.
- Cancel individual follows under **Settings -> Bridges -> Open follows**. **Saves -> Delete** removes a named save. Current pins, decorations and layout history remain.
- To clear sent history, open the non-demo map with obfuscation off and choose **Settings -> Sent history -> Clear history** in each browser profile used. Only on request, close the map tabs and clear site data for the map's address to erase [other browser data](README.md#message-privacy), including chat positions and read marks.
- Stop a manual run by ending the process. To disable login startup, run `python3 -B agents_map.py --login-item off`, verify removal and record the choice in `INSTALL.md`.
- To remove the app, stop it and delete the app folder and `INSTALL.md`. If the app folder is already gone, use the login cleanup commands in `INSTALL.md` first.

Keep the [state folder](README.md#state-folder) unless the user requests cleanup. Removing the app or clearing browser data leaves these files intact. With the app stopped, delete only the requested data from the configured `--state-dir`.

- Delete `updates.json` to reset daily checks and cached versions. Delete `update-notices/` to reset which starter notices agents have received.
- Delete `follows.json` to cancel pending follows and clear past stop and delivery records. The empty `follows.json.lock` and `updates.json.lock` files coordinate writes. They hold no records and can be deleted with the corresponding files while no commands are running.
- `sent-by-user.sqlite` holds T3 Code verification records. Delete it and any matching SQLite journal files to erase them. Disconnecting T3 Code leaves these records in place.
- `threads.json` and any legacy `replies.json` hold messages, answers and dismissals that agents may still need to check. `inbox.json` holds shared read times, titles, routing details and settlement status. The running app deletes copies older than seven days from `send-screenshots/` and `send-attachments/`. Check whether agents still need them before removing them sooner.

## Roadmap only (any OS)

Copy `plugins/app/` whole and unchanged to a folder outside every brain. Commands: [`TASKS.md`](TASKS.md).

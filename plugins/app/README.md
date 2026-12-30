# minibrain Map (alpha)

**Minibrain Map** shows open tasks and FYIs from watched folders on macOS and Linux, live RepoPrompt CE and minibrain Agent sessions and oversight links on macOS, and optional local sessions from T3 Code. **Roadmap** shows cross-collection dependencies and runs standalone on any OS. Tasks are Markdown files in each agent's brain.

To install, ask your agent to follow [`SETUP.md`](SETUP.md).

To preview with sample data, run from this folder (Python 3.9+):

```sh
python3 -B agents_map.py --demo
python3 -B tasks.py --collection sample/collection.roadmap serve
```

The app runs locally on `http://127.0.0.1:47613/`. It reads brain files without editing them. It saves watched folders in the state folder and link repairs in the collection registry. In Chrome, the install icon in the address bar adds it as an app. An organization can give the app its own name and icon with a [brand profile](SETUP.md#brand-the-app-optional).

## Chat and inbox

- New chats open expanded on the left of the row. **□** switches between compact and expanded. The browser remembers your choice for each chat. Double-click the title to focus on one chat in the center.
- **Esc**, **✕** or a click on empty map space closes the active chat. Pinned chats and chats with unsent work stay in the footer. Use **–** to minimize a chat and click its name in the footer to bring it back.
- Running agents have moving dashes around their footer boxes, in green or their own decoration colors. Hover or focus a box for **↗** to open the conversation in its app, **Pin** and **×**. A pinned chat keeps its pin visible.
- **Here** and **Away** quietly update your status. Use **Announce Here** or **Announce Away** to notify participating minibrain Agent chats once.
- Open a chat’s model menu to choose a model or thinking level. **Older models** reveals earlier versions. On supporting hosts, you can choose a model for the next turn while the agent works. T3 Code can change providers when idle.
- In a busy Codex chat, queue a Computer Use change or cancel it from the same menu. Map keeps the request until the agent is ready or Map restarts. Turning it on still requires an eligible active chat and the permissions set in minibrain Agent.
- In the shared inbox and agent windows, **Chat** comes first on the left when the selected agent’s conversation is available. It opens the whole conversation. In an expanded window, **Back** returns to the topic you opened Chat from. The other icons open **Now**, **Threads**, **Backlog** or **FYI**. The button at the top left opens the list. The conversation keeps its width as the list opens and closes. If space is tight, the list opens over the chat.
- Click a sent picture to enlarge it. Session and thread history can show PNG and JPEG previews while the local copies are available, for up to seven days. Other files keep their names.
- Pick and send an answer in either size. Follow-ups clear the field straight away and come back if delivery fails. New replies scroll into view unless you're reading earlier messages.
- For cards without an agent, **Ask agent to help** shows the recipient and an editable message. **Send** delivers it from the same popup and leaves your chat draft alone. This browser suggests the last helper you sent a request to, your **Map maintainer** from **Settings -> Sources**, then owners of the affected collections. Search by name or project to find other collection owners. If none match, search includes other chats in minibrain workspaces. Asking for help leaves assignments and permissions unchanged.
- Point at a row in the list to snooze it, or to settle, dismiss or acknowledge it. A snoozed conversation returns at the time you chose or when a new reply arrives.
- Click an app name in the map's footer to show only that app's agents.
- Click a minibrain Agent, RepoPrompt CE or T3 Code link in chat to open the session here when available. A map card link opens that card.
- Attach, drop or paste up to four items per message, up to 8 MiB each. Check the list before sending. Extra items and oversized files are left out. Use **×** to remove one item.
- Agents can act on clear instructions you send in a card discussion. A question alone leaves the task open. **Dismiss** closes a card without answering or waking the agent. **Restore** retracts the dismissal.
- **Save** names an arrangement and includes open and minimized chats, their order, pins and agent decorations. **Saves -> Restore** brings chats back as their agents become available. It replaces pins and decorations across the browser profile.
- Chat positions and read marks survive browser restarts without a named save. A new tab starts with the last chat layout. Open windows share read progress and keep their own chat positions.

## Agent commands

Agents in minibrain Agent and T3 Code can use `--follow` to get a notice when a peer in either app finishes, fails, is interrupted or needs the user. The notice can also report a missing peer or 24 hours without a stop.

Map wraps card and topic replies in `<agents_map from="name" …>`. Plain chat and new sessions in minibrain Agent need no Map tag. Files and pasted pictures follow your words as `<file path="…" />` lines. T3 Code uses a first line of `[Agents Map: from name, reply_to …]` or `[Agents Map: from name]` in plain chat. `from` is the name you set in Map or `user` if unset. Answers to T3 Code questions and messages starting with `/` or a skill prefix such as `$skill` stay raw. The map hides the tag or line in Chat when it verifies a match.

Anyone can copy the tag, but a copied tag proves nothing by itself, so agents should run `--sent-by-user <messageId>` before taking a consequential action. Only `yes` confirms the text matches what the user sent, including attachment paths but excluding file contents.

See [TASKS.md](TASKS.md#know-when-another-agent-stops) for both commands, including how to check a stop that already happened.

## Update checks

In **Settings -> Updates**, choose **Check now** to check once. **Check daily** is off by default. Turning it on checks immediately if due, then at most once every 24 hours while the app runs. The interval starts with the last attempt, including a manual or failed check, and survives a restart. You can check manually again after one minute. Turning daily checks off keeps the last result. Nothing installs automatically. The demo simulates checks without contacting GitHub.

The installed app requests `https://raw.githubusercontent.com/make-work/minibrain/main/RELEASE.json` over HTTPS for the latest app and starter versions. GitHub sees the request's IP address and the fixed user agent `minibrain-check-update`. The app sends no cookies, credentials, installed versions, brain names, paths or messages. It compares versions locally. For brains it uses the newer of the bundled and last fetched starter versions.

## Message privacy

**On screen.** Opening Chat reads the conversation from the agent's app. Obfuscation hides chats, drafts, activity and sent history and stops the open chats from reading. Turn it off to resume. The map still checks for replies to your messages in the background. It reads agents' replies from their apps without saving the reply text to disk. A T3 Code conversation shown on a card can stay in memory for up to three minutes after the last request.

**In this browser.** Draft words survive a reload in the same tab. Unsent attachments stay in memory and are lost on reload. Send the draft or close the tab to clear it. Anyone using the same browser profile can open **Settings -> Sent history** to see up to 100 recent accepted messages, including text, attachment names, agent names and links, subjects, times and delivery status. Queued messages may still be waiting. `not_started` means the host saved the message without starting the agent.

Choose **Clear history** there to erase sent history. The browser separately keeps up to 100 activity entries for task replies and FYI acknowledgments (`agents-map.history.v1`). It also keeps chat and card IDs, read times (`agents-map.talk-seen.v1`), chat positions and session read marks (`agents-map.chats.v1`), pins, decorations and restore history. Clear site data for the map's address to erase these too. Close other map tabs first. Browser cleanup leaves the state folder and the agents' own apps intact.

## State folder

These are the main files under `--state-dir`, by default `~/Library/Application Support/minibrain/`. Other programs running under your account may be able to read them. Stop the app before deleting files directly. See [Stop and remove](SETUP.md#stop-and-remove) for cleanup.

- `state.v2.json` keeps settings, layouts and undo history. `saves/` holds a JSON file per named save with its name, time, layout, chat destinations, positions, pins and decoration IDs. It excludes transcripts, drafts, attachments and read marks. **Saves -> Delete** removes only that save.
- `updates.json` holds the daily setting, last attempt and success times and last fetched app and starter versions. It excludes release summaries and brain details. Delete it to reset the setting and cache.
- `update-notices/` holds empty files named with a hash of the brain folder path and the starter version. They contain no paths or messages. Delete the folder to allow agents to receive the same upgrade notices again.
- `follows.json` records agent names, apps, stop reasons, times and pending delivery details. It includes IDs for workspaces, sessions, environments, runs and requests. A thread title can quote a message. The conversation itself stays out of this file. Cancel an open follow with **Remove** under **Settings -> Bridges -> Open follows**. Delete the file to cancel all pending follows and forget past stops.
- `updates.json.lock` and `follows.json.lock` are empty files that coordinate writes. You can delete them with the corresponding records while the app and its commands are stopped.
- `sent-by-user.sqlite` holds T3 Code environment, thread and message IDs, send times and hashes of the tagged text. It contains no message text or file contents. Verification can read back through the entire original T3 Code thread to find the message. Records stay until you delete the database and any matching SQLite journal files. Old sends then return `unknown`.
- `inbox.json` shares read times, followed and settled topics, titles, IDs and routing details across browsers. Delete it to reset that shared history.
- `bridges.json` holds links, mutes, delivery records and the text of peer messages awaiting approval. `folders.json` lists watched folders. `collections.json` is the default collection registry.
- `threads.json` records the full text of messages you send from cards, FYIs and Chat so agents can check your words. It includes the recipient, time, delivery status, card details, file names and screenshot indicators. A dismissal records the task and choices. The file excludes attachment contents and agents' replies. Above 8 MiB the app prunes older entries, protecting open tasks and sends in progress.
  - **Reopen** marks an answer as withdrawn. **Restore** marks a dismissal as retracted. Neither erases the record, nor do **Clear history** or Obfuscation.
  - Delete `threads.json` and any older `replies.json` to erase current and migrated answers. Open cards can reappear as unanswered. Agents lose the record of answers and dismissals.
- `send-screenshots/` holds pasted PNG and JPEG pictures converted to PNG. The 8 MiB limit applies after conversion. Pasted pictures must fit within 8,192 pixels per side and 24 megapixels. `send-attachments/` holds other files, including selected or dropped pictures with their original metadata. The local paths go into the message and count toward its 8,192-byte limit. The app removes new copies on definite refusal and deletes copies older than seven days while running. Delete the copies to erase them sooner. Brain-local task images and preview pages are served only over `127.0.0.1`.
- `minibrain-agent.json` holds the minibrain Agent token. **Disconnect** tries to revoke it and removes the local copy. Local T3 Code sign-in uses `t3code.json` for credentials and `t3code-old-access.json` while expiry of an older sign-in is unconfirmed. `t3code-links.json` tracks who wrote to which thread and when, without the words.

For the task format, registry and CLI commands, see [TASKS.md](TASKS.md). To support another agent tool, add a module under `sources/` that returns the same graph document as `sources/repoprompt.py`.

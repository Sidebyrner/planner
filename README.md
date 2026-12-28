# Planner

One place for tasks and calendar, built to be driven by you and by your AI agents.

- **Tasks carry time.** Each task has an estimate, a due time and a priority. A task gets done by reserving blocks for it on the calendar.
- **Auto-scheduling.** "Plan my tasks" proposes blocks in your free working hours (earliest due first, then priority). You review them on the calendar, drop any you dislike, and book the rest.
- **Plain-language capture.** Type `Draft proposal by Friday 2h !high` or `Call supplier Monday 2pm 30 min`.
- **Google Calendar sync.** Your real meetings appear here; blocks you book here appear in Google. Moves and deletions go both ways.
- **MCP server.** Claude (or any MCP client) can read your agenda, add tasks, find free time and schedule work through `/mcp`.
- **Works with [Chalk](https://github.com/Sidebyrner/chalk-fitness).** Workouts from Chalk, a climbing and lifting app, are booked here around your shifts, so training sits on the same calendar as everything else. See [Works with Chalk](#works-with-chalk).

Single user. One Node process, one SQLite file.

## Run it locally

Needs Node 22.13 or newer.

```bash
npm install
```

```bash
npm run build
```

```bash
npm start
```

Open http://localhost:8787. With no `.env`, there is no login and no Google sync; everything else works.

For development with reload, run `npm run dev` (server on 8787) and `npm run dev:web` (UI on 5173) in two terminals.

```bash
npm test
```

## Using it

| Do this | How |
| --- | --- |
| Add a task or event | Type in the top bar (press `/` to focus it). A preview shows how the line was read before you press Enter. |
| Schedule everything open | **Plan my tasks**, then **Book these blocks** |
| Schedule one task by hand | Drag it from the list onto the calendar |
| Move an event or block | Drag it, or click it and edit the times |
| Add an event | Click an empty spot on the calendar |
| Finish a task | Tick it. Blocks still ahead of it are released. |

How a typed line is read:

- A clock time makes it an **event**: `Lunch with Sam tomorrow at noon`, `Standup Monday 9-9:30am`
- Otherwise it is a **task**. `by`, `due` or `before` set the deadline, even with a time: `Send invoice by Monday 5pm`
- `45 min`, `2h`, `1.5 hours` set the estimate (or the event length)
- `!high`, `!low`, `urgent`, `p1`, `p3` set priority
- Start with `task:` or `event:` to force either
- `every Monday and Thursday`, `daily`, `every other week`, `monthly on the 1st`, `every weekday` make it repeat
- `start Tuesday` (or `not before the 3rd`) keeps it out of the lists until then
- `!` on its own means high priority, like `!!` and `!high`
- Several lines add several tasks; lines starting `- ` or `* ` become steps of the task above
- A `#tag` one or two letters off an existing project is refused with "did you mean"; add it again to make the new project
- With no time given, a task in a project starts at what that project's tasks usually take (from blocks you marked done)

Working hours (the same every day, or different per day), breaks like lunch, the most task time in one day, the longest single block and how far ahead to plan are in Settings.

A task can be set to happen **at an exact time** (Plan books it there and nowhere else), **after** another task (it isn't booked until that one is done or booked), **in one sitting**, or with a **shortest block** other than 30 minutes. When something urgent won't fit before it's due, **Make room** (task details) proposes moving less urgent blocks out of its way; nothing moves until you book the proposal. **Insights** (web and apps) show the week, and how long each project's tasks really take against your estimates.

Tick a task block on the calendar when it's done: the block is marked done and its task finished. Right-click it (long-press on iPhone) for **Done for now** (the time counts, the task stays open) or **Missed**, which proposes new time to book. Blocks you never mark wait on Today under "Did these happen?"; set **Rebook blocks I don't mark** in Settings to have Planner treat them as missed after a number of hours and book new time itself.

On the calendar you can drag a block's bottom edge to change its length (Mac, iPad, iPhone and web), drag on empty space to add an event (Mac; press and hold on iPhone and iPad), and press and hold a block to move it on iPhone and iPad. The apps also have month and agenda views, and the iPhone flicks between days. The web calendar shows times in Planner's timezone (from Settings) and shades each day's own working hours.

On the Mac, each window keeps its own place; the menu bar has Now & Next and a quick add field; ⌃⌥Space opens Quick Add from any app; **Add to Planner** in the Services menu turns selected text into tasks; and text or links dragged onto the task list become tasks (onto the calendar, booked at that time). The iPad uses the Mac's layout: sidebar with the calendar beside it.

Away from the app: the Now & Next widget (iPhone, iPad and Mac) has Done and +15 on the block you're in and Start now on the next one; on iPhone the block you're in also shows as a Live Activity on the Lock Screen and in the Dynamic Island, with the same buttons. Control Center has **Add to Planner** and **Done with Block** (iOS 18). Block notifications have Start, Done and Push 15 min. The share sheet's **Planner** turns a link, text or email into a task. Siri's Plan My Day asks before booking. A Focus filter (Settings > Focus > a Focus > Focus Filters > Planner) limits Planner's lists to the projects you pick.

The app, widget and share extension share their cache through the App Group `group.com.sidebyrner.planner` (team-prefixed on the Mac). Signed builds need it on the app ID; with automatic signing Xcode adds it the first time.

The iPhone and Mac apps keep working without a connection: ticking tasks and blocks, editing and deleting tasks, and quick add are kept on the device and sent, in order, when the server is reachable again.

## Connect an agent (MCP)

The endpoint is `<your address>/mcp`, Streamable HTTP, authenticated with `Authorization: Bearer <MCP_TOKEN>`.

Claude Code:

```bash
claude mcp add --transport http planner https://YOUR-APP.fly.dev/mcp --header "Authorization: Bearer YOUR_MCP_TOKEN"
```

Tools: `get_agenda`, `get_now`, `list_tasks`, `create_task`, `update_task`, `delete_task`, `set_checklist`, `check_item`, `get_task`, `add_task_note`, `list_waiting`, `list_projects`, `create_project`, `update_project`, `get_project`, `add_project_entry`, `list_project_entries`, `delete_project`, `plan_week`, `weekly_review`, `get_insights`, `list_events`, `create_event`, `update_event`, `delete_event`, `ignore_event`, `find_free_slots`, `propose_schedule`, `apply_schedule`, `auto_schedule`, `make_room`, `reschedule_missed`, `capture`, `get_settings`, `update_settings`, `mark_block`, `get_year`, `save_year`, and with Gmail connected `list_inbox`, `read_email_thread`, `reply_to_email` (sends real email), `archive_email`, `email_to_task`. Prompts: `plan_my_day`, `plan_my_year`, `weekly_review`, `triage_inbox`.

Besides `MCP_TOKEN`, you can make agent tokens in the web app's Settings › Access, each read-and-change or **read only** (a read-only token only sees the tools that change nothing). Each token, device and connector can be revoked there, and each is limited to 300 requests a minute.

Set `WEBHOOK_URL` (and optionally `WEBHOOK_SECRET`) to get a `block.started` POST as each task block begins, with the block's tasks, the next unchecked step, links and contact. The body is signed in `X-Planner-Signature: sha256=<HMAC>`.

For a regular check-in against one project, `list_tasks` takes `compact: true` (short rows), `overdue`, `dueBefore` / `dueAfter`, `labels` and `excludeProjects`. Tasks and projects carry a `version`; `update_task`, `set_checklist` and `update_project` accept `ifVersion` and refuse the write, changing nothing, if the version has moved on. Dated updates go in a task's activity log (`add_task_note`) and a project's journal (`add_project_entry`) rather than in `notes`.

Then ask things like "what's on my plate today?", "add a 2-hour task to draft the winter menu, due Tuesday, and find time for it", or "I'm out Thursday afternoon, move my blocks".

claude.ai and the Claude apps can also connect through OAuth: add `<public address>/mcp` as a custom connector with no header, and Planner shows a page asking for your app password and whether the connector may change things or only read. The sign-in and token addresses Planner gives the connector are built from `MCP_PUBLIC_URL` (or `PUBLIC_URL` when that's unset), so set `MCP_PUBLIC_URL` when the address agents reach `/mcp` at isn't `PUBLIC_URL`, for example a public Tailscale Funnel address next to a tailnet-only app. `/oauth/*` and `/.well-known/oauth-*` must be reachable at that address too.

## Plan My Year

A guided way to plan a whole year, one easy question at a time. Ask Claude to "plan my year" with Planner connected. You can stop after any answer and carry on days later; every answer is saved as you give it.

- **What you end up with:** the parts of life your year covers and a pace for each (Off, Slow, Steady or Push, week by week), up to three goals, time off, room for one big challenge, six small adventures and four habits, and one small first step booked this week.
- **See it on the Mac.** The Year page (⌘6) shows all twelve months: a row of pace for each area, the hours it adds up to, time off and goals. Click or drag to paint a pace, or use the arrow keys and 0 to 3. Undo works, and so does being offline: changes wait on the Mac until your server is back. Month, Week and Later views sit beside it. Today, on the Mac and iPhone, gets one line saying what the day is for.
- **It works without an AI.** The questions, the suggestions and the first draft all come from Planner's own rules (`src/server/yearSteps.ts` and `yearDraft.ts`). Claude reads the same questions and saves through the same rules. Every suggestion says which answer or calendar date it came from.
- **Limits are real and have slack** (`src/server/yearLimits.ts`). Open time is your waking hours minus shifts, events and days off. A shift counts even if you've set Planner to ignore it so short tasks fit inside. Everyday tasks come out of that, and half of what's left stays empty. No more than two areas are on Push at once. You can change all of these. When something doesn't fit, Planner says so and offers to make it smaller, finish it later or let it go.
- **Nothing goes on your calendar without a yes.** Only booking a first step or adding time off creates events, and both need `onCalendar: true`.
- **On an ordinary day** `get_agenda` carries one line, such as "Today is for: Raised beds · 1 h at 7 PM." Link a task to a goal with `goal` on `create_task` or `update_task`; the scheduler then uses your waking hours and stays inside that area's pace. Due dates still come first.

| Route | Does |
|---|---|
| `GET /api/year/:year` | The whole plan, the next question, and the limits |
| `GET /api/year/:year/question?key=` | One question again, for going back to a skipped one |
| `POST /api/year/:year/changes` | `{ changes, sentAt? }`: small changes, each saved or explained on its own. Safe to send twice; the newest answer to a question wins |
| `POST /api/year/:year/draft` | `{ lighter }` for a lighter pace, or `{ check: { hours, … } }` for "would this fit?". Saves nothing |
| `PUT /api/year/:year/dates` | All-day and multi-day events, from the device that syncs your calendar. With Google connected, Planner reads them itself once a day |
| `POST /api/year/cards/:id` | `book`, `move` or `skip` today's suggested step |

`/api/state` only gains a small `year` (today's line, one card, the week's focus and goal names), and the plan is part of every export and backup.

## Works with Chalk

[Chalk](https://github.com/Sidebyrner/chalk-fitness) is a climbing and lifting app for iPhone and Mac with its own MCP server. Planner holds the calendar and Chalk holds the training. Neither app calls the other: Claude is connected to both and keeps them in step.

```
                 ┌──────────────────────────┐
                 │          Claude          │
                 └──────┬────────────┬──────┘
               MCP      │            │      MCP
     ┌──────────────────▼───┐    ┌───▼────────────────────┐
     │       Planner        │    │         Chalk          │
     │ shifts, tasks, free  │    │ plan, sessions, logs,  │
     │ time, booked blocks  │    │ recovery, consistency  │
     └──────────────────────┘    └────────────────────────┘
```

Planning a week of training:

1. Claude reads the week's sessions from Chalk and your shifts and free time from Planner (`get_agenda`, `find_free_slots`).
2. It books each workout as an event here (`create_event`), around work and your other blocks.
3. It calls Chalk's `schedule_session` with the same start, end and the Planner event id, and the phone reminds you from that time.
4. When a shift moves, Claude moves the block here (`update_event`) and the session in Chalk together.

The workout shows up on your calendar, in Google Calendar if it is connected, and in Chalk, and all three point to the same block. Connect both MCP servers to the same Claude to use them together.

## Sync with the iOS and macOS apps

The native apps (in progress, see `docs/apple-and-proxmox-plan.md`) sign in with `Authorization: Bearer <DEVICE_TOKEN>` and call the same `/api` endpoints as the web app, plus one more:

`PUT /api/device/events` with `{ from, to, events, blockChanges? }`

- `events`: every event on the device's calendars in the window, except the "Planner" calendar the app writes task blocks into. Each has `externalId` (one per occurrence for recurring events), `title`, `startAt`, `endAt`, and optional `notes` and `allDay`. This replaces the previous mirror for the window, so the scheduler plans around real busy time. Mirrored events are read-only in Planner.
- `blockChanges`: events Planner wrote to Apple Calendar (task blocks and events created in Planner) that the user moved (`{ id, startAt, endAt }`) or deleted (`{ id, deleted: true }`) since the last sync.
- `device`: `{ id, name }` of the sending device. Only one device is the calendar bridge: another device gets `409` with `code: "other_bridge"` until the bridge has been quiet for two days, or it sends `takeOver: true` (the app's **Use This Device**).
- Response: `{ upserted, removed, blocks, rejected }`, where `blocks` are all events created in Planner in the window (task blocks and plain events) as the server now has them; the app makes its "Planner" calendar match.

Google Calendar and a device bridge are never used together, so events don't appear twice: while Google is connected the endpoint answers `409` with `code: "google_connected"`, and connecting Google drops the device's mirrored events.

## Connect Google Calendar

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Google Calendar API**.
2. Configure the OAuth consent screen (External, add yourself as a test user), with the scope `https://www.googleapis.com/auth/calendar.events`.
3. Create an **OAuth client ID** of type *Web application*. Add the redirect URI `<PUBLIC_URL>/api/google/callback`, for example `http://localhost:8787/api/google/callback`.
4. Put the client ID and secret in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, restart, then open Settings and choose **Connect Google Calendar**.

Planner syncs your primary calendar, from two weeks back to sixty days ahead. The server pulls every five minutes in the background and when you press **Sync now**; changes made in Planner are written to Google immediately. If Google is unreachable, your change is kept locally and a banner tells you.

While the consent screen is in "Testing" mode, Google expires the connection after seven days. Publish the app (no review is needed for personal use with your own account) to keep it connected.

## Gmail inbox and replies to follow-ups

The iPhone and Mac apps have an **Inbox** tab: your Gmail inbox from the last 30 days (the Primary tab if you use Gmail's tabs; Promotions, Social, Updates and Forums are left out), grouped by person like Messages. You can read, reply, mark read, archive, and turn an email into a task or a "waiting on them" follow-up. People you're waiting on stay on top, and Planner marks a follow-up **Replied** (with the start of their email) when they write back. Replying to someone you're waiting on counts as chasing them: the follow-up moves two days on. It's separate from Google Calendar, so connecting it doesn't change where your calendar comes from.

1. In the same Google Cloud project, enable the **Gmail API** and add the scopes `https://www.googleapis.com/auth/gmail.modify` and `https://www.googleapis.com/auth/gmail.send` to the consent screen. Gmail uses the same client ID, secret and redirect URI as Calendar.
2. In the app, open **Inbox** and tap **Connect Gmail** (or use **Connect Gmail** in the web app's Settings). Google's sign-in sheet opens and brings you back to the app.

While the Google consent screen is in **Testing**, only its test users can connect and the connection lasts 7 days; publish it (Google Auth Platform › Audience › **Publish app**, after filling in the app name and contact emails on **Branding**) to keep it. Google then shows "Google hasn't verified this app" when you connect: choose **Advanced › Go to …** — it's your own app.

### Email to tasks

- **Star an email in Gmail** (on any device, however old the email), or give it the label **Planner**, and within two minutes Planner makes it a task: the subject as the title, who sent it and the start of the email in the notes, the sender as the contact, and an **Email** link back to the thread. Planner follows Gmail's history of stars and labels being added, so it sees exactly what you flagged since it last looked.
- **Everything already starred** when Gmail is first connected comes in once, as tasks in the **Starred email** project (⭐). That project keeps to its own hours and has none, so Plan never books its tasks: they wait there until triaged. Triage them with Claude (the **triage_starred** prompt) or by hand: give a task a real project to schedule it, mark it done, make it a follow-up, or **Keep email, no task**.
- **Finishing or dropping** a task made from an email takes the star (and Planner label) off and files the email under the label **Kept**, so emails that were worth starring stay easy to find. The email stays in your inbox. Rename the label, or clear it to stop filing, in Settings (web: Settings › Gmail). Turn capture by star or by label off there too (apps: Settings › Email to tasks).
- **Make task** on a thread (web Inbox, or the apps' conversation view) opens a sheet with the title, project, priority, estimate, due date and notes filled in from the email, an option to make it a "waiting on them" follow-up instead, and **Book time for it now**. A task made from an email has **Open email** (in Planner) and the Gmail link.

### Claude and your email, with no API charges

Claude works on your inbox through Planner's MCP endpoint, on your Claude plan (no Anthropic API key, nothing billed per call): `list_inbox` (filters: unread, flagged, untasked, needs_reply), `read_email_thread`, `email_to_task` (Claude fills in an action title, due date, estimate, priority, project and steps from what it read), `create_email_draft` (saves a reply as a Gmail draft for you to send), `keep_email` (unstar, file under Kept, no task), `flag_email`, `archive_email`, and `reply_to_email` (sends; Claude is told to get your yes first). The prompts **emails_to_tasks**, **triage_inbox** and **triage_starred** (works through the Starred email backlog in batches: task, done, waiting or keep) run the whole pass. `list_tasks` takes `source: "gmail"` and `limit`/`offset` for long lists.

To have Claude do it every day, set up a scheduled task in Claude (claude.ai or the Claude app: Scheduled tasks; or Claude Code: `/schedule`) with the Planner connector and an instruction like: *"Run Planner's emails_to_tasks: turn email that needs doing into tasks with dates and estimates, and save reply drafts. Don't send anything."* It runs on your plan's usage, like any other conversation.

A connection made before replies were added is read-only; the Inbox offers **Reconnect Gmail** to upgrade it. Planner checks for replies every ten minutes and when you open the app, for follow-ups that have the person's email address. Text messages can't be read by any app on iOS, so replies by text still need a tap on **Got it**.

## Host it

Any host that runs a Docker container with a persistent disk works. For Fly.io:

```bash
fly launch --no-deploy --copy-config
```

```bash
fly volumes create planner_data --size 1
```

```bash
fly secrets set APP_PASSWORD=... MCP_TOKEN=... SESSION_SECRET=... PUBLIC_URL=https://YOUR-APP.fly.dev
```

```bash
fly deploy
```

Generate the token and secret with `openssl rand -base64 32`. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` the same way, and register `https://YOUR-APP.fly.dev/api/google/callback` as a redirect URI.

In production the server refuses to start without `APP_PASSWORD`, `MCP_TOKEN` and `SESSION_SECRET`. Keep it to a single machine: the database is one file on one volume.

Security: web sign-ins are kept on the server (Settings › Access lists them and can sign any out; signing out ends the session for good). The iPhone and Mac apps can each have their own device token from Settings › Access instead of sharing `DEVICE_TOKEN`. Google and Gmail tokens are sealed in the database with a key derived from `SESSION_SECRET`, so changing that secret means reconnecting Google. Every response carries a strict content security policy and no-framing headers. Requests that arrive through Tailscale Funnel (marked by its `Tailscale-Funnel-Request` header) only reach `/mcp` and its sign-in pages; everything else answers 404 even if the Funnel is set up too widely.

### Backups and export

The server copies its database once a night (between 02:00 and 06:00 server time, or straight away if the newest copy is more than 30 hours old) with SQLite's `VACUUM INTO`, which is safe while the app is running. Copies are named `planner-2026-11-29T031500Z.db`. Each is a full copy, Google and Gmail refresh tokens included, so they are written readable by the server's user only (mode 600); treat them like `/etc/planner.env`.

- `BACKUP_DIR`: where copies go. Default: a `backups/` folder next to `DATABASE_PATH` (on Proxmox, `/var/lib/planner/backups`). Put it on a different disk, or sync it off the machine, if you want it to survive losing that disk. With the systemd unit, a folder outside `/var/lib/planner` also needs adding to `ReadWritePaths`.
- `BACKUP_KEEP`: how many copies to keep (default 14). Older ones are deleted.

To restore one, stop the server, replace `DATABASE_PATH` with the copy (and delete any `planner.db-wal` and `planner.db-shm` beside it), and start it again.

Database changes run once each when the server starts and only add columns and tables, so an older build still opens a newer database. One thing to do before going back to a build from before the `someday` status: move parked tasks back to the open list, because the older build and older app treat a status they don't know as open and would start scheduling them.

```bash
sqlite3 "$DATABASE_PATH" "UPDATE tasks SET status='todo' WHERE status='someday'"
```

Three endpoints, behind the same sign-in as the rest of `/api`:

- `GET /api/export`: everything as one JSON file (tasks, their notes, events, projects and their journals as database rows, plus settings). Google and Gmail tokens and sign-in state are left out, so after moving to a new server you connect Google again. The web app's Settings has an **Export data** link to it.
- `POST /api/import`: loads an export (sent as the JSON body) into an empty Planner. If there are already tasks, events or projects it refuses with 409; add `?replace=true` to wipe them and load the export instead. All or nothing.
- `POST /api/backup`: takes a database copy now and returns its file name.

```bash
curl -b cookies.txt https://YOUR-HOST/api/export -o planner-export.json
```

```bash
curl -b cookies.txt -H 'content-type: application/json' --data-binary @planner-export.json 'https://YOUR-HOST/api/import?replace=true'
```

Sign in first to get the cookie (`curl -c cookies.txt -H 'content-type: application/json' -d '{"password":"..."}' https://YOUR-HOST/api/login`).

### Self-hosted on Proxmox with Tailscale

The running instance lives in an unprivileged Debian 12 LXC (container 109, `planner`) on a Proxmox host:

- Code in `/opt/planner`, owned by the `planner` system user; database in `/var/lib/planner/planner.db`.
- Config and secrets in `/etc/planner.env` (root, mode 600): `NODE_ENV`, `HOST=127.0.0.1`, `PORT`, `PUBLIC_URL`, `MCP_PUBLIC_URL`, `DATABASE_PATH`, `APP_PASSWORD`, `MCP_TOKEN`, `DEVICE_TOKEN`, `SESSION_SECRET`.
- systemd unit from `deploy/planner.service`. Update with `/opt/planner/deploy/update.sh` (pull, build, restart).
- Tailscale in the container, with two front doors:
  - `https://<host>.<tailnet>.ts.net:8443`: the web app and `/api`, tailnet only (`tailscale serve --https=8443`). This is `PUBLIC_URL`, the Google sign-in redirect and the address the iOS and macOS apps use.
  - `https://<host>.<tailnet>.ts.net/mcp`: public through Tailscale Funnel on port 443, `/mcp` only, so claude.ai connectors (which call from Anthropic's cloud) can reach it. Every other path is 404 there (the app enforces this too), and `/mcp` needs a token. This is `MCP_PUBLIC_URL` (without the `/mcp`).
- Nightly database copies in `/var/lib/planner/backups` (see [Backups and export](#backups-and-export)), plus a nightly `vzdump` snapshot of the container on the Proxmox host.

To connect Claude with a fixed token (works as is): claude.ai → Customize → Connectors → Add custom connector, URL `https://<host>.<tailnet>.ts.net/mcp`, no sign-in, request header `Authorization: Bearer <MCP_TOKEN>`. It then works on the web and in the mobile apps.

To connect Claude by signing in instead (OAuth, with a choice of full or read-only access):

1. In `/etc/planner.env`, set `MCP_PUBLIC_URL=https://<host>.<tailnet>.ts.net` (the Funnel address, no port, no `/mcp`), then restart: `systemctl restart planner`. Leave `PUBLIC_URL` as the `:8443` address.
2. Publish the sign-in paths through the Funnel next to `/mcp`, mapped the same way as `/mcp` (`tailscale funnel status` shows how that one is set up), for example:
   `tailscale funnel --bg --set-path /oauth http://127.0.0.1:<PORT>/oauth` and
   `tailscale funnel --bg --set-path /.well-known http://127.0.0.1:<PORT>/.well-known`
3. Check from outside the tailnet that `https://<host>.<tailnet>.ts.net/.well-known/oauth-authorization-server` returns JSON whose addresses start with the Funnel address.
4. In claude.ai, remove the old connector (or edit it), add `https://<host>.<tailnet>.ts.net/mcp` with no header, and click Connect. Planner's page opens: enter your app password and choose the access. The connector then shows under Settings › Access in the web app, where it can be disconnected.

## How it is put together

```
src/shared/types.ts     shapes shared by server and UI
src/server/store.ts     SQLite (node:sqlite) tables for tasks, events, settings
src/server/scheduler.ts free-time search and block proposals (pure functions)
src/server/year.ts      Plan My Year: saving, resuming, today's line and booking
src/server/yearSteps.ts its questions, in order, and how to ask them
src/server/yearDraft.ts its first draft and suggestions, each with a reason
src/server/yearLimits.ts how much a year can hold (pure functions)
src/server/capture.ts   plain-language line -> task or event
src/server/google.ts    OAuth and two-way Google Calendar sync
src/server/device.ts    calendar mirror and block changes from the iOS/macOS apps
src/server/planner.ts   every operation; the API and MCP server both call this
src/server/api.ts       JSON API for the web app
src/server/mcp.ts       MCP tools
src/server/auth.ts      password login cookie, MCP and device bearer tokens
src/server/backup.ts    nightly VACUUM INTO copies and rotation
src/server/export.ts    JSON export and import of your data
src/web/                React UI
```

## Known limits

- One user, one Google calendar (primary).
- Recurring events are shown as individual occurrences; editing one changes only that occurrence.
- Drag and drop needs a mouse. On a phone, tap a block to change its time, and use **Plan my tasks** to schedule.
- Capture is rule-based, not an LLM. Agents connected over MCP do their own language understanding and call the structured tools.

## License

[MIT](LICENSE)

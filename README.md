# CIME — Collective Intelligence Made Easy

CIME supports independent administrators running structured collective decisions. Administrators register and verify their email, configure a decision, invite participants by URL or QR code, and monitor the existing interview, grouping, discussion, voting and collective-review process.

## Local setup

Use Node.js 22.12 or newer within the 22.x release line. From the repository root:

```bash
npm run install:all
cp backend/.env.example backend/.env
node -e "const fs=require('node:fs'),crypto=require('node:crypto'),p='backend/.env'; fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace(/^JWT_SECRET=.*$/m,'JWT_SECRET='+crypto.randomBytes(32).toString('hex')))"
```

Set your own backend `OPENAI_API_KEY` and available chat models in `backend/.env`. The application can start without a model key, but AI-assisted stages require one. Never put secrets in browser `VITE_` variables.

Start all three services in one terminal:

```bash
npm run dev
```

Press **Ctrl+C** to stop all three services, including backend workers. If a service exits, the launcher stops the others too. The launcher checks ports 4000 (or backend `PORT`), 5173, and 5174 before starting anything. If a port is occupied, it exits with an explanation and leaves the existing process alone. Code changes reload automatically. The individual `dev:backend`, `dev:frontend`, and `dev:admin` commands remain available when you need to run a service separately.

Open **http://localhost:5173**. Register an administrator account. Without SMTP in local development, the verification link is shown in the registration response and saved in `backend/data/mail/outbox.jsonl`. In production, use SMTP for automatic emails or explicitly set `CIME_MAIL_MODE=outbox` for manual delivery of links from the private server outbox. Production API responses do not expose those links. The old `setup:admin` command belongs to the legacy server and is not needed for platform accounts.

For a single local server serving compiled interfaces:

```bash
npm run build
```

Set `PUBLIC_APP_URL=http://localhost:4000` in `backend/.env`, then run `npm start` and open that address. The backend health endpoint is `/api/health`; the process workspace is served under `/admin/`.

## Existing COSS server (systemd and Podman)

The deployment at **https://coss-s02.ethz.ch/cime/** already uses two user systemd services: `cime-platform.service` runs the application container and `cime-db.service` runs PostgreSQL 16. Both services are enabled at boot, and user lingering is enabled for `arthur`, so they survive SSH logout. The public reverse proxy forwards to the application container at `127.0.0.1:18701`.

On `coss-s02`, from the updated repository, use:

```bash
npm run server:start
npm run server:status
npm run server:logs
npm run server:restart
npm run server:stop
```

`server:start` starts the existing database and platform services. Running it again leaves active services running; it does not launch a second copy. `server:restart` explicitly restarts only the platform service. `server:stop` stops the platform while leaving the database running. The services already manage crash recovery and reboot startup; no PM2 setup is needed.

These commands wrap `systemctl --user` and `journalctl --user` and must run as `arthur` on the server. They use the installed service/container configuration, without changing environment files or installing a new deployment. They do not require the host Node.js version to match the application container's Node.js version. On your Mac, continue to use `npm run dev`.

The equivalent commands work even before this repository update is copied to the server:

```bash
systemctl --user start cime-db.service cime-platform.service
systemctl --user status cime-platform.service cime-db.service --no-pager
journalctl --user -u cime-platform.service -n 100 -f
systemctl --user restart cime-platform.service
systemctl --user stop cime-platform.service
```

**Restarting does not deploy source changes.** The service runs the built `localhost/cime:production` container image. Pulling Git commits or building interfaces in the checkout does not update that image. An application update requires rebuilding/replacing the production image through the existing deployment procedure, followed by a service restart. The `server:*` commands only manage the installed services; they do not rebuild or migrate data.

**Encryption at rest.** From this version on, the platform encrypts participant data before it is stored, and in production it starts *locked* until an operator runs `npm run unlock`. The first deployment of this version on coss-s02 follows [deploy/ENCRYPTION-ROLLOUT.md](deploy/ENCRYPTION-ROLLOUT.md): inventory, backup key, safety copy, switch, verification with `npm run check:at-rest`, and backups. See [SECURITY.md](SECURITY.md).

## Running an experiment

1. From **My decisions**, first choose **Full** or **Simplified**, then create the discussion. Full CIME retains the private interviews, subgroup discussions, implementation ballots, collective review, and final vote. Simplified CIME places everyone in one shared chat, presents topics in the configured order, and runs only the final main-question ballot. The type is fixed for the discussion and copied when repeating a run; existing discussions default to Full.
2. Choose participant access: **anyone with the link**, **assigned username/password**, or **Prolific**. Configure the participant limit and optional Prolific completion URL.
3. For assigned credentials, enter one username per line, generate passwords, and download the credential CSV. Keep it private; passwords are hashed and cannot be retrieved later.
4. Open recruitment and share the invitation URL or download its QR code. Participants join a waiting room. Their private recovery code lets them reconnect without creating a second participant.
5. Use **Open process workspace** to adjust the existing prompts, models, timing and grouping controls. Save the draft before returning to the invitation page.
6. Start when the required participants have joined. Registration closes. In Full CIME, the organizer can still exclude a participant whose interview is incomplete.
7. Monitor and export results in the process workspace. **Repeat as a new run** copies configuration and prompts into fresh storage; earlier participants and results remain in the original run. Simulations use a fresh run without human participants.

For **Simplified**, configure the **Main question**, **Background context**, **CIME opening message**, and **Discussion topics** on the setup page. Give each topic its discussion question, at least two possible outcomes, and its **Discussion time (minutes)**. Fractional minutes are supported. Outcomes are examples for discussion and never become topic ballots. The facilitator introduces each topic and its options, supports discussion, and moves to the next topic when its saved deadline expires, regardless of agreement. Participants can see the current topic, options, and countdown. There are no private interviews, subgroup assignments, implementation votes, or collective-review stage.

**Dropouts.** In Participants, choose **Exclude from run** before starting or during an unfinished Full interview. The participant cannot rejoin that run. Their existing responses stay in the export, and `records.exclusions` records their ID, username, phase and exclusion time. The remaining participants can continue once all required steps are complete. Excluding the last participant interrupts the run without a decision. A missed private poll stays available for reconnection until the organizer acts.

**Final quorum.** In Final voting options, enable **Require a quorum for the final vote** and enter a percentage from 1 to 100. This is off by default. It applies to the final main-question vote in both versions. For example, 60% of seven eligible participants requires five voters. If the deadline passes with fewer votes, the report shows the totals and records no decision. The post-survey remains available.

For **Full** discussions using topic preferences, group sizes differ by at most one participant. Participants choosing every topic (or leaving no specific preference) are flexible: they fill groups, and uncovered topics go to groups with flexible participants and the fewest assigned topics. If everyone is flexible, topics are distributed across distinct tracks rather than repeated in every group; the number of tracks is limited by the available topics. Participants choosing the same specific topic are split evenly when multiple groups are needed.

If nobody selects a topic and no flexible participants are available, Full CIME waits after the private chats. **Live Room Monitoring** on the run page and **Decision Process** in the advanced workspace show an **Action needed: unselected topics** panel. Choose **Assign to a group** or **Omit from this run** for every listed topic, then press **Apply choices & start groups**. Assigned topics go to the group with the fewest topics. Omitted topics stay out of group ballots and collective review; the main-question vote remains. Choices persist across restarts, are locked once groups start, and appear in the research export alongside the original configuration. Repeating a run starts a fresh allocation review.

After the last topic, the final main-question ballot opens automatically. It uses the same default answer scale as Full CIME, or the final answer options configured by the administrator. It closes when everyone has voted or its deadline expires, including when nobody votes, and then enables the post-survey. Topic progress and deadlines survive engine/server restarts. Interrupted discussions stop advancing. The export includes the type, timed-topic configuration and progress, messages, and final votes; the report does not present discussion options as collective implementation decisions.

**Simplified settings** opens a separate workspace with the facilitator model and instructions, silence-reminder interval (0 disables reminders), and final-vote duration. These settings are saved per run, captured when it starts, locked afterwards, and copied when repeating a run. Its other pages provide the shared discussion monitor, surveys, final results, research export, and AI call logs. Full-only grouping, interview, consensus, topic-ballot, collective-review, and simulation controls are unavailable, including through direct API calls. Start Simplified runs with participants from their setup page. Full discussions retain their existing advanced workspace.

Both types use the same participant pipeline: **topic description → pre-survey → Full or Simplified CIME → post-survey**. Disabled descriptions or surveys are skipped.

Access mode and identity-verification settings lock after the first participant joins. Started runs retain their configuration. Session revocation disconnects a participant; it does not ban their identity from reconnecting. A rotated invitation invalidates the previous URL and QR code.

## Test Lab (local development only)

To try Full or Simplified CIME with several participants on one screen, run `npm run dev` and open **http://localhost:5173/test-lab** in Chrome. Sign in with a local administrator account, choose the discussion type, scenario, number of participants and topics, and click **Create test**. The Test Lab creates the run, joins the participants (Anna, Ben, Carla, …) and shows each one in its own live tile. Each tile runs on its own address (`p1.localhost`, `p2.localhost`, …), so the participants stay logged in separately. Type in a tile to act as that participant, or press **Open in tab** to give one participant a full browser tab.

The side panel starts the discussion and offers shortcuts: send a message as any participant (repeat it to simulate a dominant speaker), make everyone vote (random, same option, or split), close open votes now (Full) or move to the next topic now (Simplified), and restart with the same settings. It also shows the rooms, the Simplified topic and countdown, and every AI intervention check with its outcome and reason. Full CIME tests use short timers and rooms of at least two people. Test runs have no topic description or surveys. Restarting stops the previous test run. **Simulate discussion** lets the AI play the participants: they answer the private interview, discuss in the group rooms, vote and accept the collective review, each following an editable persona (open **Personas**). Untick **AI plays** on a tile to play that participant yourself while the others are simulated. Messages are written by the cheap model and sent through each participant's own connection, so CIME handles them like real messages, including the facilitator's replies and intervention checks. Choose Fast, Normal or Slow pacing. While **AI plays** is ticked, a tile follows its participant: it skips the introduction pop-up, opens the private interview, then the group room and the collective review, and closes vote cards and interim result pop-ups by itself. The final report stays open. The Test Lab and its shortcuts are not available in production builds.

## Experiment surveys

Before configuring the questionnaires, use **Topic description** on the experiment setup page to create the page participants read first. Enable it, give it a title, and add headings, text, bullet or numbered lists, and uploaded images. Content blocks can be reordered or removed. Images have editable descriptions for screen readers, captions, and width settings. Use **Participant preview** to review the page, then **Save topic description** to publish the draft to this run.

The participant flow is **topic description → pre-survey → CIME → post-survey**. Participants continue past the description before the pre-survey becomes available. Their progress is saved across reloads, reconnections, and server restarts. The organiser cannot start until every admitted participant has continued and completed any enabled pre-survey. Disabled descriptions or questionnaires are skipped, so existing experiments keep their current flow. Simulations skip the participant introduction.

The description locks after the first participant continues, the first survey response, or experiment start. **Repeat as a new run** copies the page and images into a fresh editable run without copying acknowledgements. The complete run export includes the page and acknowledgement timestamps. Uploaded images are stored with the run rather than loaded from third-party image hosts. The editor resizes images automatically; pages support up to eight images and 6 MB of content. The separate **CIME opening message** is shown during the decision process and does not replace this pre-survey page.

Use **Edit surveys & view responses** on the experiment setup page, or **Surveys** in the process workspace. Enable a survey before the experiment, after it, or both. Each question can collect free text, a single choice, multiple choices, or an integer scale with labelled endpoints. Questions can be required or optional.

The **Before experiment** and **After experiment** cards select independent questionnaires; the heading identifies the one you are editing. Switch between **Form editor** and **JSON editor** to edit the same questionnaire. The JSON editor supports paste, **Validate & format**, and **Copy JSON**. **Import JSON file** loads a questionnaire into the selected survey; **Download survey JSON** saves that questionnaire without participant responses. Changes are drafts until you click **Save survey changes**, which saves edits to both questionnaires.

Each questionnaire file uses `"stage": "pre"` or `"stage": "post"` to prevent importing it into the wrong slot. Questions can be nested under groups, each with a shared heading and instruction shown once; legacy flat question arrays remain importable. See the editable [pre-survey example](examples/surveys/pre-survey.json) and [post-survey example](examples/surveys/post-survey.json) for all question types and branching. Keep question IDs stable when editing conditions. Invalid JSON or conditions are rejected before saving, and switching between surveys preserves their separate JSON drafts.

To branch, set **Show this question** to an earlier question and choose the answer condition. For example, show question A when an answer **is Yes**, and question B when it **is not Yes**. Multiple selections support **includes/does not include**, and scales also support **is at least/is at most**. Conditional questions stay hidden until their source is answered; hidden answers are discarded if participants change branches. Text conditions compare the complete trimmed answer, with case preserved.

Save both surveys before inviting participants. Pre-surveys appear in the waiting room, and every admitted participant must submit before the administrator can start the experiment. Post-surveys appear after the decision completes, before the Prolific completion link. Disabled surveys add no extra step; simulated participants skip surveys.

Survey definitions lock after the first response or experiment start. **Repeat as a new run** copies the definitions into an editable fresh run without copying responses. The Surveys page shows submission counts and downloads a JSON file containing definitions, question IDs, answers, participant IDs/usernames, run IDs, and timestamps. Survey responses are also included in the complete run export. They are private research data visible to the owning administrator, not anonymous data. Participant drafts stay in that browser session until submission.

## Storage and deployment

Local development uses SQLite: `backend/data/platform.db` stores accounts, ownership and invitations, while `backend/data/runs/<run-id>/` stores each run's database, configuration, prompts and logs.

Production uses PostgreSQL 16 or newer via `DATABASE_URL`, with shared metadata in `cime_platform` and one schema per run. A separate engine process per active run isolates workflow timers, sockets and in-memory state while preserving the decision engine. Run **one platform supervisor per database**. This implementation supports many registered admins and a bounded number of simultaneous experiments; it is not an unbounded distributed worker cluster.

Production requires:

- `NODE_ENV=production`, `DATABASE_URL`, and an HTTPS `PUBLIC_APP_URL`. For account verification and password resets, configure `SMTP_URL` with a valid `MAIL_FROM`, or set `CIME_MAIL_MODE=outbox` and deliver links manually from the encrypted outbox (`npm --prefix backend run secure:read -- outbox`).
- A reverse proxy serving the same origin, forwarding WebSockets, and terminating HTTPS. Set `TRUST_PROXY_HOPS` to the trusted proxy count and `CORS_ORIGIN` to the public origin.
- Persistent `CIME_DATA_DIR` storage for prompts, settings, logs and import snapshots, even with PostgreSQL.
- A stable, private `JWT_SECRET`: it signs sessions and encrypts stored Prolific API credentials. Back it up securely with the database and data directory.
- Encryption at rest of all participant data (see [SECURITY.md](SECURITY.md)). The default `CIME_KEY_PROVIDER=unlock` starts the platform locked: unlock it after every start with `npm --prefix backend run unlock` (the first time with `-- --init`). Alternatively, use `vault` for unattended restarts. The platform refuses to run in production without keys.
- Encrypted backups to an offline key: `CIME_BACKUP_RECIPIENTS`, `CIME_BACKUP_DIR` and the daily timer in `deploy/systemd/`.

Build both frontends before starting the production backend. The server serves both builds. Do not expose engine worker ports; they bind to loopback and require an internal secret. Back up PostgreSQL and the data directory together with `npm --prefix backend run backup`, which produces one encrypted archive of both. Stop the supervisor before restoring data or importing legacy state.

Limits in `backend/.env.example` bound workers, runs, participants and model calls. Model-call budgets count attempts, including failed requests, per run and per admin per UTC day. They bound call counts, not monetary costs or token usage. Active runs restore persisted deadlines and simulation checkpoints after a restart; interrupted/archived runs do not resume.

See [the platform implementation and Prolific guide](PLATFORM.md) for integration details, migration and limitations. The existing [CIME decision-engine guide](CIME_GUIDE.md) explains the deliberation rules and advanced controls; its legacy login/storage setup has been superseded by this README.

## Verification

```bash
npm test
npm run build
```

Tests use temporary data and no external model calls. They cover account lifecycle, ownership, access modes, isolation over HTTP and WebSockets, admission freezing, reconnection, exports, restart recovery, model budgets, legacy import and Prolific verification. PostgreSQL engine tests use PGlite by default; set `TEST_DATABASE_URL` to a dedicated disposable PostgreSQL database to test the actual PostgreSQL server and platform metadata. Never use a production database for tests.

## License

[MIT](LICENSE).

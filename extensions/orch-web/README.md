# 📱 orch-web

Drive your pi background agents from your phone, over your local network.

A phone-sized front end for the inbox: see every session, watch a run stream
live, reply, queue, cancel, and start new agents. It reads the same files the
desktop inbox reads, so both stay in sync.

Optionally it also gives you a **real shell on the Mac** (see *Terminal*): a run
is not a prompt, so anything that needs a human at a terminal — a provider
re-auth, `sudo`, a TUI you want to nudge — has nowhere else to happen.

```text
Mac:    ./scripts/orch-web.sh --pair        → prints URL + 6-digit code
Phone:  open the URL, type the code         → done, add to home screen
```

## Setup (once)

```sh
cd ~/Code/pi-kit

# 1. Environment (optional — skip if your credentials live in ~/.pi/agent/auth.json):
#    launchd starts the daemon with almost no environment, so if your provider
#    needs shell env vars (API keys, custom gateway URL, proxy, or corporate CA
#    certs), capture them once from a working shell (saved mode 600):
ORCH_WEB_ENV_VARS='ANTHROPIC_API_KEY NODE_EXTRA_CA_CERTS' \
  ./scripts/orch-web-install.sh --capture-env

# 2. Install + start as a login service (survives reboot, restarts on crash):
./scripts/orch-web-install.sh
```

That's it. It listens on your LAN at port `8787` and logs to
`~/.pi/agent/orch-web.log`.

## Pair a phone

```sh
./scripts/orch-web.sh --pair
```

```text
  http://192.168.1.42:8787/
  http://YOUR-MAC.local:8787/     (survives an IP change)

  code: 482913   · valid 10 min · single use
```

Open the URL on a phone on the same wifi, type the code, then *Share → Add to
Home Screen*. The code is single-use and expires; `--pair` again to re-pair or to
invalidate the old one.

First connection triggers a macOS firewall prompt for `node` — **Allow**.

## Everyday use

| Task | How |
|---|---|
| Open a session | tap a row |
| Back to the list | `‹` top-left, or the phone's back gesture |
| Session actions | `⋯` on a row, or `⋯` in the session header |
| View tabs | Inbox · Archived · All · Hidden |
| Send | type, then tap **Send** (or Cmd/Ctrl+Enter); becomes **Queue** while that session is running |
| Newline | **Enter** in the composer |
| Dismiss the keyboard | tap anywhere in the transcript |
| See what's queued | the queue strip above the composer: **now** / **✕** per item, plus why it is waiting (see below) |
| Start an agent | **＋** in the header (prompt, directory, group, model) |
| Side chat | **↳ Side** in the session header, `⋯` → **Side chat**, `/side`, or `Ctrl+Shift+B` (branches a child session under the root parent) |
| Groups | **☰** → Groups |
| List layout (grouped / flat) | **☰** → Flat list / Group by group |
| Show / hide tool calls | **☰** → Hide tool calls (remembered per device) |
| Insert a skill | `$` — the popup opens as you type (`$graf` → `$grafana`) |
| Insert a command | `/` at the start of the message |
| Reference another session | `@` — the popup opens on the `@` itself (`@ot` → `@[<session-id>]`) |
| Terminal | **☰** → Terminal (needs `--term`) |
| Questions waiting on you | **❓ N** in the header, or **☰** → Questions |
| The host's battery | the `57%` / `⚡57%` pill in the header (green charging, red ≤20% on battery) |
| Refresh | automatic; **⟳** forces it |

### Tool calls: shown or hidden

**☰** → **Hide tool calls** removes every tool line from the transcript —
the `🔧 name path` steps between replies, and the dashed live box's
`● now doing` line, which is the one you most want gone on a small screen.
There is no middle state: a call is drawn, or it is not. A tool block here is
already a one-line summary, so a half-open state would cost more taps than it
saves.

It also folds the steps together. Every step of a turn is its own assistant
message on the wire, so a run that calls five tools arrives as five messages and
would otherwise draw five boxes each headed **agent** — a column of labels with
nothing under them once the tool lines are gone. With tools hidden, the steps of
a turn share one **agent** heading and are drawn as one block of reply text, and
a step that did nothing but call a tool is not drawn at all. The turn's **final
answer** still stands on its own below it.

The choice is remembered per device, and it is display-only: the daemon sends
tool calls either way and only the browser skips drawing them. A running
session still shows its reply text streaming, so hiding the steps never makes
it look stalled.

### List layout: grouped or flat

The **☰** menu flips the list between sections per group and one flat run of
rows with the group named on each row. It is not a phone-only setting: the
choice is written to `inbox-groups.json`'s `layout`, the same field the TUI's
`s` key toggles on **All groups**, so the two front ends show the same list.
Either one flips it for both, and the phone re-reads it on every refresh.
Pinned rows sort first in both layouts, matching the TUI's `★ PINNED`
partition.

### The host battery

The list header carries the Mac's own battery as a small pill — `⚡57%` while
charging, `57%` otherwise, red once it is at 20% or below and not charging. It
is there because the laptop is what runs the daemon: a battery that dies takes
queued runs with it, and the phone is the screen you are already looking at.

It comes from `GET /api/battery`, which runs `pmset -g batt` on the daemon's
host and caches the answer for 30s, so the 4s list poll does not spawn a process
per tick. Hovering (on a desktop) gives the full state and the estimate —
`18% · on battery · 43m left`. A machine with no battery answers `battery:
null` and the pill hides itself; a `pmset` that is missing, sandboxed or slow
fails the same quiet way, because a header trinket must never be the reason a
phone page errors.

### The status dot

Each row has one coloured dot on the left, and it is a plain circle rather than
the TUI's glyphs. It answers a single question: is there anything here for you?

| Dot | Meaning |
|---|---|
| yellow, pulsing | Running now — the agent's own record, or another live pi |
| dim yellow | Queued behind another run (see *Why a message queues*) |
| green | Finished and waiting on you |
| purple | Unread — not looked at since it last finished or failed |
| red | Errored, or the run was cut off partway (process died mid-turn) |
| grey | Aborted, or no messages yet |

Those states can collide, and the dot rules all have the same CSS specificity,
so which colour wins is deliberately the order they are written in, least urgent
to most:

```text
your-turn / aborted  <  unread  <  working / queued  <  error / stalled
```

Purple beats green because green reads as "nothing to do", which is the one
thing an unread session is not. A live run still beats unread, since yellow is
what tells you it is moving without you. Red stays last: an error is the one
state that must not be quietened by "you have not read this yet".

Unread means the session finished or failed after you last looked at it. Opening
it marks it read, and so does the TUI's `v` peek or watching it finish in a
window you are attached to. **Mark read / unread** toggles it by hand: marking
unread keeps the purple dot even once the session is genuinely green, until you
next open it. The two front ends share the same `seenAt` / `unreadAt` in
`~/.pi/agent/inbox.json`, so reading on the phone clears it on the desktop
too — unlike the TUI, the phone has no separate `•` beside the title, since
the dot already occupies that glance slot.

The dot is a glance, not the only signal. The row's meta line spells the same
state out in words (working, queued, your turn, error, stalled, aborted) next
to its age, then the group in the flat layout, `archived`, and the model. A row
with messages queued also gets a `N⏳` pill on the right, and one running right
now a `●` pill.

Other markers live in the title itself: `★` pinned, `⊘` hidden, and
`▸ 3` / `▾ 3` on a parent with delegated workers — tap that chip and the
family folds out without the session opening.

### Why a message queues

The composer says **Queue** instead of **Send** for three different reasons, and
the queue strip names which one. Only the first is about capacity:

| Queue strip says | Meaning |
|---|---|
| `queued (1) — after this run` | This session's own run is still in flight. Normal. |
| `queued (1) — waiting for a free slot` | All `PI_INBOX_MAX_AGENTS` slots are busy. Rarely what you hit. |
| `queued (1) — another pi is running it` | A different live pi process holds this session. It runs when that process finishes. |

Rows carry this as `queueReason` (`running` / `slot` / `writer`), so the phone
never claims "no free agent slot" for something capacity cannot fix. A live
record whose pid is gone is treated as finished and deleted, not trusted
because this daemon happened to spawn it — that stale record used to make an
idle session read as busy for up to five minutes.

### Composer completions

The phone offers the same three insertions the TUI does, and they mean the same
thing because the same extensions expand them on the request side:

| Token | What it does | Expanded by |
|---|---|---|
| `$skill-name` | inline skill invocation, anywhere in the sentence | `inline-skills` |
| `@[<session-id>]` | quotes that session's transcript into the request | `session-mention` |
| `/skill:name args` | the portable skill form; works in any mode | pi itself |
| `/command` | listed for parity, but pi-kit's handlers need a TUI, so they are inert in a background run | — |

Every trigger is just the prefix character: type `$`, `/` or `@` and the list
opens. There are no insert buttons on the composer — the characters are one key
each on a real keyboard, and a phone keyboard reaches them in the same place.

Sessions are filtered from the popup, because the raw triggers are the TUI's and
they are awkward on glass: a plain `@` lists every active session (`@[` still
works and means the same thing), and the dropdown in the popup header switches
to archived sessions only, this session's group, that group plus archived, or
any group by name — without retyping the token. Picking a row always inserts the
full `@[<session-id>]` form, whatever the filter. Up/Down/Tab/Enter move and
accept, Escape dismisses, and the group picker is the only control that steals
focus.

The new-agent prompt (header **＋**) offers the same list, since its prompt is
expanded by the same extensions on the request side.

### Session actions

Every row's `⋯` opens the same set the inbox list has on its keys:

| Action | Notes |
|---|---|
| Open | |
| Open parent | Shown on delegated workers / side chats; tapping the header's `↳ subagent` pill does the same |
| Rename | A running agent applies it on its next turn. **Suggest a name** is in the same sheet |
| Change model | `enabledModels` from `settings.json`, then a thinking level |
| Side chat | Branches a `"New sidechat"` child under the root parent (inherits group + model, `wake: false`); from a side chat, branches from its parent's history |
| Clone | A working agent is cut *before* its active prompt |
| Move to group | includes "New group…" |
| Pin / unpin | |
| Mark read / unread | unread rides the status dot; see above |
| Archive / unarchive | |
| Hide / unhide | manual filing; shows under **Hidden** |
| Cancel run | |

Desktop-only: **takeover**, **peek**, and **moving a session's directory**.
Takeover hands a live session to a terminal window, which a phone has no
equivalent of; the other two are file-relocation actions that want a
filesystem picker.

**Suggest a name** in the rename sheet (`POST /api/rename/suggest`) is one cheap
model call over the session's own transcript, the same implementation the
terminal's `ctrl+s`-inside-the-box uses, driven by
`~/.pi/agent/session-title.json`. It only fills the box: nothing is written until
you save, and a failed suggestion leaves the existing name alone. The daemon
reads the model and thinking level from that config and falls back to the model
recorded in the session file, since it has no live session to inherit from.

## Questions

An unattended job that needs a decision raises a question and parks. The phone
shows the same records the TUI's `/questions` list does — they come from the
same store (`lib/questions.ts`), so the two fronts can never disagree about what
is open, and an answer from either one lands in the record the producer polls.

A **❓ N** button appears in the header when anything is open and disappears at
zero — in the list header and in a session's header, since a question can be
raised while you are mid-transcript and the session overlay covers the list.
Tapping it opens a full screen with one card per question: which producer asked,
the decision, why it matters, the context, the options with their trade-offs,
and the recommended pick. Tap an option to answer with it, or **Answer in my own
words…** for anything the options do not cover — free text is always offered,
because a question may list no options at all.

Answered questions flip to ✓ and linger for the retention window
(`JIRA_AUTOPILOT_QUESTION_RETENTION_MS`, default 1 hour) so you can see what you
just decided, then disappear.

Answering a question is what *kicks the next run*: the producer reads the record
on its next tick. So the answer has to be complete, not a note to self — there
is no human on the other end to interpret it.

### Talk it through in a session

Many questions are not closable from a card: they need an argument, a look at
the diff, or a clarification the card cannot supply. **Talk it through in a
session…** starts a background session about that one question and opens it, the
same thing `s` does in the TUI's `/questions` list (`POST /api/questions/discuss`).
The first message is the whole question — decision, why, context, every option
with its trade-off, and the unattended recommendation — unclipped, plus the
exact `source` and `key`. Starting the session is itself the decision to handle
the question there, so the record closes as `discussing` at that moment and the
job that asked stands down: it decides nothing, logs nothing, and does not
re-ask. The discussion — and any record of what you settled on — belongs to the
session you are now in.

`discussing` is deliberately not `answered`. An answered approval question
authorises a real, public, unretractable APPROVE, and taking a question into a
session is not a sign-off; `approve.py` refuses `discussing` for exactly that
reason. Nothing reads a closed record's answer either, and the record is deleted
on the retention timer, so there is nothing to write back.

Both front ends build that first message from **one** function
(`discussionSeed()` in `lib/questions.ts`). Keeping the seed in the shared store
rather than in each front end is deliberate: a seed that drifted would quietly
change what the agent is told.

An already-answered question offers no such button, and the route refuses one —
there is nothing left to discuss, and spawning a session is a side effect that
must not happen for a question nobody is waiting on.

## Final answer

The last message of a run — the one the model finished on its own without
asking for another tool — is drawn as a raised card with an accent edge and a
`▼ FINAL ANSWER` label, instead of blending into the tool steps above it.

Nothing is tracked separately for this: the daemon reads each message's own
`stopReason` out of the transcript, so the same message is marked the same way
after a reload, on a historical session, and by the TUI's own
`final-answer-divider` extension. A run that errored or was aborted has no
final answer to mark.

### The answer is never drawn twice

The phone shows two renderings of a run: the transcript read out of the session
file, and the dashed live box under it holding whatever the run is doing right
now. Both are rebuilt independently, every tick, so the same step can briefly
appear in both.

Two rules keep it to one copy. A step leaves the live box as soon as the
transcript can show it: the trim matches on the message's own timestamp or the
tool call's id — the same values the file entry carries — and never on text,
because the same command legitimately runs twice. And when a run settles its
live items are dropped altogether, because by then every message is in the file
the transcript is drawn from.

Hiding tool calls does not change any of this; it only stops the drawing.

## Managing the daemon

```sh
./scripts/orch-web-install.sh --status
./scripts/orch-web-install.sh --remove
launchctl kickstart -k gui/$(id -u)/dev.pi.orch-web    # restart
tail -f ~/.pi/agent/orch-web.log
```

Or skip launchd and run it in the foreground: `./scripts/orch-web.sh`.

Config: `ORCH_WEB_HOST` (default: first LAN IPv4), `ORCH_WEB_PORT` (default
`8787`), `ORCH_WEB_TOKEN`, `ORCH_WEB_HOSTS`.

## Terminal (opt-in)

A real PTY on the Mac, in the browser, from `☰` → **Terminal**. Sized for a
phone: a key bar for `esc`/`tab`/`ctrl`/arrows, attach-don't-duplicate, and a
resume buffer so a reconnect (or a phone that slept) replays what it missed.

```sh
./scripts/orch-web-install.sh --term     # install node-pty + enable, then restart
./scripts/orch-web-install.sh --no-term  # turn it off again
```

`--term` does two things and `--no-term` undoes the second:

1. `npm install node-pty` into `~/.pi/agent/orch-web-deps`. It cannot live in
   this checkout — `node_modules` here is symlinks into the pi install, and a
   plain `npm install` would replace them. The prebuilt binaries also ship
   without the execute bit; `--term` fixes that, because node-pty spawns its
   helper through `posix_spawnp` and fails on every open otherwise.
2. `ORCH_WEB_ALLOW_TERM=1` in `~/.pi/agent/orch-web.env`.

The flag is the whole security story: the bearer token already spawns pi runs,
but a PTY makes "the token is a shell on the Mac" literal, so it is **off unless
you ask for it**. What is enforced either way:

| | |
|---|---|
| One shell | a second open attaches to the live one; `⟳` is the explicit restart |
| Idle reap | killed 10 min after the last viewer detaches; 8 h hard cap |
| Scrollback | 512 KB ring, bounded, replayed by sequence number |
| Audit | every open/attach/close is a `[orch-web]` log line with the remote address |
| Shutdown | a restart kills the shell and ends the stream, so nothing is orphaned |
| No token in the shell | `ORCH_WEB_TOKEN` is stripped from the child environment, so `echo $ORCH_WEB_TOKEN` stays empty and rotating the token file still revokes |
| No framing | `X-Frame-Options: DENY` plus a self-only CSP on the served pages |
| Gate | same bearer token and `Host` check as every other route; `/vendor/` is a fixed file list |

`ORCH_WEB_TERM_CMD` pins the shell to one command (default: `$SHELL -l`) — useful
for a terminal that only ever does one thing. `ORCH_WEB_TERM_CWD` sets its
working directory.

Two honest limits: **`sudo` still prompts** (it wants a terminal on the console,
not a pty over the network — use `sudo -S` with a password if you must), and a
phone keyboard has no `Ctrl`-anything without the key bar.

## MCP tools work

An MCP server that authenticates with a bearer token works from a phone-spawned
agent, with nothing extra to do: the adapter reads the token at request time, so
rotation is someone else's problem.

Two caveats:

- **Interactive auth won't work.** A server that needs a browser prompt (an OAuth
  flow, an SSO dialog) cannot show it to a detached child, so that tool fails
  from the phone while it works in your terminal.
- **Check the token is readable after a fresh boot.** If your setup keeps
  credentials in a volatile location, the first send after a reboot may fail
  with an auth error until you refresh them. `~/.pi/agent/orch-web.log` says so.

## Troubleshooting

**"Sent" but nothing happens.** The message was accepted; the child pi died.
The log now says why:

```sh
grep -a 'orch-web\]' ~/.pi/agent/orch-web.log | tail -5
```

- `event: "send"` with `recordState: "working"` and a `pid` → it is running.
- `event: "agent-finished"` with `state: "error"` → the error names the cause.
  Auth errors mean re-run `--capture-env` with the right variables.

**Phone can't reach it.** Check, in order: same wifi (not guest, not VPN), the
macOS firewall prompt was allowed, and `--pair` didn't warn that nothing is
listening. The `.local` hostname usually works when the IP changed.

**Forgot the token / new phone.** `./scripts/orch-web.sh --pair`. To revoke every
paired phone: rewrite or delete `~/.pi/agent/orch-web-token`, restart the daemon.

**Empty "working" box.** Fixed — a run owned by another process is now read from
its event file. If you see it, the daemon is running old code: restart it.

**"Suggest a name" says `model <provider>/<id> not found`.** The daemon builds
its own model runtime, which only knows pi's built-in providers; a provider that
comes from an extension has to be registered into it. The daemon loads every
`*-provider.ts` in `~/.pi/agent/extensions/`, so check the log for a load
failure:

```sh
grep -a 'provider-extension-failed' ~/.pi/agent/orch-web.log | tail -1
```

No line means it loaded but the model id is wrong; a line names the file and the
error. Also confirm the session-title config names a reachable model — a config
with `"model": ""` falls back to the model recorded in that session's file, so a
session that never set one has nothing to inherit.

**Terminal says "off" or "node-pty is not installed".** `--term` was never run,
or the daemon has not restarted since. Check with:

```sh
grep -a 'term-ready' ~/.pi/agent/orch-web.log | tail -1
```

`{"allowed":true,"ready":true}` is what you want. `ready:false` names the load
error; the usual cause is a `node-pty` install without the execute bit on
`spawn-helper`, which `--term` fixes.

**Terminal types nothing.** Half-typed keystrokes are batched for ~30 ms, so a
dead stream looks the same as a slow one: check the SSE line in the log
(`term-attach`) and reload the page. A shell reaped for idleness says so on the
client and offers a new one.

## Files

```
extensions/orch-web/
  cli.ts                        entry: token, --pair, bind address
  server.ts                     HTTP + SSE, row/transcript model, actions
  terminal.ts                   PTY host: ring buffer, resume, reap (opt-in)
  public/index.html             the whole client (no build, no framework)
  public/terminal.html          the terminal client (xterm.js, still no build)
  public/vendor/                vendored xterm.js / addon-fit.js / xterm.css
  server.test.ts                tests: tail parsing, live items, hide, models, battery
  questions.test.ts             tests: the question store over HTTP-facing helpers
  client.test.ts                tests: the static contract of public/index.html
  terminal.test.ts              tests: ring, resume, replace, reap, off-by-default
lib/session-clone.ts            clone a session file (shared with the inbox)
scripts/orch-web.sh             launcher (resolves pi's node_modules)
scripts/orch-web-install.sh     launchd install / --capture-env / --term
```

Runtime state, all under `~/.pi/agent/`:

| File | What |
|---|---|
| `orch-web-token` | bearer token (0600); the phone's credential |
| `orch-web-pair.json` | current pairing code, single use |
| `orch-web.env` | captured child environment (0600) |
| `orch-web.log` | daemon log |

## Rules it has to respect

1. **One writer per session.** A live TUI turn and a background run must never
   append to one JSONL at once. Prompts go through `sendToAgent`/`spawnAgent`,
   which queue while a run is in flight; `working` is reported from
   `inbox-live/` rather than raced.
2. **Prompts go on stdin**, never argv — a prompt starting with `@` is otherwise
   expanded as a file mention and the child dies before it runs.
3. **Header-only scans.** `SessionManager.listAll()` full-parses every session;
   ~200 files makes that over a second per refresh. Only first lines are read,
   with bounded caches keyed on mtime+size.
4. **The token is a shell on the Mac.** Bind to the LAN address only, reject
   unknown `Host` headers, and require the bearer token on every `/api/` route.
   Never hand that token to a child: a shell that can `echo` it outlives the
   rotation you did to revoke it.
5. **A PTY has to be asked for.** `ORCH_WEB_ALLOW_TERM=1` or no terminal; it is
   never a default, and it never weakens 1–4. One shell at a time, reaped when
   detached, everything audited.

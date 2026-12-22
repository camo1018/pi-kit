# pi-kit

Extensions and skills for [pi](https://pi.dev), packaged as a pi package.

## Install

**Requirements:** [pi](https://pi.dev) 0.99+ and Node 18+ (for the selector helper).
`voice` and `notify` need macOS (afplay/osascript); everything else is cross-platform.

```bash
pi install git:github.com/camo1018/pi-kit
```

That installs everything. To **pick extensions** — pi-kit is modular, you don't
have to load all of it:

```bash
git clone https://github.com/camo1018/pi-kit ~/Code/pi-kit
cd ~/Code/pi-kit
./install.sh --extensions inbox,plan-mode
```

`install.sh` registers the package with pi (from the clone, so edits apply on
`/reload`), records your selection, and seeds default config files — never
overwriting existing ones. Re-run it to change the selection:

```bash
~/Code/pi-kit/install.sh --list                    # names, one per line
~/Code/pi-kit/install.sh --extensions all          # back to everything
~/Code/pi-kit/install.sh --extensions "inbox,plan-mode,voice" --voice
```

When filtering, select both `click-copy` and `md-fence-render` for clickable
code blocks. `snippet-copy` is independent and provides `/cc` plus
`ctrl+shift+y`; it can be enabled with or without click-to-copy.

- `--voice` installs sox + whisper-cpp and downloads the dictation models
  (~500 MB) into `~/.pi/agent/voice/models/`.
- `--no-config` skips seeding `~/.pi/agent/keybindings.json`,
  `notify.json`, and the notification sound.
- The selection is stored as pi's native object-form package entry in
  `~/.pi/agent/settings.json`, so `pi config` (interactive resource toggles)
  keeps working on top of it.

**Skills** (in addition to `parallel` and `orchestrate` below, the Google
Workspace skills use a `gdrive` MCP server via `pi-mcp-adapter`):

| Skill | Notes |
|---|---|
| `parallel` / `orchestrate` | Worker delegation via `session-workers` (no MCP required) |
| `google-drive` | `gdrive` MCP: search, read, and edit Docs/Sheets/Slides |
| `google-doc-style` | Formatting and editing conventions used with `google-drive` |
| `google-slides-diagram` | `gdrive` MCP: editable Slides diagrams; Doc embed only at supported targets |
| `gdoc-comment-address` | Anchored feedback, verified edits, and `[ai]` replies via `gdrive` |

When any Google Workspace skill is enabled, `install.sh` also installs
`pi-mcp-adapter` if it is not already configured. Configure your `gdrive` MCP
server in `~/.pi/agent/mcp-adapter.json`. To pick which skills to load (or skip
the MCP skills entirely):

```bash
./install.sh --extensions all --skills parallel,orchestrate
./install.sh --extensions all --skills none
```

### What install.sh seeds

| File | Effect |
|---|---|
| `~/.pi/agent/keybindings.json` | `cmd/ctrl+enter` submits, `enter` inserts a newline |
| `~/.pi/agent/notify.json` | notifications on (sound: `assets/sounds/bork.m4a`, a real dog's bark) |
| `~/.pi/agent/session-title.json` | auto-title settings; both model and thinking level default to inherit (see below) |
| `~/.pi/agent/sounds/bork.m4a` | the sound file itself |

If you don't want the keybinding change, delete `tui.input.newLine` from your
`keybindings.json` after install (or use `--no-config` and configure manually).

### Verify

```bash
pi list                    # pi-kit appears under "User packages"
pi --help                  # --orchestrator appears when inbox is loaded
```

Then inside pi, run `/reload` (or restart) and try `/orchestrator` (inbox),
`/plan`, `/notify`… `/compat` shows the internals-compatibility report.

### Update / uninstall

```bash
pi update --extension git:github.com/camo1018/pi-kit   # update the checkout
~/Code/pi-kit/install.sh                               # re-seed / refresh selection
pi remove git:github.com/camo1018/pi-kit               # uninstall
```

For a cloned install, `git pull` is equivalent to `pi update --extension`.

## Extensions

| Extension | What it does |
|---|---|
| `inbox/` + `lib/inbox-agents.ts` | Orchestrator mode (`pi --orchestrator`, `ctrl+q`): session inbox, background agents, attach/takeover, and per-session transcript bookmarks (`ctrl+b`, also `ctrl+shift+b`). ⚠️ [docs + internals](extensions/inbox/README.md) |
| `group-memory/` | Share bigbrain memories by inbox group; automatic task-aware recall and group tags on foreground/background writes. [docs](extensions/group-memory/README.md) |
| `session-workers/` | Let an agent delegate parallel work to persistent inbox sessions, collect results, and exchange shared team notes. [docs](extensions/session-workers/README.md) |
| `plan-mode/` | Read-only planning with durable files and headless support (`/plan`, `/plan-execute`, `/plan-refine`, `/todos`) |
| `voice/` | Local voice dictation via sox + whisper.cpp (`/voice`, `/voice check`). macOS |
| `notify/` | Sound + macOS notification when a turn finishes (`/notify`, `~/.pi/agent/notify.json`) |
| `rename-chat/` | `rename-chat` tool so the agent can title sessions |
| `command-case/` | Slash commands ignore caps-lock casing (`/RELOAD` behaves as `/reload`); args keep their casing
| `inline-skills/` | `$skill` inline skill references |
| `orch-web/` | A phone front end for the inbox: browse sessions, watch live transcripts, reply, queue, cancel, spawn agents, and answer the questions unattended jobs are blocked on, from a browser on the same wifi. Not an extension — a daemon (`scripts/orch-web.sh`, launchd-installable). ⚠️ [docs](extensions/orch-web/README.md) |
| `session-mention/` | Reference another saved session with `@[id]`; autocomplete shows titles but inserts stable ids, and bounded escaped transcripts expand only in request-time context. [docs](extensions/session-mention/README.md) |
| `md-fence-render/` | Render ```` ```md ```` blocks as Markdown; `┌─ lang` / `└─` markers instead of ```` ``` ```` fences on code; copy-safe code block prompt rules. ⚠️ [internals](extensions/md-fence-render/README.md) |
| `click-copy/` | Click a fenced block in fullscreen TUI to copy it exactly; requires `md-fence-render`. [docs](extensions/click-copy/README.md) |
| `snippet-copy/` | Copy fenced blocks by number or language with `/cc <number-or-language>` or `ctrl+shift+y`; works independently of click-to-copy. [docs](extensions/snippet-copy/README.md) |
| `tool-output-hide/` | Add a hidden state for noisy tool output. ⚠️ [internals](extensions/tool-output-hide/README.md) |
| `model-picker/` | Digits select a model and arrows navigate in the model selector (`ctrl+l`, `/models`); `ctrl+n` toggles digits to search text. ⚠️ [internals](extensions/model-picker/README.md) |
| `thinking-block-hide/` | Add a fully hidden state for thinking blocks (`ctrl+t`, `/thinking-blocks`). ⚠️ [internals](extensions/thinking-block-hide/README.md) |
| `final-answer-divider/` | Visual divider before the final answer; `ctrl+f` / `/final` scrolls to the last one. ⚠️ [internals](extensions/final-answer-divider/README.md) |
| `tree-position/` | Remember `/tree` navigation: resumes a session at your tree position (plus editor draft) instead of the latest branch |
| `compat-check/` | Warns on startup / `/reload` when a Pi upgrade breaks an extension that uses Pi internals (`/compat` for the full report) |

`compat-check` only reports probes for extensions you actually load — excluded
extensions are skipped, and `/compat` marks them `not loaded`.

### Pi upgrades

Extensions marked ⚠️ patch or depend on Pi internals that can change in any
release. Each has a README with a "Pi internals" table (what it depends on,
what breaks, how to recover) whose probe ids match `compat-check`.

After upgrading Pi, start it (or `/reload`): if a probe fails you get a
warning naming the extension and its README. Silence means everything passed;
the first clean run on a new version shows a one-line "all checks pass" note.

When adding code that touches Pi internals (prototype patches, private/protected
methods, undocumented file layout), add a probe to
`extensions/compat-check/index.ts` and a row to that extension's README.

## Parallel work skill

Use `$parallel <task>` to delegate independent work to persistent workers,
share findings and bigbrain context, then integrate and validate the results:

```text
$parallel fix the retry bug
```

It also works on an existing request: `fix the retry bug $parallel`. The native
command `/skill:parallel <task>` works without `inline-skills`. Foreground and
background parents are supported; no takeover is required. The skill defaults
to two useful worker tasks, isolates concurrent edits in worktrees, and leaves
integration and verification with the parent. Commits/pushes require permission.

Requires `session-workers`; `$parallel` also needs `inline-skills`. The skill
ships in `skills/parallel/SKILL.md`. Reload to refresh skill commands and
completion in an existing window; new background runs discover it automatically.

### Orchestrated fan-out: `$orchestrate`

Use `$orchestrate <task>` when the parent should stop doing hands-on work:

```text
$orchestrate research the retry bug and propose a fix
```

Like `$parallel` it accepts the shorthand at the start or end of a request;
`/skill:orchestrate <task>` works without `inline-skills`. The difference is
the role split. With `$parallel` the parent still participates while workers
handle slices of the job. With `$orchestrate` the parent stays in planning:
it plans, writes handoffs, coordinates, judges evidence, and makes the
decision, while workers do all retrieval, source-grounded synthesis,
implementation, and validation. A task that merely looks parallelizable is not
a reason to use either skill; both are opt-in on an explicit request.

## Config

- `config/keybindings.json`: `cmd/ctrl+enter` submits, `enter` adds a newline.
- `config/notify.json`: notification defaults, using `assets/sounds/bork.m4a` (a real dog's bark).
- `config/session-title.json`: auto-title (`ctrl+shift+r`, `ctrl+r` on an inbox row, `/rename`).

### Auto-title

One short model call names a session from its own transcript. The seeded config
is deliberately all-inherit:

```json
{
  "model": "",
  "thinking": "",
  "timeoutMs": 20000,
  "maxTokens": 2000
}
```

| Key | Empty means | Set it to |
|---|---|---|
| `model` | use the model the session is already running | `provider/model`, e.g. `example-provider/nano-1` |
| `thinking` | send no level; provider default | `low`, `medium`, `high`, `max` (and `off`/`minimal`/`xhigh` where supported) |
| `timeoutMs` | — (default 20000) | abort the single request after this long |
| `maxTokens` | — (default 2000) | output cap; keep it generous for reasoning models |

A level can also be pinned as a model suffix — `"model": "provider/id:low"` — the
same notation `workerDefaultModel` uses. The `thinking` key wins if both are set.

Worth setting `thinking` explicitly when `model` names a reasoning model: the
request is a direct model call, not an agent turn, so it does not inherit the
session's level. Lower levels are cheaper and sufficient for a name; `low` is a
sane pin. `maxTokens` must stay well above the answer size because a reasoning
model spends the budget on its thinking block first, and several cannot disable
it — a tiny cap gets consumed entirely and returns no text.

Nothing here is retried or repeated: one request, no retry, and a failed
suggestion leaves the existing name untouched.

## License

MIT

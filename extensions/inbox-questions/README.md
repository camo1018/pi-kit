# inbox-questions

A separate, ephemeral question list for pi, plus an `❓ N awaiting answer` footer
count. Built for the jira-autopilot job, which needs to ask design questions
without putting them into the inbox tabs.

## Why not a tab

The inbox extension's tabs are a closed union
(`View = "inbox" | "archived" | "all" | "filtered"`) wired through its counts,
cycling, key bindings, and render. There is no plugin hook to add a fifth one, so
this extension does not add a tab. It uses public APIs (`ctx.ui.setStatus`,
`ctx.ui.custom`, `ctx.ui.input`, `ctx.ui.select`) plus one small exported hook the
inbox now provides for addons (`registerInboxHeaderProvider`, see below).

## Use

| Action | Key |
|---|---|
| Open the list | `/questions` or `ctrl+shift+q` |
| Open the list from the inbox | `q` (when questions are open) |
| Move between questions | `↑` `↓` / `j` `k` |
| Scroll the answer | `PgUp`/`PgDn`, `ctrl+u`/`ctrl+d`, mouse wheel |
| Scroll the full view one line | `↑` / `↓` (full view only) |
| Jump to top / end of the answer | `g` / `G`, or `←` / `→` in the full view |
| Read the full question (`v` view) | `v` (then `esc`/`v`/`q` to go back) |
| Answer with free text | `a` (from the list or the full view) |
| Pick an option (menu) | `o` (from the list or the full view) |
| Answer with option N | `1`–`9` (from the list or the full view) |
| Talk it through in its own session | `s` (from the list or the full view) |
| Close | `esc` or `q` |

### Discussing a question (`s`)

Some questions are not answerable from the list alone — the answer depends on
something that needs a conversation. `s` starts a **background agent** seeded
with the whole question (title, decision, why, description, every option with
its tradeoff, and the unattended recommendation), titled `❓ <key>: <title>`, and
closes the list. The agent shows up in the inbox like any other, so you keep
talking there.

**Discussing closes the question.** Taking a question into a session is itself a
decision about it: you are handling it yourself, with more involvement than a
one-word answer. So `s` immediately marks the record `discussing` and marks its
`questions.md` block `**Status:** DISCUSSING`. Every producer treats that as
*stand down* — `ask.py answered` skips it, `approve.py` refuses it outright,
`poll.py` never kicks a run for it, `questions.py discussing` names it so the
run prompt can say "take no action", and `inbox_sync.py` will not rebuild it as
open. The row shows `⋯` and stays in the list for the retention window.

It is deliberately **not** `answered`: an answered approve question authorises a
real, public, unretractable APPROVE, and discussing a question is not a
sign-off. Keeping the states distinct is what makes "take no action" safe to
guarantee.

The seed deliberately does **not** name a tool to write the decision back: `s`
already closed the record as `discussing`, and a closed record is deleted on the
retention timer, so a writeback would report success into a file nothing reads.
If the decision needs to outlive the session it belongs where it has a reader —
the ticket or the PR.

**A session option is not an option.** Because `s` exists, an option whose text
offers to take the question into a session is a dead branch: picking it can only
write an ANSWER, which the producer then acts on as a decision — the opposite of
what the text promises. So a producer refuses to write one, and the reader drops
any that already exist on disk (`withoutDiscussionOptions` in
`lib/questions.ts`), so the list never renders a choice that cannot work.

A background agent rather than a foreground session is deliberate: in
orchestrator mode `ctx.newSession` lands on a blank home session and the inbox
reopens over it, which would lose the thing you just opened.

The seed itself is built by `discussionSeed()` in `lib/questions.ts`, not here,
because the phone starts the same session (`POST /api/questions/discuss` in
orch-web) and both must tell the agent the same thing. This file owns the key
binding; the text belongs to the shared store.

### The summary view (the default)

The list is one screen: the question rows, then the selected question's
`Decision`, `Why`, `Description`, `Options` and `My pick`. `Why` and
`Description` are each capped at **five wrapped lines** (`⋯ N more lines · v
for full` names the shortfall), so a long block can never push the options and
the agent's pick off the screen. On a short terminal the allowance shrinks
further until the whole block fits in one window — truncating prose to keep the
decision visible is the right trade, because the prose has `v` and the options
have nothing else.

### The full view (`v`)

The summary caps `Why` and `Description`; that is deliberate, and `v` is the way
to read them in full. The full view re-wraps everything to the panel width and
labels each part (`Why:`, `Description:`, `Options:`, `My pick:`), so nothing is
elided. `v`, `esc` and `q` return to the list rather than closing the screen,
and `PgUp`/`PgDn`/`g`/`G`/ mouse wheel page it independently of the list's own
scroll position.

The arrow keys are the document's, not the list's: `↑`/`↓` scroll one line and
`←`/`→` jump to the top and the end. In the summary the same arrows move the
selection instead, so nothing changes there.

It is not a dead end: `a`, `o`, `1`–`9` and `s` all work here exactly as they do
in the summary, because the full view is where a long decision actually gets
read. Cancelling an answer prompt (`esc`) returns to the full view, not the
list.

Two places surface it:

- **Inbox header**, next to `agents: …` — `❓ 1 question · q`. Press `q` there to
  jump straight to the list.
- **Footer status** — `❓ 1 awaiting answer · /questions`.

### The cursor after an answer

Answering moves the row into the answered section, and the screen re-opens
against the re-read queue. It re-opens on the **same list position**, so the row
that slid up into the answered one's slot becomes the selection — deciding the
fourth question leaves you on the (new) fourth question, not back at the top of
the list. The carried position is clamped when the queue shrinks (records age
out of the answered section after the retention window).

### The `q` key's precedence

In the inbox, `q` previously closed the window (or cleared an active search).
With questions open it now opens the list instead. The order is:

1. `ctrl+c` is never taken (it stays the quit gesture)
2. an active search query still clears first, so `q` behaves as before while searching
3. otherwise, if questions are open, `q` opens the list
4. with no open questions, `q` closes the inbox exactly as before

This is implemented as `addonClaimsQuit()` in the inbox, which asks the
registered header providers. If this addon is not installed, nothing registers
and `q` is untouched.

### Inbox integration

The inbox exposes `registerInboxHeaderProvider({ id, text, onQuitKey })`. A
provider contributes a header segment and can claim `q`. Providers are keyed by
id (re-registering replaces) and every call is wrapped so a broken addon cannot
break the inbox. The inbox has no import of this extension.

## Records

Questions live as JSON under a producer's state directory, and this extension
reads **every** configured source. Records are tagged with the `source` they came
from so an answer is written back to the directory it belongs to — a PR answer
must never land in the Jira directory, where a different runner would read
"approve with nits" as a design decision.

The storage layer itself lives in `lib/questions.ts`, not here. This file keeps
the TUI rendering (the list, the answer-mode state machine, the footer status);
the reading/answering half is shared with **orch-web**, which is a plain node
daemon and must not import an extension's TUI code. Anything that changes what a
question *is* changes `lib/questions.ts` once, for both front ends.

| Source id | Directory | Env override |
|---|---|---|
| `jira` | `~/.local/state/jira-autopilot/questions/` | `JIRA_AUTOPILOT_STATE` |
| `pr` | `~/.local/state/pr-review-autopilot/questions/` | `PR_AUTOPILOT_STATE` |
| `self` | `~/.local/state/pr-self-autopilot/questions/` | `SELF_AUTOPILOT_STATE` |
| any | colon-separated extra dirs | `PI_QUESTIONS_DIRS` |

A source whose directory does not exist simply contributes nothing, so a producer
that is not installed costs nothing.

```json
{
  "key": "TICKET-123",
  "title": "…",
  "asked": "2026-11-23T09:05:59-08:00",
  "decision": "one-sentence question",
  "why": "why it matters",
  "context": "enough to decide",
  "options": [{ "id": "A", "text": "…", "tradeoff": "…" }],
  "recommendation": "B, because …",
  "state": "open",
  "source": "jira"
}
```

Answering sets `state: "answered"`, the `answer` text and `answeredAt`. The runner
picks that up on its next tick.

## Ephemeral

Answered questions leave the open count immediately and stay visible for a
retention window so you can see what you just decided, then the record is deleted:

- `JIRA_AUTOPILOT_QUESTION_RETENTION_MS`, default `3600000` (1 hour)
- expiry is enforced on read, so it works even if nothing else is running

## Tests

```bash
node --experimental-transform-types --test extensions/inbox-questions/questions.test.ts
```

```bash
node --experimental-transform-types --test extensions/inbox-questions/*.test.ts
```

83 tests across nine files (plus 2 sync tests that skip unless `INBOX_SYNC`
is set to a checkout of `inbox_sync.py`):

- `questions.test.ts` — storage: empty/missing dir, sort order, retention expiry,
  corrupt-record tolerance, wrapping (including `wrapBlock` paragraph breaks and
  hard-breaking an over-long token), the per-producer answer routing, the two
  answer-write invariants, and that a discussion option is dropped on read while
  a legitimate option survives.
- `answer-modes.test.ts` — the answer-mode state machine (list/option/text/detail)
  and the `scrollWindow` maths.
- `scroll.test.ts` — a question taller than the terminal: the bottom of the
  answer must be reachable by scrolling, the pane never renders more lines than
  the terminal has, `q` still closes, and `v` reveals a description the list
  clipped.
- `header-provider.test.ts` — registration, replace-by-id, no-segment when null,
  throw containment.
- `quit-claim.test.ts` — the `q` precedence rules (ctrl+c, search, no-addon,
  declining and throwing providers).
- `sync.test.ts` — the markdown mirror, against the real `inbox_sync.py`.
- `discuss.test.ts` — `s`: the seed carries the whole question plus the exact
  `source`/`key` the tool needs, `s` produces a discuss action instead of an
  answer (and does nothing on an answered row), and `answer_question` writes to
  the producer's own directory while refusing an unknown key or an empty answer.
- `cursor.test.ts` — answering re-opens the list on the same position (not row
  0), the carried position is clamped when the queue shrinks, and the full view
  answers with the same keys as the summary.
- `parse.test.ts` — parses every entry point in `package.json` with the jiti that
  ships inside the managed pi install. Node's type stripping ignores a duplicate
  type declaration that jiti rejects, so this is the only check that catches a
  module pi will refuse to load. Skips when no managed install is present.

The load-bearing ones are ablation-verified: writing an answer without flipping
`state` reddens the two answer tests, and dropping the search-query guard reddens
the `q` precedence test. `sync.test.ts` needs the autopilot config installed, so
it fails (rather than skips) on a machine without it.

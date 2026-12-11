import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "pi-questions-"));
const oldState = process.env.JIRA_AUTOPILOT_STATE;
process.env.JIRA_AUTOPILOT_STATE = home;
process.env.PR_AUTOPILOT_STATE = join(home, "pr");
// The `self` producer is read by the same store, so it must be isolated too:
// without this the first "empty list" test counts the user's live questions.
process.env.SELF_AUTOPILOT_STATE = join(home, "self");

const { readQuestions, openCount, wrap, wrapBlock, writeAnswer, isDiscussionOption, withoutDiscussionOptions, markdownDiscussedKeys } = await import(
	"./index.ts",
);

after(() => {
	if (oldState === undefined) delete process.env.JIRA_AUTOPILOT_STATE;
	else process.env.JIRA_AUTOPILOT_STATE = oldState;
	rmSync(home, { recursive: true, force: true });
});

function writeQ(name: string, q: Record<string, unknown>) {
	writeFileSync(join(home, "questions", name), JSON.stringify(q));
}

test("no directory is an empty list, not an error", () => {
	assert.deepEqual(readQuestions(), []);
	assert.equal(openCount(), 0);
});

test("open questions sort before answered ones", () => {
	const dir = join(home, "questions");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	writeQ("TICKET-2.json", { key: "TICKET-2", title: "b", asked: "2", decision: "d", context: "c", options: [], state: "open" });
	writeQ("TICKET-1.json", { key: "TICKET-1", title: "a", asked: "1", decision: "d", context: "c", options: [], state: "answered", answeredAt: Date.now() });
	const got = readQuestions();
	assert.deepEqual(got.map((q) => q.key), ["TICKET-2", "TICKET-1"]);
	assert.equal(openCount(), 1);
});

test("an answered question past retention is deleted on read", () => {
	const dir = join(home, "questions");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	writeQ("OLD-1.json", {
		key: "OLD-1", title: "old", asked: "1", decision: "d", context: "c", options: [],
		state: "answered", answeredAt: Date.now() - 1000 * 60 * 60 * 24,
	});
	assert.deepEqual(readQuestions(), []);
	assert.equal(readdirSync(dir).includes("OLD-1.json"), false);
});

test("a corrupt record is skipped, not fatal", () => {
	const dir = join(home, "questions");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "BAD.json"), "{not json");
	writeQ("OK-1.json", { key: "OK-1", title: "ok", asked: "1", decision: "d", context: "c", options: [], state: "open" });
	const got = readQuestions();
	assert.deepEqual(got.map((q) => q.key), ["OK-1"]);
});

test("wrap keeps lines within the width", () => {
	const lines = wrap("a ".repeat(120).trim(), 20);
	assert.ok(lines.length > 1);
	for (const l of lines) assert.ok(l.length <= 20, `too long: ${l.length}`);
});

test("wrapBlock keeps paragraph breaks and stays within the width", () => {
	const src = "first line\n\nsecond paragraph that is long enough to wrap " + "x ".repeat(40);
	const lines = wrapBlock(src, 20);
	for (const l of lines) assert.ok(l.length <= 20, `too long: ${l.length}`);
	const blank = lines.indexOf("");
	assert.ok(blank > 0, "the blank line between paragraphs survives");
	assert.match(lines.slice(0, blank).join(" "), /^first line$/);
});

test("wrapBlock hard-breaks a single unbroken token so nothing is clipped", () => {
	// A long identifier cannot be split at a space; the full view must break it
	// rather than hand the renderer a line it will truncate away.
	const token = "a".repeat(90);
	const lines = wrapBlock(token, 20);
	assert.ok(lines.length >= 5, `expected >=5 lines, got ${lines.length}`);
	for (const l of lines) assert.ok(l.length <= 20, `too long: ${l.length}`);
	assert.equal(lines.join(""), token, "and the text is preserved whole");
});

// ── answering ────────────────────────────────────────────────────────────────
// The list writes an answer record; the runner reads it. Getting this wrong
// silently loses a decision, so pin the file format.


test("writeAnswer flips a record to answered with the text and a timestamp", () => {
	const dir = join(home, "questions");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const q = {
		key: "TICKET-9", title: "t", asked: "1", decision: "d", context: "c",
		options: [], state: "open" as const,
	};
	writeQ("TICKET-9.json", q);
	writeAnswer(q, "B");
	const got = JSON.parse(readFileSync(join(dir, "TICKET-9.json"), "utf-8"));
	assert.equal(got.state, "answered");
	assert.equal(got.answer, "B");
	assert.equal(typeof got.answeredAt, "number");
	// Preserved fields: the runner needs the rest of the record intact.
	assert.equal(got.decision, "d");
	assert.equal(got.key, "TICKET-9");
});

test("an answered question drops out of the open count", () => {
	const dir = join(home, "questions");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const q = {
		key: "TICKET-8", title: "t", asked: "1", decision: "d", context: "c",
		options: [], state: "open" as const,
	};
	writeQ("TICKET-8.json", q);
	assert.equal(openCount(), 1);
	writeAnswer(q, "A");
	assert.equal(openCount(), 0);
	assert.equal(readQuestions().length, 1, "answered stays visible for the retention window");
});

// ---- multi-source (jira + pr-review-autopilot) -----------------------------
// The dangerous failure here is a PR answer landing in the Jira dir, where the
// Jira runner would read someone's "approve with nits" as a design decision.

const prHome = mkdtempSync(join(tmpdir(), "pi-questions-pr-"));
const oldPrState = process.env.PR_AUTOPILOT_STATE;
process.env.PR_AUTOPILOT_STATE = prHome;

after(() => {
	if (oldPrState === undefined) delete process.env.PR_AUTOPILOT_STATE;
	else process.env.PR_AUTOPILOT_STATE = oldPrState;
	rmSync(prHome, { recursive: true, force: true });
});

function writeAt(base: string, dirName: string, name: string, q: Record<string, unknown>) {
	mkdirSync(join(base, dirName), { recursive: true });
	writeFileSync(join(base, dirName, name), JSON.stringify(q));
}

test("questions from both producers are read, and each carries its source", () => {
	const jiraDir = join(home, "questions");
	const prDir = join(prHome, "questions");
	rmSync(jiraDir, { recursive: true, force: true });
	rmSync(prDir, { recursive: true, force: true });

	writeAt(home, "questions", "PROJ-9.json", {
		key: "PROJ-9", title: "j", asked: "1", decision: "jd", context: "c",
		options: [], state: "open",
	});
	writeAt(prHome, "questions", "example-repo#278.json", {
		key: "example-repo#278", title: "p", asked: "2", decision: "pd",
		context: "c", options: [], state: "open",
	});

	const got = readQuestions();
	assert.equal(got.length, 2);
	const byKey = Object.fromEntries(got.map((q) => [q.key, q]));
	assert.equal(byKey["PROJ-9"].source, "jira");
	assert.equal(byKey["example-repo#278"].source, "pr");
	assert.equal(openCount(), 2);
});

test("writeAnswer writes back to the record's OWN directory, not the jira dir", () => {
	const jiraDir = join(home, "questions");
	const prDir = join(prHome, "questions");
	rmSync(jiraDir, { recursive: true, force: true });
	rmSync(prDir, { recursive: true, force: true });

	writeAt(prHome, "questions", "example-repo#278.json", {
		key: "example-repo#278", title: "p", asked: "1", decision: "pd",
		context: "c", options: [{ id: "A", text: "t" }], state: "open",
	});
	const q = readQuestions().find((x) => x.key === "example-repo#278");
	assert.ok(q, "question should be readable");
	writeAnswer(q, "A");

	// The answer landed in the PR dir...
	const prRec = JSON.parse(readFileSync(join(prDir, "example-repo#278.json"), "utf-8"));
	assert.equal(prRec.state, "answered");
	assert.equal(prRec.answer, "A");
	// ...and NOT in the jira dir, where the wrong runner would consume it.
	let jiraFiles: string[] = [];
	try {
		jiraFiles = readdirSync(jiraDir).filter((n) => n.endsWith(".json"));
	} catch {
		jiraFiles = [];
	}
	assert.deepEqual(jiraFiles, [], "no PR answer may be filed under the jira producer");
});


// ---- third producer: pr-self-autopilot ------------------------------------
// This job asks "please re-authenticate" style questions, which a blocking run
// depends on. Its answers must land in its own dir: a "done, re-authenticated"
// answer filed under the review job would leave the stuck run permanently stuck.

const selfHome = mkdtempSync(join(tmpdir(), "pi-questions-self-"));
const oldSelfState = process.env.SELF_AUTOPILOT_STATE;
process.env.SELF_AUTOPILOT_STATE = selfHome;

after(() => {
	if (oldSelfState === undefined) delete process.env.SELF_AUTOPILOT_STATE;
	else process.env.SELF_AUTOPILOT_STATE = oldSelfState;
	rmSync(selfHome, { recursive: true, force: true });
});

function clearAllQueues() {
	for (const d of [join(home, "questions"), join(prHome, "questions"),
		join(selfHome, "questions")]) {
		rmSync(d, { recursive: true, force: true });
	}
}

test("pr-self-autopilot questions are read and tagged source=self", () => {
	clearAllQueues();
	writeAt(selfHome, "questions", "auth-token.json", {
		key: "auth-token", title: "Token expired", asked: "1",
		decision: "re-authenticate", context: "c", options: [],
		state: "open", kind: "blocking",
	});

	const got = readQuestions();
	assert.equal(got.length, 1);
	assert.equal(got[0].source, "self");
	assert.equal(openCount(), 1);
});

test("answering a self question writes to its dir, not the pr or jira dir", () => {
	clearAllQueues();
	writeAt(selfHome, "questions", "auth-token.json", {
		key: "auth-token", title: "t", asked: "1", decision: "d",
		context: "c", options: [{ id: "A", text: "Done" }], state: "open",
	});
	const q = readQuestions().find((x) => x.key === "auth-token");
	assert.ok(q, "question should be readable");
	writeAnswer(q, "A");

	const rec = JSON.parse(readFileSync(join(selfHome, "questions", "auth-token.json"), "utf-8"));
	assert.equal(rec.state, "answered");
	assert.equal(rec.answer, "A");
	assert.notEqual(rec.source, "self", "the transient source tag must not be persisted");
	for (const [label, base] of [["jira", home], ["pr", prHome]] as const) {
		let files: string[] = [];
		try {
			files = readdirSync(join(base, "questions")).filter((n) => n.endsWith(".json"));
		} catch {
			files = [];
		}
		assert.deepEqual(files, [], `a self answer may not be filed under ${label}`);
	}
});

// ── discussion is a CONTROL, never an option ─────────────────────────────────
// Taking a question into a session has its own control (`s`, and the phone's
// "Talk it through in a session…"), which closes the record as `discussing`.
// An option promising the same thing is a dead branch that renders as a real
// choice, and answering it would become a DECISION. Seen live on a capture
// ticket whose third option read "Stop; you take it into a session."

test("an option that offers to take the question into a session is recognised", () => {
	for (const text of [
		"Stop; you take TICKET-4326 into a session.",
		"Take it into a discussion session",
		"take this into a new session",
		"Discuss it before I answer",
		"Hand it over as a session",
	]) {
		assert.equal(isDiscussionOption({ text }), true, `should be flagged: ${text}`);
	}
});

test("legitimate options mentioning a code-level session are NOT dropped", () => {
	// A trade-off can legitimately talk about a session, and an option can be
	// about one -- the exclusion is the promise to hand the QUESTION over.
	for (const text of [
		"Resolve the threads myself",
		"Keep pushing; raise the cap for this PR",
		"Stop touching this PR entirely",
		"Approve as-is",
		"Make the worker-pool teardown failure-isolated",
	]) {
		assert.equal(isDiscussionOption({ text }), false, `must not be flagged: ${text}`);
	}
	// The trade-off half is never consulted, so prose there cannot drop an option.
	assert.equal(
		isDiscussionOption({ text: "Approve as-is", tradeoff: "one raising session.close() escapes" }),
		false,
	);
});

test("withoutDiscussionOptions keeps the others and preserves order", () => {
	const kept = withoutDiscussionOptions([
		{ id: "A", text: "Approve as-is" },
		{ id: "B", text: "Approve after the fix" },
		{ id: "C", text: "Stop; you take TICKET-4326 into a session." },
	]);
	assert.deepEqual(kept.map((o) => o.id), ["A", "B"]);
});

test("a record on disk with a discussion option is read WITHOUT it", () => {
	// Records are written by the producers and by hand, and the ones already on
	// disk predate the rule -- so the reader must enforce it too.
	const dir = join(home, "questions");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	writeQ("TICKET-4326.json", {
		key: "TICKET-4326", title: "t", asked: "1", decision: "d", context: "c",
		state: "open",
		options: [
			{ id: "A", text: "Suppress the read-path extend" },
			{ id: "B", text: "Leave it and extend on top" },
			{ id: "C", text: "Stop; you take TICKET-4326 into a session." },
		],
	});
	const q = readQuestions().find((x) => x.key === "TICKET-4326");
	assert.ok(q);
	assert.deepEqual(q.options.map((o) => o.id), ["A", "B"],
		"the phantom session option must not reach the list");
	// Leave no live record behind: the tests below assert on the OPEN COUNT.
	rmSync(dir, { recursive: true, force: true });
});

// ── a discussion outlives its record ────────────────────────────────────────
// The record is EPHEMERAL (deleted an hour after it closes); the markdown
// `**Status:** DISCUSSING` mark is PERMANENT. Honouring only the record meant a
// discussed question vanished from the list and was then rebuilt as OPEN by the
// producer's next sync -- so it had to be discussed a second time.

function writeMd(text: string) {
	// questions.md sits one dir up from .../questions/, beside the records.
	writeFileSync(join(home, "questions.md"), text);
}

test("markdownDiscussedKeys reads only DISCUSSING blocks, scoped per block", () => {
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-1 — discussed one
**Status:** DISCUSSING

**Decision needed:** pick

## TICKET-2 — plain open
**Status:** OPEN

**Decision needed:** pick
`);
	const got = markdownDiscussedKeys(join(home, "questions"));
	assert.deepEqual([...got.keys()], ["TICKET-1"],
		"only the DISCUSSING block, and the mark must not leak to the next key");
	assert.equal(got.get("TICKET-1")?.title, "discussed one", "the title is recovered for the row");
});

test("a DISCUSSING mark with no record at all is still CLOSED, not open", () => {
	// The expiry case: the record was swept an hour after the discussion, but the
	// mark stands. It must not read as open, or the question is back.
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-4159 — quota
**Status:** DISCUSSING
**Discussed at:** ${new Date().toISOString()}

**Decision needed:** pick
`);
	const all = readQuestions();
	const q = all.find((x) => x.key === "TICKET-4159");
	assert.ok(q, "the discussed question must still be visible as a closed row");
	assert.equal(q.state, "discussing");
	assert.equal(q.title, "quota", "and it must not render as a bare key");
	assert.equal(openCount(), 0, "a discussion is never counted as waiting on you");
});

test("an open record that the markdown marks DISCUSSING is read as closed", () => {
	// The case that actually bit: sync wrote `open` back into the record while the
	// block still said DISCUSSING. The mark is what the producer acts on, so it
	// wins -- otherwise the list and the run disagree about the same question.
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-77 — discussed
**Status:** DISCUSSING
**Discussed at:** ${new Date().toISOString()}

**Decision needed:** pick
`);
	writeQ("TICKET-77.json", {
		key: "TICKET-77", title: "discussed", asked: "1", decision: "pick",
		context: "c", options: [], state: "open",
	});
	const q = readQuestions().find((x) => x.key === "TICKET-77");
	assert.ok(q);
	assert.equal(q.state, "discussing", "the mark outranks a stale `open` record");
	assert.equal(openCount(), 0);
});

test("a real answer outranks the discussion mark", () => {
	// A decision is not undone by a session someone also opened.
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-99 — both
**Status:** DISCUSSING

**Decision needed:** pick
`);
	writeQ("TICKET-99.json", {
		key: "TICKET-99", title: "both", asked: "1", decision: "pick", context: "c",
		options: [], state: "answered", answer: "A", answeredAt: Date.now(),
	});
	const q = readQuestions().find((x) => x.key === "TICKET-99");
	assert.ok(q);
	assert.equal(q.state, "answered");
});

test("a discussion ages out of the list exactly like an answer", () => {
	// THE row that would not go away: a discussed question sat in the list because
	// nothing ever aged it out. `answered` expired normally (it has `answeredAt`),
	// while `discussing` had NO timestamp -- the producer rebuilt the state from a
	// status line and never wrote a time, so the retention guard's `closedAt && ...`
	// short-circuited and the row was immortal.
	const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); // 2h ago
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-2670 — discussed long ago
**Status:** DISCUSSING
**Discussed at:** ${old}

**Decision needed:** pick
`);
	// The record the producer rebuilt: state discussing, NO discussingAt.
	writeQ("TICKET-2670.json", {
		key: "TICKET-2670", title: "discussed long ago", asked: "1", decision: "pick",
		context: "c", options: [], state: "discussing",
	});
	assert.deepEqual(
		readQuestions().filter((q) => q.key === "TICKET-2670"),
		[],
		"an expired discussion must leave the list, or it is not closed at all",
	);
});

test("a fresh discussion is still visible, then expires", () => {
	// The other half: aging out must not mean "vanish immediately". A discussion
	// taken a moment ago keeps its dim row for the retention window.
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-1 — just discussed
**Status:** DISCUSSING
**Discussed at:** ${new Date().toISOString()}

**Decision needed:** pick
`);
	const q = readQuestions().find((x) => x.key === "TICKET-1");
	assert.ok(q, "a fresh discussion is listed as a closed row");
	assert.equal(q.state, "discussing");
	assert.equal(openCount(), 0);
});

test("an UNSTAMPED discussing mark does not become immortal", () => {
	// Blocks written before the stamp existed carry no time. Refusing to sweep
	// them is exactly the old forever-row bug, so they retire instead.
	rmSync(join(home, "questions"), { recursive: true, force: true });
	mkdirSync(join(home, "questions"), { recursive: true });
	writeMd(`# jira

## TICKET-OLD — no stamp
**Status:** DISCUSSING

**Decision needed:** pick
`);
	writeQ("TICKET-OLD.json", {
		key: "TICKET-OLD", title: "no stamp", asked: "1", decision: "pick",
		context: "c", options: [], state: "discussing",
	});
	assert.deepEqual(readQuestions().filter((q) => q.key === "TICKET-OLD"), [],
		"an unstamped mark must not be kept alive for ever");
});

test("a resolved record is neither listed nor counted", () => {
	const prDir = join(prHome, "questions");
	rmSync(prDir, { recursive: true, force: true });
	writeAt(prHome, "questions", "X#1.json", {
		key: "X#1", title: "t", asked: "1", decision: "d", context: "c",
		options: [], state: "resolved",
	});
	assert.equal(readQuestions().filter((q) => q.key === "X#1").length, 0);
	assert.equal(openCount(), 0);
});

// ── test isolation ───────────────────────────────────────────────────────────
// Guard against ever reading or writing the live queue again.

test("the test harness never points at real state", () => {
	// Every source the store reads, not just the first: a producer added to
	// lib/questions.ts and forgotten here silently reads live state.
	for (const k of [
		"JIRA_AUTOPILOT_STATE",
		"PR_AUTOPILOT_STATE",
		"SELF_AUTOPILOT_STATE",
	]) {
		const dir = process.env[k] ?? "";
		assert.ok(dir.startsWith(tmpdir()), `${k} points at real state: ${dir}`);
	}
});

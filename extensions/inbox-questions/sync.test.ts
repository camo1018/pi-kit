import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";

// Isolate BEFORE importing the addon.
const home = mkdtempSync(join(tmpdir(), "pi-sync-"));
process.env.JIRA_AUTOPILOT_STATE = home;
process.env.PR_AUTOPILOT_STATE = join(home, "pr");
// Every producer the store reads must point somewhere empty: a live `self`
// question would otherwise be counted by openCount() in these asserts.
process.env.SELF_AUTOPILOT_STATE = join(home, "self");

const iso = await import("./index.ts");
const SYNC = process.env.INBOX_SYNC ?? ""; // out-of-tree sync script; skip if unset

function seed() {
	const qdir = join(home, "questions");
	mkdirSync(qdir, { recursive: true });
	writeFileSync(join(home, "questions.md"), `# questions

## TICKET-7 — a title
Asked: 2026-01-01T00:00:00-08:00
**Status:** OPEN

**Decision needed:** pick one

**Options:**
- A: alpha
- B: beta

**Answer:** <fill in: A, B, or other + why>
`);
	writeFileSync(join(qdir, "TICKET-7.json"), JSON.stringify({
		key: "TICKET-7", title: "a title", asked: "2026-01-01T00:00:00-08:00",
		decision: "pick one", context: "", options: [], state: "open",
	}, null, 1));
}

test("an in-list answer writes the markdown too, so sync keeps it", { skip: !SYNC && "set INBOX_SYNC to run" }, () => {
	seed();
	const q = iso.readQuestions().find((x) => x.key === "TICKET-7");
	assert.ok(q);
	iso.writeAnswer(q!, "B");
	// markdown mirrored
	const md = readFileSync(join(home, "questions.md"), "utf-8");
	assert.match(md, /\*\*Answer:\*\* B/, "answer should be mirrored into questions.md");
	// and sync must not revert it
	execFileSync("python3", [SYNC, "sync"], {
		env: { ...process.env, JIRA_AUTOPILOT_STATE: home },
	});
	assert.equal(iso.openCount(), 0, "answer must survive sync");
});

test("a lone answered JSON record is NOT trusted over open markdown", { skip: !SYNC && "set INBOX_SYNC to run" }, () => {
	seed();
	const qdir = join(home, "questions");
	// Simulate a stale/test-written record: answered in JSON, open in markdown.
	writeFileSync(join(qdir, "TICKET-7.json"), JSON.stringify({
		key: "TICKET-7", title: "a title", asked: "2026-01-01T00:00:00-08:00",
		decision: "pick one", context: "", options: [],
		state: "answered", answer: "A", answeredAt: Date.now(),
	}, null, 1));
	execFileSync("python3", [SYNC, "sync"], {
		env: { ...process.env, JIRA_AUTOPILOT_STATE: home },
	});
	assert.equal(iso.openCount(), 1, "markdown being open must win");
});

test("sync does not resurrect a question that was taken into a session", { skip: !SYNC && "set INBOX_SYNC to run" }, () => {
	// `s` closes the record as `discussing` and no human ever fills in
	// **Answer:**, so the markdown block still reads OPEN forever. Letting sync
	// rebuild from markdown would flip the record back to open and the job would
	// ask, and wait, again -- the exact loop `s` exists to end.
	seed();
	const qdir = join(home, "questions");
	writeFileSync(join(qdir, "TICKET-7.json"), JSON.stringify({
		key: "TICKET-7", title: "a title", asked: "2026-01-01T00:00:00-08:00",
		decision: "pick one", context: "", options: [],
		state: "discussing", discussingAt: Date.now(),
	}, null, 1));
	execFileSync("python3", [SYNC, "sync"], {
		env: { ...process.env, JIRA_AUTOPILOT_STATE: home },
	});
	assert.equal(iso.openCount(), 0, "a discussed question must stay closed");
	const rec = JSON.parse(readFileSync(join(qdir, "TICKET-7.json"), "utf-8"));
	assert.equal(rec.state, "discussing", "and sync must not rewrite the state");
});

test("sync still rebuilds a discussed question once it is gone from markdown", { skip: !SYNC && "set INBOX_SYNC to run" }, () => {
	// The guard above must not freeze the directory: a block removed from
	// questions.md still drops its record, as for any other question.
	seed();
	const qdir = join(home, "questions");
	writeFileSync(join(qdir, "TICKET-7.json"), JSON.stringify({
		key: "TICKET-7", state: "discussing", discussingAt: Date.now(),
	}, null, 1));
	writeFileSync(join(home, "questions.md"), "# questions\n\n");
	execFileSync("python3", [SYNC, "sync"], {
		env: { ...process.env, JIRA_AUTOPILOT_STATE: home },
	});
	assert.equal(
		existsSync(join(qdir, "TICKET-7.json")),
		false,
		"a record whose markdown block is gone is still dropped",
	);
});

test("sweep ages out a discussed record on the same retention window", { skip: !SYNC && "set INBOX_SYNC to run" }, () => {
	seed();
	const qdir = join(home, "questions");
	const write = (name: string, rec: Record<string, unknown>) =>
		writeFileSync(join(qdir, name), JSON.stringify(rec, null, 1));
	write("TICKET-8.json", {
		key: "TICKET-8", state: "discussing",
		discussingAt: Date.now() - 60 * 60 * 1000 * 2,
	});
	write("TICKET-9.json", { key: "TICKET-9", state: "discussing", discussingAt: Date.now() });
	execFileSync("python3", [SYNC, "sweep"], {
		env: { ...process.env, JIRA_AUTOPILOT_STATE: home },
	});
	assert.equal(existsSync(join(qdir, "TICKET-8.json")), false, "expired: removed");
	assert.equal(existsSync(join(qdir, "TICKET-9.json")), true, "fresh: kept");
});

test("the markdown block is marked DISCUSSING, so the run stops seeing it open", () => {
	seed();
	const q = iso.readQuestions().find((x) => x.key === "TICKET-7");
	assert.ok(q);
	iso.markDiscussing(q!);
	const md = readFileSync(join(home, "questions.md"), "utf-8");
	assert.match(md, /\*\*Status:\*\* DISCUSSING/, "the block must say so");
	assert.equal(iso.openCount(), 0, "and it leaves the open list");
});

test("sync keeps agreeing after a question is marked DISCUSSING", { skip: !SYNC && "set INBOX_SYNC to run" }, () => {
	seed();
	const q = iso.readQuestions().find((x) => x.key === "TICKET-7");
	assert.ok(q);
	iso.markDiscussing(q!);
	execFileSync("python3", [SYNC, "sync"], {
		env: { ...process.env, JIRA_AUTOPILOT_STATE: home },
	});
	assert.equal(iso.openCount(), 0, "sync must not re-open it");
});

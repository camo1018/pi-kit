/**
 * orch-web's question surface: the daemon reads the same records the TUI's
 * `/questions` list does, and an answer from the phone lands in the record the
 * producer polls.
 *
 * These are the parts that break silently — a source/id mismatch, or an answer
 * written into the wrong producer's directory — so they are exercised against a
 * throwaway state tree rather than a live daemon.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "orch-web-q-"));
process.env.HOME = home;
const jira = path.join(home, "jira");
const self = path.join(home, "self");
process.env.JIRA_AUTOPILOT_STATE = jira;
process.env.SELF_AUTOPILOT_STATE = self;
// No PR producer in this test: the dir is simply absent, so it contributes
// nothing. Pointing it at a missing dir under the scratch tree (not at the
// default) is what keeps a live pr-review question out of these counts.
process.env.PR_AUTOPILOT_STATE = path.join(home, "pr-absent");

const { answerRefusal, questionChoices } = await import("./server.ts");
const { answerByKey, discussionByKey, discussionSeed, takeForDiscussion } = await import(
	"../../lib/questions.ts",
);

function writeQ(dir: string, name: string, q: Record<string, unknown>) {
	const qdir = path.join(dir, "questions");
	fs.mkdirSync(qdir, { recursive: true });
	fs.writeFileSync(path.join(qdir, name), JSON.stringify(q, null, 1));
}

const base = {
	title: "a title",
	asked: "2026-01-01T00:00:00-08:00",
	decision: "pick one",
	context: "some context",
	options: [
		{ id: "A", text: "alpha" },
		{ id: "B", text: "beta", tradeoff: "slower" },
	],
	state: "open",
};

test("an absent producer contributes nothing and does not throw", () => {
	const got = questionChoices();
	assert.equal(got.open, 0);
	assert.deepEqual(got.questions, []);
});

test("questions from every producer are returned, tagged with their source", () => {
	writeQ(jira, "PROJ-1.json", { ...base, key: "PROJ-1" });
	writeQ(self, "round-cap-1.json", { ...base, key: "round-cap-1" });
	const got = questionChoices();
	assert.equal(got.open, 2);
	const bySource = new Map(got.questions.map((q) => [q.source, q.key]));
	assert.equal(bySource.get("jira"), "PROJ-1");
	assert.equal(bySource.get("self"), "round-cap-1");
});

test("the record's file path is not on the wire", () => {
	const got = questionChoices();
	for (const q of got.questions) {
		assert.equal("file" in q, false, "a client identifies a question by source+key");
	}
});

test("answering by source+key writes to that producer's dir, and only there", () => {
	const answered = answerByKey("self", "round-cap-1", "A");
	assert.ok(answered);
	assert.equal(answered.state, "answered");

	const selfRec = JSON.parse(
		fs.readFileSync(path.join(self, "questions", "round-cap-1.json"), "utf-8"),
	);
	assert.equal(selfRec.state, "answered");
	assert.equal(selfRec.answer, "A");
	assert.ok(selfRec.answeredAt);

	const jiraRec = JSON.parse(
		fs.readFileSync(path.join(jira, "questions", "PROJ-1.json"), "utf-8"),
	);
	assert.equal(jiraRec.state, "open", "a self answer must not close a jira question");
});

test("an answered question leaves the open count but stays visible", () => {
	const got = questionChoices();
	assert.equal(got.open, 1);
	assert.equal(got.questions.length, 2, "answered rows linger for the retention window");
	assert.equal(
		got.questions.find((q) => q.key === "round-cap-1")?.answer,
		"A",
	);
});

test("the same key under two producers is addressable independently", () => {
	writeQ(jira, "dupkey.json", { ...base, key: "dupkey" });
	writeQ(self, "dupkey.json", { ...base, key: "dupkey", decision: "the other one" });
	const before = questionChoices();
	assert.equal(before.open, 3);

	// jira is the one that gets answered, and self stays open.
	assert.ok(answerByKey("jira", "dupkey", "B"));
	const after = questionChoices();
	const jiraQ = after.questions.find((q) => q.key === "dupkey" && q.source === "jira");
	const selfQ = after.questions.find((q) => q.key === "dupkey" && q.source === "self");
	assert.equal(jiraQ?.answer, "B");
	assert.equal(selfQ?.state, "open");
});

test("answering an unknown or already-answered pair does nothing", () => {
	assert.equal(answerByKey("self", "no-such-key", "A"), undefined);
	const again = answerByKey("jira", "dupkey", "C");
	assert.equal(again?.state, "answered", "re-answering is idempotent, not an error");
	const rec = JSON.parse(
		fs.readFileSync(path.join(jira, "questions", "dupkey.json"), "utf-8"),
	);
	assert.equal(rec.answer, "B", "the first answer stands");
});

test("a corrupt record is skipped rather than breaking the list", () => {
	const qdir = path.join(jira, "questions");
	fs.writeFileSync(path.join(qdir, "broken.json"), "{not json");
	assert.doesNotThrow(() => questionChoices());
	assert.equal(
		questionChoices().questions.some((q) => q.key === "broken"),
		false,
	);
});

// ── discussing a question in a session (`POST /api/questions/discuss`) ──────
//
// The phone's equivalent of `s` in the TUI's list. The daemon only resolves the
// question and hands `spawnAgent` a prompt, so what is worth pinning here is the
// precondition (never start a session for something nobody is waiting on) and
// that the seed is the same one the TUI sends.

test("a discuss lookup resolves the question the phone asked about", () => {
	writeQ(jira, "PROJ-9.json", { ...base, key: "PROJ-9", title: "discuss me" });
	const found = discussionByKey("jira", "PROJ-9");
	assert.ok(found, "an open question must be discussable");
	assert.equal(found.question.key, "PROJ-9");
	// The phone and the terminal send the same seed, and that seed must NOT tell
	// the session to write the decision back: the record closes as `discussing`
	// and is deleted on the retention timer, so a writeback reports success into a
	// file nothing reads.
	assert.doesNotMatch(found.seed, /answer_question/);
	assert.match(found.seed, /Do not write anything back/, "says not to write back");
	assert.match(found.seed, /Key: PROJ-9 \(source: jira\)/, "still identifies the question");
});

test("the seed the phone starts is byte-identical to the TUI's", () => {
	const found = discussionByKey("jira", "PROJ-9");
	assert.ok(found);
	assert.equal(found.seed, discussionSeed(found.question));
});

test("an already-answered question starts no session", () => {
	const qdir = path.join(jira, "questions");
	fs.writeFileSync(
		path.join(qdir, "answered.json"),
		JSON.stringify({
			...base,
			key: "answered",
			state: "answered",
			answer: "A",
			answeredAt: Date.now(),
		}),
	);
	assert.equal(
		discussionByKey("jira", "answered"),
		undefined,
		"there is nothing left to discuss",
	);
});

test("taking a question into a session CLOSES it, so the job stands down", () => {
	// The whole point of `s`: he chose to handle it with more involvement, so
	// nothing the asking job was waiting on should fire. That makes the record
	// `discussing`, NOT `answered` -- an answered approve question authorises a
	// real public APPROVE, and taking a question to a session is not a sign-off.
	writeQ(jira, "PROJ-11.json", { ...base, key: "PROJ-11", title: "take me over" });
	const taken = takeForDiscussion("jira", "PROJ-11");
	assert.ok(taken, "an open question can be taken");
	assert.equal(taken.question.key, "PROJ-11");

	const rec = JSON.parse(
		fs.readFileSync(path.join(jira, "questions", "PROJ-11.json"), "utf-8"),
	);
	assert.equal(rec.state, "discussing", "closed, not answered");
	assert.ok(rec.discussingAt, "and stamped, so the retention sweep can age it");
	assert.equal(rec.answer, undefined, "no answer was invented for it");

	// Closed means closed: it is off the open count and cannot be taken twice.
	assert.equal(
		questionChoices().questions.filter((q) => q.key === "PROJ-11" && q.state === "open")
			.length,
		0,
	);
	assert.equal(takeForDiscussion("jira", "PROJ-11"), undefined, "cannot be taken twice");
	assert.equal(discussionByKey("jira", "PROJ-11"), undefined);
});

test("a discussed question is never read as authorisation to answer it", () => {
	// `answerByKey` returns the record unchanged for anything not open, so a
	// discuss-then-answer race cannot overwrite the closed state with an answer.
	writeQ(jira, "PROJ-12.json", { ...base, key: "PROJ-12", title: "no answer please" });
	takeForDiscussion("jira", "PROJ-12");
	const after = answerByKey("jira", "PROJ-12", "A");
	assert.equal(after?.state, "discussing", "the discuss state wins");
	const rec = JSON.parse(
		fs.readFileSync(path.join(jira, "questions", "PROJ-12.json"), "utf-8"),
	);
	assert.equal(rec.state, "discussing");
	assert.equal(rec.answer, undefined, "no answer was written onto it");
});

test("a discuss lookup is scoped to its producer, like answering is", () => {
	// PROJ-9 exists under jira only in this tree; claiming it is `self` must not
	// start a session about a different job's question.
	assert.equal(discussionByKey("self", "PROJ-9"), undefined);
	assert.equal(discussionByKey("jira", "no-such-key"), undefined);
});

// ── the phone's answer route must not report a write it did not make ────────

test("the phone refuses to answer a discussing question", () => {
	// Taking a question into a session closes it, so the job that asked decided
	// nothing and is waiting on nothing. `answerByKey` hands back the unchanged
	// record, which used to look like success from the phone.
	const closed = { key: "PROJ-13", state: "discussing", discussingAt: Date.now() } as any;
	assert.match(String(answerRefusal(closed, "A")), /discussion session and is closed/);
});

test("the phone accepts a real answer and rejects a stale one", () => {
	assert.equal(
		answerRefusal({ key: "PROJ-14", state: "answered", answer: "A" } as any, "A"),
		undefined,
		"a write that actually landed is accepted",
	);
	assert.match(
		String(answerRefusal({ key: "PROJ-15", state: "answered", answer: "A" } as any, "B")),
		/already answered/,
		"an answer that did not land is refused",
	);
});

test("an answer written from the phone flips an open record and the route accepts it", () => {
	writeQ(jira, "PROJ-16.json", { ...base, key: "PROJ-16" });
	const after = answerByKey("jira", "PROJ-16", "A");
	assert.equal(answerRefusal(after!, "A"), undefined);
	const rec = JSON.parse(fs.readFileSync(path.join(jira, "questions", "PROJ-16.json"), "utf-8"));
	assert.equal(rec.state, "answered");
	assert.equal(rec.answer, "A");
});

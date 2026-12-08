/**
 * orch-web's question surface: the daemon reads the same records the TUI's
 * `/questions` list does, and an answer from the phone lands in the record the
 * producer polls.
 *
 * These are the parts that break silently -- a source/id mismatch, or an answer
 * written into the wrong producer's directory -- so they are exercised against a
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
const pr = path.join(home, "pr");

process.env.JIRA_AUTOPILOT_STATE = jira;
process.env.PR_AUTOPILOT_STATE = pr;

const { questionChoices } = await import("./server.ts");
const { answerByKey, discussionByKey, discussionSeed } = await import(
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
	// Both configured state dirs are missing at this point.
	const got = questionChoices();
	assert.equal(got.open, 0);
	assert.deepEqual(got.questions, []);
});

test("questions from every producer are returned, tagged with their source", () => {
	writeQ(jira, "PROJ-1.json", { ...base, key: "PROJ-1" });
	writeQ(pr, "example-repo#7.json", { ...base, key: "example-repo#7" });
	const got = questionChoices();
	assert.equal(got.open, 2);
	const bySource = new Map(got.questions.map((q) => [q.source, q.key]));
	assert.equal(bySource.get("jira"), "PROJ-1");
	assert.equal(bySource.get("pr"), "example-repo#7");
});

test("the record's file path is not on the wire", () => {
	const got = questionChoices();
	for (const q of got.questions) {
		assert.equal("file" in q, false, "a client identifies a question by source+key");
	}
});

test("answering by source+key writes to that producer's dir, and only there", () => {
	const answered = answerByKey("pr", "example-repo#7", "A");
	assert.ok(answered);
	assert.equal(answered.state, "answered");

	const prRec = JSON.parse(
		fs.readFileSync(
			path.join(pr, "questions", "example-repo#7.json"),
			"utf-8",
		),
	);
	assert.equal(prRec.state, "answered");
	assert.equal(prRec.answer, "A");
	assert.ok(prRec.answeredAt);

	const jiraRec = JSON.parse(
		fs.readFileSync(path.join(jira, "questions", "PROJ-1.json"), "utf-8"),
	);
	assert.equal(jiraRec.state, "open", "a pr answer must not close a jira question");
});

test("an answered question leaves the open count but stays visible", () => {
	const got = questionChoices();
	assert.equal(got.open, 1);
	assert.equal(got.questions.length, 2, "answered rows linger for the retention window");
	assert.equal(
		got.questions.find((q) => q.key === "example-repo#7")?.answer,
		"A",
	);
});

test("the same key under two producers is addressable independently", () => {
	writeQ(jira, "dupkey.json", { ...base, key: "dupkey" });
	writeQ(pr, "dupkey.json", { ...base, key: "dupkey", decision: "the other one" });
	const before = questionChoices();
	assert.equal(before.open, 3);

	// jira is the one that gets answered, and pr stays open.
	assert.ok(answerByKey("jira", "dupkey", "B"));
	const after = questionChoices();
	const jiraQ = after.questions.find((q) => q.key === "dupkey" && q.source === "jira");
	const prQ = after.questions.find((q) => q.key === "dupkey" && q.source === "pr");
	assert.equal(jiraQ?.answer, "B");
	assert.equal(prQ?.state, "open");
});

test("answering an unknown or already-answered pair does nothing", () => {
	assert.equal(answerByKey("pr", "no-such-key", "A"), undefined);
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
	// The whole seed, not just the prompt string: the child records the decision
	// itself with `answer_question`, so it has to be told the exact source+key.
	assert.match(found.seed, /answer_question/);
	assert.match(found.seed, /source "jira"/);
	assert.match(found.seed, /key "PROJ-9"/);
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

test("a discuss lookup is scoped to its producer, like answering is", () => {
	// PROJ-9 exists under jira only in this tree; claiming it is `pr` must not
	// start a session about a different job's question.
	assert.equal(discussionByKey("pr", "PROJ-9"), undefined);
	assert.equal(discussionByKey("jira", "no-such-key"), undefined);
});

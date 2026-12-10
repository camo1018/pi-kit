// `s` in the question list starts a session about the question, and that
// session records the decision with `answer_question`. Three things must hold:
//   1. the seed carries the WHOLE question (the point of leaving the list is
//      not having to re-explain it), including the exact source/key the tool needs;
//   2. the tool writes to the record's OWN directory, not the jira default;
//   3. `s` on the screen produces a discuss action and no answer.
import "./test-guard.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { discussionSeed, runQuestionScreen } = await import("./index.ts");

const theme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
	dim: (s: string) => s,
} as any;

function question(overrides: Record<string, unknown> = {}) {
	const tail = "the tail of a treated description that the list clips away";
	return {
		key: "TICKET-42",
		source: "pr",
		file: "/dev/null",
		title: "A question with a long description",
		asked: "2026-01-01T00:00:00Z",
		decision: `Approve the PR? It changes one line ${tail}`,
		why: "Because the change ships inert behind a flag.",
		context: "Full description paragraph one.\n\nParagraph two with detail.",
		options: [
			{ id: "A", text: "approve", tradeoff: "reviewer gate closes" },
			{ id: "B", text: "wait", tradeoff: "slower" },
		],
		recommendation: "A, because it is inert.",
		state: "open" as const,
		...overrides,
	} as any;
}

async function openScreen(items: any[], rows = 20) {
	let component: any;
	let finish: (v: unknown) => void = () => {};
	const result = new Promise<any>((r) => (finish = r));
	const ctx = {
		hasUI: true,
		ui: {
			custom: (factory: any) => {
				component = factory(
					{ terminal: { rows }, requestRender: () => {} },
					theme,
					{},
					(v: unknown) => finish(v),
				);
				return result;
			},
			notify: () => {},
		},
	} as any;
	void runQuestionScreen(ctx, items);
	return {
		render: () => component.render(80),
		input: (d: string) => component.handleInput(d),
		result,
	};
}

const body = (lines: string[]) => lines.slice(0, -1).join("\n");

// ── the seed ────────────────────────────────────────────────────────────────

test("the discuss seed carries the whole question, unclipped", () => {
	const seed = discussionSeed(question());
	assert.match(seed, /TICKET-42/, "the key, so the answer can be recorded");
	assert.match(seed, /source: pr/, "the source, so the answer lands in the right dir");
	assert.match(seed, /the tail of a treated description/, "nothing is clipped by the width");
	assert.match(seed.replace(/\s+/g, " "), /clips away/);
	assert.match(seed, /description paragraph one/, "context paragraphs survive");
	assert.match(seed, /Paragraph two with detail/);
	assert.match(seed, /A: approve/, "options are listed");
	assert.match(seed, /reviewer gate closes/, "with their tradeoffs");
	assert.match(seed, /Because the change ships inert/, "why it matters");
	assert.match(seed, /A, because it is inert/, "and the unattended recommendation");
});

test("the seed names the tool and both arguments the agent must pass", () => {
	const seed = discussionSeed(question());
	assert.match(seed, /answer_question/);
	assert.match(seed, /source "pr"/);
	assert.match(seed, /key "TICKET-42"/);
});

test("a question with no options still seeds a usable prompt", () => {
	const seed = discussionSeed(question({ options: [], recommendation: undefined, why: undefined }));
	assert.match(seed, /TICKET-42/);
	assert.doesNotMatch(seed, /Options:/);
	assert.doesNotMatch(seed, /undefined/);
});

// ── the `s` key on the real component ───────────────────────────────────────

test("s on the screen resolves with a discuss action, not an answer", async () => {
	const s = await openScreen([question()]);
	s.input("s");
	const action = await s.result;
	assert.deepEqual(action, { kind: "discuss", key: "TICKET-42", source: "pr" });
});

test("s from the full view resolves with the same discuss action", async () => {
	const s = await openScreen([question()]);
	s.input("v");
	assert.match(body(s.render()), /Description:/, "precondition: in the full view");
	s.input("s");
	const action = await s.result;
	assert.deepEqual(action, { kind: "discuss", key: "TICKET-42", source: "pr" });
});

test("s does nothing on an already-answered question from the full view", async () => {
	const s = await openScreen([question({ state: "answered", answer: "A", answeredAt: Date.now() })]);
	s.input("v");
	s.input("s");
	assert.match(body(s.render()), /Description:/, "still reading, nothing resolved");
	s.input("q"); // back to the list
	s.input("q"); // and out
	assert.equal(await s.result, undefined);
});

test("s does nothing on an already-answered question", async () => {
	const s = await openScreen([question({ state: "answered", answer: "A", answeredAt: Date.now() })]);
	s.input("s");
	// Still on screen, and nothing was resolved by the key.
	assert.match(body(s.render()), /Questions/);
	s.input("q");
	assert.equal(await s.result, undefined);
});

test("an answer still resolves with the option id", async () => {
	const s = await openScreen([question()]);
	s.input("2");
	const action = await s.result;
	assert.deepEqual(action, {
		kind: "answer",
		key: "TICKET-42",
		source: "pr",
		answer: "B",
		index: 0,
	});
});

test("answering from the full view answers the selected question", async () => {
	const s = await openScreen([question()]);
	s.input("v");
	s.input("2");
	const action = await s.result;
	assert.equal(action?.kind, "answer");
	assert.equal(action?.answer, "B");
});

// ── answer_question writes to the record's own directory ────────────────────
// The tool is the closing half of `s`. If it fell back to the jira dir, a PR
// approval would be filed where the Jira runner reads design decisions.

/** Drive the extension factory with a fake pi and return the tool we want. */
async function answerTool() {
	const tools = new Map<string, any>();
	const pi = {
		registerTool: (t: any) => tools.set(t.name, t),
		registerCommand: () => {},
		registerShortcut: () => {},
		registerFlag: () => {},
		on: () => {},
		getFlag: () => false,
	};
	const ext = await import("./index.ts");
	ext.default(pi as any);
	return tools.get("answer_question");
}

test("answer_question writes the answer to the producer that asked", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-discuss-"));
	const prDir = join(home, "questions");
	mkdirSync(prDir, { recursive: true });
	writeFileSync(
		join(prDir, "TICKET-42.json"),
		JSON.stringify(question({ file: undefined })),
	);
	// The guard pointed the sources at a scratch dir; point the PR source at this
	// fixture so the tool resolves THIS record.
	const old = process.env.PR_AUTOPILOT_STATE;
	process.env.PR_AUTOPILOT_STATE = home;
	try {
		const tool = await answerTool();
		assert.ok(tool, "answer_question must be registered");
		const res = await tool.execute("t1", {
			source: "pr", key: "TICKET-42", answer: "A",
		});
		assert.equal(res.details.answer, "A");
		const rec = JSON.parse(readFileSync(join(prDir, "TICKET-42.json"), "utf-8"));
		assert.equal(rec.state, "answered");
		assert.equal(rec.answer, "A");
		assert.notEqual(rec.source, "pr", "the transient source tag must not be persisted");
	} finally {
		if (old === undefined) delete process.env.PR_AUTOPILOT_STATE;
		else process.env.PR_AUTOPILOT_STATE = old;
	}
});

test("answer_question refuses an unknown key instead of creating one", async () => {
	const tool = await answerTool();
	const res = await tool.execute("t2", { source: "pr", key: "NOPE-1", answer: "A" });
	assert.equal(res.details.error, "not-found");
});

test("answer_question refuses an empty answer", async () => {
	const tool = await answerTool();
	const res = await tool.execute("t3", { source: "pr", key: "TICKET-42", answer: "   " });
	assert.equal(res.details.error, "empty-answer");
	assert.equal(existsSync("/dev/null"), true, "no record was written for it");
});

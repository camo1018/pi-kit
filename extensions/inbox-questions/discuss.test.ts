// `s` in the question list starts a session about the question, and that CLOSES
// the record as `discussing`. Three things must hold:
//   1. the seed carries the WHOLE question (the point of leaving the list is
//      not having to re-explain it), including its source/key so the record can
//      be named;
//   2. the seed must NOT tell the session to write the decision back: the record
//      is closed and deleted on the retention timer, so a writeback would report
//      success into a file nothing reads;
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

test("the seed does NOT tell the session to write the decision back", () => {
	// The record closed as `discussing` when the session started, and a closed
	// record is deleted on the retention timer. Instructing the session to call
	// answer_question promised a record that cannot exist, and following it
	// reported "Answered ..." while writing nothing.
	const seed = discussionSeed(question());
	assert.doesNotMatch(seed, /answer_question/);
	assert.doesNotMatch(seed, /record my decision/);
	assert.match(seed, /stood down|stand down/, "still says the job is off it");
	// "the job stood down" alone reads as an FYI. The seed must also tell the
	// session NOT to write back, or a model that wants to be helpful invents the
	// writeback the silence was meant to rule out.
	assert.match(seed, /Do not write anything back/, "says not to write back");
	assert.match(seed, /ticket or the PR/, "and where a durable decision goes");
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

test("taking a question into a session closes it as `discussing`", async () => {
	// The record must stop being `open` the moment the session starts, so the job
	// that asked stands down instead of acting on a question the human has picked
	// up himself. It must also NOT become `answered`: an answered approve question
	// authorises a real public APPROVE.
	const home = mkdtempSync(join(tmpdir(), "pi-question-discuss-"));
	const qdir = join(home, "jira", "questions");
	mkdirSync(qdir, { recursive: true });
	writeFileSync(join(qdir, "TICKET-77.json"), JSON.stringify({
		...question(),
		key: "TICKET-77",
		source: undefined,
		state: "open",
	}, null, 1));
	const prev = process.env.JIRA_AUTOPILOT_STATE;
	const prevSelf = process.env.SELF_AUTOPILOT_STATE;
	const prevPr = process.env.PR_AUTOPILOT_STATE;
	process.env.JIRA_AUTOPILOT_STATE = join(home, "jira");
	process.env.PR_AUTOPILOT_STATE = join(home, "pr-absent");
	process.env.SELF_AUTOPILOT_STATE = join(home, "self-absent");
	try {
		const iso = await import("./index.ts");
		const items = iso.readQuestions().filter((q) => q.key === "TICKET-77");
		assert.equal(items.length, 1, "precondition: the question is open");
		let discussed: any;
		const ctx = {
			hasUI: true,
			cwd: tmpdir(),
			ui: {
				custom: (factory: any) => {
					let finish: (v: unknown) => void = () => {};
					const result = new Promise<any>((r) => (finish = r));
					const comp = factory(
						{ terminal: { rows: 30 }, requestRender: () => {} },
						theme,
						{},
						(v: unknown) => finish(v),
					);
					comp.handleInput("s");
					return result;
				},
				notify: () => {},
				setStatus: () => {},
			},
		} as any;
		void iso.showQuestions(ctx, items, (q: any) => {
			discussed = q;
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(discussed?.key, "TICKET-77", "the session was started");

		const rec = JSON.parse(readFileSync(join(qdir, "TICKET-77.json"), "utf-8"));
		assert.equal(rec.state, "discussing", "closed, so the job takes no action");
		assert.ok(rec.discussingAt, "stamped for the retention sweep");
		assert.equal(rec.answer, undefined, "and no answer was invented");
		assert.equal(iso.openCount(), 0, "no longer counted as awaiting");
	} finally {
		if (prev === undefined) delete process.env.JIRA_AUTOPILOT_STATE;
		else process.env.JIRA_AUTOPILOT_STATE = prev;
		if (prevPr === undefined) delete process.env.PR_AUTOPILOT_STATE;
		else process.env.PR_AUTOPILOT_STATE = prevPr;
		if (prevSelf === undefined) delete process.env.SELF_AUTOPILOT_STATE;
		else process.env.SELF_AUTOPILOT_STATE = prevSelf;
	}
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

// The tool's promptGuidelines are what the MODEL sees, and they outrank the seed
// text in practice. They used to name the one path that cannot work ("when a
// session was started from a /questions question"), which is how a discuss
// session ends up asking the user to record a decision nothing is waiting on.
// No test covered them, so the seed fix could not catch the contradiction.
test("answer_question's prompt guidance targets an OPEN question, not a discussed one", async () => {
	const tool = await answerTool();
	const guidance = [tool.description, ...(tool.promptGuidelines ?? [])].join("\n");
	assert.match(guidance, /still open|still OPEN/i, "scoped to open questions");
	assert.doesNotMatch(
		guidance,
		/session was started from/i,
		"must not point at the closed discussion path",
	);
	assert.doesNotMatch(
		guidance,
		/\(both are in the discussion prom/i,
		"the discussion prompt is where a CLOSED record lives",
	);
});

test("answer_question refuses a DISCUSSING record instead of falsely reporting success", async () => {
	// The record `s` leaves behind is closed and expires on the retention timer.
	// answer_question used to fall through to answerByKey, which returns early on
	// anything but `open` -- so it said "Answered ..." and wrote nothing. A caller
	// had no way to tell that from a real write.
	const home = mkdtempSync(join(tmpdir(), "pi-discuss-closed-"));
	const prDir = join(home, "questions");
	mkdirSync(prDir, { recursive: true });
	writeFileSync(
		join(prDir, "TICKET-88.json"),
		JSON.stringify({
			...question(),
			key: "TICKET-88",
			file: undefined,
			state: "discussing",
			discussingAt: Date.now(),
		}),
	);
	const old = process.env.PR_AUTOPILOT_STATE;
	process.env.PR_AUTOPILOT_STATE = home;
	try {
		const tool = await answerTool();
		const res = await tool.execute("t4", { source: "pr", key: "TICKET-88", answer: "A" });
		assert.equal(res.details.error, "discussing", "must refuse, not claim success");
		assert.doesNotMatch(res.content[0].text, /^Answered /, "must not say it answered");
		const rec = JSON.parse(readFileSync(join(prDir, "TICKET-88.json"), "utf-8"));
		assert.equal(rec.state, "discussing", "the closed record is untouched");
		assert.equal(rec.answer, undefined, "and no answer was invented");
	} finally {
		if (old === undefined) delete process.env.PR_AUTOPILOT_STATE;
		else process.env.PR_AUTOPILOT_STATE = old;
	}
});

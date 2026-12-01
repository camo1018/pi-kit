// The answer body of a long question is taller than the terminal, and the
// overlay does not scroll on its own — this pins the window that makes the
// bottom of an answer reachable.
import "./test-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const { runQuestionScreen } = await import("./index.ts");

const theme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
	dim: (s: string) => s,
} as any;

/** A long question: context tall enough to need scrolling on a 20-row terminal. */
function longQuestion(overrides: Record<string, unknown> = {}) {
	return {
		key: "TICKET-1",
		source: "jira",
		file: "/dev/null",
		title: "A long one",
		asked: "2026-01-01T00:00:00Z",
		decision: "Pick one",
		why: "Because reasons",
		context: Array.from({ length: 220 }, (_, i) => `context line ${i}`).join(" "),
		options: [
			{ id: "A", text: "first" },
			{ id: "B", text: "second" },
		],
		recommendation: "B",
		state: "open",
		...overrides,
	} as any;
}

/** Drive one pass of the screen against a fake terminal and return it. */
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

test("a long answer can be scrolled to its end, so nothing is cut off", async () => {
	const s = await openScreen([longQuestion()], 20);
	const first = body(s.render());
	assert.match(first, /Decision: Pick one/, "the answer starts on screen");
	assert.doesNotMatch(first, /My pick: B/, "and the tail is below the fold");

	for (let i = 0; i < 10; i++) s.input("\u001b[6~"); // page down
	const last = body(s.render());
	assert.match(last, /My pick: B/, "the bottom of the answer is reachable");
	// The key hints live only in the fixed footer row, drawn once. A second copy
	// inside the scrollable body showed two near-identical rows at the bottom.
	const all = s.render();
	assert.match(all.at(-1) ?? "", /esc close/, "the hint line is in the footer");
	assert.equal(
		all.filter((l) => l.includes("esc close")).length,
		1,
		"and is drawn once, not in both the body and the footer",
	);
});

test("scrolling back up returns to the top of the answer", async () => {
	const s = await openScreen([longQuestion()], 20);
	for (let i = 0; i < 10; i++) s.input("\u001b[6~");
	assert.doesNotMatch(body(s.render()), /Decision: Pick one/);
	for (let i = 0; i < 20; i++) s.input("\u001b[5~"); // page up, clamped
	assert.match(body(s.render()), /Decision: Pick one/, "clamped at the top");
});

test("the view never renders more lines than the terminal has", async () => {
	const s = await openScreen([longQuestion()], 20);
	for (let i = 0; i < 10; i++) {
		assert.ok(s.render().length <= 20, `rendered ${s.render().length} lines`);
		s.input("\u001b[6~");
	}
});

test("q closes the screen instead of being swallowed by scrolling", async () => {
	const s = await openScreen([longQuestion()], 20);
	s.input("q");
	assert.equal(await s.result, undefined);
});

// --- the full description view (`v`) ---------------------------------------
// The list clips `decision` to one line (that is the point of the list). `v` is
// the way to read the whole thing, so it must show every word of it.

function clippedQuestion() {
	const tail = "this tail is what the list cuts off";
	return longQuestion({
		decision: `A single very long sentence about the WHAT that runs well past the width ${tail}`,
		context: "short context",
		recommendation: "A",
	});
}

/** Join the on-screen body across scroll positions, so nothing hidden counts. */
async function readAll(s: Awaited<ReturnType<typeof openScreen>>) {
	const seen: string[] = [body(s.render())];
	for (let i = 0; i < 12; i++) {
		s.input("\u001b[6~");
		seen.push(body(s.render()));
	}
	return seen.join("\n");
}

test("the list clips the decision, and v shows all of it", async () => {
	const s = await openScreen([clippedQuestion()], 20);
	assert.match(body(s.render()), /Decision:/);
	assert.doesNotMatch(body(s.render()), /cuts off/, "the list clips it by design");

	s.input("v");
	const full = await readAll(s);
	assert.match(full, /this tail is what the list cuts off/, "v reveals the whole WHAT");
	assert.match(full, /Description:/, "and labels the description");
});

test("v is a reading mode: q returns to the list instead of closing", async () => {
	const s = await openScreen([clippedQuestion()], 20);
	s.input("v");
	s.input("q");
	assert.match(body(s.render()), /Questions/, "back on the list");
	// The hints are in the fixed footer row, which `body` strips.
	assert.match(s.render().at(-1) ?? "", /a answer/, "with the list key hints");
});

test("the detail view never renders more lines than the terminal has", async () => {
	const s = await openScreen([clippedQuestion()], 20);
	s.input("v");
	for (let i = 0; i < 10; i++) {
		assert.ok(s.render().length <= 20, `rendered ${s.render().length} lines`);
		s.input("\u001b[6~");
	}
});

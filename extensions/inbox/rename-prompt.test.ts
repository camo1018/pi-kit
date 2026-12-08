/**
 * The rename box: `ctrl+s` for a model-suggested name, and no empty submits.
 *
 * Drives the REAL component against a fake terminal, so it covers the input
 * handling that a pure-function test cannot reach.
 *
 * The behaviours pinned here are the ones that were wrong before:
 *   - an empty box used to be a silent, usually-failing auto-title. Now it is
 *     just an error, and auto-titling is an explicit key.
 *   - the suggestion used to be applied by a separate top-level shortcut. Now
 *     it fills the box in place, so nothing is renamed behind a keypress you
 *     did not intend.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { RenamePromptComponent } = await import("./index.ts");

const theme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
	dim: (s: string) => s,
} as any;

/** Minimal TUI: the component only asks for rows and requestRender. */
function fakeTui(rows = 24) {
	const renders: number[] = [];
	return {
		renders,
		tui: {
			terminal: { rows },
			requestRender: () => renders.push(1),
		} as any,
	};
}

function mount(opts: {
	current?: string;
	onSuggest?: () => Promise<string | undefined>;
	rows?: number;
} = {}) {
	const { tui, renders } = fakeTui(opts.rows);
	const results: (string | undefined)[] = [];
	const c = new RenamePromptComponent(
		tui,
		theme,
		(v: string | undefined) => results.push(v),
		"Rename session",
		"Current: (none)",
		opts.current ?? "",
		opts.onSuggest,
	);
	c.focused = true;
	return { c, results, tui, renders };
}

/** Flush pending microtasks (the suggest path is async). */
const settle = () => new Promise((r) => setTimeout(r, 0));

test("typing a name and pressing enter returns it", () => {
	const { c, results } = mount();
	for (const ch of "test gap") c.handleInput(ch);
	c.handleInput("\r");
	assert.deepEqual(results, ["test gap"]);
});

test("an empty submit is refused, not treated as auto-title", () => {
	const { c, results } = mount();
	c.handleInput("\r");
	assert.deepEqual(results, [], "an empty box must not close the prompt");
});

test("the refusal message points at ctrl+s and the current name", () => {
	const { c, renders } = mount();
	c.handleInput("\r");
	const lines = c.render(80).join("\n");
	assert.match(lines, /ctrl\+s suggest/);
	assert.ok(renders.length > 0, "the error must trigger a render");
});

test("escape cancels without a value", () => {
	const { c, results } = mount();
	c.handleInput("x");
	c.handleInput("\x1b");
	assert.deepEqual(results, [undefined]);
});

test("ctrl+s asks the suggester and fills the box", async () => {
	let asked = 0;
	const { c, results } = mount({
		onSuggest: async () => {
			asked += 1;
			return "Suggested name";
		},
	});
	c.handleInput("\x13");
	await settle();
	assert.equal(asked, 1, "exactly one suggestion per keypress");
	// Assert on the input's value, not the rendered line: the box renders a
	// cursor escape sequence inside the text, which a regex over the output
	// would have to strip.
	c.handleInput("\r");
	assert.deepEqual(results, ["Suggested name"]);
});

test("a suggested name is still editable before saving", async () => {
	const { c, results } = mount({ onSuggest: async () => "Base name" });
	c.handleInput("\x13");
	await settle();
	c.handleInput("!");
	c.handleInput("\r");
	assert.deepEqual(results, ["Base name!"]);
});

test("a failed suggestion leaves the box alone and shows the reason", async () => {
	const { c, results } = mount({
		onSuggest: async () => {
			throw new Error("timed out after 20s");
		},
	});
	c.handleInput("typed by hand");
	c.handleInput("\x13");
	await settle();
	const lines = c.render(80).join("\n");
	assert.match(lines, /timed out after 20s/);
	// The hand-typed name survives a failed suggestion.
	c.handleInput("\r");
	assert.deepEqual(results, ["typed by hand"]);
});

test("ctrl+s is ignored when no suggester is installed", () => {
	const { c, results } = mount();
	c.handleInput("\x13");
	// Nothing to suggest: the box stays open and unchanged.
	assert.deepEqual(results, []);
	const lines = c.render(80).join("\n");
	assert.ok(!/ctrl\+s suggest/.test(lines), "the hint is hidden without a suggester");
});

test("the ctrl+s hint is shown whenever a suggester exists", () => {
	const { c } = mount({ onSuggest: async () => "x" });
	assert.match(c.render(80).join("\n"), /ctrl\+s suggest a name/);
});

test("a second ctrl+s while suggesting does not double-ask", async () => {
	let asked = 0;
	let release: ((v: string) => void) | undefined;
	const { c } = mount({
		onSuggest: () =>
			new Promise<string>((resolve) => {
				asked += 1;
				release = resolve;
			}),
	});
	c.handleInput("\x13");
	c.handleInput("\x13");
	await settle();
	assert.equal(asked, 1, "a second press while in flight is ignored");
	release?.("late");
	await settle();
});

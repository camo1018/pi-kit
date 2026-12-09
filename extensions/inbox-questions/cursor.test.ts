// Answering a question moves its row out of the open section, and the screen is
// re-opened against the re-read queue. That re-open used to start at row 0, so a
// decision made on the tenth row threw the cursor back to the top of the list.
// These tests pin the cursor staying where the work was.
import "./test-guard.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { showQuestions, readQuestions } = await import("./index.ts");

const theme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
	dim: (s: string) => s,
} as any;

/** Four open questions, each with a decision string unique to its row. */
function seedQueue(n = 4) {
	const home = mkdtempSync(join(tmpdir(), "pi-questions-cursor-"));
	process.env.JIRA_AUTOPILOT_STATE = home;
	process.env.PR_AUTOPILOT_STATE = join(home, "pr");
	process.env.SELF_AUTOPILOT_STATE = join(home, "self");
	const dir = join(home, "questions");
	mkdirSync(dir, { recursive: true });
	for (let i = 1; i <= n; i++) {
		writeFileSync(
			join(dir, `TICKET-${i}.json`),
			JSON.stringify({
				key: `TICKET-${i}`,
				title: `question ${i}`,
				asked: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
				decision: `DECISION-FOR-${i}`,
				why: `why ${i}`,
				context: `context ${i}`,
				options: [
					{ id: "A", text: "yes" },
					{ id: "B", text: "no" },
				],
				recommendation: "A",
				state: "open",
			}),
		);
	}
	return home;
}

/**
 * Drive `showQuestions` against a fake terminal. Every time the list re-opens it
 * is pushed onto `screens`, so a test can look at the cursor the re-open landed
 * on (the detail block names the selected row).
 */
async function openList(items: any[], rows = 24) {
	const screens: any[] = [];
	const ctx = {
		hasUI: true,
		cwd: tmpdir(),
		ui: {
			custom: (factory: any) => {
				let finish: (v: unknown) => void = () => {};
				const result = new Promise<any>((r) => (finish = r));
				screens.push(
					factory(
						{ terminal: { rows }, requestRender: () => {} },
						theme,
						{},
						(v: unknown) => finish(v),
					),
				);
				return result;
			},
			notify: () => {},
			setStatus: () => {},
		},
	} as any;
	const done = showQuestions(ctx, items);
	return {
		screens,
		done,
		/** The body of the most recently opened screen, footer stripped. */
		body: () => screens.at(-1)!.render(80).slice(0, -1).join("\n"),
		input: (d: string) => screens.at(-1)!.handleInput(d),
	};
}

test("answering keeps the cursor where the row used to be, not at the top", async () => {
	seedQueue(4);
	const list = await openList(readQuestions());
	assert.equal(list.screens.length, 1);

	// Walk down to the third row and answer it. Its row then moves into the
	// answered section, and the fourth row slides up into the third slot.
	list.input("j");
	list.input("j");
	assert.match(list.body(), /DECISION-FOR-3/, "the cursor is on row 3");
	list.input("1");
	await Promise.resolve();
	await Promise.resolve();

	assert.equal(list.screens.length, 2, "the list re-opened after the answer");
	assert.match(list.body(), /DECISION-FOR-4/, "and the cursor took the row that moved up");
	assert.doesNotMatch(list.body(), /DECISION-FOR-1/, "not the top of the list");
	// The answered row is still on screen, in the answered section.
	assert.match(list.body(), /✓ TICKET-3/, "the row it replaced flipped to answered");

	list.input("q");
	assert.equal(await list.done, undefined);
});

test("the cursor is clamped when the queue shrinks under it", async () => {
	seedQueue(4);
	const list = await openList(readQuestions());
	list.input("j");
	list.input("j");
	list.input("j");
	assert.match(list.body(), /DECISION-FOR-4/, "on the last row");
	list.input("1");
	await Promise.resolve();
	await Promise.resolve();

	// Only the answered row remains after the four open ones are gone; the carried
	// index (3) must not point past the end of the new list.
	assert.ok(list.screens.at(-1));
	assert.doesNotThrow(() => list.body());
	assert.match(list.body(), /DECISION-FOR-4/, "still rendering, clamped to a real row");
});

test("the full view answers with the same keys as the summary", async () => {
	seedQueue(2);
	const list = await openList(readQuestions());
	list.input("v");
	assert.match(list.body(), /Description:/, "in the full view");
	list.input("2"); // option B
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(list.screens.length, 2, "the answer was recorded and the list re-opened");
	list.input("q");
	await list.done;
});

test("a cursor carried far down the list is scrolled into view on re-open", async () => {
	// The re-opened screen starts at scroll 0, so a carried tenth-row cursor would
	// be selected but off-screen — the list would look like it jumped anyway.
	seedQueue(12);
	const list = await openList(readQuestions(), 16);
	for (let i = 0; i < 9; i++) list.input("j");
	list.input("1"); // answer the tenth question
	await Promise.resolve();
	await Promise.resolve();

	const rows = list.body().split("\n");
	assert.equal(rows.length <= 15, true, "the body still fits the terminal");
	assert.match(list.body(), /DECISION-FOR-11/, "the carried row is the selection");
	assert.match(list.body(), /TICKET-11 — question 11/, "and it is actually on screen");
});

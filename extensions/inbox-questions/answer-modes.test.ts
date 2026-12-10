import assert from "node:assert/strict";
import { test } from "node:test";

const { feedAnswer } = await import("./index.ts");

const list = () => ({ mode: "list" as const, optCursor: 0, draft: "" });
const CAN = { canAnswer: true, optionCount: 3 };
const NO = { canAnswer: false, optionCount: 0 };

test("a opens text mode, typing builds a draft, enter answers", () => {
	let st = list();
	let step = feedAnswer(st, "a", CAN);
	assert.equal(step.state.mode, "text");
	st = step.state;
	for (const ch of ["B", " ", "ok"]) st = feedAnswer(st, ch, CAN).state;
	assert.equal(st.draft, "B ok");
	step = feedAnswer(st, "\r", CAN);
	assert.deepEqual(step.done, { answer: "B ok" });
	assert.equal(step.state.mode, "list", "returns to list after answering");
});

test("text mode: esc returns to the list and discards the draft", () => {
	let st = feedAnswer(list(), "a", CAN).state;
	st = feedAnswer(st, "x", CAN).state;
	const step = feedAnswer(st, "\u001b", CAN);
	assert.equal(step.state.mode, "list");
	assert.equal(step.state.draft, "");
	assert.equal(step.done, undefined);
});

test("text mode: enter on an empty draft does not answer", () => {
	const step = feedAnswer({ mode: "text", optCursor: 0, draft: "   " }, "\r", CAN);
	assert.equal(step.done, undefined, "whitespace-only must not answer");
	assert.equal(step.state.mode, "list");
});

test("backspace edits the draft", () => {
	let st = feedAnswer(list(), "a", CAN).state;
	st = feedAnswer(st, "ab", CAN).state;
	st = feedAnswer(st, "\u007f", CAN).state;
	assert.equal(st.draft, "a");
});

test("o opens option mode and enter picks the highlighted option", () => {
	let st = feedAnswer(list(), "o", CAN).state;
	assert.equal(st.mode, "option");
	const step = feedAnswer(st, "\r", CAN);
	assert.deepEqual(step.done, { answer: "0" }, "index 0 = first option");
});

test("option mode: arrows move the cursor and are clamped", () => {
	let st = feedAnswer(list(), "o", CAN).state;
	st = feedAnswer(st, "j", CAN).state;
	assert.equal(st.optCursor, 1);
	st = feedAnswer(st, "j", CAN).state;
	st = feedAnswer(st, "j", CAN).state;
	st = feedAnswer(st, "j", CAN).state;
	assert.equal(st.optCursor, 2, "clamped to the last option");
	st = feedAnswer(st, "k", CAN).state;
	assert.equal(st.optCursor, 1);
});

test("number keys answer directly with that option", () => {
	assert.deepEqual(feedAnswer(list(), "1", CAN).done, { answer: "0" });
	assert.deepEqual(feedAnswer(list(), "3", CAN).done, { answer: "2" });
});

test("an out-of-range number does nothing", () => {
	assert.equal(feedAnswer(list(), "9", { canAnswer: true, optionCount: 3 }).done, undefined);
});

test("q and esc close the screen from the list", () => {
	assert.equal(feedAnswer(list(), "q", CAN).close, true);
	assert.equal(feedAnswer(list(), "\u001b", CAN).close, true);
});

test("on an answered question, answer keys do nothing", () => {
	assert.equal(feedAnswer(list(), "a", NO).state.mode, "list");
	assert.equal(feedAnswer(list(), "o", NO).state.mode, "list");
	assert.equal(feedAnswer(list(), "1", NO).done, undefined);
	assert.equal(feedAnswer(list(), "s", NO).discuss, undefined, "nothing to discuss once answered");
});

test("s asks to discuss the question in its own session", () => {
	const step = feedAnswer(list(), "s", CAN);
	assert.equal(step.discuss, true);
	assert.equal(step.close, undefined, "discussing must not close the screen first");
	assert.equal(step.done, undefined, "and must not answer the question");
	assert.equal(step.state.mode, "list");
});

test("s discusses from the full view too, where a long decision gets read", () => {
	const step = feedAnswer(detail(), "s", CAN);
	assert.equal(step.discuss, true);
	assert.equal(step.close, undefined, "discussing must not close the screen first");
	assert.equal(step.done, undefined, "and must not answer the question");

	// Still inert on a question with nothing left to discuss.
	assert.equal(feedAnswer(detail(), "s", NO).discuss, undefined);
});

test("up/down in list mode report a move instead of being swallowed", () => {
	assert.equal(feedAnswer(list(), "k", CAN).move, "up");
	assert.equal(feedAnswer(list(), "j", CAN).move, "down");
});

// --- scroll window (the answer body must not be cut off at the bottom) -------

const { scrollWindow } = await import("./index.ts");

test("scrollWindow: a body shorter than the viewport needs no scrolling", () => {
	const win = scrollWindow(5, 10, 0);
	assert.equal(win.max, 0);
	assert.equal(win.scroll, 0);
	assert.deepEqual([win.start, win.end], [0, 5], "clamped to the real line count");
	assert.equal(win.pct, 100);
});

test("scrollWindow: scrolling past the end stops at the last full window", () => {
	const win = scrollWindow(100, 10, 95);
	assert.equal(win.scroll, 90, "max = total - height");
	assert.deepEqual([win.start, win.end], [90, 100], "end of the body is visible");
	assert.equal(win.pct, 100);
});

test("scrollWindow: negative offsets clamp to the top", () => {
	const win = scrollWindow(100, 10, -5);
	assert.equal(win.scroll, 0);
	assert.equal(win.pct, 10);
});

test("scrollWindow: degenerate heights/values do not produce a broken window", () => {
	assert.equal(scrollWindow(0, 0, 0).max, 0);
	const one = scrollWindow(100, 0, 3);
	assert.deepEqual([one.start, one.end], [3, 4], "height floors at 1 line");
	assert.equal(scrollWindow(100, 10, NaN).scroll, 0, "NaN offset reads as top");
});

// --- full-description mode (`v`) -------------------------------------------
// The list clips the description to one line; `v` must show all of it and must
// never be able to close the screen from inside.

const detail = () => ({ mode: "detail" as const, optCursor: 0, draft: "" });

test("v opens the full description and esc/v/q all return to the list", () => {
	assert.equal(feedAnswer(list(), "v", CAN).state.mode, "detail");
	for (const k of ["\u001b", "v", "q"]) {
		const step = feedAnswer(detail(), k, CAN);
		assert.equal(step.state.mode, "list", `${JSON.stringify(k)} goes back`);
		assert.equal(step.close, undefined, `${JSON.stringify(k)} must not close`);
	}
});

test("detail mode answers the same way the list does", () => {
	// The full view is where a long decision actually gets read, so it cannot be a
	// dead end that forces `v` back to the summary before choosing.
	assert.equal(feedAnswer(detail(), "a", CAN).state.mode, "text");
	assert.equal(feedAnswer(detail(), "o", CAN).state.mode, "option");
	assert.deepEqual(feedAnswer(detail(), "1", CAN).done, { answer: "0" });
	// Movement stays list-only: the selection is behind `v` (the arrows scroll the
	// document here instead, handled by the component).
	for (const k of ["j", "k"]) {
		const step = feedAnswer(detail(), k, CAN);
		assert.equal(step.state.mode, "detail", `${k} does not leave the full view`);
		assert.equal(step.move, undefined, `${k} must not move the list selection`);
	}
});

test("answering from the full view returns there when the prompt is cancelled", () => {
	// Escaping an option pick or a text draft must land back where it was opened,
	// not dump you out into the summary having lost your place in the description.
	const opt = feedAnswer(detail(), "o", CAN).state;
	assert.equal(opt.back, "detail");
	assert.equal(feedAnswer(opt, "\u001b", CAN).state.mode, "detail");

	let txt = feedAnswer(detail(), "a", CAN).state;
	assert.equal(txt.back, "detail");
	txt = feedAnswer(txt, "x", CAN).state;
	const step = feedAnswer(txt, "\u001b", CAN);
	assert.equal(step.state.mode, "detail");
	assert.equal(step.state.draft, "", "and discards the draft it abandoned");

	// A prompt opened from the list still returns to the list.
	const fromList = feedAnswer(list(), "o", CAN).state;
	assert.equal(feedAnswer(fromList, "q", CAN).state.mode, "list");
});

test("an answered question cannot be answered again from the full view", () => {
	for (const k of ["a", "o", "1"]) {
		const step = feedAnswer(detail(), k, NO);
		assert.equal(step.state.mode, "detail");
		assert.equal(step.done, undefined, `${k} must not answer`);
	}
});

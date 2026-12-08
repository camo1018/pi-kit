/**
 * `ctrl+shift+r` — auto-title with no prompt.
 *
 * The contract worth pinning is the failure half: a dead model, a refusal, or an
 * empty answer must leave the session's existing name ALONE. A shortcut that
 * can blank a session name is worse than no shortcut, because the name is the
 * only handle you have on that session in the inbox.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { autoTitle } = await import("./index.ts");

/** Fake pi: records the session name writes. */
function fakePi() {
	const names: string[] = [];
	return {
		names,
		pi: {
			setSessionName: (n: string) => names.push(n),
			registerShortcut: () => {},
			registerCommand: () => {},
			registerTool: () => {},
			on: () => {},
			getSessionName: () => "keep me",
		} as any,
	};
}

/** Fake ctx: records notifications and status updates. */
function fakeCtx(renameTarget?: {
	label: string;
	current: string;
	apply: (name: string) => string | undefined;
}) {
	const notes: { text: string; level: string }[] = [];
	const statuses: (string | undefined)[] = [];
	(globalThis as any)[Symbol.for("pi.inbox.rename-target")] = renameTarget
		? () => renameTarget
		: undefined;
	return {
		notes,
		statuses,
		ctx: {
			ui: {
				notify: (text: string, level: string) => notes.push({ text, level }),
				setStatus: (_k: string, v: string | undefined) => statuses.push(v),
			},
			sessionManager: { getSessionFile: () => "/tmp/fake.jsonl" },
			model: undefined,
			modelRegistry: {},
		} as any,
	};
}

const ok = async () => ({ title: "A good name" });
const fail = (reason: string) => async () => ({ reason });

test("a suggestion is applied to the current session", async () => {
	const { pi, names } = fakePi();
	const { ctx, notes } = fakeCtx();
	await autoTitle(pi, ctx, ok);
	assert.deepEqual(names, ["A good name"]);
	assert.match(notes.at(-1)!.text, /A good name/);
});

test("the status is cleared after a success", async () => {
	const { pi } = fakePi();
	const { ctx, statuses } = fakeCtx();
	await autoTitle(pi, ctx, ok);
	assert.equal(statuses[0], "✦ suggesting a name…");
	assert.equal(statuses.at(-1), undefined, "the status must not be left behind");
});

test("a FAILED suggestion leaves the existing name untouched", async () => {
	const { pi, names } = fakePi();
	const { ctx, notes } = fakeCtx();
	await autoTitle(pi, ctx, fail("timed out after 20s"));
	assert.deepEqual(names, [], "the name must not be written on failure");
	assert.equal(notes.at(-1)!.level, "error");
	assert.match(notes.at(-1)!.text, /timed out after 20s/);
});

test("the status is cleared after a failure too", async () => {
	const { pi } = fakePi();
	const { ctx, statuses } = fakeCtx();
	await autoTitle(pi, ctx, fail("provider 503"));
	assert.equal(statuses.at(-1), undefined, "a stuck status would look like a hang");
});

test("an empty suggestion is a failure, never a blank name", async () => {
	const { pi, names } = fakePi();
	const { ctx } = fakeCtx();
	await autoTitle(pi, ctx, async () => ({ title: "" }));
	assert.deepEqual(names, []);
});

test("through the inbox hook it uses the hook's write path, not setSessionName", async () => {
	const { pi, names } = fakePi();
	const applied: string[] = [];
	const { ctx, notes } = fakeCtx({
		label: "Rename session",
		current: "old",
		apply: (n: string) => {
			applied.push(n);
			return `Session renamed: ${n}`;
		},
	});
	await autoTitle(pi, ctx, ok);
	assert.deepEqual(applied, ["A good name"], "the hook owns the write");
	assert.deepEqual(names, [], "setSessionName must not also fire");
	assert.match(notes.at(-1)!.text, /Session renamed/);
});

test("a failing inbox hook surfaces its message instead of throwing", async () => {
	const { pi } = fakePi();
	const { ctx, notes } = fakeCtx({
		label: "Rename session",
		current: "old",
		apply: () => "could not write the session file",
	});
	await autoTitle(pi, ctx, ok);
	assert.match(notes.at(-1)!.text, /could not write/);
});

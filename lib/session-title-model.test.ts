/**
 * The completer's real call path, against a fake registry.
 *
 * `lib/session-title.test.ts` covers the pure logic with an injected `complete`.
 * This file covers the glue in `session-title-model.ts`: that it calls
 * `registry.complete` (NOT `completeSimple`, which does not exist on
 * ModelRegistry) with the right arguments, and that it maps every outcome
 * correctly.
 *
 * Written after shipping `completeSimple` -- a method on the lower-level
 * ModelRuntime -- and only finding out from a runtime error in the TUI.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { registryCompleter, sourceCompleter } from "./session-title-model.ts";

/** A registry stub that records the call and returns a canned assistant message. */
function fakeCtx(reply: {
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
} = {}) {
	const calls: { method: string; args: unknown[] }[] = [];
	const model = { provider: "example-provider", id: "nano-1" };
	return {
		calls,
		ctx: {
			modelRegistry: {
				find(provider: string, id: string) {
					calls.push({ method: "find", args: [provider, id] });
					return provider === model.provider && id === model.id ? model : undefined;
				},
				async complete(...args: unknown[]) {
					calls.push({ method: "complete", args });
					return {
						role: "assistant",
						content: reply.content ?? [{ type: "text", text: "A name" }],
						stopReason: reply.stopReason ?? "stop",
						errorMessage: reply.errorMessage,
					};
				},
				streamSimple(...args: unknown[]) {
					calls.push({ method: "streamSimple", args });
					return {
						result: async () => ({
							role: "assistant",
							content: reply.content ?? [{ type: "text", text: "A name" }],
							stopReason: reply.stopReason ?? "stop",
							errorMessage: reply.errorMessage,
						}),
					};
				},
			},
		} as never,
	};
}

const ARGS = {
	provider: "example-provider",
	id: "nano-1",
	prompt: "name please",
	maxTokens: 40,
	signal: new AbortController().signal,
};

test("the completer calls registry.complete, not completeSimple", async () => {
	const { ctx, calls } = fakeCtx();
	await registryCompleter(ctx)(ARGS);
	const methods = calls.map((c) => c.method);
	assert.deepEqual(methods, ["find", "complete"]);
	// The exact bug that shipped: this method does not exist on ModelRegistry.
	assert.ok(!methods.includes("completeSimple"));
});

test("the completer passes the prompt, the token cap and no retries", async () => {
	const { ctx, calls } = fakeCtx();
	await registryCompleter(ctx)(ARGS);
	const completeCall = calls.find((c) => c.method === "complete")!;
	const [, context, options] = completeCall.args as [
		unknown,
		{ messages: { role: string; content: string }[] },
		Record<string, unknown>,
	];
	assert.deepEqual(context.messages, [{ role: "user", content: "name please" }]);
	assert.equal(options.maxTokens, 40);
	assert.equal(options.maxRetries, 0, "a retry would be a second charge");
	assert.equal(options.temperature, 0);
	assert.equal(options.signal, ARGS.signal);
});

test("the completer joins text blocks and trims", async () => {
	const { ctx } = fakeCtx({
		content: [
			{ type: "thinking", thinking: "ignore me" },
			{ type: "text", text: "  Allowlist  " },
			{ type: "text", text: "gap " },
		],
	});
	const out = await registryCompleter(ctx)(ARGS);
	assert.equal(out, "Allowlist gap");
});

test("an unknown model is a loud error, not a silent undefined", async () => {
	const { ctx } = fakeCtx();
	await assert.rejects(
		() => registryCompleter(ctx)({ ...ARGS, id: "not-a-model" }),
		/model example-provider\/not-a-model not found/,
	);
});

test("a provider error stopReason becomes a thrown error with its message", async () => {
	const { ctx } = fakeCtx({ stopReason: "error", errorMessage: "gateway 503" });
	await assert.rejects(() => registryCompleter(ctx)(ARGS), /gateway 503/);
});

test("an error stopReason with no message still throws", async () => {
	const { ctx } = fakeCtx({ stopReason: "error" });
	await assert.rejects(() => registryCompleter(ctx)(ARGS), /model error/);
});

test("an aborted stopReason throws", async () => {
	const { ctx } = fakeCtx({ stopReason: "aborted" });
	await assert.rejects(() => registryCompleter(ctx)(ARGS), /aborted/);
});

test("empty text returns undefined so the caller reports 'empty response'", async () => {
	const { ctx } = fakeCtx({ content: [{ type: "text", text: "   " }] });
	const out = await registryCompleter(ctx)(ARGS);
	assert.equal(out, undefined);
});

test("stopReason 'length' is reported as a token-cap failure, not 'empty response'", async () => {
	// This is what a reasoning model does at a low maxTokens: the thinking block
	// consumes the whole budget and no text is emitted. Reporting it as "empty
	// response" sends you looking at the network instead of the token cap.
	const { ctx } = fakeCtx({ content: [{ type: "thinking", thinking: "hmm" }], stopReason: "length" });
	await assert.rejects(
		() => registryCompleter(ctx)({ ...ARGS, maxTokens: 40 }),
		/hit the 40-token cap before answering/,
	);
});

test("a thinking-only response at a normal stop is an empty result, not a crash", async () => {
	const { ctx } = fakeCtx({ content: [{ type: "thinking", thinking: "hmm" }], stopReason: "stop" });
	const out = await registryCompleter(ctx)(ARGS);
	assert.equal(out, undefined);
});

// A thinking level is a provider-neutral option, so it goes through
// `streamSimple` (which clamps and maps the level per model) rather than
// `complete`, whose per-API option type has no `reasoning` field.
test("a thinking level is sent through streamSimple, not complete", async () => {
	const { ctx, calls } = fakeCtx();
	const out = await registryCompleter(ctx)({ ...ARGS, thinking: "low" });
	assert.equal(out, "A name");
	assert.deepEqual(
		calls.map((c) => c.method),
		["find", "streamSimple"],
	);
	const [, , options] = calls.find((c) => c.method === "streamSimple")!.args as [
		unknown,
		unknown,
		Record<string, unknown>,
	];
	assert.equal(options.reasoning, "low");
	// The same one-shot contract as the plain path must survive.
	assert.equal(options.maxRetries, 0, "a retry would be a second charge");
	assert.equal(options.temperature, 0);
	assert.equal(options.maxTokens, 40);
	assert.equal(options.signal, ARGS.signal);
});

test("with no level configured the plain complete path is used", async () => {
	const { ctx, calls } = fakeCtx();
	await registryCompleter(ctx)(ARGS);
	assert.deepEqual(
		calls.map((c) => c.method),
		["find", "complete"],
	);
});

// orch-web's daemon has a ModelRuntime, not a ModelRegistry, and the two expose
// DIFFERENT lookup names: `getModel` vs `find`. Passing a runtime where a
// registry is expected fails at the call, not the import -- this was a live 500
// from the daemon's suggest endpoint, invisible to a fake that only had `find`.
test("a source with getModel and no find is accepted (the daemon's runtime)", async () => {
	const calls: string[] = [];
	const source = {
		getModel(provider: string, id: string) {
			calls.push(`getModel:${provider}/${id}`);
			return { provider, id };
		},
		async complete() {
			calls.push("complete");
			return { role: "assistant", content: [{ type: "text", text: "daemon name" }], stopReason: "stop" };
		},
		streamSimple() {
			throw new Error("not used");
		},
	};
	const out = await sourceCompleter(source as never)(ARGS);
	assert.equal(out, "daemon name");
	assert.deepEqual(calls, [
		"getModel:example-provider/nano-1",
		"complete",
	]);
});

test("a source with neither lookup name says so instead of crashing obscurely", async () => {
	const source = {
		async complete() {
			return { content: [] };
		},
		streamSimple() {
			throw new Error("not used");
		},
	};
	await assert.rejects(
		() => sourceCompleter(source as never)(ARGS),
		/neither find\(\) nor getModel\(\)/,
	);
});

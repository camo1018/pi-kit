/**
 * The model-call surface this feature depends on.
 *
 * Written after shipping a call to `ctx.modelRegistry.completeSimple()`, which
 * exists on the lower-level `ModelRuntime` but NOT on the `ModelRegistry` an
 * extension context hands you. The failure was only visible at runtime, in a
 * TUI, after a real keypress -- exactly the gap these tests close.
 *
 * These assert against the REAL installed package, so a pi upgrade that moves
 * methods around fails here instead of in your terminal.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";

test("ModelRegistry.complete exists (the call the suggester makes)", () => {
	assert.equal(typeof ModelRegistry.prototype.complete, "function");
});

test("ModelRegistry.completeSimple does NOT exist — do not call it", () => {
	// completeSimple lives on ModelRuntime. If this ever becomes a function the
	// note in session-title-model.ts is stale, but the code still works because
	// it calls `complete`.
	assert.equal(
		(ModelRegistry.prototype as unknown as Record<string, unknown>).completeSimple,
		undefined,
		"if this fails, re-check session-title-model.ts against the real API",
	);
});

test("the methods the suggester relies on are all present", () => {
	for (const name of ["find", "complete"]) {
		assert.equal(
			typeof (ModelRegistry.prototype as unknown as Record<string, unknown>)[name],
			"function",
			name,
		);
	}
});

test("getApiKeyAndHeaders is available but no longer needed by the suggester", () => {
	// `complete` resolves credentials at request time; resolving them again
	// would be a second lookup per suggestion. Pinned so nobody re-adds it.
	assert.equal(typeof ModelRegistry.prototype.getApiKeyAndHeaders, "function");
});

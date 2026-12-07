/**
 * Which key reaches which inbox action.
 *
 * These exist because ctrl+r and ctrl+shift+r both produce NO printable
 * character (legacy control bytes are < 32; Kitty CSI-u decodes to nothing), so
 * they can only be matched by `matchesKey` on the raw sequence. A branch keyed
 * on `ch` silently never fires -- exactly the bug this file pins.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";

/** The inbox's own definition of a printable character (index.ts `printable`). */
function printable(data: string): string | undefined {
	const k = decodeKittyPrintable(data);
	if (k) return k;
	if (data.length === 1 && data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127) return data;
	return undefined;
}

/** Legacy (non-Kitty) ctrl+<letter>: the control byte. */
const legacyCtrl = (letter: string) => String.fromCharCode(letter.charCodeAt(0) - 96);
/** Kitty CSI-u for ctrl+<letter>. */
const kittyCtrl = (letter: string, mod = 5) => `\x1b[${letter.charCodeAt(0)};${mod}u`;
/** xterm modifyOtherKeys for ctrl+<letter>. */
const mokCtrl = (letter: string, mod = 5) => `\x1b[27;${mod};${letter.charCodeAt(0)}~`;

test("ctrl+r produces no printable char in either terminal protocol", () => {
	// If this ever becomes printable, the inbox could key it on `ch` -- but it
	// does not today, so the branch must use matchesKey.
	assert.equal(printable(legacyCtrl("r")), undefined);
	assert.equal(printable(kittyCtrl("r")), undefined);
	assert.equal(printable(mokCtrl("r")), undefined);
});

test("ctrl+r is recognised as ctrl+r and NOT as ctrl+shift+r", () => {
	for (const seq of [legacyCtrl("r"), kittyCtrl("r"), mokCtrl("r")]) {
		assert.equal(matchesKey(seq, "ctrl+r"), true, JSON.stringify(seq));
		assert.equal(matchesKey(seq, "ctrl+shift+r"), false, JSON.stringify(seq));
	}
});

test("ctrl+shift+r is recognised as ctrl+shift+r and NOT as plain ctrl+r", () => {
	for (const seq of [kittyCtrl("r", 6), mokCtrl("r", 6)]) {
		assert.equal(matchesKey(seq, "ctrl+shift+r"), true, JSON.stringify(seq));
		assert.equal(matchesKey(seq, "ctrl+r"), false, JSON.stringify(seq));
	}
});

test("ctrl+shift+p (plan mode) is distinct from plain ctrl+p", () => {
	assert.equal(matchesKey(kittyCtrl("p", 6), "ctrl+shift+p"), true);
	assert.equal(matchesKey(kittyCtrl("p", 6), "ctrl+p"), false);
	assert.equal(matchesKey(kittyCtrl("p", 5), "ctrl+shift+p"), false);
});

test("plain r is printable, so `r` keeps its own branch", () => {
	assert.equal(printable("r"), "r");
	assert.equal(printable("R"), "R");
	// A plain r must not be mistaken for the modifier forms.
	assert.equal(matchesKey("r", "ctrl+r"), false);
	assert.equal(matchesKey("r", "ctrl+shift+r"), false);
});

test("ctrl+i is indistinguishable from Tab, which is why it was rejected", () => {
	// Both are byte 0x09; no sequence separates them without a modifier.
	assert.equal(legacyCtrl("i"), "\t");
	assert.equal(matchesKey("\t", "tab"), true);
	assert.equal(matchesKey("\t", "ctrl+i"), true, "ctrl+i matches the Tab byte");
	// The modifier form IS separable, and is what the shortcut would need.
	assert.equal(matchesKey(kittyCtrl("i", 6), "ctrl+shift+i"), true);
	assert.equal(matchesKey("\t", "ctrl+shift+i"), false);
});

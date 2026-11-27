/**
 * The phone client's *static* contract: input fields must opt out of iOS
 * autofill hints.
 *
 * A bare `<textarea>` is treated by iOS Safari as free-form personal data, so
 * QuickType offers contact and address suggestions over the composer — which
 * sits at the bottom of the screen, so the suggestion bar covers the transcript.
 * `autocomplete="off"` is the only thing that turns it off. There is no DOM
 * here (the client has no bundler, no jsdom in the repo), so this reads the one
 * file the daemon serves and asserts on the text it actually ships.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

const html = fs.readFileSync(
	path.join(import.meta.dirname ?? __dirname, "public", "index.html"),
	"utf8",
);

/** The `<textarea id="input" …>` opening tag — the session composer. */
function composerTag() {
	const m = /<textarea\b[^>]*\bid="input"[^>]*>/.exec(html);
	assert.ok(m, "the composer textarea is gone from public/index.html");
	return m[0];
}

test("the composer opts out of autofill, autocorrect and contact QuickType", () => {
	const tag = composerTag();
	assert.match(tag, /autocomplete="off"/);
	assert.match(tag, /autocorrect="off"/);
	// Prose, not shell: sentence capitalisation is wanted here.
	assert.match(tag, /autocapitalize="sentences"/);
	assert.match(tag, /spellcheck="false"/);
	// Return still writes a newline; the Send button is the send path.
	assert.match(tag, /enterkeyhint="enter"/);
});

test("the composer is not a named form field, so AutoFill has no key to match on", () => {
	const tag = composerTag();
	assert.doesNotMatch(tag, /\bname\s*=/);
	assert.doesNotMatch(tag, /\btype\s*=\s*"(tel|email|text)"/);
});

test("every sheet field built by field() opts out of autofill", () => {
	// field() is the only constructor for the rename / group / answer / new-agent
	// inputs, so the hints have to be set there rather than per call site.
	const m = /function field\(parent,[\s\S]*?\n  \}/.exec(html);
	assert.ok(m, "field() is gone from public/index.html");
	const body = m[0];
	assert.match(body, /setAttribute\("autocomplete", "off"\)/);
	assert.match(body, /autocorrect = "off"/);
	assert.match(body, /autocapitalize = "off"/);
	assert.match(body, /spellcheck = false/);
});

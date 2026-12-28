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

/**
 * The status dot: a fixed 8x8 circle whose colour alone carries the row state.
 *
 * Its class list is built from the row's own state/status strings, so those
 * tokens share this stylesheet's namespace. A zero-message session reports the
 * status `empty`, and as a bare class that matched the list's `.empty`
 * placeholder rule (`padding: 40px 20px`). Under the global border-box that
 * padding grew the 8px circle into a 40x80 grey ellipse -- two such rows showed
 * up in the inbox as tall grey ovals. Two guards are asserted here because
 * either one alone is not enough: the rule's own box must outrank a later
 * single-class rule, and the state tokens must not be able to reach one.
 */
const dotRule = /\.row \.dot\s*\{([^}]*)\}/.exec(html);
const dotClassBody = /const dotClass = \(row\) =>[\s\S]*?\.join\(" "\);/
	.exec(html);

test("the dot rule pins its box so a colliding rule cannot stretch it", () => {
	assert.ok(dotRule, "the `.row .dot` rule is gone from public/index.html");
	const body = dotRule[1];
	// Padding is what `.empty` added; without it a stray match is harmless.
	assert.match(body, /padding:\s*0\b/);
	assert.match(body, /width:\s*8px/);
	assert.match(body, /height:\s*8px/);
	// flex-basis, not just flex-grow: `flex: 0 0 auto` lets the box grow.
	assert.match(body, /flex:\s*0 0 8px/);
});

test("the dot rule outranks the single-class placeholder it collided with", () => {
	// Specificity is the actual guard: `.row .dot` (0,2,0) beats `.empty`
	// (0,1,0) regardless of which rule comes later in the file. If the sizing
	// ever drifts back to a bare `.dot`, a later single-class rule wins again.
	assert.match(html, /\.empty\s*\{[^}]*padding:/, "the .empty rule changed");
	assert.match(html, /\.row \.dot\s*\{/);
	assert.doesNotMatch(
		html,
		/^[ \t]*\.dot[ \t]*\{/m,
		"a bare `.dot` rule is back; the sizing must stay `.row .dot`",
	);
});

test("dot state classes are namespaced, so row state cannot match a layout rule", () => {
	assert.ok(dotClassBody, "dotClass() is gone from public/index.html");
	// Every emitted token must be prefixed `s-`; an unprefixed `empty` is the bug.
	assert.match(dotClassBody[0], /`s-\$\{token\}`/);
	// And the stylesheet must colour those namespaced classes.
	for (const state of [
		"your-turn", "working", "queued", "error", "stalled", "aborted", "unread",
	]) {
		assert.match(
			html,
			new RegExp(`\\.dot\\.s-${state}\\b`),
			`no .dot.s-${state} colour rule`,
		);
	}
});

/**
 * The host battery pill. There is no DOM harness, so this asserts the static
 * contract the client ships: a span in the list header, a poll of the daemon's
 * `/api/battery`, and the two colour rules that are the whole point of it.
 */
test("the battery pill lives in the list header and hides when there is none", () => {
	const head = /<header id="listHead">[\s\S]*?<\/header>/.exec(html);
	assert.ok(head, "the list header is gone from public/index.html");
	assert.match(head[0], /<span id="batt" class="hidden">/);
	assert.match(html, /api\("\/api\/battery"\)/);
	assert.match(html, /if \(!b \|\| b\.percent == null\) \{[\s\S]*?classList\.add\("hidden"\)/);
});

/**
 * Discussing a question in a session: the phone's `s`.
 *
 * There is no DOM harness, so like the tests above this asserts the static
 * contract the client ships -- a button on the question card, a POST to the
 * daemon's discuss route carrying only (source, key), and the spawned session
 * being opened. The daemon side is covered in questions.test.ts.
 */
test("an open question offers a talk-it-through action that starts a session", () => {
	const card = /function renderQuestion\(q\)[\s\S]*?\n  \}/.exec(html);
	assert.ok(card, "renderQuestion() is gone from public/index.html");
	assert.match(card[0], /qdiscuss/, "the button is missing from the card");
	assert.match(card[0], /discussQuestion\(q, talk\)/);
	// The button is built AND mounted; a built-but-unappended control would
	// still pass every string match above while never reaching the screen.
	assert.match(card[0], /card\.append\(talk\)/);
	// Answered questions return early: there is nothing left to discuss, and the
	// daemon refuses one anyway.
	const answered = card[0].indexOf('q.state === "answered"');
	assert.ok(
		answered >= 0 && answered < card[0].indexOf("qdiscuss"),
		"the discuss button must sit after the answered short-circuit",
	);

	const fn = /async function discussQuestion\(q, btn\)[\s\S]*?\n  \}/.exec(html);
	assert.ok(fn, "discussQuestion() is gone from public/index.html");
	assert.match(fn[0], /api\("\/api\/questions\/discuss"/);
	assert.match(fn[0], /source: q\.source/);
	assert.match(fn[0], /key: q\.key/);
	assert.match(fn[0], /open\(r\.id\)/, "the new session must be opened");
	// The questions overlay has to be gone before the session overlay is pushed,
	// or one back gesture lands on a hidden questions page.
	assert.ok(
		fn[0].indexOf("closeQuestions()") < fn[0].indexOf("open(r.id)"),
		"closeQuestions() must run before open()",
	);
});

test("the pill colours only a genuinely charging or genuinely low battery", () => {
	assert.match(html, /#batt\.low\s*\{[^}]*var\(--err\)/);
	assert.match(html, /#batt\.chg\s*\{[^}]*var\(--you\)/);
	// Low must not apply while charging, or a battery filling up on the desk
	// would sit there red.
	assert.match(html, /classList\.toggle\("low", !b\.charging && b\.percent <= 20\)/);
});

test("side chat is wired into the detail header, row menu, /side command, and Ctrl+Shift+B", () => {
	const head = /<header id="detailHead">[\s\S]*?<\/header>/.exec(html);
	assert.ok(head, "the detail header is gone from public/index.html");
	assert.match(head[0], /id="sideBtn"/);
	assert.match(head[0], /id="subBadge"/);

	const menu = /function rowMenu\(row\)[\s\S]*?\n  \}/.exec(html);
	assert.ok(menu, "rowMenu() is gone from public/index.html");
	assert.match(menu[0], /label: "Side chat"/);
	assert.match(menu[0], /sideChatSession\(row\)/);
	assert.match(menu[0], /if \(row\.parentId\)[\s\S]*?label: "Open parent"/);

	const fn = /async function sideChatSession\(row\)[\s\S]*?\n  \}/.exec(html);
	assert.ok(fn, "sideChatSession() is gone from public/index.html");
	assert.match(fn[0], /api\("\/api\/side-chat", \{ id: row\.id \}\)/);
	assert.match(fn[0], /open\(r\.id\)/);

	const sub = /async function submit\(\)[\s\S]*?\n  \}/.exec(html);
	assert.ok(sub, "submit() is gone from public/index.html");
	assert.ok(
		sub[0].indexOf('text === "/side"') >= 0 &&
			sub[0].indexOf('text === "/side"') < sub[0].indexOf('api("/api/send"'),
		"/side must be intercepted before /api/send",
	);
	assert.match(html, /CLIENT_COMMANDS = new Set\(\["side"\]\)/);
	assert.match(html, /e\.ctrlKey[\s\S]*?e\.shiftKey[\s\S]*?e\.key\.toLowerCase\(\) === "b"/);
});

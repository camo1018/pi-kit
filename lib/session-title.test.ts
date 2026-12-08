import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildTitlePrompt,
	cleanTitle,
	DEFAULT_SESSION_TITLE_CONFIG,
	fallbackTitle,
	mergeConfig,
	parseModelRef,
	readTranscript,
	suggestTitle,
} from "./session-title.ts";

/** One JSONL session line carrying a user message. */
function userLine(text: string): string {
	return `${JSON.stringify({
		type: "message",
		message: { role: "user", content: [{ type: "text", text }] },
	})}\n`;
}

function assistantLine(text: string): string {
	return `${JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }] },
	})}\n`;
}

const SESSION_LINE = `${JSON.stringify({ type: "session", id: "abc" })}\n`;

// ───────────────────────────── cleanTitle ─────────────────────────────

test("cleanTitle keeps a plain name untouched", () => {
	assert.equal(cleanTitle("Example allowlist prereq for TICKET-42"), "Example allowlist prereq for TICKET-42");
});

test("cleanTitle strips quotes, markdown, fences and a Title: label", () => {
	assert.equal(cleanTitle('"Example allowlist gap"'), "Example allowlist gap");
	assert.equal(cleanTitle("**Example allowlist gap**"), "Example allowlist gap");
	assert.equal(cleanTitle("```\nExample allowlist gap\n```"), "Example allowlist gap");
	assert.equal(cleanTitle("Title: Example allowlist gap"), "Example allowlist gap");
	assert.equal(cleanTitle("- Example allowlist gap"), "Example allowlist gap");
	assert.equal(cleanTitle("Example allowlist gap."), "Example allowlist gap");
});

test("cleanTitle salvages a name after a chatty opener", () => {
	assert.equal(cleanTitle("Sure, here's a name: Example allowlist gap"), "Example allowlist gap");
	assert.equal(cleanTitle("Sure! Trino query tuning"), "Trino query tuning");
});

test("cleanTitle rejects a refusal rather than storing it", () => {
	// The whole point: a bad suggestion must become NO suggestion.
	assert.equal(cleanTitle("I cannot name this session without more context"), undefined);
	assert.equal(cleanTitle("As an AI language model, I would call it X"), undefined);
	assert.equal(cleanTitle("Sorry, but I need more information"), undefined);
});

test("cleanTitle rejects empty and whitespace-only output", () => {
	assert.equal(cleanTitle(""), undefined);
	assert.equal(cleanTitle("   \n\t "), undefined);
	assert.equal(cleanTitle(undefined), undefined);
});

test("cleanTitle keeps one line only", () => {
	const out = cleanTitle("Example allowlist gap\n\nLet me know if you want more detail.");
	assert.equal(out, "Example allowlist gap");
});

test("cleanTitle rejects a long prose reply instead of truncating it into nonsense", () => {
	const prose =
		"This session appears to be about the interaction between several configuration " +
		"layers and how they resolve at runtime across environments in the assets registry service";
	assert.equal(cleanTitle(prose), undefined);
});

test("cleanTitle caps an over-long single clause at a word boundary", () => {
	const out = cleanTitle("a".repeat(200));
	assert.ok(out === undefined || out.length <= 60);
	const many = cleanTitle("Example allowlist prerequisite verification work for the ticket");
	assert.ok(many && many.length <= 60, `got ${many}`);
	assert.ok(!many!.endsWith("…"), "a stored name must not carry an ellipsis");
});

// ───────────────────────────── readTranscript ─────────────────────────────

test("readTranscript picks the opener and the recent prompts, and only the LAST assistant reply", () => {
	const jsonl =
		SESSION_LINE +
		userLine("Discuss this question with me before I answer it.") +
		assistantLine("Sure, here is a long explanation that should not be sampled.") +
		userLine("Now implement it with tests.") +
		assistantLine("Implemented, and the gate is green.") +
		userLine("Also rename the session.");
	const sample = readTranscript(jsonl);
	assert.ok(sample);
	assert.equal(sample!.opener, "Discuss this question with me before I answer it.");
	assert.deepEqual(sample!.recent, ["Now implement it with tests.", "Also rename the session."]);
	// Earlier assistant replies stay out; the final one is the point.
	assert.ok(!JSON.stringify(sample).includes("long explanation"));
	assert.equal(sample!.lastAssistant, "Implemented, and the gate is green.");
	assert.equal(sample!.turns, 3);
});

test("readTranscript omits the assistant tail when there is none", () => {
	const sample = readTranscript(userLine("only a prompt"));
	assert.ok(sample);
	assert.equal(sample!.lastAssistant, undefined);
});

test("the assistant tail is clipped much shorter than a prompt", () => {
	const long = "x".repeat(5000);
	const sample = readTranscript(userLine("p") + assistantLine(long));
	assert.ok(sample);
	assert.ok(
		sample!.lastAssistant!.length <= 600,
		`tail was ${sample!.lastAssistant!.length} chars`,
	);
});

test("readTranscript strips skill and slash-command decoration from the opener", () => {
	const jsonl = userLine("/gh-pr-review 1234 please review this");
	const sample = readTranscript(jsonl);
	assert.ok(sample);
	assert.equal(sample!.opener, "1234 please review this");
});

test("readTranscript returns undefined when there is no user message", () => {
	assert.equal(readTranscript(SESSION_LINE + assistantLine("hello")), undefined);
	assert.equal(readTranscript(""), undefined);
	assert.equal(readTranscript("not json\n{broken\n"), undefined);
});

test("readTranscript keeps only the last N recent prompts", () => {
	let jsonl = userLine("opener");
	for (let i = 0; i < 20; i += 1) jsonl += userLine(`prompt ${i}`);
	const sample = readTranscript(jsonl, { recentCount: 3 });
	assert.ok(sample);
	assert.deepEqual(sample!.recent, ["prompt 17", "prompt 18", "prompt 19"]);
});

test("readTranscript honours the character budget by dropping the oldest", () => {
	let jsonl = userLine("opener");
	for (let i = 0; i < 5; i += 1) jsonl += userLine(`${"x".repeat(900)} ${i}`);
	const sample = readTranscript(jsonl, { maxChars: 2000 });
	assert.ok(sample);
	const total = sample!.opener.length + sample!.recent.join("").length;
	assert.ok(total <= 2000, `budget exceeded: ${total}`);
	// The surviving one is the newest, not the oldest.
	assert.ok(sample!.recent.at(-1)?.endsWith("4"), JSON.stringify(sample!.recent));
});

// ───────────────────────────── prompt ─────────────────────────────

test("buildTitlePrompt states the shape rules and includes the opener", () => {
	const p = buildTitlePrompt({ opener: "OPENER TEXT", recent: ["RECENT ONE"], turns: 2 });
	assert.ok(p.includes("OPENER TEXT"));
	assert.ok(p.includes("RECENT ONE"));
	assert.ok(/One line/.test(p));
	assert.ok(/Reply with the name only/.test(p));
});

test("buildTitlePrompt omits the later-prompts block when there are none", () => {
	const p = buildTitlePrompt({ opener: "only", recent: [], turns: 1 });
	assert.ok(!p.includes("Later prompts"));
});

// ───────────────────────────── model ref / config ─────────────────────────────

test("parseModelRef splits provider and id, keeping a thinking suffix", () => {
	assert.deepEqual(parseModelRef("example-provider/nano-1"), {
		provider: "example-provider",
		id: "nano-1",
	});
	// The suffix is the same `:level` spelling workerDefaultModel uses, so it is
	// carried rather than dropped -- discarding it silently ignored a pinned level.
	assert.deepEqual(parseModelRef("example-provider/nano-1:low"), {
		provider: "example-provider",
		id: "nano-1",
		thinking: "low",
	});
	// A suffix that is not a level is not a level: the id survives, the junk does not.
	assert.deepEqual(parseModelRef("p/m:bogus"), { provider: "p", id: "m" });
	assert.equal(parseModelRef("no-slash"), undefined);
	assert.equal(parseModelRef("/leading"), undefined);
	assert.equal(parseModelRef("trailing/"), undefined);
});

test("mergeConfig keeps defaults and ignores wrongly-typed overrides", () => {
	assert.deepEqual(mergeConfig(undefined), DEFAULT_SESSION_TITLE_CONFIG);
	assert.deepEqual(mergeConfig({}), DEFAULT_SESSION_TITLE_CONFIG);
	const merged = mergeConfig({ model: "p/m", timeoutMs: 5000, maxTokens: 12 });
	assert.equal(merged.model, "p/m");
	assert.equal(merged.timeoutMs, 5000);
	assert.equal(merged.maxTokens, 12);
	// Garbage must not silently replace a working default.
	const bad = mergeConfig({ model: 42, timeoutMs: "soon", maxTokens: -1 });
	assert.equal(bad.model, DEFAULT_SESSION_TITLE_CONFIG.model);
	assert.equal(bad.timeoutMs, DEFAULT_SESSION_TITLE_CONFIG.timeoutMs);
	// A model ref with no slash is unusable, so it must not be accepted.
	assert.equal(mergeConfig({ model: "nope" }).model, DEFAULT_SESSION_TITLE_CONFIG.model);
});

test("a thinking level can be pinned in its own key or as a model suffix", () => {
	assert.equal(mergeConfig({ thinking: "low" }).thinking, "low");
	// A level nobody recognises is ignored, not fatal: the provider default is a
	// working fallback, so bad config must not disable renaming.
	assert.equal(mergeConfig({ thinking: "turbo" }).thinking, "");
	assert.equal(mergeConfig({ thinking: 3 }).thinking, "");
	assert.equal(DEFAULT_SESSION_TITLE_CONFIG.thinking, "");
});

test("the default config is one-shot: no retries", () => {
	assert.equal(DEFAULT_SESSION_TITLE_CONFIG.maxRetries, 0);
});

// ───────────────────────────── suggestTitle (injected model) ─────────────────────────────

const SAMPLE = { opener: "hello", recent: [], turns: 1 };

/** A config that names its own model, so tests do not depend on inheritance. */
const CFG = { ...DEFAULT_SESSION_TITLE_CONFIG, model: "example-provider/nano-1" };

test("suggestTitle returns the cleaned name on success", async () => {
	let calls = 0;
	const out = await suggestTitle(SAMPLE, CFG, async () => {
		calls += 1;
		return '"Example allowlist gap"';
	});
	assert.equal(out.ok, true);
	assert.equal(out.ok && out.title, "Example allowlist gap");
	assert.equal(calls, 1, "exactly one model call");
});

test("suggestTitle makes exactly ONE attempt when the model throws (no retry)", async () => {
	let calls = 0;
	const out = await suggestTitle(SAMPLE, CFG, async () => {
		calls += 1;
		throw new Error("provider 503");
	});
	assert.equal(out.ok, false);
	assert.equal(out.ok === false && out.reason, "provider 503");
	assert.equal(calls, 1, "a retry would be a second charge");
});

test("suggestTitle reports junk output as a failure, never as a title", async () => {
	const out = await suggestTitle(SAMPLE, CFG, async () => "I cannot do that");
	assert.equal(out.ok, false);
	assert.equal(out.ok === false && out.reason, "model returned no usable name");
});

test("suggestTitle distinguishes an empty response", async () => {
	const out = await suggestTitle(SAMPLE, CFG, async () => undefined);
	assert.equal(out.ok, false);
	assert.equal(out.ok === false && out.reason, "empty response");
});

test("suggestTitle times out and reports how long it waited", async () => {
	const cfg = { ...CFG, timeoutMs: 20 };
	const out = await suggestTitle(SAMPLE, cfg, async ({ signal }) => {
		return new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")));
		});
	});
	assert.equal(out.ok, false);
	assert.match(out.ok === false ? out.reason : "", /timed out after/);
});

test("suggestTitle refuses to call a model without a sample", async () => {
	let calls = 0;
	const out = await suggestTitle(undefined, CFG, async () => {
		calls += 1;
		return "x";
	});
	assert.equal(out.ok, false);
	assert.equal(calls, 0, "nothing to summarise means no request");
});

test("suggestTitle passes the built prompt and the token cap to the model", async () => {
	let seen:
		| { prompt: string; maxTokens: number; provider: string; id: string; thinking?: string }
		| undefined;
	await suggestTitle(SAMPLE, CFG, async (a) => {
		seen = a;
		return "ok name";
	});
	assert.ok(seen);
	assert.ok(seen!.prompt.includes("hello"));
	assert.equal(seen!.maxTokens, DEFAULT_SESSION_TITLE_CONFIG.maxTokens);
	assert.equal(seen!.provider, "example-provider");
	assert.equal(seen!.id, "nano-1");
	// No level configured and none in the ref: send nothing, so the provider uses
	// its own default rather than this feature inventing one.
	assert.equal(seen!.thinking, undefined);
});

test("the thinking level reaches the model, from the key and from the ref", async () => {
	const levels: (string | undefined)[] = [];
	const grab = async (a: { thinking?: string }) => {
		levels.push(a.thinking);
		return "a name";
	};
	await suggestTitle(SAMPLE, { ...CFG, thinking: "low" }, grab);
	await suggestTitle(SAMPLE, { ...CFG, model: "example-provider/nano-1:high" }, grab);
	await suggestTitle(SAMPLE, { ...CFG, thinking: "low" }, grab);
	assert.deepEqual(levels, ["low", "high", "low"]);
});

test("an explicit thinking key wins over a suffix on the model ref", async () => {
	let seen: { thinking?: string } | undefined;
	await suggestTitle(
		SAMPLE,
		{ ...CFG, thinking: "low", model: "example-provider/nano-1:max" },
		async (a) => {
			seen = a;
			return "a name";
		},
	);
	assert.equal(seen?.thinking, "low");
});

// ───────────────────────────── fallback ─────────────────────────────

test("fallbackTitle degrades to the opener, capped and without an ellipsis", () => {
	assert.equal(fallbackTitle({ opener: "Fix the flaky test", recent: [], turns: 1 }), "Fix the flaky test");
	const long = fallbackTitle({ opener: "word ".repeat(40), recent: [], turns: 1 });
	assert.ok(long && long.length <= 60);
	assert.ok(!long!.endsWith("…"));
	assert.equal(fallbackTitle(undefined), undefined);
});

// ───────────────────── model inheritance (no hard-coded id) ─────────────────────

test("the default config names NO model, so it inherits the session's own", () => {
	// A hard-coded model id only resolves on the machine models.json was written
	// for. Empty + inherit always resolves, and keeps this file free of any
	// install-specific provider id.
	assert.equal(DEFAULT_SESSION_TITLE_CONFIG.model, "");
});

test("suggestTitle uses the fallback ref when the config names no model", async () => {
	let seen: { provider: string; id: string } | undefined;
	const out = await suggestTitle(
		SAMPLE,
		DEFAULT_SESSION_TITLE_CONFIG,
		async (a) => {
			seen = a;
			return "Inherited model name";
		},
		"some-provider/some-model",
	);
	assert.equal(out.ok, true);
	assert.deepEqual(seen && { provider: seen.provider, id: seen.id }, {
		provider: "some-provider",
		id: "some-model",
	});
});

test("an explicit config model beats the inherited one", async () => {
	let seen: string | undefined;
	await suggestTitle(
		SAMPLE,
		CFG,
		async (a) => {
			seen = `${a.provider}/${a.id}`;
			return "x title";
		},
		"inherited/should-not-win",
	);
	assert.equal(seen, CFG.model);
});

test("no configured model and nothing to inherit is a clear failure, not a crash", async () => {
	const out = await suggestTitle(
		SAMPLE,
		DEFAULT_SESSION_TITLE_CONFIG,
		async () => "unused",
		undefined,
	);
	assert.equal(out.ok, false);
	assert.match(out.ok === false ? out.reason : "", /no model configured/);
});

test("mergeConfig accepts an empty model as 'inherit'", () => {
	assert.equal(mergeConfig({ model: "" }).model, "");
	assert.equal(mergeConfig({}).model, "");
});

test("the default token cap leaves room for a reasoning model's thinking block", () => {
	// Measured: 40 tokens was consumed entirely by reasoning on
	// a flash-tier reasoner, returning zero text. A title needs very little,
	// but the cap has to survive the thinking block first.
	assert.ok(
		DEFAULT_SESSION_TITLE_CONFIG.maxTokens >= 500,
		`maxTokens ${DEFAULT_SESSION_TITLE_CONFIG.maxTokens} is too low for a reasoning model`,
	);
});

test("a suspiciously low cap is named in the empty-response reason", async () => {
	const out = await suggestTitle(
		SAMPLE,
		{ ...CFG, maxTokens: 40 },
		async () => undefined,
	);
	assert.equal(out.ok, false);
	assert.match(out.ok === false ? out.reason : "", /may be too low for a reasoning model/);
});

// ─────────────────── precedence: later prompts are the current work ───────────────────

test("the prompt tells the model the later prompts win", () => {
	// This is the actual defect being fixed: an opener dense with proper nouns
	// (54% of the content, 22 identifiers vs the tail's 4) outweighed six later
	// prompts, so a session that drifted kept its opening ticket's name forever.
	const p = buildTitlePrompt({
		opener: "OPENER",
		recent: ["LATER"],
		turns: 2,
	});
	assert.match(p, /opening prompt is only BACKGROUND/i);
	assert.match(p, /later prompts are the CURRENT work/i);
	assert.match(p, /name THAT/i);
});

test("the opener is labelled background and the later prompts current work", () => {
	const p = buildTitlePrompt({ opener: "OPENER", recent: ["LATER"], turns: 2 });
	assert.match(p, /Opening prompt \(background\): OPENER/);
	assert.match(p, /Later prompts, oldest first \(current work\)/);
});

test("with no later prompts the opener is not mislabelled as background", () => {
	// Telling the model to prefer later prompts when there are none is an
	// instruction it cannot follow.
	const p = buildTitlePrompt({ opener: "ONLY", recent: [], turns: 1 });
	assert.match(p, /only prompt: ONLY/);
	assert.ok(!/BACKGROUND/.test(p), "no earlier/later distinction to draw");
});

test("the assistant tail is included and labelled as the conclusion", () => {
	const p = buildTitlePrompt({
		opener: "OPENER",
		recent: ["LATER"],
		lastAssistant: "What it arrived at",
		turns: 2,
	});
	assert.match(p, /most recent reply/);
	assert.match(p, /What it arrived at/);
});

test("the tail is omitted entirely when the session has no assistant text", () => {
	const p = buildTitlePrompt({ opener: "OPENER", recent: ["LATER"], turns: 2 });
	assert.ok(!/most recent reply/.test(p));
});

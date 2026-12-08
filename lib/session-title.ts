/**
 * Auto-title: turn a session transcript into one short, human-readable name.
 *
 * Deliberately split from the model call so the pure parts are unit-testable
 * without a model, a TUI, or a live pi process: `readTranscript` (file -> the
 * prompts worth summarising), `buildTitlePrompt` (transcript -> request), and
 * `cleanTitle` (model prose -> one clean line, or nothing).
 *
 * Rule that everything else hangs off: a bad suggestion must degrade to NO
 * suggestion. `cleanTitle` returns `undefined` rather than passing through a
 * refusal, a code fence, or a wall of prose, because the caller turns that into
 * either a fallback (first-message auto-title) or a no-op. The name is never
 * overwritten with something worse than what it already had.
 */

/** The transcript sent to the model: the opening ask plus recent context. */
export interface TranscriptSample {
	/** First user prompt, trimmed — what the session was opened for. */
	opener: string;
	/** A few of the most recent user prompts, oldest first — what it became. */
	recent: string[];
	/**
	 * The last thing the assistant said, trimmed. The single highest-signal line
	 * about what the session concluded, and the cheapest way to disambiguate a
	 * session that drifted from its opening question.
	 */
	lastAssistant?: string;
	/** How many user prompts the session has. */
	turns: number;
}

/** Ceiling on any one prompt we feed the model, to keep a giant paste from eating the call. */
export const MAX_PROMPT_CHARS = 1200;
/** Ceiling on the whole sampled transcript. */
export const MAX_SAMPLE_CHARS = 8000;
/** Ceiling on the assistant tail: enough to say what concluded, no more. */
export const MAX_ASSISTANT_CHARS = 600;
/** Default cap on the returned name. */
export const MAX_TITLE_CHARS = 60;

/** Skill / slash-command / `$skill` decoration that carries no topic. */
export function stripPromptDecoration(text: string): string {
	let t = text;
	t = t.replace(/<skill\s+name="[^"]*">[\s\S]*?<\/skill>/g, " ");
	t = t.replace(/<skill\s+name="[^"]*"\s*\/>/g, " ");
	t = t.replace(/^\/[a-z0-9_-]+(:\S+)?\s*/i, " ");
	t = t.replace(/\s+\$[a-z0-9_-]+\s*$/i, " ");
	return t.replace(/\s+/g, " ").trim();
}

/** One message's text, whether it arrives as a string or content blocks. */
function messageText(content: unknown): string | undefined {
	if (typeof content === "string") return content || undefined;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const c of content) {
		const block = c as { type?: string; text?: unknown };
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim() || undefined;
}

/**
 * Truncate on a word boundary when we can, so the model never reads half a word.
 *
 * The result never exceeds `max`: the ellipsis is included in the budget, so a
 * caller's cap is a real ceiling rather than max+1.
 */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > (max - 1) * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Pull a sample out of raw JSONL session text.
 *
 * Keeps the FIRST user prompt and the LAST `recentCount` user prompts, which is
 * the cheapest way to capture both intent and outcome. Assistant text is
 * skipped on purpose: it is much larger and mostly redundant for naming, and
 * skipping it keeps the call cheap and the transcript smaller.
 */
export function readTranscript(
	jsonl: string,
	opts: { recentCount?: number; maxChars?: number } = {},
): TranscriptSample | undefined {
	const recentCount = opts.recentCount ?? 6;
	const maxChars = opts.maxChars ?? MAX_SAMPLE_CHARS;
	const prompts: string[] = [];
	let turns = 0;
	let lastAssistant: string | undefined;

	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const e = entry as { type?: string; message?: { role?: string; content?: unknown } };
		if (e?.type !== "message") continue;

		// Assistant text is only kept for the LAST one: earlier replies are the
		// bulk of a transcript and add nothing a name needs, but the final reply
		// says what the session arrived at.
		if (e.message?.role === "assistant") {
			const said = messageText(e.message.content);
			if (said) lastAssistant = said;
			continue;
		}
		if (e.message?.role !== "user") continue;

		turns += 1;
		const text = messageText(e.message.content);
		if (!text) continue;
		const clean = stripPromptDecoration(text);
		if (!clean) continue;
		prompts.push(clip(clean, MAX_PROMPT_CHARS));
	}

	if (prompts.length === 0) return undefined;
	const opener = prompts[0];
	const rest = prompts.slice(1);
	const recent = (rest.length > recentCount ? rest.slice(-recentCount) : rest).filter(
		(p) => p !== opener,
	);

	// Hard budget: keep the opener, then drop the OLDEST recent prompts until it fits.
	let budget = maxChars;
	const kept: string[] = [];
	budget -= opener.length;
	for (let i = recent.length - 1; i >= 0; i -= 1) {
		if (recent[i].length > budget) break;
		budget -= recent[i].length;
		kept.unshift(recent[i]);
	}

	return {
		opener,
		recent: kept,
		// Clipped shorter than a prompt: one line of context, not a transcript.
		lastAssistant: lastAssistant ? clip(stripPromptDecoration(lastAssistant), MAX_ASSISTANT_CHARS) : undefined,
		turns,
	};
}

/**
 * The instruction. Deliberately explicit about shape, because the output is used
 * verbatim, AND about precedence, because otherwise the opener wins by sheer
 * length: a session that opened on a dense ticket and drifted into an unrelated
 * discussion was being named after the ticket forever.
 */
export function buildTitlePrompt(sample: TranscriptSample): string {
	const parts = [
		"Name this work session the way a person would write a label for it in a list.",
		"",
		"Rules:",
		"- One line. At most 8 words.",
		"- Name the actual subject (the technology, ticket, service, or question).",
		"- No quotes, no markdown, no trailing punctuation, no period.",
		"- Do not start with words like Session, Chat, Discussion, or Question.",
		"- Never explain, apologise, or offer further help. Output only the name.",
	];

	// Only explain the precedence when both parts actually exist.
	if (sample.recent.length) {
		parts.push(
			"",
			"How to read what follows:",
			"- The opening prompt is only BACKGROUND. It says how the session started,",
			"  which is often not what the session is about now.",
			"- The later prompts are the CURRENT work. When they disagree with the",
			"  opening prompt, the later ones are what the session is about. Name THAT.",
		);
	}

	if (sample.recent.length) {
		parts.push("", `Opening prompt (background): ${sample.opener}`);
		parts.push("", "Later prompts, oldest first (current work):");
		for (const p of sample.recent) parts.push(`- ${p}`);
	} else {
		// No later prompts: the opener is all there is, so do not tell the model to
		// prefer something that does not exist.
		parts.push("", `The session's only prompt: ${sample.opener}`);
	}

	if (sample.lastAssistant) {
		parts.push(
			"",
			"The assistant's most recent reply (what the session arrived at):",
			sample.lastAssistant,
		);
	}

	parts.push("", "Reply with the name only.");
	return parts.join("\n");
}

/** Code fences, backticks and bold markers a model sprinkles around a short answer. */
const FENCE = /^\s*```[a-z]*\s*|\s*```\s*$/gi;

/**
 * Turn whatever the model said into one usable name, or `undefined`.
 *
 * Rejects rather than repairs when the answer is structurally wrong (refusal,
 * multi-paragraph reply, empty). Repairs the cosmetic cases it can — quotes,
 * `Title:` prefixes, markdown, bullets — because those are common and harmless.
 */
export function cleanTitle(raw: string | undefined, max = MAX_TITLE_CHARS): string | undefined {
	if (!raw) return undefined;
	let t = raw.replace(FENCE, " ").replace(/[*_`#]/g, " ").trim();
	if (!t) return undefined;

	// A refusal or a chatty reply is not a title. These are the shapes a cheap
	// model actually produces when it misreads the task.
	if (/\b(i (?:cannot|can't|can not|am unable)|as an ai|sorry,? but)\b/i.test(t)) return undefined;
	if (/^(?:sure|certainly|okay|ok)[,!]/i.test(t)) {
		// "Sure, here's a name: X" — salvage X when it is clearly delimited.
		const after = t.replace(/^(?:sure|certainly|okay|ok)[,!]\s*/i, "");
		const m = after.match(/^(?:here(?:'s| is)[^:]*:\s*)?(.+)$/i);
		t = (m?.[1] ?? after).trim();
	}

	// Keep the first non-empty line, then strip a "Title:" style label.
	t = t.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
	t = t.replace(/^(?:title|name|session\s*(?:title|name)?)\s*[:\-—]\s*/i, "").trim();
	t = t.replace(/^[-*•\d.)\s]+/, "").trim();
	t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
	t = t.replace(/[.,;:!]+$/, "").trim();
	if (!t) return undefined;

	// A sentence that keeps going past the cap is prose, not a name. Salvage a
	// leading sentence when there is one; clip a short clause at a word boundary;
	// otherwise reject rather than hand back a clause truncated mid-thought.
	if (t.length > max) {
		if (/[.!?]\s/.test(t)) {
			t = t.split(/(?<=[.!?])\s/)[0];
			if (t.length > max) t = clipAtWord(t, max);
		} else if (t.includes(" ") && t.split(/\s+/).length <= 12) {
			// A real name that is merely a few characters over: trim the tail.
			t = clipAtWord(t, max);
		} else {
			return undefined;
		}
	}
	t = t.replace(/[.,;:!]+$/, "").trim();
	if (!t) return undefined;
	// Still sentence-shaped after all that? Not a title.
	if (t.split(/\s+/).length > 12) return undefined;
	return t;
}

/** Cut at a word boundary at or below `max`, with no ellipsis (it is a stored name). */
function clipAtWord(text: string, max: number): string {
	if (text.length <= max) return text.trim();
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return (space > 0 ? cut.slice(0, space) : cut).trim();
}

/** Fallback for when the model is unavailable: the opener, cleaned up. */
export function fallbackTitle(sample: TranscriptSample | undefined, max = MAX_TITLE_CHARS): string | undefined {
	if (!sample) return undefined;
	const t = cleanLooseTitle(sample.opener, max);
	return t || undefined;
}

/** The opener is prose by nature, so accept more of it as a last resort. */
function cleanLooseTitle(text: string, max: number): string {
	const t = text.replace(/[*_`#]/g, " ").replace(/\s+/g, " ").trim();
	if (!t) return "";
	// Only trim when it actually overflows: a short opener must survive verbatim.
	return clipAtWord(t, max);
}

// ───────────────────────────── config ─────────────────────────────

/**
 * Thinking levels a title request can ask for. Mirrors pi's own scale, and is
 * redeclared here so this module stays importable without pi.
 */
export const TITLE_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type TitleThinking = (typeof TITLE_THINKING_LEVELS)[number];

export interface SessionTitleConfig {
	/** `provider/model`, optionally with `:thinking` — same shape as workerDefaultModel. */
	model: string;
	/**
	 * Thinking level for the title call. Empty means "send nothing", which leaves
	 * the provider on its own default. Pinning it matters because the request
	 * otherwise inherits nothing: `complete()` is called directly, not through the
	 * agent loop, so the session's level never reaches this call.
	 */
	thinking: TitleThinking | "";
	/** Hard cap on the single allowed request. */
	timeoutMs: number;
	/** Always 0: a title is never worth a retry, and a retry is a second charge. */
	maxRetries: number;
	/** Output ceiling, in tokens. A name needs very few. */
	maxTokens: number;
}

export const DEFAULT_SESSION_TITLE_CONFIG: SessionTitleConfig = {
	// Empty means "use the model this session is already running on", resolved at
	// call time. A hard-coded default only works on the machine that models.json
	// was written for; inheriting the session model always resolves.
	model: "",
	// Empty on purpose: a stock install should not pin a level for a model it did
	// not choose. Naming a reasoner here is the case that wants a pin.
	thinking: "",
	timeoutMs: 20_000,
	maxRetries: 0,
	// Generous on purpose. Reasoning models (e.g. a flash-tier reasoner) spend
	// output tokens on a thinking block BEFORE any text, and several cannot
	// disable it (`thinkingLevelMap: { off: null }`). A tight cap is consumed
	// entirely by reasoning: the response stops with reason "length" and carries
	// zero text characters. 40 tokens was measured to do exactly that; 2000 works.
	maxTokens: 2000,
};

/** True when `level` is a thinking level this feature understands. */
export function isTitleThinking(level: unknown): level is TitleThinking {
	return (
		typeof level === "string" &&
		(TITLE_THINKING_LEVELS as readonly string[]).includes(level)
	);
}

/**
 * Parse `provider/id[:thinking]`, tolerating a leading/trailing slash or space.
 *
 * The suffix is returned, not discarded: it is the same spelling
 * `workerDefaultModel` and `enabledModels` use, so a level can be pinned in the
 * model ref or in its own `thinking` key without two different notations.
 */
export function parseModelRef(
	ref: string,
): { provider: string; id: string; thinking?: TitleThinking } | undefined {
	const trimmed = ref.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash).trim();
	const rest = trimmed.slice(slash + 1).trim();
	const colon = rest.indexOf(":");
	const id = (colon === -1 ? rest : rest.slice(0, colon)).trim();
	const suffix = colon === -1 ? "" : rest.slice(colon + 1).trim();
	if (!provider || !id) return undefined;
	return isTitleThinking(suffix)
		? { provider, id, thinking: suffix }
		: { provider, id };
}

/** Merge a user config over the defaults, ignoring values of the wrong type. */
export function mergeConfig(raw: unknown): SessionTitleConfig {
	const cfg = { ...DEFAULT_SESSION_TITLE_CONFIG };
	if (!raw || typeof raw !== "object") return cfg;
	const r = raw as Record<string, unknown>;
	if (typeof r.model === "string") {
		// An empty string is meaningful: inherit the session's model.
		if (r.model.trim() === "" || parseModelRef(r.model)) cfg.model = r.model.trim();
	}
	// An unknown level is ignored rather than fatal, like every other bad value
	// here: the fallback is the provider default, which still answers.
	if (isTitleThinking(r.thinking)) cfg.thinking = r.thinking;
	if (typeof r.timeoutMs === "number" && r.timeoutMs > 0) cfg.timeoutMs = r.timeoutMs;
	if (typeof r.maxTokens === "number" && r.maxTokens > 0) cfg.maxTokens = r.maxTokens;
	// Not configurable on purpose: see maxRetries above.
	return cfg;
}

// ───────────────────────────── the call ─────────────────────────────

/** Result of one suggestion attempt. `reason` is shown verbatim on failure. */
export type SuggestOutcome =
	| { ok: true; title: string; ms: number }
	| { ok: false; reason: string; ms: number };

/** Everything the model call needs, injected so tests never touch a model. */
export type Completer = (args: {
	provider: string;
	id: string;
	prompt: string;
	maxTokens: number;
	/** Resolved level, or undefined to leave the provider on its own default. */
	thinking?: TitleThinking;
	signal: AbortSignal;
}) => Promise<string | undefined>;

/**
 * Ask for one title. Exactly one request, no retry, bounded by `timeoutMs`.
 *
 * `fallbackRef` is used when the config names no model, which is the default:
 * it is the session's own current model, so a stock install spends nothing and
 * a machine-specific model id never has to be hard-coded here.
 *
 * Every failure path returns `{ ok: false }` with a short human reason and
 * writes nothing — so a dead model degrades to "keep the current name", never
 * to an empty or garbage one.
 */
export async function suggestTitle(
	sample: TranscriptSample | undefined,
	cfg: SessionTitleConfig,
	complete: Completer,
	fallbackRef?: string,
	now: () => number = Date.now,
): Promise<SuggestOutcome> {
	const started = now();
	const elapsed = () => now() - started;

	if (!sample) return { ok: false, reason: "nothing to summarise", ms: elapsed() };
	const wanted = cfg.model.trim() || fallbackRef?.trim() || "";
	if (!wanted) {
		return {
			ok: false,
			reason: "no model configured and this session has none to inherit",
			ms: elapsed(),
		};
	}
	const ref = parseModelRef(wanted);
	if (!ref) return { ok: false, reason: `bad model ref "${wanted}"`, ms: elapsed() };
	// An explicit `thinking` key wins over a `:level` suffix on the model ref, so a
	// level can be changed without rewriting the model string.
	const thinking = cfg.thinking || ref.thinking || undefined;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
	try {
		const raw = await complete({
			provider: ref.provider,
			id: ref.id,
			prompt: buildTitlePrompt(sample),
			maxTokens: cfg.maxTokens,
			thinking,
			signal: controller.signal,
		});
		const title = cleanTitle(raw);
		if (!title) {
			// Distinguish the causes, because they need different fixes: a model that
			// reasoned its budget away, one that returned junk, and one that returned
			// nothing at all.
			const reason = raw?.trim()
				? "model returned no usable name"
				: cfg.maxTokens <= 200
					? `empty response (maxTokens ${cfg.maxTokens} may be too low for a reasoning model)`
					: "empty response";
			return { ok: false, reason, ms: elapsed() };
		}
		return { ok: true, title, ms: elapsed() };
	} catch (e) {
		const aborted = controller.signal.aborted;
		const reason = aborted
			? `timed out after ${Math.round(cfg.timeoutMs / 1000)}s`
			: e instanceof Error
				? e.message
				: String(e);
		return { ok: false, reason, ms: elapsed() };
	} finally {
		clearTimeout(timer);
	}
}

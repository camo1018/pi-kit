/**
 * The question store shared by the `inbox-questions` extension and orch-web.
 *
 * A producer (jira-autopilot, pr-review-autopilot, pr-self-autopilot …)
 * writes one JSON record per question into its own state dir. Everything that
 * *reads*
 * or *answers* a question goes through here, so the TUI list and the phone
 * agree on what is open and an answer always lands in the directory it came
 * from.
 *
 * Deliberately free of pi/TUI imports: orch-web is a plain node daemon and
 * must not pull an extension's rendering code (or the inbox) into its
 * process.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** How long an answered question stays visible before its record is deleted. */
export const DEFAULT_RETENTION_MS = 60 * 60 * 1000; // 1 hour

export type QuestionState = "open" | "answered" | "discussing";

export interface QuestionOption {
	id: string;
	text: string;
	tradeoff?: string;
}

/**
 * Patterns for an option that offers to "take the question into a session".
 *
 * Such an option must never be offered. Taking a question into a discussion has
 * its own control in BOTH front ends (`s` in the TUI list, "Talk it through in a
 * session…" on the phone), and that control closes the record as `discussing`.
 * An option can only answer the record ("C"), which the job then acts on as a
 * decision — the opposite of what the text promises. It is also unreachable in
 * practice: taking the session first makes the row non-open, so the option can
 * no longer be picked. So it is a dead branch that reads as a real choice. Seen
 * live on a capture ticket (`C: Stop; you take it into a session.`).
 *
 * Matched against the option TEXT only, never the trade-off: a legitimate option
 * may legitimately discuss a code-level session ("one raising session.close()"),
 * and the promise to hand the question over is always in the text.
 */
const DISCUSSION_OPTION_PATTERNS: RegExp[] = [
	/\b(?:in|into|as)\s+(?:a\s+)?(?:new\s+|own\s+|separate\s+|interactive\s+)?(?:discussion\s+)?session\b/i,
	/\btake\s+(?:it|this|that|these|them)\b[^.\n]{0,40}\bsession\b/i,
	/\bdiscuss(?:ing|ion)?\s+(?:it|this|that|them)\b/i,
]

/** True when this option is really the `s`/discuss control wearing an option id. */
export function isDiscussionOption(opt: { text?: string }): boolean {
	const text = String(opt?.text ?? "");
	if (!text.trim()) return false;
	return DISCUSSION_OPTION_PATTERNS.some((re) => re.test(text));
}

/**
 * Drop discussion-offering options from a record read off disk.
 *
 * Filtered on READ rather than only at the producer, because records are written
 * by three separate Python helpers (and by hand), and because records already on
 * disk predate the rule. The list is the surface that must never show the
 * phantom choice, and every front end goes through here.
 */
export function withoutDiscussionOptions(
	options: QuestionOption[] | undefined,
): QuestionOption[] {
	return (options ?? []).filter((o) => !isDiscussionOption(o));
}

export interface Question {
	key: string;
	title: string;
	asked: string;
	decision: string;
	why?: string;
	context: string;
	options: QuestionOption[];
	recommendation?: string;
	blockedOn?: string;
	answer?: string;
	answeredAt?: number;
	/**
	 * Set when the question was taken into a discussion session (`s`). A
	 * discussed question is COMPLETE: the human chose to handle it with more
	 * involvement, so the job that asked must take no action on it. It is
	 * deliberately NOT `answered` — an answered approval question authorises a
	 * real APPROVE, and discussing is not a decision.
	 */
	discussingAt?: number;
	state: QuestionState;
	/** Which producer owns this record (set by readQuestions, not on disk). */
	source?: string;
	/** Absolute path of the record, so an answer writes back to the right dir. */
	file?: string;
}

/**
 * Every producer that owns a question queue, in display order.
 *
 * Each unattended job keeps its own state dir, so a question can never be
 * answered against the wrong job (a Jira decision shown as a PR approval would
 * be actively dangerous). Adding a producer means adding one entry here.
 */
export interface QuestionSource {
	/** Stable id, used to keep two jobs' keys from colliding. */
	id: string;
	dir: string;
}

export function questionSources(): QuestionSource[] {
	const home = process.env.HOME ?? ".";
	const sources: QuestionSource[] = [
		{
			id: "jira",
			dir: path.join(
				process.env.JIRA_AUTOPILOT_STATE ??
					path.join(home, ".local/state/jira-autopilot"),
				"questions",
			),
		},
		{
			id: "pr",
			dir: path.join(
				process.env.PR_AUTOPILOT_STATE ??
					path.join(home, ".local/state/pr-review-autopilot"),
				"questions",
			),
		},
		{
			id: "self",
			dir: path.join(
				process.env.SELF_AUTOPILOT_STATE ??
					path.join(home, ".local/state/pr-self-autopilot"),
				"questions",
			),
		},
	];
	// Optional escape hatch: extra dirs, colon-separated, id = basename.
	const extra = process.env.PI_QUESTIONS_DIRS;
	if (extra) {
		for (const d of extra.split(":").filter(Boolean)) {
			sources.push({ id: path.basename(d) || "extra", dir: d });
		}
	}
	return sources;
}

/** The legacy single-dir accessor, kept for `ensureDir` compatibility. */
export function questionsDir(): string {
	return questionSources()[0].dir;
}

export function ensureDir(): string {
	const dir = questionsDir();
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Keys the producer's markdown queue marks `**Status:** DISCUSSING`, with the
 * block title and the time the discussion was claimed (0 when the block predates
 * the `**Discussed at:**` line), keyed by key.
 *
 * WHY THE MARKDOWN IS READ AT ALL
 * -------------------------------
 * For the jira producer `questions.md` is the AUTHORITATIVE queue: the record
 * JSON is derived from it. `markDiscussing` writes BOTH, but only the JSON was
 * ever consulted here, and the JSON is ephemeral -- a closed record is deleted
 * on the retention timer. So after an hour a discussed question had: a markdown
 * block saying DISCUSSING (permanent) and no record at all. The producer's next
 * `sync` then rebuilt it from the block, and because the block also has no
 * `**Answer:**`, it came back as OPEN. Observed live: a question was discussed at
 * 01:14, resurrected, and had to be discussed a second time at 11:11.
 *
 * Reading the mark here is what makes the fix stick: the discussion outlives the
 * record, so it cannot be resurrected by a rebuild OR by an expiry.
 *
 * The TIME matters as much as the mark. A closed row has to age out or it is not
 * closed in any useful sense -- a discussion with no timestamp can never be swept,
 * so it sat in the list for ever while answered rows expired normally.
 */
export interface DiscussedMark {
	title: string;
	/** Epoch ms the discussion was claimed, or 0 when the block carries no stamp. */
	at: number;
}

export function markdownDiscussedKeys(dir: string): Map<string, DiscussedMark> {
	const out = new Map<string, DiscussedMark>();
	// `questions.md` sits one dir up from `…/questions/`, beside the records. Only
	// the jira producer keeps one; the others have no markdown queue at all.
	const md = path.join(path.dirname(dir), "questions.md");
	let text: string;
	try {
		text = fs.readFileSync(md, "utf-8");
	} catch {
		return out; // no markdown queue: nothing to reconcile
	}
	// Blocks are `## KEY — title` sections, so split on the heading and look only
	// at THAT block: a DISCUSSING mark must never leak to a neighbouring key.
	const starts: number[] = [];
	const head = /^## (\S+) .*$/gm;
	for (let m = head.exec(text); m; m = head.exec(text)) starts.push(m.index);
	for (let i = 0; i < starts.length; i++) {
		const start = starts[i];
		const end = i + 1 < starts.length ? starts[i + 1] : text.length;
		const block = text.slice(start, end);
		const key = /^## (\S+) /.exec(block)?.[1];
		if (!key) continue;
		if (!/^\*\*Status:\*\*\s*DISCUSSING\b/im.test(block)) continue;
		const title = block
			.slice(block.indexOf(" ") + 1, block.indexOf("\n"))
			.replace(/^\S+\s*—\s*/, "")
			.trim();
		// No stamp (an older block, or hand-edited markdown) is 0, meaning "age
		// unknown". Such a row is treated as old enough to retire rather than
		// living for ever -- see the caller.
		const stamp = /^\*\*Discussed at:\*\*\s*(.+)$/m.exec(block)?.[1]?.trim();
		const at = stamp ? Date.parse(stamp) : 0;
		out.set(key, { title, at: Number.isFinite(at) ? at : 0 });
	}
	return out;
}

export function readQuestions(): Question[] {
	const out: Question[] = [];
	const now = Date.now();
	const retention = Number(
		process.env.JIRA_AUTOPILOT_QUESTION_RETENTION_MS ?? DEFAULT_RETENTION_MS,
	);
	for (const src of questionSources()) {
		// Keys the producer's markdown queue says were taken into a session. Read
		// FIRST, because a discussed question must stay closed even when its JSON
		// record is gone -- see markdownDiscussedKeys.
		const discussed = markdownDiscussedKeys(src.dir);
		let names: string[] = [];
		try {
			names = fs.readdirSync(src.dir).filter((n) => n.endsWith(".json"));
		} catch {
			names = []; // a producer that has never asked anything
		}
		// A discussion the markdown records but whose JSON record has expired is
		// still CLOSED. Synthesise the row from the markdown rather than let the
		// question vanish from the list and reappear on the producer's next sync.
		const seen = new Set<string>();
		for (const name of names) {
			const file = path.join(src.dir, name);
			try {
				const q = JSON.parse(fs.readFileSync(file, "utf-8")) as Question;
				if (!q?.key) continue;
				seen.add(q.key);
				// An open record that the markdown marks DISCUSSING is closed: the mark
				// is what the producer acts on, so honouring only the JSON here is how a
				// discussed question got resurrected. `answered` outranks the mark -- a
				// real decision outlives a session someone also opened.
				const mark = discussed.get(q.key);
				if (q.state === "open" && mark) {
					q.state = "discussing";
					q.discussingAt = mark.at || undefined;
				}
				// A `discussing` record the producer rebuilt has no `discussingAt` of its
				// own (it derived the state from a status line). Take the age from the
				// mark, or the row can never be swept and lives for ever.
				//
				// When NEITHER the record nor the mark carries a time, the row is
				// treated as long expired rather than as brand new. The two ways to get
				// here are both old: a record written before this fix, and a block whose
				// markdown predates the `**Discussed at:**` line. Treating "no age" as
				// "fresh" is what made the row immortal in the first place.
				if (q.state === "discussing" && !q.discussingAt) {
					if (mark?.at) q.discussingAt = mark.at;
					else continue;
				}
				// Only "open" belongs in the open list. "answered" and "discussing"
				// stay briefly so the row flips to ✓/⋯ before expiring; "resolved" is the
				// producer's bookkeeping that it has acted on the answer, and is not shown.
				if (q.state !== "open" && q.state !== "answered" && q.state !== "discussing")
					continue;
				const closedAt =
					q.state === "answered" ? q.answeredAt
					: q.state === "discussing" ? q.discussingAt
					: undefined;
				if (q.state !== "open" && closedAt && now - closedAt > retention) {
					try {
						fs.rmSync(file, { force: true });
					} catch {
						// best effort
					}
					continue;
				}
				// An option that offers to take the question into a session is the
				// discuss control wearing an option id -- see isDiscussionOption.
				// Drop it so the list never shows a choice that cannot work.
				// Tag the source so writeAnswer knows which dir to write back to,
				// and prefix the key so two jobs cannot shadow each other.
				out.push({
					...q,
					options: withoutDiscussionOptions(q.options),
					source: src.id,
					file,
				});
			} catch {
				// unreadable/partial record — skip rather than break the list
			}
		}
		// Marked DISCUSSING with no record on disk (the record expired). Synthesise
		// the row so it stays visible as closed, and apply the SAME retention test:
		// a closed row must be able to age out, or "closed" is meaningless. A block
		// with no stamp is an OLD block (the stamp is written at `s` time), so it
		// retires immediately rather than living for ever.
		for (const [key, mark] of discussed) {
			if (seen.has(key)) continue;
			if (!mark.at || now - mark.at > retention) continue;
			out.push({
				key,
				title: mark.title,
				asked: "",
				decision: "",
				context: "",
				options: [],
				state: "discussing",
				discussingAt: mark.at,
				source: src.id,
				file: path.join(src.dir, `${key}.json`),
			});
		}
	}
	// Open first (oldest asked first), then the recently closed ones.
	out.sort((a, b) => {
		if (a.state !== b.state) return a.state === "open" ? -1 : 1;
		// A record can arrive without `asked` (a hand-written or partially written
		// one). Sorting reads it, so an absent field used to throw and take the
		// WHOLE list down -- one bad record hiding every question.
		return String(a.asked ?? "").localeCompare(String(b.asked ?? ""));
	});
	return out;
}

export function openCount(): number {
	return readQuestions().filter((q) => q.state === "open").length;
}

/**
 * Record an answer on disk. The runner reads these records, so writing here is
 * what actually completes the loop; the list then re-reads and the row flips to
 * answered (and disappears from the open count immediately).
 */
export function writeAnswer(q: Question, answer: string): void {
	// Write back to the record's OWN directory. Falling back to the jira dir
	// would file a PR answer where the Jira runner reads it, which is exactly the
	// cross-job confusion this multi-source design exists to prevent.
	const dest = q.file ?? path.join(ensureDir(), `${q.key}.json`);
	const { source: _s, file: _f, ...clean } = q;
	const rec = {
		...clean,
		state: "answered" as QuestionState,
		answer,
		answeredAt: Date.now(),
	};
	const tmp = `${dest}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(rec, null, 1) + "\n");
	fs.renameSync(tmp, dest);
	// Keep the producer's markdown queue in step. `questions.md` is authoritative
	// for sync, so an answer recorded only here would be reverted to open on the
	// next pass — writing both sources means the answer survives either path.
	recordAnswerInMarkdown(dest, q.key, answer);
}

/**
 * Close a question by taking it into a discussion session.
 *
 * Deliberately a DIFFERENT state from `answered`: an answered question is a
 * decision the job acts on (an approved option can post a real APPROVE), while
 * taking a question into a session means the human is handling it themselves
 * with more involvement. So this writes `discussing`, which every producer
 * treats as "ask nothing, do nothing" — and, critically, which `approve.py`
 * must never read as authorisation.
 */
export function markDiscussing(q: Question): void {
	const dest = q.file ?? path.join(ensureDir(), `${q.key}.json`);
	const { source: _s, file: _f, ...clean } = q;
	const rec = {
		...clean,
		state: "discussing" as QuestionState,
		discussingAt: Date.now(),
	};
	delete (rec as Record<string, unknown>).answer;
	delete (rec as Record<string, unknown>).answeredAt;
	const tmp = `${dest}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(rec, null, 1) + "\n");
	fs.renameSync(tmp, dest);
	// The jira producer treats `questions.md` as authoritative for what is still
	// being waited on, so leaving that block OPEN would keep the question in the
	// run's own view (and its count) even though the record is closed -- it would
	// ask, and wait, again. Marking the block is what makes the markdown honest.
	recordDiscussingInMarkdown(dest, q.key);
}

/**
 * Mark this key's block in the markdown queue as DISCUSSING, so a producer that
 * reads the markdown stops treating it as an open question.
 */
function recordDiscussingInMarkdown(recordPath: string, key: string): void {
	try {
		const md = path.join(path.dirname(path.dirname(recordPath)), "questions.md");
		if (!fs.existsSync(md)) return;
		const text = fs.readFileSync(md, "utf-8");
		const head = `## ${key} `;
		const start = text.indexOf(head);
		if (start < 0) return;
		const next = text.indexOf("\n## ", start + head.length);
		const end = next < 0 ? text.length : next;
		const block = text.slice(start, end);
		const stamp = new Date().toISOString();
		const marked = /^\*\*Status:\*\*/m.test(block)
			? block.replace(/^\*\*Status:\*\*.*$/m, "**Status:** DISCUSSING")
			: block;
		// Stamp WHEN, in the markdown, because that is the durable half: the JSON
		// record is deleted once it ages out, and the producer rebuilds from this
		// block. Without a persisted time the rebuild has nothing to age the row
		// by and the question becomes immortal -- the row sits in the list forever
		// while answered questions expire normally.
		const updated = /^\*\*Discussed at:\*\*/m.test(marked)
			? marked.replace(/^\*\*Discussed at:\*\*.*$/m, `**Discussed at:** ${stamp}`)
			: marked.replace(
					/^(\*\*Status:\*\*.*)$/m,
					`$1\n**Discussed at:** ${stamp}`,
				);
		if (updated === block) return;
		const tmp = `${md}.tmp`;
		fs.writeFileSync(tmp, text.slice(0, start) + updated + text.slice(end));
		fs.renameSync(tmp, md);
	} catch {
		// Never fail a discussion because the markdown mirror could not be written:
		// the JSON record is the machine contract and is already closed.
	}
}

/**
 * Mirror an answer into the markdown queue that sits beside the records
 * (`<state>/questions.md`, one dir up from `…/questions/`). Best effort: the
 * JSON record is the machine contract, this is for the human and for `sync`.
 */
function recordAnswerInMarkdown(
	recordPath: string,
	key: string,
	answer: string,
): void {
	try {
		const md = path.join(path.dirname(path.dirname(recordPath)), "questions.md");
		if (!fs.existsSync(md)) return;
		const text = fs.readFileSync(md, "utf-8");
		// Replace the placeholder inside this key's block only.
		const head = `## ${key} `;
		const start = text.indexOf(head);
		if (start < 0) return;
		const next = text.indexOf("\n## ", start + head.length);
		const end = next < 0 ? text.length : next;
		const block = text.slice(start, end);
		if (!/^\*\*Answer:\*\*/m.test(block)) return;
		const updated = block.replace(
			/^\*\*Answer:\*\*.*$/m,
			`**Answer:** ${answer}`,
		);
		if (updated === block) return;
		const tmp = `${md}.tmp`;
		fs.writeFileSync(tmp, text.slice(0, start) + updated + text.slice(end));
		fs.renameSync(tmp, md);
	} catch {
		// Never fail an answer because the markdown mirror could not be written.
	}
}

/**
 * The opening message of a discussion session: the whole question, unclipped,
 * plus the one tool call that closes the loop. The agent starts already read in,
 * so the user's first message is an argument rather than a re-explanation.
 *
 * Lives here rather than in the extension because BOTH front ends start that
 * session: `s` in the TUI's list, and the questions screen on the phone. A seed
 * that drifted between them would quietly change what the agent is told.
 */
export function discussionSeed(q: Question, width = 76): string {
	const w = width;
	const out: string[] = [];
	out.push(`Discuss this question with me before I answer it.`);
	out.push("");
	out.push(`Key: ${q.key}${q.source ? ` (source: ${q.source})` : ""}`);
	if (q.title) out.push(`Title: ${q.title}`);
	out.push("");
	for (const ln of wrapBlock(q.decision, w)) out.push(ln);
	if (q.why) {
		out.push("");
		out.push("Why it matters:");
		for (const ln of wrapBlock(q.why, w)) out.push(ln);
	}
	if (q.context) {
		out.push("");
		out.push("Description:");
		for (const ln of wrapBlock(q.context, w)) out.push(ln);
	}
	if (q.options.length) {
		out.push("");
		out.push("Options:");
		for (const o of q.options) {
			out.push(`  ${o.id}: ${o.text}`);
			if (o.tradeoff) for (const ln of wrapBlock(o.tradeoff, w - 4)) out.push(`      ${ln}`);
		}
	}
	if (q.recommendation) {
		out.push("");
		out.push("Unattended recommendation:");
		for (const ln of wrapBlock(q.recommendation, w)) out.push(ln);
	}
	out.push("");
	out.push(
		`I have taken this question out of the inbox to work through it with you, ` +
			`so the job that asked it has already been told to stand down.`,
	);
	out.push("");
	out.push(
		`Do not write anything back to that question record -- it closed when this ` +
			`session started, and nothing is waiting on it. A decision that needs to ` +
			`outlive us belongs where it has a reader: the ticket or the PR.`,
	);
	// The paragraph above states the rule; this comment says why it is needed.
	// A closed record is deleted on the retention timer, so a writeback puts the
	// decision in a file nothing reads -- and reports success, which looks like it
	// had been recorded. If the decision needs to outlive the session it belongs
	// where it has a reader (the ticket, the PR). Silence alone was not enough:
	// the answer_question promptGuidelines used to invite the writeback, and a
	// discuss session would ask the user to record a decision nothing was
	// waiting on.
	return out.join("\n");
}

/**
 * Wrap a multi-paragraph block for a full view: newlines survive as paragraph
 * breaks, so a description that arrived with structure still reads as prose
 * instead of collapsing into one grey slab.
 */
export function wrapBlock(text: string, width = 76): string[] {
	const w = Math.max(8, Math.floor(width));
	const out: string[] = [];
	for (const para of String(text ?? "").split(/\r?\n/)) {
		if (!para.trim()) {
			// Collapse leading/duplicate blank lines; keep one between paragraphs.
			if (out.length && out[out.length - 1] !== "") out.push("");
			continue;
		}
		for (const ln of wrap(para, w)) {
			// A description can carry a long unbroken token (an identifier, a path, a
			// URL). `wrap` cannot split inside a word, so hard-break it here: the full
			// view exists precisely because clipping hid this text.
			for (let i = 0; i < ln.length; i += w) out.push(ln.slice(i, i + w));
		}
	}
	return out;
}

/** Small greedy wrapper so long context lines stay inside a panel. */
export function wrap(text: string, width = 76): string[] {
	const words = text.split(/\s+/);
	const out: string[] = [];
	let cur = "";
	for (const w of words) {
		if (!cur.length) cur = w;
		else if (cur.length + 1 + w.length <= width) cur += ` ${w}`;
		else {
			out.push(cur);
			cur = w;
		}
	}
	if (cur) out.push(cur);
	return out;
}

/**
 * Answer a question named by (source, key).
 *
 * Thin, guarded wrapper for callers that only have the wire values — a phone
 * cannot hand back the `file` path, so the record is looked up by identity.
 * Returns the answered record, or undefined when nothing open matched.
 */
/**
 * The question a discussion session should be started about, looked up by the
 * wire identity a client holds (it never sees the record path).
 *
 * Separate from `answerByKey` because starting a session has different
 * preconditions: an already-answered question has nothing left to discuss, and
 * spawning a background agent is a side effect that must not happen for a key
 * nobody is waiting on.
 */
export function discussionByKey(
	source: string,
	key: string,
): { question: Question; seed: string } | undefined {
	const q = readQuestions().find(
		(x) => x.key === key && x.source === source,
	);
	if (!q) return undefined;
	if (q.state !== "open") return undefined;
	return { question: q, seed: discussionSeed(q) };
}

/**
 * Claim a question for a discussion session by (source, key): returns the record
 * and its seed, and CLOSES the question as `discussing` so the job that asked
 * stops waiting on it.
 *
 * One call rather than "look it up, then mark it" so a front end cannot spawn
 * the session without closing the question — that split is exactly how a
 * question would get discussed twice, or stay pending forever while a human
 * thinks it is handled.
 */
export function takeForDiscussion(
	source: string,
	key: string,
): { question: Question; seed: string } | undefined {
	const found = discussionByKey(source, key);
	if (!found) return undefined;
	markDiscussing(found.question);
	return found;
}

export function answerByKey(
	source: string,
	key: string,
	answer: string,
): Question | undefined {
	const q = readQuestions().find(
		(x) => x.key === key && x.source === source,
	);
	if (!q) return undefined;
	// Only an `open` question can be answered. Everything else is already closed:
	// `answered` is a decision already made, and `discussing` was taken into a
	// session and is deleted on the retention timer.
	//
	// This returns the record UNCHANGED for those, which made every caller believe
	// it had succeeded: the tool said "Answered ..." and the phone said ok, while
	// nothing was written. Callers must therefore check the state they get back --
	// a successful answer is the only thing that lands on `answered`.
	if (q.state !== "open") return q;
	writeAnswer(q, answer);
	return { ...q, state: "answered", answer, answeredAt: Date.now() };
}

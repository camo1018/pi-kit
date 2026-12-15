/**
 * inbox-questions — a separate, ephemeral question list layered on the inbox.
 *
 * The inbox extension's tabs (`View = "inbox" | "archived" | "all" | "filtered"`)
 * are a closed union wired through its counts, cycling and render, so an addon
 * cannot add a fifth tab. This extension therefore does NOT touch inbox internals.
 * It provides the two things that actually solve the problem, using only public
 * pi APIs:
 *
 *   1. A footer status — `❓ 2 awaiting answer` — via `ctx.ui.setStatus`, the same
 *      additive mechanism the inbox itself uses for `inbox-agents`. It appears in
 *      the footer/status bar, which is what "something in the inbox should tell me"
 *      means in practice.
 *
 *   2. A separate full-screen list on a shortcut (`/questions`, ctrl+shift+q),
 *      rendered with `ctx.ui.custom()`. Questions never enter the Inbox tab.
 *      Answer in place: `a` for free text, `o` to pick an option, or a number key
 *      (1-9) to answer with that option directly — from the summary or from the
 *      `v` full view. An answer writes the record the jira-autopilot runner
 *      reads, so the loop closes without leaving the list, and the list re-opens
 *      on the position the answered row vacated instead of jumping to the top.
 *
 * Questions are keyed by a marker file under
 * `~/.local/state/jira-autopilot/questions/<KEY>.json`, so the producer (the
 * jira-autopilot runner) and this list agree without sharing code.
 *
 * Ephemeral: answering a question removes it from the list immediately and the
 * record is deleted after the retention window, so a question is visible only
 * while it is genuinely waiting on you.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerLoadedExtension } from "../../lib/loaded-extensions.ts";
import { registerInboxHeaderProvider } from "../inbox/index.ts";
import { spawnAgent } from "../../lib/inbox-agents.ts";
import {
	answerByKey,
	discussionSeed,
	ensureDir,
	openCount,
	readQuestions,
	takeForDiscussion,
	wrap,
	wrapBlock,
	writeAnswer,
	type Question,
} from "../../lib/questions.ts";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

// The storage layer lives in lib/questions.ts so orch-web can share it without
// importing this file's TUI code. Re-exported here because the tests and the
// README describe the extension as the owner of that behaviour.
export {
	answerByKey,
	discussionByKey,
	discussionSeed,
	ensureDir,
	isDiscussionOption,
	markDiscussing,
	markdownDiscussedKeys,
	openCount,
	questionSources,
	questionsDir,
	readQuestions,
	takeForDiscussion,
	withoutDiscussionOptions,
	wrap,
	wrapBlock,
	writeAnswer,
} from "../../lib/questions.ts";
export type {
	Question,
	QuestionOption,
	QuestionState,
	QuestionSource,
} from "../../lib/questions.ts";

function updateStatus(ctx: ExtensionContext): void {
	const n = openCount();
	if (n === 0) {
		ctx.ui.setStatus("inbox-questions", undefined);
		return;
	}
	const theme = ctx.ui.theme;
	ctx.ui.setStatus(
		"inbox-questions",
		theme.fg("warning", `❓ ${n} awaiting answer`) + theme.fg("dim", " · /questions"),
	);
}

export default function (pi: ExtensionAPI) {
	registerLoadedExtension("inbox-questions");

	// The closing half of the `s` discussion path: a session started from a
	// question can record the decision itself. Writing through `answerByKey`
	// keeps the record in the directory that produced it (and mirrors
	// `questions.md`), so the job that asked actually sees the answer.
	pi.registerTool({
		name: "answer_question",
		label: "Answer Question",
		// Scope both strings to a question that is still OPEN. A question taken into
		// a discussion session is closed (`discussing`) and its record expires, so
		// pointing this tool at that path is what produced the stale "did you want
		// to record it?" ask. See the refusal below.
		description:
			"Record the user's decision on a question that is still OPEN in the /questions " +
			"list, so the unattended job that asked it can act. Use the question's exact " +
			"source and key. Pass the answer verbatim when the user chose an option id " +
			"(e.g. \"A\"), or their own wording when they gave one.",
		promptGuidelines: [
			"Use answer_question when the user settles a question that is still open in the /questions list. Do not call it for a question that was taken into a session: starting that session already closed the record, and nothing is waiting on it.",
		],
		parameters: Type.Object({
			source: Type.String({
				description: "The question's producer: jira, pr, self (or an extra PI_QUESTIONS_DIRS id).",
			}),
			key: Type.String({ description: "The question key, e.g. TICKET-42." }),
			answer: Type.String({ description: "The decision: an option id, or the user's wording." }),
		}),
		async execute(_toolCallId, params) {
			const answer = String(params.answer ?? "").trim();
			if (!answer)
				return {
					content: [{ type: "text", text: "answer_question: an answer is required." }],
					details: { error: "empty-answer" },
				};
			const q = readQuestions().find(
				(x) => x.key === params.key && x.source === params.source,
			);
			if (!q)
				return {
					content: [
						{
							type: "text",
							text: `answer_question: no question "${params.key}" from source "${params.source}" is open. It may already be answered.`,
						},
					],
					details: { error: "not-found", key: params.key, source: params.source },
				};
			if (q.state === "answered")
				return {
					content: [{ type: "text", text: `answer_question: ${q.key} is already answered (${q.answer ?? ""}).` }],
					details: { error: "already-answered", key: q.key, answer: q.answer },
				};
			// A discussed question is CLOSED: `s` ended it, and the record is deleted on
			// the retention timer. Refuse rather than fall through to `answerByKey`,
			// which returns early on anything but `open` -- that used to report
			// "Answered ..." while writing nothing at all.
			if (q.state === "discussing")
				return {
					content: [
						{
							type: "text",
							text:
								`answer_question: ${q.key} was taken into a discussion session, so its ` +
								`record is closed and nothing is waiting on a decision. If the decision ` +
								`needs to be on the record, put it where it has a reader (the ticket or ` +
								`the PR), not in the question file.`,
						},
					],
					details: { error: "discussing", key: q.key, source: params.source },
				};
			answerByKey(params.source, params.key, answer);
			return {
				content: [{ type: "text", text: `Answered ${q.key}: ${answer}` }],
				details: { key: q.key, source: params.source, answer },
			};
		},
	});

	// Cheap poll: the producer writes files, so a 5s re-read keeps the count fresh
	// without importing anything from the inbox.
	let timer: ReturnType<typeof setInterval> | undefined;
	// Seed with the real count so the first tick only renders on an actual change,
	// and so a start with zero questions still clears a stale status.
	let lastCount = -1;

	pi.registerCommand("questions", {
		description: "List questions waiting on you (separate from the inbox)",
		handler: async (_args, ctx) => {
			const items = readQuestions();
			if (!items.length) {
				ctx.ui.notify("No questions waiting.", "info");
				return;
			}
			await showQuestions(ctx, items, (q) => {
				// `s` in the list: talk it through in a session of its own. A
				// background agent rather than `ctx.newSession`, because in
				// orchestrator mode a new foreground session lands on a blank home
				// session and the inbox reopens over it.
				ctx.ui.notify(`Discussing ${q.key} in a background agent…`, "info");
				const a = spawnAgent({
					prompt: discussionSeed(q),
					cwd: ctx.cwd,
					title: `❓ ${q.key}: ${q.title}`.slice(0, 120),
				});
				// In orchestrator mode the new agent's session opens itself once its
				// prompt is on disk; in a plain session the inbox is the only way back
				// to it, so name it there.
				ctx.ui.notify(
					`Started ${a.title.slice(0, 70)} — find it in /inbox.`,
					"info",
				);
			});
		},
	});

	pi.registerShortcut("ctrl+shift+q", {
		description: "Open the questions list",
		handler: async () => {
			pi.sendUserMessage("/questions", { expandPromptTemplates: true });
		},
	});

	// Contribute `❓ N questions` to the inbox header and claim `q` there, so the
	// list is reachable from the window you are actually looking at.
	let openScreen: (() => void) | undefined;
	const unregister = registerInboxHeaderProvider({
		id: "inbox-questions",
		text: () => {
			const n = openCount();
			return n ? `❓ ${n} question${n === 1 ? "" : "s"} · q` : undefined;
		},
		onQuitKey: () => {
			if (!openCount()) return false;
			// Defer: the inbox is closing its overlay in the same key handler, and a
			// command needs a fresh command context after that has unwound. Sending
			// synchronously here loses the message (or renders under the overlay).
			setTimeout(() => openScreen?.(), 50);
			return true;
		},
	});
	// The inbox hands control back after `q`; reopening is routed through the
	// command so it gets a fresh context (shortcuts have none).
	openScreen = () => {
		pi.sendUserMessage("/questions", { expandPromptTemplates: true });
	};

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		ensureDir();
		updateStatus(ctx);
		if (timer) clearInterval(timer);
		timer = setInterval(() => {
			const n = openCount();
			if (n === lastCount) return;
			lastCount = n;
			try {
				updateStatus(ctx);
			} catch {
				// context gone (session switched/shutdown) — the next start reinstalls
			}
		}, 5000);
	});

	// A run may answer a question mid-session (the runner writes the record), so
	// re-read after each turn instead of waiting for the next 5s tick.
	pi.on("turn_end", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		try {
			const n = openCount();
			if (n === lastCount) return;
			lastCount = n;
			updateStatus(ctx);
		} catch {
			// context gone
		}
	});

	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		timer = undefined;
		unregister();
	});
}

/**
 * Full-screen, scrollable question list. Re-opens in place after each answer: the
 * queue order changes under the cursor, so the caller threads `index` through to
 * keep the list where the work was.
 */
export async function showQuestions(
	ctx: ExtensionContext,
	initial: Question[],
	onDiscuss?: (q: Question) => void,
): Promise<void> {
	let items = initial;
	// Where the cursor was, carried across the re-open after an answer. The
	// answered row moves into the answered section, so re-opening at 0 would throw
	// the list back to the top after every single decision.
	let cursor = 0;
	// Re-render after an answer: the row flips to answered and the open count drops.
	for (;;) {
		const action = await runQuestionScreen(ctx, items, cursor);
		if (!action) return;
		const q = items.find((x) => x.key === action.key && x.source === action.source)
			?? items.find((x) => x.key === action.key);
		if (!q) return;
		if (action.kind === "discuss") {
			// Taking a question into a session CLOSES it: the human chose to handle it
			// with more involvement, so nothing the job was waiting on should fire.
			// Claim it before spawning, so the record is already `discussing` when the
			// session starts and a second front end cannot start it again.
			const taken = takeForDiscussion(q.source ?? "", q.key);
			if (!taken) {
				ctx.ui.notify(`${q.key} is no longer waiting.`, "info");
				items = readQuestions();
				continue;
			}
			// Leave the list before starting the session: the caller spawns a
			// background agent, and the inbox is the window it shows up in.
			onDiscuss?.(q);
			return;
		}
		const answer = action.answer;
		writeAnswer(q, answer);
		ctx.ui.notify(`${q.key} answered: ${answer.slice(0, 60)}`, "info");
		items = readQuestions();
		if (!items.length) {
			ctx.ui.notify("No questions left.", "info");
			return;
		}
		// Keep the cursor at the SAME list position. Answering moves the row into the
		// answered section, so the row that slides up into its place becomes the
		// selection: the view stays where you were working instead of snapping back
		// to the top after every decision. The queue can also shrink between screens
		// (records age out), so the index is clamped rather than trusted.
		cursor = Math.min(action.index, items.length - 1);
	}
}

/**
 * The answer-mode state machine, kept pure so it is testable without a TUI.
 *
 * Nested dialogs are unusable inside a focused overlay (they render underneath),
 * so text entry and option picking are handled here. `feed` takes one raw key
 * chunk and returns the next state plus a completion when the user is done.
 */
export interface AnswerState {
	mode: "list" | "option" | "text" | "detail";
	optCursor: number;
	draft: string;
	/**
	 * Where an abandoned `option`/`text` prompt returns to. Answering is possible
	 * from the full view too, and cancelling there must land back in the full view
	 * rather than dumping you out into the list.
	 */
	back?: "list" | "detail";
}

export interface AnswerStep {
	state: AnswerState;
	/** Set when the user finished answering. */
	done?: { answer: string };
	/** Set when the user asked to leave the screen. */
	close?: true;
	/** Set when the user wants to move the list cursor instead. */
	move?: "up" | "down";
	/** Set when the user wants to talk the question through in its own session. */
	discuss?: true;
}

const KEY = {
	esc: (d: string) => matchesKey(d, Key.escape),
	enter: (d: string) => matchesKey(d, Key.enter) || matchesKey(d, Key.return) || d === "\r",
	up: (d: string) => matchesKey(d, Key.up) || d === "k",
	down: (d: string) => matchesKey(d, Key.down) || d === "j",
	backspace: (d: string) => matchesKey(d, Key.backspace) || d === "\u007f",
	/**
	 * Printable text. Accepts a multi-character chunk too: a bracketed paste
	 * arrives as one chunk, and dropping all but a single key would silently eat
	 * most of a pasted answer.
	 */
	printable: (d: string) =>
		d.length > 0 && [...d].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127),
};

export function feedAnswer(
	st: AnswerState,
	data: string,
	ctx: { canAnswer: boolean; optionCount: number },
): AnswerStep {
	if (st.mode === "detail") {
		// esc/v/q go back to the list rather than closing the screen, so paging
		// through a long description cannot lose the queue. Answering, though,
		// works exactly as it does in the list: the full view is where a long
		// decision actually gets read, so it must not be a dead end.
		if (KEY.esc(data) || data === "v" || data === "q")
			return { state: { ...st, mode: "list", back: undefined } };
		if (data === "a" && ctx.canAnswer)
			return { state: { mode: "text", optCursor: 0, draft: "", back: "detail" } };
		if (data === "o" && ctx.canAnswer && ctx.optionCount > 0)
			return { state: { mode: "option", optCursor: 0, draft: "", back: "detail" } };
		// `s` works here for the same reason the answer keys do: the full view is
		// where a long decision actually gets read, so it is also where the
		// conversation about it starts.
		if (data === "s" && ctx.canAnswer) return { state: st, discuss: true };
		if (/^[1-9]$/.test(data) && ctx.canAnswer) {
			const i = Number(data) - 1;
			if (i < ctx.optionCount) return { state: st, done: { answer: String(i) } };
		}
		return { state: st };
	}

	if (st.mode === "option") {
		const back = st.back ?? "list";
		if (KEY.esc(data) || data === "q")
			return { state: { ...st, mode: back, back: undefined } };
		if (KEY.up(data)) return { state: { ...st, optCursor: Math.max(0, st.optCursor - 1) } };
		if (KEY.down(data))
			return { state: { ...st, optCursor: Math.min(ctx.optionCount - 1, st.optCursor + 1) } };
		if (KEY.enter(data) && ctx.optionCount > 0) {
			return {
				state: { ...st, mode: "list", back: undefined },
				done: { answer: String(st.optCursor) },
			};
		}
		return { state: st };
	}

	if (st.mode === "text") {
		const back = st.back ?? "list";
		if (KEY.esc(data)) return { state: { mode: back, optCursor: 0, draft: "" } };
		if (KEY.enter(data)) {
			const text = st.draft.trim();
			if (text)
				return {
					state: { mode: "list", optCursor: 0, draft: "", back: undefined },
					done: { answer: text },
				};
			return { state: { mode: "list", optCursor: 0, draft: "", back: undefined } };
		}
		if (KEY.backspace(data))
			return { state: { ...st, draft: st.draft.slice(0, -1) } };
		if (KEY.printable(data)) return { state: { ...st, draft: st.draft + data } };
		return { state: st };
	}

	// list mode
	if (KEY.esc(data) || data === "q") return { state: st, close: true };
	if (data === "a" && ctx.canAnswer) return { state: { mode: "text", optCursor: 0, draft: "" } };
	if (data === "o" && ctx.canAnswer && ctx.optionCount > 0)
		return { state: { mode: "option", optCursor: 0, draft: "" } };
	if (data === "v") return { state: { ...st, mode: "detail" } };
	// `s` is deliberately answerable-only: a question that is already answered has
	// no decision left to argue, and the list row is the place to read it.
	if (data === "s" && ctx.canAnswer) return { state: st, discuss: true };
	if (/^[1-9]$/.test(data) && ctx.canAnswer) {
		const i = Number(data) - 1;
		if (i < ctx.optionCount) return { state: st, done: { answer: String(i) } };
	}
	if (KEY.up(data)) return { state: st, move: "up" };
	if (KEY.down(data)) return { state: st, move: "down" };
	return { state: st };
}


/**
 * Clamp a scroll offset for a `total`-line body shown in a `height`-line window.
 * Kept pure so the window maths is testable without a TUI terminal.
 */
export function scrollWindow(total: number, height: number, scroll: number) {
	const h = Math.max(1, Math.floor(height));
	const max = Math.max(0, total - h);
	const raw = Number.isFinite(scroll) ? Math.floor(scroll) : 0;
	const s = Math.min(Math.max(0, raw), max);
	return {
		scroll: s,
		start: s,
		end: Math.min(total, s + h),
		max,
		/** Percentage of the body past the bottom of the window; 100% when it fits. */
		pct: total > h ? Math.round(((s + h) / total) * 100) : 100,
	};
}

/**
 * Summary view: how many wrapped lines of `why` and `context` the list shows
 * before eliding the rest. The list exists to decide, so the options and the
 * agent's pick must always be visible; a long Why/Description would otherwise
 * push them off the only screen he reads. `v` is the full view and is uncapped.
 */
export const SUMMARY_SECTION_LINES = 5;

/**
 * The first `max` lines of a wrapped block, plus how many were withheld, so the
 * summary can say "+N more" instead of silently ending mid-sentence.
 */
export function capSection(lines: string[], max = SUMMARY_SECTION_LINES) {
	const hidden = Math.max(0, lines.length - max);
	return { lines: lines.slice(0, max), hidden };
}

type ScreenAction =
	| { kind: "answer"; key: string; source?: string; answer: string; index: number }
	| { kind: "discuss"; key: string; source?: string }
	| undefined;

/**
 * One pass of the list UI; resolves with an answer, a discuss request, or
 * undefined to close. A discuss request is handled by the caller because
 * starting a session is a command-context action, not a TUI concern.
 */
export async function runQuestionScreen(
	ctx: ExtensionContext,
	items: Question[],
	startIndex = 0,
): Promise<ScreenAction> {
	// The inbox is itself a full-screen overlay in orchestrator mode, so a plain
	// `ui.custom()` screen renders UNDERNEATH it and never becomes visible. Match
	// the inbox's own presentation: an overlay that covers the same area.
	const opts = {
		overlay: true,
		overlayOptions: {
			width: "100%" as const,
			maxHeight: "100%" as const,
			anchor: "top-left" as const,
			margin: 0,
		},
	};

	return ctx.ui.custom<ScreenAction>((tui, theme, _kb, done) => {
		// Where the previous screen's cursor was. Answering re-opens this screen
		// against a re-read queue (the row just answered has moved to the answered
		// section), and starting at 0 again would throw the cursor back to the top
		// of the list after every single decision.
		let selected = Math.max(0, Math.floor(startIndex));
		// Top line of the window into the body. A long question (context + options +
		// recommendation) is taller than the screen, and the overlay does not scroll
		// by itself, so the view keeps its own window or the answer is cut off.
		let scroll = 0;
		// The full-description view (`v`) keeps its own window: it is a different
		// document from the list, so one offset cannot serve both.
		let detailScroll = 0;
		const open = items.filter((q) => q.state === "open");
		// Both closed states sit below the open ones: `answered` is a decision the job
		// acts on, `discussing` means the human took it over. Neither is waiting.
		const answered = items.filter((q) => q.state === "answered");
		const discussing = items.filter((q) => q.state === "discussing");
		const rows = [...open, ...discussing, ...answered];
		// The queue can shrink between screens (answered rows age out), so a carried
		// cursor index is clamped rather than trusted.
		selected = Math.min(selected, Math.max(0, rows.length - 1));

		/** Visible body height: the overlay covers the screen minus our footer row. */
		const bodyH = () => Math.max(4, (tui.terminal?.rows ?? 30) - 2);

		/**
		 * Build the whole list view as lines. `detailStart` is the index where the
		 * selected question's detail block begins, which is what auto-scroll targets.
		 */
		const build = () => {
			const out: string[] = [];
			let detailStart = 0;
			let selLine = 0;
			const w = 78;
			const bar = theme.fg("accent", "─".repeat(w));
			out.push(bar);
			const head = ` Questions  ${theme.fg("warning", `${open.length} awaiting`)}` +
				(discussing.length ? theme.fg("dim", ` · ${discussing.length} discussing`) : "") +
				(answered.length ? theme.fg("dim", ` · ${answered.length} answered`) : "");
			out.push(head);
			out.push(bar);
			if (!rows.length) out.push(theme.fg("dim", " Nothing waiting on you."));
			rows.forEach((q, i) => {
				const isSel = i === selected;
				if (isSel) selLine = out.length;
				const mark =
					q.state === "open" ? theme.fg("warning", "●")
					: q.state === "discussing" ? theme.fg("dim", "⋯")
					: theme.fg("success", "✓");
				const label = ` ${mark} ${q.key} — ${q.title}`;
				out.push(isSel
					? theme.bg("selectedBg", theme.bold(truncateToWidth(label, w)))
					: truncateToWidth(label, w));
			});
			const sel = rows[selected];
			if (sel) {
				detailStart = out.length;
				out.push("");
				out.push(theme.fg("accent", ` ${sel.key}`));
				out.push(` ${theme.bold("Decision:")} ${sel.decision}`);
				// Why and Description are capped per section, never dropped: the options
				// and My pick below them are what the decision is made from, and a long
				// block would scroll them out of the only screen he reads. The withheld
				// count keeps the cut honest -- `v` opens the same text in full.
				//
				// The cap is also fitted to the window: five lines of each is the intent,
				// but on a short terminal even that would push the options and the pick
				// off the screen, so the allowance shrinks until the whole block fits in
				// one window. Truncating the prose to keep the decision visible is the
				// right trade -- the prose has `v`, the options have nothing else.
				const optLines: string[] = [];
				if (sel.options.length) {
					optLines.push("");
					for (const o of sel.options) {
						const t = o.tradeoff ? ` ${theme.fg("dim", `— ${o.tradeoff}`)}` : "";
						optLines.push(`   ${theme.fg("accent", o.id)}: ${o.text}${t}`);
					}
				}
				// Deliberately NOT capped: this is the agent's recommendation, the one
				// thing the summary view exists to surface alongside the options.
				const pickLines: string[] = sel.recommendation
					? wrap(`My pick: ${sel.recommendation}`, w - 2)
						.map((ln) => ` ${theme.fg("dim", ln)}`)
					: [];
				const tailLines: string[] = [""];
				if (sel.state === "answered") {
					tailLines.push(` ${theme.fg("success", "Answer:")} ${sel.answer ?? ""}`);
				} else if (sel.state === "discussing") {
					// Say why nothing will happen next: a discussed question is closed on
					// purpose, not forgotten, and the job that asked has stood down.
					tailLines.push(` ${theme.fg("dim",
						"Discussing in a session · the job that asked will take no action")}`);
				}
				const whyLines = sel.why ? wrap(`Why: ${sel.why}`, w - 2) : [];
				// Labelled like `Why:` and flattened for the same reason: the summary is
				// five lines of an argument, and paragraph structure (which paragraph break
				// survived the cut) is what the full view is for.
				const ctxLines = sel.context
					? wrap(`Description: ${String(sel.context).replace(/\s+/g, " ").trim()}`, w - 2)
					: [];
				// Lines of the detail block already written (blank, key, Decision), plus
				// everything the cap cannot touch below it.
				const fixedAfter = 3 + optLines.length + pickLines.length + tailLines.length;
				// Everything above and below the two capped sections, counted from the
				// top of the BODY (header and list rows share this window).
				const budget = Math.max(2, bodyH() - detailStart - fixedAfter);
				const need = (a: number) => [whyLines, ctxLines].reduce((n, l) => {
					if (!l.length) return n;
					const shown = Math.min(a, l.length);
					return n + shown + (l.length > shown ? 1 : 0); // +1 for the elision row
				}, 0);
				let allowance = SUMMARY_SECTION_LINES;
				while (allowance > 1 && need(allowance) > budget) allowance--;
				const pushCapped = (lines: string[]) => {
					const cap = capSection(lines, allowance);
					for (const ln of cap.lines) out.push(` ${ln}`);
					if (cap.hidden) {
						out.push(` ${theme.fg("dim",
							`… ${cap.hidden} more line${cap.hidden === 1 ? "" : "s"} · v for full`)}`);
					}
				};
				pushCapped(whyLines);
				pushCapped(ctxLines);
				for (const ln of optLines) out.push(ln);
				for (const ln of pickLines) out.push(ln);
				for (const ln of tailLines) out.push(ln);
			}
			return { lines: out, detailStart, selLine };
		};

		/** Re-clamp the scroll offset against the current body. */
		const clamp = (total: number) => {
			const win = scrollWindow(total, bodyH(), scroll);
			scroll = win.scroll;
			return win;
		};

		/**
		 * Keep the selected row in view. When the whole body does not fit, put the
		 * selected row at the TOP so its detail fills the window and the rest is one
		 * PgDn away; otherwise keep the row merely visible.
		 */
		const followSelection = (body: { lines: string[]; selLine: number }) => {
			const win = clamp(body.lines.length);
			if (body.lines.length - body.selLine > bodyH()) {
				scroll = Math.min(body.selLine, win.max);
			} else if (body.selLine < scroll) {
				scroll = body.selLine;
			} else if (body.selLine >= scroll + bodyH()) {
				scroll = body.selLine - bodyH() + 1;
			}
			clamp(body.lines.length);
		};

		/**
		 * A carried cursor may sit far down the list (fourth, tenth, thirtieth row),
		 * and the re-opened screen starts scrolled to the top: without this the
		 * selection would be off-screen and the list would look like it jumped anyway.
		 * Pin it to the top of the window when the body overflows, the same way moving
		 * the selection does, so its detail block reads from the beginning. Only the
		 * first render follows; after that the user owns the scroll offset.
		 */
		let pendingFollow = selected > 0;

		// Two modes, both handled by THIS component. Nested dialogs (`ctx.ui.input`,
		// `ctx.ui.select`) are not usable here: a focused overlay retains input
		// ownership, so a dialog opened from inside it is drawn underneath and never
		// appears. The inbox avoids them for the same reason and renders its own.
		let st: AnswerState = { mode: "list", optCursor: 0, draft: "" };

		/**
		 * The full question, nothing clipped: title, decision, why, the whole
		 * description with its paragraphs, every option and its tradeoff, the
		 * recommendation, and (once answered) the answer. `v`/`esc`/`q` return.
		 */
		const buildDetail = (): string[] => {
			const q = rows[selected];
			const w = 78;
			const us = theme.fg("accent", "─".repeat(w));
			const out: string[] = [us];
			// The title is wrapped, not clipped: this view exists to stop eliding text.
			for (const ln of wrapBlock(`${q?.key ?? ""} — ${q?.title ?? ""}`.trim(), w - 2)) {
				out.push(` ${theme.bold(ln)}`);
			}
			out.push(us);
			if (!q) return out;
			for (const ln of wrapBlock(q.decision, w - 2)) out.push(` ${ln}`);
			if (q.why) {
				out.push("");
				out.push(` ${theme.bold("Why:")}`);
				for (const ln of wrapBlock(q.why, w - 4)) out.push(`   ${ln}`);
			}
			if (q.context) {
				out.push("");
				out.push(` ${theme.bold("Description:")}`);
				for (const ln of wrapBlock(q.context, w - 4)) out.push(`   ${ln}`);
			}
			if (q.options.length) {
				out.push("");
				out.push(` ${theme.bold("Options:")}`);
				for (const o of q.options) {
					const lines = wrapBlock(o.text, w - 8);
					out.push(`   ${theme.fg("accent", o.id)}: ${lines[0] ?? ""}`);
					for (const ln of lines.slice(1)) out.push(`      ${ln}`);
					if (o.tradeoff)
						for (const ln of wrapBlock(o.tradeoff, w - 8)) {
							out.push(`      ${theme.fg("dim", ln)}`);
						}
				}
			}
			if (q.recommendation) {
				out.push("");
				out.push(` ${theme.bold("My pick:")}`);
				for (const ln of wrapBlock(q.recommendation, w - 4)) {
					out.push(`   ${theme.fg("dim", ln)}`);
				}
			}
			out.push("");
			if (q.state === "answered") {
				for (const ln of wrapBlock(`Answer: ${q.answer ?? ""}`, w - 2)) {
					out.push(` ${theme.fg("success", ln)}`);
				}
			} else if (q.state === "discussing") {
				out.push(" " + theme.bold("Discussing:"));
				for (const ln of wrapBlock(
					"This one was taken into a session, so it is closed: the job that " +
						"asked will take no action on it. Decide it in that session.",
					w - 4,
				)) {
					out.push(`   ${theme.fg("dim", ln)}`);
				}
			}
			return out;
		};

		const renderDetail = (width: number): string[] => {
			const lines = buildDetail();
			const win = scrollWindow(lines.length, bodyH(), detailScroll);
			detailScroll = win.scroll;
			const visible = lines.slice(win.scroll, win.scroll + bodyH());
			const pos = win.max > 0 ? theme.fg("dim", `  ${win.pct}%`) : "";
			// Answering works here too, so the answer keys are advertised: the full
			// view is where a long decision actually gets read, and it must not be a
			// dead end that forces `v` back to the summary first.
			const hints = rows[selected]?.state === "open"
				? " a answer · o option · s discuss · v/esc back · ↑↓/PgUp/PgDn · ←→ top/end"
				: " v/esc back · ↑↓/PgUp/PgDn · ←→ top/end";
			const foot = theme.fg("dim", hints) + pos;
			return [...visible, foot].map((l) => truncateToWidth(l, width));
		};

		const renderAnswerPrompt = () => {
			const cur = rows[selected];
			const w = 78;
			const out: string[] = [];
			out.push(theme.fg("accent", "─".repeat(w)));
			out.push(` Answer ${theme.bold(cur?.key ?? "")}`);
			out.push(theme.fg("accent", "─".repeat(w)));
			const full = st.back === "detail" ? "esc full view" : "esc back";
			if (st.mode === "option") {
				(cur?.options ?? []).forEach((o, i) => {
					const isSel = i === st.optCursor;
					const label = `  ${o.id}: ${o.text}`;
					out.push(isSel ? theme.bg("selectedBg", theme.bold(truncateToWidth(label, w)))
						: truncateToWidth(label, w));
				});
				out.push("");
				out.push(theme.fg("dim", ` ↑↓ choose · enter answer · ${full}`));
			} else {
				out.push("");
				out.push(` ${st.draft}${theme.fg("accent", "▏")}`);
				out.push("");
				out.push(theme.fg("dim", ` type your answer · enter save · ${full}`));
			}
			return out;
		};

		return {
			render: (width: number) => {
				if (st.mode === "detail") return renderDetail(width);
				if (st.mode !== "list") return renderAnswerPrompt();
				const body = build();
				if (pendingFollow) {
					pendingFollow = false;
					const max = Math.max(0, body.lines.length - bodyH());
					scroll = Math.min(body.selLine, max);
				}
				const win = clamp(body.lines.length);
				const visible = body.lines.slice(win.scroll, win.scroll + bodyH());
				const pos = win.max > 0 ? theme.fg("dim", `  ${win.pct}%`) : "";
				const foot = theme.fg(
					"dim",
					// Kept short enough to survive a narrow terminal: a hint line that is
					// itself clipped is worse than a terse one.
					" ↑↓ move · g/G · a answer · o option · s discuss · v full · esc close",
				) + pos;
				return [...visible, foot].map((l) => truncateToWidth(l, width));
			},
			invalidate: () => {},
			/** Terminal mouse wheel scrolls the same window as PgUp/PgDn. */
			handleMouse: (e: any) => {
				if (e?.type !== "wheel" || !e.wheelDelta) return undefined;
				if (st.mode === "detail") {
					detailScroll += e.wheelDelta;
					detailScroll = scrollWindow(buildDetail().length, bodyH(), detailScroll).scroll;
					tui.requestRender();
					return { handled: true };
				}
				if (st.mode !== "list") return undefined;
				scroll += e.wheelDelta;
				clamp(build().lines.length);
				tui.requestRender();
				return { handled: true };
			},
			handleInput: (data: string) => {
				const cur = rows[selected];
				// Scrolling is a view concern, so it is handled before the answer
				// reducer runs (which would otherwise swallow the key in list mode).
				// Detail mode shares the keys but has its own window, so the same
				// gestures page the full description instead of the list.
				if (st.mode === "list" || st.mode === "detail") {
					const detail = st.mode === "detail";
					const page = Math.max(1, bodyH() - 1);
					const total = detail ? buildDetail().length : build().lines.length;
					const setScroll = (n: number) => {
						const win = scrollWindow(total, bodyH(), n);
						if (detail) detailScroll = win.scroll;
						else scroll = win.scroll;
					};
					const offset = () => (detail ? detailScroll : scroll);
					// The full view is a document, so its arrow keys page it line by line and
					// jump to either end. In the list the arrows move the SELECTION instead
					// (the reducer below), and left/right have no meaning there.
					if (detail) {
						if (matchesKey(data, Key.up)) {
							setScroll(offset() - 1);
							tui.requestRender();
							return;
						}
						if (matchesKey(data, Key.down)) {
							setScroll(offset() + 1);
							tui.requestRender();
							return;
						}
						if (matchesKey(data, Key.left)) {
							setScroll(0);
							tui.requestRender();
							return;
						}
						if (matchesKey(data, Key.right)) {
							setScroll(Number.MAX_SAFE_INTEGER);
							tui.requestRender();
							return;
						}
					}
					if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d")) || data === " ") {
						setScroll(offset() + page);
						tui.requestRender();
						return;
					}
					if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
						setScroll(offset() - page);
						tui.requestRender();
						return;
					}
					if (matchesKey(data, Key.home) || data === "g") {
						setScroll(0);
						tui.requestRender();
						return;
					}
					if (matchesKey(data, Key.end) || data === "G") {
						setScroll(Number.MAX_SAFE_INTEGER);
						tui.requestRender();
						return;
					}
				}
				// Previous mode, so a transition can be classified: `v` from the list
				// re-opens the description at its top, while cancelling an answer prompt
				// that was opened FROM the description must keep the place you were
				// reading.
				const prevMode = st.mode;
				const step = feedAnswer(st, data, {
					canAnswer: !!cur && cur.state === "open",
					optionCount: cur?.options.length ?? 0,
				});
				st = step.state;
				if (st.mode === "detail" && prevMode === "list") detailScroll = 0;
				if (step.close) return done(undefined);
				if (step.discuss) {
					return done({ kind: "discuss", key: cur!.key, source: cur!.source });
				}
				if (step.done) {
					// Option picks come back as an index; resolve to the option id.
					const a = /^\d+$/.test(step.done.answer)
						? (cur?.options[Number(step.done.answer)]?.id ?? step.done.answer)
						: step.done.answer;
					return done({
						kind: "answer",
						key: cur!.key,
						source: cur!.source,
						answer: a,
						index: selected,
					});
				}
				if (step.move === "up") selected = Math.max(0, selected - 1);
				else if (step.move === "down") selected = Math.min(rows.length - 1, selected + 1);
				if (step.move) {
					followSelection(build());
				}
				tui.requestRender();
			},
		};
	}, opts);
}


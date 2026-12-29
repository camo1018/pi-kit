/**
 * Inbox — a visual "todo box" for all Pi sessions.
 *
 *   /inbox            open the inbox (also: shift+tab); ctrl+q jumps to the agent that
 *                     finished last
 *   /orchestrator     toggle inbox orchestrator mode: this window becomes a full-screen
 *                     agent control panel (pi --orchestrator); on | off | home
 *                     (home = hand back the taken-over session)
 *   /pin              toggle pin on the current session
 *   /archive          toggle archive on the current session
 *   /bookmark         return to the transcript row saved by the inbox
 *                     (also: ctrl+b / ctrl+shift+b; fullscreen mode)
 *
 * Inside the inbox:
 *   ↑/↓ ←/→ PgUp/PgDn  move (←/→ = 5 rows)   enter       agent view: live transcript (r there = reply)
 *   o              open (switch to) session in this window
 *   n / N          new background agent (N: pick its model); you type its prompt in pi's editor
 *   ctrl+w   pick a working directory: for a new agent (while typing its prompt / at home), and
 *            inside an attached/taken-over session: move that session to another directory
 *   d              move the selected session to another directory (orchestrator mode)
 *   c              clone the selected session (c = clone, C = cancel in the list and agent view)
 *   p              pin / unpin   a           archive / unarchive (done)
 *   tab / 1 2 3 4  Inbox · Archived · All · Filtered    /  search (full-text)
 *   x              filter out / back in (overrides the rules in ~/.pi/agent/inbox-filters.json)
 *   r              rename        ctrl+r     rename (suggested name, fire & forget)
 *                     (in a SESSION: ctrl+shift+r = auto-title with no prompt)
 *   R / ctrl+shift+r  refresh     esc / q    close
 *
 * Status is derived from each session file's tail plus a live registry that
 * every running Pi process (with this extension) keeps updated:
 *   ● working    another (or this) Pi process is running the agent
 *   ◆ your turn  agent finished, waiting on you
 *   ✗ error      last turn ended with a provider error
 *   ⏸ aborted    last turn was aborted
 *   ⚠ stalled    run was cut off mid-turn (process died / quit while working)
 *   ◉            session is open in some Pi process right now
 *
 * Pin/archive/bookmark metadata lives in ~/.pi/agent/inbox.json.
 * Session files are not modified.
 * Filter rules (a blocklist for kinds of sessions, e.g. automated jobs) live in
 * ~/.pi/agent/inbox-filters.json; matching sessions move to the Filtered tab.
 * /inbox filters shows the active rules and what they hide.
 * Sending a new prompt in an archived session moves it back to the inbox automatically.
 *
 * Background agents are child pi processes run by ~/.pi/agent/lib/inbox-agents.ts.
 * They keep working while you do other things; replies to a working agent are queued.
 *
 * Orchestrator mode: the inbox fills the whole screen and the window never shows a chat at
 * home. enter takes a session over (a working agent is stopped first), v peeks, n starts an
 * agent from a full-screen prompt, ctrl+q jumps to the agent that finished last, h hands back,
 * Q leaves the mode.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sectionByGroup } from "./group-layout.ts";
import {
	projectFamilies,
	readWorkerLinks,
	WorkerFolds,
	type FamilyItem,
	type WorkerLink,
} from "./families.ts";
import { promptAutocomplete } from "../../lib/prompt-autocomplete.ts";
import { suggestForFile } from "../../lib/session-title-model.ts";
import {
	type CacheEntry,
	type CachedRecord,
	fromEntry,
	toEntry,
} from "./cache-entry.ts";
import {
	dirReusable,
	pruneCacheByPath,
	sameStamp,
	shouldFlushCache,
	type DirEntry,
} from "./scan-cache.ts";
import {
	isPrunableOrphan,
	ORPHAN_GRACE_MS,
	PRUNE_BATCH,
	recordTouchedAt,
} from "./prune.ts";
import { fingerprintOf, type Fingerprint } from "./fingerprint.ts";
import { fitToWidth } from "./fit-text.ts";
import {
	allMessagesText,
	canResume,
	emptyTally,
	foldLine,
	messageText,
	splitLines,
	type SessionTally,
} from "./incremental-parse.ts";
import {
	GroupSelector, isGroupShortcut, type GroupPickerMode, type GroupSelection,
} from "./group-selector.ts";
import {
	countGroupSessions,
	defaultGroup,
	emptyGroups,
	groupLabel,
	InboxGroups,
	inGroup,
	newAgentGroupForScope,
	sessionGroup,
	templateDraft,
	type GroupScope,
} from "./groups.ts";
import {
	createGroupNameReader,
	footerState,
	patchFooterRender,
} from "./footer.ts";
import * as fs from "node:fs";
import * as readline from "node:readline";
import { installBackgroundMcpAutoApproval } from "../../lib/background-mcp-approval.ts";
import { registerLoadedExtension } from "../../lib/loaded-extensions.ts";
import {
	beforeRun, branchName, selectedHistory, sourceName,
} from "../../lib/session-branch.ts";
import { pinnedLeafFor, staleAgainstDisk } from "../../lib/session-stale.ts";
import { writeClone as writeCloneFile } from "../../lib/session-clone.ts";
import { branchInboxSideChat } from "./side-chat.ts";
import { handleVisitModelInput } from "./visit-models.ts";
import { openModelPicker } from "../model-picker/picker.ts";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionInfo,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	AssistantMessageComponent,
	FooterComponent,
	getAgentDir,
	getMarkdownTheme,
	getSelectListTheme,
	parseSkillBlock,
	SessionManager,
	SettingsManager,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	decodeKittyPrintable,
	Editor,
	type Focusable,
	getKeybindings,
	Input,
	isKeyRelease,
	isKeyRepeat,
	Markdown,
	Text,
	wrapTextWithAnsi,
	type KeybindingsManager,
	type OverlayOptions,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	Container,
	Spacer,
} from "@earendil-works/pi-tui";
import {
	AgentViewComponent,
	type AgentViewResult,
	agentsSummary,
	type BgAgent,
	cancelAgent,
	findSessionFile,
	getAgent,
	isRunning,
	listAgents,
	onAgentEvent,
	holdAgent,
	installAgentChildHooks,
	isAgentChild,
	markSeen,
	parseAgentModel,
	queueReason,
	recordActualThinkingLevel,
	setAgentDir,
	startAgentSupervisor,
	releaseAgent,
	releaseHold,
	removeQueuedMessage,
	renameAgent,
	sendQueuedMessageNow,
	sendToAgent,
	isWriting,
	liveRecordsFor,
	LIVE_STALE_MS,
	sessionModel,
	spawnAgent,
	type LiveRecord,
} from "../../lib/inbox-agents.ts";
import {
	closeVisit,
	isVisiting,
	openVisit,
	visitAgent,
	visitRunning,
	visitState,
	viewedSession,
} from "../../lib/visit-runtime.ts";

// ───────────────────────────── storage ─────────────────────────────

const AGENT_DIR = getAgentDir();
const STORE_PATH = path.join(AGENT_DIR, "inbox.json");
const FILTERS_PATH = path.join(AGENT_DIR, "inbox-filters.json");
const inboxGroups = new InboxGroups(AGENT_DIR);
const GROUP_VIEW_KEY = Symbol.for("pi.inbox.group-view");
const GROUP_LAYOUT_KEY = Symbol.for("pi.inbox.group-layout");

function groupLayout(): "flat" | "groups" {
	return (globalThis as any)[GROUP_LAYOUT_KEY] === "groups"
		? "groups" : "flat";
}

// Seed this window from the persisted choice once, so new pi sessions and
// new windows start where you left off. Later toggles stay window-local in
// memory (so two windows can diverge mid-run) but are persisted for next time.
try {
	(globalThis as any)[GROUP_LAYOUT_KEY] =
		readGroups().layout === "groups" ? "groups" : "flat";
} catch {
	// A broken group store defaults to flat; the selector reports the error.
}

function readGroups() {
	try {
		return inboxGroups.load();
	} catch {
		// Broken group data mustn't make the rest of the inbox inaccessible.
		// Mutations still fail closed and report errors in the selector.
		return emptyGroups();
	}
}

function groupView(): GroupScope {
	const global = globalThis as any;
	const scope = global[GROUP_VIEW_KEY] ?? "all";
	if (scope !== "all" && scope !== "ungrouped" &&
		!readGroups().groups.some((group) => group.id === scope)) {
		global[GROUP_VIEW_KEY] = "ungrouped";
		return "ungrouped";
	}
	return scope;
}

function newAgentGroup() {
	return newAgentGroupForScope(readGroups(), groupView());
}
const README_PATH = path.join(path.dirname(new URL(import.meta.url).pathname), "README.md");

function readReadme(): string {
	try {
		return fs.readFileSync(README_PATH, "utf-8");
	} catch {
		return `# Pi Inbox\n\nREADME not found at \`${README_PATH}\`.\n\nKeys: enter open · p pin · a archive · tab view · / search · r rename · esc close`;
	}
}

/** Scrollable markdown viewer for the README. */
class HelpComponent {
	private scroll = 0;
	private md: Markdown;
	private cache?: { width: number; lines: string[] };
	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: () => void,
		markdown: string = readReadme(),
		private heading = "help",
	) {
		this.md = new Markdown(markdown, 1, 0, getMarkdownTheme());
	}
	invalidate() {
		this.cache = undefined;
		this.md.invalidate();
	}
	private viewH() {
		const rows = this.tui.terminal?.rows ?? 30;
		return Math.max(6, (orchestrating() ? rows : Math.floor(rows * 0.9)) - 3);
	}
	handleInput(data: string) {
		const ch = printable(data);
		const total = this.cache?.lines.length ?? 0;
		const max = Math.max(0, total - this.viewH());
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || ch === "q" || ch === "?") return this.done();
		if (matchesKey(data, "up") || ch === "k") this.scroll--;
		else if (matchesKey(data, "down") || ch === "j") this.scroll++;
		else if (matchesKey(data, "pageUp")) this.scroll -= this.viewH();
		else if (matchesKey(data, "pageDown") || ch === " ") this.scroll += this.viewH();
		else if (matchesKey(data, "home") || ch === "g") this.scroll = 0;
		else if (matchesKey(data, "end") || ch === "G") this.scroll = max;
		this.scroll = Math.max(0, Math.min(this.scroll, max));
		this.tui.requestRender();
	}
	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(20, width - 2);
		if (!this.cache || this.cache.width !== innerW) this.cache = { width: innerW, lines: this.md.render(innerW) };
		const lines = this.cache.lines;
		const H = this.viewH();
		const b = (s: string) => th.fg("borderMuted", s);
		const title = ` ${th.bold(th.fg("accent", `📥 Pi Inbox — ${this.heading}`))} `;
		const out = [
			b("╭─") +
				title +
				b("─".repeat(Math.max(0, innerW - 1 - visibleWidth(title)))) +
				b("╮"),
		];
		for (let i = 0; i < H; i++) out.push(b("│") + fit(lines[this.scroll + i] ?? "", innerW) + b("│"));
		const pos =
			lines.length > H
				? `${Math.round(((this.scroll + H) / lines.length) * 100)}%`
				: "";
		const foot = ` ${th.fg("dim", "↑↓/jk scroll · space/PgDn page · esc/q/? close")}${pos ? th.fg("dim", `  ${pos}`) : ""}`;
		out.push(b("│") + fit(foot, innerW) + b("│"));
		out.push(b(`╰${"─".repeat(innerW)}╯`));
		return out.map((l) => truncateToWidth(l, width));
	}
}
const LIVE_DIR = path.join(AGENT_DIR, "inbox-live");

interface SessionMeta {
	pinnedAt?: number;
	archivedAt?: number;
	/** Manual override of the filter rules: "hide" filters the session out, "show" keeps a rule-matched one in. */
	filter?: "hide" | "show";
	/** Last time you looked at the session (opened it, watched it finish, or peeked). Drives the unread dot. */
	seenAt?: number;
	/** You marked it unread by hand (`u`). Shows the dot until you next look at it or mark it read. */
	unreadAt?: number;
	/** When this session was created as a mid-run clone (cut at the last completed step). Until it has
	 * activity of its own its tail ends at a tool result, which would otherwise read as stalled/working. */
	clonedAt?: number;
	/** Fullscreen transcript row remembered when leaving through the inbox. */
	scrollBookmark?: {
		top: number;
		width: number;
		savedAt: number;
	};
}
interface Store {
	version: 1;
	sessions: Record<string, SessionMeta>;
	/** When unread tracking started: sessions last written before this count as read. */
	unreadSince?: number;
}

function loadStore(): Store {
	try {
		const data = JSON.parse(fs.readFileSync(STORE_PATH, "utf-8"));
		if (data && typeof data === "object" && data.sessions) return data as Store;
	} catch {
		// missing or corrupt → empty
	}
	return { version: 1, sessions: {} };
}

/** Read-modify-write against the latest on-disk copy (several Pi processes may share it). */
function updateMeta(
	sessionId: string,
	fn: (m: SessionMeta) => void,
): SessionMeta {
	return updateMetas([sessionId], fn)[0];
}

/** Apply one family operation against one fresh metadata snapshot. */
function updateMetas(
	ids: string[],
	fn: (m: SessionMeta, id: string) => void,
): SessionMeta[] {
	const store = loadStore();
	const result = ids.map((sessionId) => {
		const meta = { ...(store.sessions[sessionId] ?? {}) };
		fn(meta, sessionId);
		if (!meta.pinnedAt) delete meta.pinnedAt;
		if (!meta.archivedAt) delete meta.archivedAt;
		if (!meta.filter) delete meta.filter;
		if (!meta.seenAt) delete meta.seenAt;
		if (!meta.unreadAt) delete meta.unreadAt;
		if (!meta.clonedAt) delete meta.clonedAt;
		if (
			!meta.scrollBookmark ||
			!Number.isFinite(meta.scrollBookmark.top) ||
			meta.scrollBookmark.top < 0
		)
			delete meta.scrollBookmark;
		if (Object.keys(meta).length === 0) delete store.sessions[sessionId];
		else store.sessions[sessionId] = meta;
		return meta;
	});
	saveStore(store);
	return result;
}

function archiveFamily(sessionId: string) {
	const links = readWorkerLinks(AGENT_DIR);
	// A delegated child never cascades to its parent or siblings.
	const child = links.some((link) => link.id === sessionId);
	const ids = [
		...new Set([
			sessionId,
			...(!child
				? links
						.filter((link) => link.parentId === sessionId)
						.map((link) => link.id)
				: []),
		]),
	];
	let archived = false;
	let at: number | undefined;
	const metas = updateMetas(ids, (meta, id) => {
		if (id === sessionId) {
			archived = !meta.archivedAt;
			at = archived ? Date.now() : undefined;
		}
		meta.archivedAt = at;
	});
	return { ids, metas, archived };
}

function saveStore(store: Store) {
	const tmp = `${STORE_PATH}.${process.pid}.tmp`;
	fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
	fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf-8");
	fs.renameSync(tmp, STORE_PATH);
}

/**
 * Everything the pruner needs to know about what still refers to a session.
 * Read from directory listings rather than by stat-ing each id: the set of
 * agent records and worker links is small, and one `readdir` covers all of it.
 */
interface References {
	sessionIds: ReadonlySet<string>;
	liveIds: ReadonlySet<string>;
	agentIds: ReadonlySet<string>;
	linkIds: ReadonlySet<string>;
}

function idsInDir(dir: string): Set<string> {
	const out = new Set<string>();
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		out.add(name.slice(0, -5));
	}
	return out;
}

/**
 * Drop `inbox.json` records that no longer describe anything: no session file, no
 * live record, no agent record, no worker link. See `isPrunableOrphan` for why
 * each of those is checked, and `ORPHAN_GRACE_MS` for the quiet period.
 *
 * Runs on the refresh path at most once per `PRUNE_INTERVAL_MS`, and only ever
 * deletes from the store it just re-read, so a concurrent writer's unrelated
 * record cannot be clobbered by a stale snapshot.
 */
const PRUNE_INTERVAL_MS = 10 * 60_000;
let prunedAt = 0;
/** Set when a prune pass stopped at PRUNE_BATCH with more left to do. */
let pruneBacklog = false;

function pruneOrphanRecords(refs: References): { dropped: number; more: boolean } {
	const store = loadStore();
	const now = Date.now();
	const doomed: string[] = [];
	let more = false;
	for (const [id, meta] of Object.entries(store.sessions)) {
		if (
			isPrunableOrphan(
				{
					hasSessionFile: refs.sessionIds.has(id),
					hasLiveRecord: refs.liveIds.has(id),
					hasAgentRecord: refs.agentIds.has(id),
					hasWorkerLink: refs.linkIds.has(id),
					lastTouched: recordTouchedAt(meta ?? {}),
				},
				now,
			)
		) {
			// Keep counting past the batch cap: `more` tells the caller to come
			// back on the next refresh instead of after a full interval.
			if (doomed.length < PRUNE_BATCH) doomed.push(id);
			else more = true;
		}
	}
	if (doomed.length === 0) return { dropped: 0, more };
	for (const id of doomed) delete store.sessions[id];
	saveStore(store);
	return { dropped: doomed.length, more };
}

/**
 * Drop worker link records whose session is gone and that nothing can resolve any
 * more, so a dead team stops contributing rows and family nesting.
 *
 * `session-workers` already prunes reported workers, but only while sweeping that
 * parent's team: a parent that never runs again keeps its records forever. The
 * extra conditions here are what make deleting from outside that module safe —
 * the child has no session file, no live record and no agent record, the parent is
 * equally idle, and the record is old enough that a follow-up is not expected.
 */
function pruneDeadWorkerLinks(refs: References, links: WorkerLink[]): number {
	const now = Date.now();
	let dropped = 0;
	for (const link of links) {
		if (now - link.createdAt <= ORPHAN_GRACE_MS) continue;
		if (refs.sessionIds.has(link.id)) continue;
		if (refs.liveIds.has(link.id) || refs.agentIds.has(link.id)) continue;
		// The owner may still be alive and about to report this worker.
		if (refs.liveIds.has(link.parentId) || refs.agentIds.has(link.parentId))
			continue;
		try {
			fs.rmSync(
				path.join(
					AGENT_DIR,
					"session-workers",
					"workers",
					`${link.id}.json`,
				),
				{ force: true },
			);
			dropped++;
		} catch {
			// Best effort: an unpruned link is harmless.
		}
	}
	return dropped;
}

/** Start unread tracking (once). Everything written before now counts as read. */
function unreadBaseline(store: Store): number {
	if (store.unreadSince) return store.unreadSince;
	const latest = loadStore();
	latest.unreadSince ??= Date.now();
	saveStore(latest);
	store.unreadSince = latest.unreadSince;
	return latest.unreadSince;
}

/** You've looked at this session: clear its unread dot (and a background agent's "needs you"). */
function markRead(sessionId: string) {
	markSeen(sessionId);
	// Seeing it any other way also spends a pending ctrl+q jump (one notification, one jump).
	const ms = modeState();
	if (ms.lastFinished === sessionId) ms.lastFinished = undefined;
	try {
		updateMeta(sessionId, (m) => {
			m.seenAt = Date.now();
			m.unreadAt = undefined;
		});
	} catch {
		// best effort: an unwritable store just leaves the dot on
	}
}

/** Unread because you marked it so (`u`), not because something finished — those marks are intentional. */
function manuallyUnread(sessionId: string): boolean {
	const m = loadStore().sessions[sessionId];
	return !!m?.unreadAt && m.unreadAt > (m.seenAt ?? 0);
}

// ───────────────────────────── filters (session blocklist) ─────────────────────────────

/**
 * A rule matches a session when every condition it sets matches (AND). A session is
 * filtered out when any enabled rule matches it (OR), unless the user overrode it with `x`.
 * Regex conditions are tested against the session's SessionInfo fields.
 */
interface FilterRule {
	name: string;
	description?: string;
	enabled?: boolean;
	/** RegExp flags for every regex in the rule, e.g. "i". `g`/`y` are ignored (they make test() stateful). */
	flags?: string;
	firstMessage?: string;
	cwd?: string;
	sessionName?: string;
	text?: string;
	minMessages?: number;
	maxMessages?: number;
}

const REGEX_KEYS = ["firstMessage", "cwd", "sessionName", "text"] as const;
const RULE_KEYS = new Set<string>([
	"name",
	"description",
	"enabled",
	"flags",
	"minMessages",
	"maxMessages",
	...REGEX_KEYS,
]);

interface CompiledRule {
	rule: FilterRule;
	re: Partial<Record<(typeof REGEX_KEYS)[number], RegExp>>;
}
interface FilterSet {
	rules: CompiledRule[];
	errors: string[];
}

let filterCache: { key: string; set: FilterSet } | undefined;

/** Parse ~/.pi/agent/inbox-filters.json, re-reading only when it changes. Bad rules are reported, not fatal. */
function loadFilters(): FilterSet {
	let st: fs.Stats | undefined;
	try {
		st = fs.statSync(FILTERS_PATH);
	} catch {
		// no file → no rules
	}
	const key = st ? `${st.mtimeMs}:${st.size}` : "none";
	if (filterCache?.key === key) return filterCache.set;

	const set: FilterSet = { rules: [], errors: [] };
	if (st) {
		try {
			const data = JSON.parse(fs.readFileSync(FILTERS_PATH, "utf-8"));
			const list = Array.isArray(data) ? data : data?.rules;
			if (!Array.isArray(list))
				throw new Error('expected {"rules": [...]}');
			list.forEach((raw: any, i: number) => {
				const name =
					typeof raw?.name === "string" && raw.name.trim()
						? raw.name.trim()
						: `rule #${i + 1}`;
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					return void set.errors.push(`${name}: not an object`);
				const unknown = Object.keys(raw).filter(
					(k) => !RULE_KEYS.has(k),
				);
				if (unknown.length)
					return void set.errors.push(
						`${name}: unknown field(s) ${unknown.join(", ")}`,
					);
				if (raw.enabled === false) return;
				for (const k of ["minMessages", "maxMessages"] as const) {
					if (raw[k] !== undefined && typeof raw[k] !== "number")
						return void set.errors.push(
							`${name}: ${k} must be a number`,
						);
				}
				const flags = String(raw.flags ?? "").replace(/[gy]/g, "");
				const compiled: CompiledRule = {
					rule: { ...raw, name },
					re: {},
				};
				for (const k of REGEX_KEYS) {
					if (raw[k] === undefined) continue;
					try {
						compiled.re[k] = new RegExp(String(raw[k]), flags);
					} catch (e) {
						return void set.errors.push(
							`${name}: bad ${k} regex: ${e instanceof Error ? e.message : String(e)}`,
						);
					}
				}
				if (
					Object.keys(compiled.re).length === 0 &&
					raw.minMessages === undefined &&
					raw.maxMessages === undefined
				)
					return void set.errors.push(
						`${name}: has no conditions, so it would hide every session`,
					);
				set.rules.push(compiled);
			});
		} catch (e) {
			set.errors.push(
				`${FILTERS_PATH}: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
	}
	filterCache = { key, set };
	return set;
}

/** Name of the first rule that matches the session, if any. */
function matchRule(info: SessionInfo, set: FilterSet): string | undefined {
	for (const { rule, re } of set.rules) {
		if (re.firstMessage && !re.firstMessage.test(info.firstMessage ?? "")) continue;
		if (re.cwd && !re.cwd.test(info.cwd ?? "")) continue;
		if (re.sessionName && !re.sessionName.test(info.name ?? "")) continue;
		if (re.text && !re.text.test(info.allMessagesText ?? "")) continue;
		if (rule.minMessages !== undefined && info.messageCount < rule.minMessages) continue;
		if (rule.maxMessages !== undefined && info.messageCount > rule.maxMessages) continue;
		return rule.name;
	}
	return undefined;
}

/**
 * A prompt in a session lifts the manual filing that would otherwise keep it
 * out of the inbox: both an archive and a manual `x` hide.
 *
 * Extracted and exported so the rule has one definition and can be tested
 * without instantiating the whole Inbox extension. The `agent_start` handler
 * calls this; a wake reaches that handler like any other prompt, which is how
 * a premature archive is corrected.
 *
 * Returns true when the meta changed.
 */
export function liftManualFiling(meta: SessionMeta): boolean {
	let changed = false;
	if (meta.archivedAt) {
		meta.archivedAt = undefined;
		changed = true;
	}
	if (meta.filter === "hide") {
		meta.filter = undefined;
		changed = true;
	}
	return changed;
}

function isFiltered(meta: SessionMeta, rule: string | undefined): boolean {
	return meta.filter === "hide" || (!!rule && meta.filter !== "show");
}

// ───────────────────────────── live registry ─────────────────────────────

// The record shape and its one reading rule live in lib/inbox-agents.ts, beside
// the spawn gate that also consults them -- so the inbox and the gate cannot
// disagree about who is writing a session.

// While working, each pi re-touches its own heartbeat every minute (even mid long tool call).
// A process frozen mid-turn (orphaned by a closed tab) can't, so its heartbeat goes stale.
// (The session file's mtime is no good here: a reopened window writes the same file.)
// Derived from the staleness rule rather than its own number: the pulse has to
// be frequent enough that real work never looks stale, and when the two were
// independent constants they could drift apart.
const PULSE_MS = Math.max(1_000, Math.floor(LIVE_STALE_MS / 5));
const PULSE_KEY = Symbol.for("pi.inbox.livePulse");

function setPulse(on: boolean) {
	const G = globalThis as any;
	if (G[PULSE_KEY]) clearInterval(G[PULSE_KEY]);
	G[PULSE_KEY] = undefined;
	if (!on) return;
	G[PULSE_KEY] = setInterval(() => {
		try {
			const rec = JSON.parse(fs.readFileSync(liveFile(), "utf-8")) as LiveRecord;
			if (rec.state !== "working") return;
			rec.updated = Date.now();
			fs.writeFileSync(liveFile(), JSON.stringify(rec), "utf-8");
		} catch {
			// best effort
		}
	}, PULSE_MS);
	G[PULSE_KEY].unref?.();
}

function liveFile(pid = process.pid) {
	return path.join(LIVE_DIR, `${pid}.json`);
}

function writeLive(ctx: ExtensionContext, state: LiveRecord["state"]) {
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) return;
	try {
		fs.mkdirSync(LIVE_DIR, { recursive: true });
		const rec: LiveRecord = {
			pid: process.pid,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile,
			state,
			updated: Date.now(),
		};
		const bgParent = Number(process.env.PI_INBOX_BG_PARENT);
		if (bgParent) rec.bgParent = bgParent;
		// This turn's start. `agent_start` fires exactly once per turn, and the
		// heartbeat writes `updated` directly without going through here, so the
		// stamp survives for the life of the run. That is what tells a run wedged
		// inside one tool call apart from one making progress -- the pulse keeps
		// `updated` fresh either way.
		rec.startedAt = Date.now();
		fs.writeFileSync(liveFile(), JSON.stringify(rec), "utf-8");
		setPulse(state === "working");
	} catch {
		// best effort
	}
}

function removeLive() {
	setPulse(false);
	try {
		fs.unlinkSync(liveFile());
	} catch {
		// ignore
	}
}

// ───────────────────────────── hangup guard ─────────────────────────────
// Backstop: if pi ever sees its tty close (stdin `end` / SIGHUP), exit synchronously instead of
// risking a hung async shutdown on a dead terminal. Session JSONL entries are already on disk.
// NOTE: when pi runs under a sandboxing wrapper the hangup may never reach pi at all (the wrapper
// is orphaned under launchd instead). In that case use a shell-level watchdog that kills the
// process tree once the tab's `login` process exits.
const HANGUP_LOG = path.join(AGENT_DIR, "inbox-hangup.log");

function installHangupGuard() {
	const G = globalThis as any;
	const key = Symbol.for("pi.inbox.hangupGuard");
	if (G[key] || !process.stdin.isTTY) return; // once per process; only interactive tty sessions
	G[key] = true;
	let dying = false;
	const die = (why: string) => {
		if (dying) return;
		dying = true;
		try {
			fs.appendFileSync(HANGUP_LOG, `${new Date().toISOString()} pid=${process.pid} ${why} -> exiting\n`);
		} catch {}
		try {
			removeLive();
		} catch {}
		// Background agents are deliberately left running (detached); another pi adopts them.
		// process.exit() can itself block restoring a dead tty; SIGKILL can't.
		process.kill(process.pid, "SIGKILL");
	};
	process.on("SIGHUP", () => die("SIGHUP"));
	process.stdin.on("end", () => die("stdin end (tty closed)"));
}

/**
 * Pids pgrep can see. Zombies are excluded — e.g. a pi that was killed while its wrapper parent
 * hangs around (orphaned) and never reaps it: kill(pid, 0) still succeeds on a zombie forever
 * (even across sandboxes, where a live process would give EPERM).
 * pgrep can't see our own sandbox (this pi + its background agents), so callers vouch for those.
 *
 * This used to be a `spawnSync("pgrep", ["."])` on the read path, which blocked the event loop
 * — and therefore the TUI — for ~25ms on this machine (~960 processes), once per refresh (2.5s)
 * and once per supervisor tick (5s). It is now a backgrounded `execFile` behind a short TTL, so
 * the answer the reader sees can be up to VISIBLE_TTL_MS stale. That is fine: the only consumer
 * is the zombie guard below, and the staleness window that rule protects against
 * (`isWriting`'s LIVE_STALE_MS, five minutes) is orders of magnitude larger.
 */
const VISIBLE_TTL_MS = 15_000;
/** Don't stack up pgrep invocations while one is in flight or just came back empty. */
const VISIBLE_RETRY_MS = 5_000;
let visibleCache: Set<number> | undefined;
let visibleTakenAt = 0;
let visibleAskedAt = 0;

function refreshVisiblePids(): void {
	const now = Date.now();
	if (now - visibleAskedAt < VISIBLE_RETRY_MS) return;
	visibleAskedAt = now;
	try {
		execFile(
			"pgrep",
			["."],
			{ encoding: "utf-8", timeout: 5000, maxBuffer: 4 << 20 },
			(error, stdout) => {
				// On failure keep the previous answer rather than forgetting about
				// zombies entirely; an unavailable pgrep is "no opinion", which is
				// how this behaved before the cache existed.
				if (error || !stdout) return;
				visibleCache = new Set(
					stdout.split("\n").filter(Boolean).map(Number),
				);
				visibleTakenAt = Date.now();
			},
		);
	} catch {
		// Best effort: no opinion.
	}
}

function visiblePids(): Set<number> | undefined {
	if (!visibleCache || Date.now() - visibleTakenAt > VISIBLE_TTL_MS)
		refreshVisiblePids();
	return visibleCache;
}

function pidAlive(pid: number, visible?: () => Set<number> | undefined): boolean {
	try {
		process.kill(pid, 0);
	} catch (e: any) {
		if (e?.code !== "EPERM") return false;
	}
	// The pid exists — but it may be a zombie. pgrep has the final say when available.
	const seen = visible?.();
	return seen ? seen.has(pid) : true;
}

function readLive(): Map<string, LiveRecord> {
	const out = new Map<string, LiveRecord>();
	let files: string[] = [];
	try {
		files = fs.readdirSync(LIVE_DIR);
	} catch {
		return out;
	}
	let seen: Set<number> | undefined | null = null; // lazily, once per read
	const visible = () => (seen === null ? (seen = visiblePids()) : seen);
	for (const f of files) {
		if (!f.endsWith(".json")) continue;
		const full = path.join(LIVE_DIR, f);
		try {
			const rec = JSON.parse(fs.readFileSync(full, "utf-8")) as LiveRecord;
			const ours =
				rec.pid === process.pid || rec.bgParent === process.pid || listAgents().some((a) => a.pid === rec.pid); // invisible to pgrep
			if (!ours && !pidAlive(rec.pid, visible)) {
				fs.unlinkSync(full);
				continue;
			}
			// Age a stale `working` claim down to how we DISPLAY it. The rule itself
			// lives in `isWriting`, so this can no longer disagree with the gates.
			if (!isWriting(rec) && rec.state === "working") {
				// e.g. an orphan frozen mid-turn after its tab closed: don't keep
				// calling it working.
				rec.state = "idle";
				rec.stuckMin = Math.round((Date.now() - rec.updated) / 60_000);
			}
			const prev = out.get(rec.sessionId);
			// Several live processes on one session (e.g. an orphan left mid-turn by a closed tab, plus
			// the window that reopened it): trust the freshest heartbeat, not a stale "working".
			if (!prev || rec.updated > prev.updated) out.set(rec.sessionId, rec);
		} catch {
			// ignore
		}
	}
	return out;
}

// ───────────────────────────── session tail parsing ─────────────────────────────

type TailStatus = "your-turn" | "error" | "aborted" | "stalled" | "empty";

interface TailInfo {
	status: TailStatus;
	lastText: string;
	lastRole?: string;
	/** Latest conversational message: the user's prompt or the agent's final (non-tool-call) reply, whichever is newer. */
	lastSaid?: { role: "user" | "assistant"; text: string };
}

const tailCache = new Map<string, { mtimeMs: number; size: number; info: TailInfo }>();


function readTail(file: string): TailInfo {
	let st: fs.Stats;
	try {
		st = fs.statSync(file);
	} catch {
		return { status: "empty", lastText: "" };
	}
	const cached = tailCache.get(file);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.info;

	let info: TailInfo = { status: "empty", lastText: "" };
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		let chunk = 128 * 1024;
		for (;;) {
			const len = Math.min(st.size, chunk);
			const buf = Buffer.alloc(len);
			fs.readSync(fd, buf, 0, len, st.size - len);
			const lines = buf.toString("utf-8").split("\n");
			if (len < st.size) lines.shift(); // first line is probably partial

			let lastMsg: any;
			let lastAssistantText: string | undefined;
			let lastSaid: TailInfo["lastSaid"];
			for (let i = lines.length - 1; i >= 0; i--) {
				const line = lines[i]!.trim();
				if (!line) continue;
				let entry: any;
				try {
					entry = JSON.parse(line);
				} catch {
					continue;
				}
				if (entry.type !== "message") continue;
				const m = entry.message;
				if (!m || !["user", "assistant", "toolResult"].includes(m.role))
					continue;
				if (!lastMsg) lastMsg = m;
				if (m.role === "assistant") {
					const t = messageText(m.content).trim();
					if (t) {
						lastAssistantText ??= t;
						// interim text alongside tool calls doesn't count as "what the agent said"
						if (!lastSaid && m.stopReason !== "toolUse")
							lastSaid = { role: "assistant", text: t };
					}
				} else if (m.role === "user" && !lastSaid) {
					const t = messageText(m.content).trim();
					if (t) lastSaid = { role: "user", text: t };
				}
				if (lastAssistantText !== undefined && lastSaid) break;
			}

			if (
				lastMsg &&
				((lastAssistantText !== undefined && lastSaid) ||
					len >= st.size)
			) {
				let status: TailStatus;
				if (lastMsg.role === "assistant") {
					const r = lastMsg.stopReason;
					status =
						r === "error"
							? "error"
							: r === "aborted"
								? "aborted"
								: r === "toolUse"
									? "stalled"
									: "your-turn";
				} else {
					status = "stalled";
				}
				info = {
					status,
					lastText: lastAssistantText ?? "",
					lastRole: lastMsg.role,
					lastSaid,
				};
				break;
			}
			if (len >= st.size) break;
			chunk *= 4;
		}
	} catch {
		// unreadable → empty
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	tailCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
	return info;
}

// ───────────────────────────── row model ─────────────────────────────

interface Row {
	info: SessionInfo;
	meta: SessionMeta;
	tail: TailInfo;
	/** Live indicator: open in some Pi process or run by a background agent. */
	live?: LiveRecord;
	isCurrent: boolean;
	/** True when this window runs the session interactively (sticky takeover). */
	takenOver: boolean;
	title: string;
	searchText: string;
	/** First filter rule matching this session (it may still be shown if overridden with `x`). */
	rule?: string;
	/** True when the session belongs in the Filtered tab. */
	filtered: boolean;
	/** Background agent run by this pi, if any. */
	bg?: BgAgent;
	/** Read-only state owned by another supervisor; never a control handle. */
	remoteState?: BgAgent["state"];
	/** Needs your attention and you haven't looked since (see isUnread). */
	unread?: boolean;
}

async function loadRows(
	currentId: string | undefined,
	wantArchived = false,
	/** Pre-taken header scan; the refresh path takes it once and fingerprints it. */
	headers?: HeaderInfo[],
): Promise<Row[]> {
	const [store, live, filters] = [loadStore(), readLive(), loadFilters()];
	const scan = headers ?? scanHeaders();
	let links = readWorkerLinks(AGENT_DIR);
	// Housekeeping rides the refresh loop: it is the one place that already knows the
	// full set of sessions, live records, agent records, and worker links. Throttled to
	// once per PRUNE_INTERVAL_MS so a 2.5s refresh never pays for it — unless the last
	// pass hit its batch cap, in which case the next refresh continues the drain.
	if (pruneBacklog || Date.now() - prunedAt > PRUNE_INTERVAL_MS) {
		prunedAt = Date.now();
		const refs: References = {
			sessionIds: new Set(scan.map((h) => h.id)),
			liveIds: new Set(live.keys()),
			agentIds: idsInDir(path.join(AGENT_DIR, "inbox-agents")),
			linkIds: new Set(links.map((link) => link.id)),
		};
		const droppedLinks = pruneDeadWorkerLinks(refs, links);
		const { dropped, more } = pruneOrphanRecords(refs);
		pruneBacklog = more;
		if (droppedLinks || dropped) {
			links = readWorkerLinks(AGENT_DIR);
			store.sessions = loadStore().sessions;
		}
	}
	const contextParents = new Set(
		links
			.filter((link) => !store.sessions[link.id]?.archivedAt)
			.map((link) => link.parentId),
	);
	const infos = await scanSessions(store, wantArchived, contextParents, scan);
	const rows: Row[] = [];
	for (const info of infos) {
		const isCurrent = info.id === currentId;
		if (info.messageCount === 0 && !isCurrent) continue;
		const title =
			info.name || cleanTitle(info.firstMessage) || "(no messages)";
		const meta = store.sessions[info.id] ?? {};
		const rule = matchRule(info, filters);
		let tail = readTail(info.path);
		// A fresh clone (copied up to the agent's last completed step mid-run) ends at a tool result,
		// which reads as "stalled" / "● working?" — but nothing is running on it. Until it has
		// activity of its own (a write newer than the clone), it's simply your turn.
		if (
			meta.clonedAt &&
			tail.status === "stalled" &&
			info.modified.getTime() <= meta.clonedAt
		) {
			tail = { ...tail, status: "your-turn" };
		}
		rows.push({
			info,
			meta,
			rule,
			filtered: isFiltered(meta, rule),
			tail,
			live: live.get(info.id),
			isCurrent,
			takenOver: modeState().takenOver.has(info.id),
			title,
			searchText:
				`${info.name ?? ""}\n${info.cwd}\n${info.allMessagesText}`.toLowerCase(),
			bg: getAgent(info.id),
		});
	}
	// Background agents whose session file isn't written (or listed) yet.
	const seen = new Set(rows.map((r) => r.info.id));
	for (const a of listAgents()) {
		if (seen.has(a.id)) continue;
		const now = new Date(a.updatedAt);
		const info = {
			path: a.sessionFile ?? "",
			id: a.id,
			cwd: a.cwd,
			created: new Date(a.createdAt),
			modified: now,
			messageCount: 0,
			firstMessage: a.title,
			allMessagesText: a.title,
		} as unknown as SessionInfo;
		rows.push({
			info,
			meta: store.sessions[a.id] ?? {},
			filtered: false,
			tail: {
				status: "empty",
				lastText: a.lastText ?? "",
				lastSaid: { role: "user", text: a.title },
			},
			live: live.get(a.id),
			isCurrent: a.id === currentId,
			takenOver: modeState().takenOver.has(a.id),
			title: a.title,
			searchText: `${a.title}\n${a.cwd}`.toLowerCase(),
			bg: a,
		});
	}
	// A background parent owns its workers in a different process. Include
	// startup rows and current state without adopting runs or writing metadata.
	for (const link of links) {
		if (getAgent(link.id)) continue;
		try {
			const saved = JSON.parse(
				fs.readFileSync(
					path.join(AGENT_DIR, "inbox-agents", `${link.id}.json`),
					"utf8",
				),
			);
			if (
				saved.id !== link.id ||
				!["working", "queued", "idle", "error", "cancelled"].includes(
					saved.state,
				)
			)
				continue;
			const existing = rows.find((row) => row.info.id === link.id);
			if (existing) {
				existing.remoteState = saved.state;
				continue;
			}
			const spec = JSON.parse(
				fs.readFileSync(
					path.join(
						AGENT_DIR,
						"session-workers",
						"workers",
						`${link.id}.json`,
					),
					"utf8",
				),
			);
			if (
				typeof spec.title !== "string" ||
				typeof spec.cwd !== "string"
			) {
				continue;
			}
			const time =
				typeof saved.updatedAt === "number" &&
				Number.isFinite(saved.updatedAt)
					? saved.updatedAt
					: link.createdAt;
			const info = {
				path: "",
				id: link.id,
				cwd: spec.cwd,
				created: new Date(link.createdAt),
				modified: new Date(time),
				messageCount: 0,
				firstMessage: spec.title,
				allMessagesText: spec.title,
			} as unknown as SessionInfo;
			const meta = store.sessions[link.id] ?? {};
			const rule = matchRule(info, filters);
			rows.push({
				info,
				meta,
				rule,
				filtered: isFiltered(meta, rule),
				tail: {
					status: "empty",
					lastText: "",
					lastSaid: {
						role: "user",
						text: spec.title,
					},
				},
				live: live.get(link.id),
				isCurrent: link.id === currentId,
				takenOver: modeState().takenOver.has(link.id),
				title: spec.title,
				searchText: `${spec.title}\n${spec.cwd}`.toLowerCase(),
				remoteState: saved.state,
			});
		} catch {
			// The owning process may remove its completed record mid-refresh.
		}
	}
	const since = unreadBaseline(store);
	for (const r of rows) r.unread = isUnread(r, since);
	return rows;
}

// ───────────────────── session discovery: header scan + cached parse ─────────────────────
//
// SessionManager.listAll() full-parses every session file on every call (~200 files, ~180MB
// here) — that was the ~1s ctrl+q delay, and it re-ran every 2.5s while the inbox was open.
// Instead: scan first lines only (header: id, cwd, timestamp), partition on archive state from
// the store, and full-parse just the files a view needs. Parsed SessionInfos are cached per
// file keyed on mtime+size, so refreshes only reparse files that actually changed.
// Archived sessions are parsed on demand (the first time a view that shows them is opened).

interface HeaderInfo {
	path: string;
	id: string;
	cwd: string;
	created: Date;
	modified: Date;
	/** mtime+size at header-scan time; reused to key the full-parse cache. */
	mtimeMs: number;
	size: number;
}

/** First line of a session file is always the `session` header: id, timestamp, cwd. */
function readSessionHeaderLine(
	file: string,
	/** Already-taken `statSync` for this file, when the caller has one (the scan does). */
	known?: fs.Stats,
): HeaderInfo | undefined {
	try {
		const st = known ?? fs.statSync(file);
		if (st.size === 0) return;
		const fd = fs.openSync(file, "r");
		try {
			// headers are tiny, but a 4KB window guards against a bloated first entry
			const len = Math.min(st.size, 4096);
			const buf = Buffer.alloc(len);
			fs.readSync(fd, buf, 0, len, 0);
			const nl = buf.indexOf(10);
			const line = (nl === -1 ? buf : buf.subarray(0, nl))
				.toString("utf-8")
				.trim();
			const h = JSON.parse(line);
			if (
				h?.type !== "session" ||
				typeof h.id !== "string" ||
				typeof h.cwd !== "string"
			)
				return;
			// `modified` falls back to mtime; the full parse refines it from message timestamps.
			return {
				path: file,
				id: h.id,
				cwd: h.cwd,
				created: new Date(h.timestamp),
				modified: st.mtime,
				mtimeMs: st.mtimeMs,
				size: st.size,
			};
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

/**
 * Per-file header cache. A session file's header NEVER changes once written (it is pi's first
 * JSONL line, and rewriting it means a new file: `moveSessionDir` writes a temp file and
 * renames), so an unchanged `(mtime, size)` means the header we already parsed is still right.
 * This is the difference between re-reading 750 files and re-reading the handful that moved.
 */
const headerCache = new Map<string, { mtimeMs: number; size: number; info: HeaderInfo }>();
/** Directory listings, reused while the directory's own mtime is unchanged. */
const dirCache = new Map<string, DirEntry>();

/**
 * Cheap directory walk of ~/.pi/agent/sessions: header line only, one file at a time.
 *
 * Two caches keep this off the hot path. A slug directory's listing is reused until the
 * directory's mtime moves (appending to a file does not bump it; adding or removing one does),
 * and a file's header is reused until its own mtime/size moves. What remains per refresh is one
 * `statSync` per file — a few milliseconds — instead of an open, a read, and a `JSON.parse`.
 */
function scanHeaders(): HeaderInfo[] {
	const root = path.join(AGENT_DIR, "sessions");
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: HeaderInfo[] = [];
	const livePaths = new Set<string>();
	const liveDirs = new Set<string>();
	for (const d of dirs) {
		if (!d.isDirectory() && !d.isSymbolicLink()) continue;
		const dir = path.join(root, d.name);
		let dirStat: fs.Stats;
		try {
			dirStat = fs.statSync(dir);
		} catch {
			continue;
		}
		liveDirs.add(dir);
		let files: string[];
		const cached = dirCache.get(dir);
		if (dirReusable(cached, dirStat.mtimeMs)) {
			files = cached.files;
		} else {
			try {
				files = fs
					.readdirSync(dir)
					.filter((f) => f.endsWith(".jsonl"));
			} catch {
				continue;
			}
			dirCache.set(dir, { mtimeMs: dirStat.mtimeMs, files });
		}
		for (const f of files) {
			const file = path.join(dir, f);
			livePaths.add(file);
			let st: fs.Stats;
			try {
				st = fs.statSync(file);
			} catch {
				continue;
			}
			const hit = headerCache.get(file);
			if (sameStamp(hit, st)) {
				out.push(hit!.info);
				continue;
			}
			const h = readSessionHeaderLine(file, st);
			if (!h) {
				headerCache.delete(file);
				continue;
			}
			headerCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info: h });
			out.push(h);
		}
	}
	// Keep all three caches bounded: they are pure functions of the directories and
	// files that still exist. Pruning `infoCache` here (rather than only when a lookup
	// misses) is what stops the persisted copy growing forever as sessions are moved
	// and deleted: it is the same set of paths this scan just walked.
	pruneCacheByPath(headerCache, livePaths);
	pruneCacheByPath(dirCache, liveDirs);
	if (infoCache.size) {
		const dropped = pruneCacheByPath(infoCache, livePaths);
		if (dropped) infoCacheDirty = true;
	}
	return out;
}

/**
 * A cheap "could anything have changed" token for the row list.
 *
 * Every input a refresh reads is file state, so this stats the directories those
 * files live in rather than the files themselves. Two exceptions are deliberate:
 * a file being appended to does not bump its directory's mtime, and a session
 * that is mid-write is exactly the one whose row content moves — so the session
 * files that are currently open get their own mtime/size folded in.
 *
 * Returns `undefined` when the state cannot be read at all, which the caller
 * treats as "refresh anyway".
 */
function currentFingerprint(
	live: Map<string, LiveRecord>,
	/** The session this window owns; always tracked, live record or not. */
	currentId?: string,
): Fingerprint | undefined {
	const root = path.join(AGENT_DIR, "sessions");
	const dirs: Array<{ name: string; mtimeMs: number; entries: number }> = [];
	try {
		for (const d of fs.readdirSync(root, { withFileTypes: true })) {
			if (!d.isDirectory() && !d.isSymbolicLink()) continue;
			const dir = path.join(root, d.name);
			const st = fs.statSync(dir);
			dirs.push({
				name: d.name,
				mtimeMs: st.mtimeMs,
				entries: dirCache.get(dir)?.files.length ?? -1,
			});
		}
	} catch {
		return undefined;
	}
	const dirMeta = (dir: string) => {
		try {
			const st = fs.statSync(dir);
			return {
				mtimeMs: st.mtimeMs,
				entries: fs.readdirSync(dir).length,
			};
		} catch {
			return undefined;
		}
	};
	const storeStat = (() => {
		try {
			const st = fs.statSync(STORE_PATH);
			return { mtimeMs: st.mtimeMs, size: st.size };
		} catch {
			return undefined;
		}
	})();
	// Directory mtimes do not move when an existing file is APPENDED to, so the
	// directory stamps alone would miss the sessions that are actually being driven.
	// Every live record names its session file, so track all of those: a run, a
	// compaction, or any other in-place rewrite moves one of these stamps and the
	// skip stands down for that refresh.
	//
	// A live record whose file is not on disk yet contributes nothing, which is
	// correct — creating it moves the containing directory's mtime instead.
	const tracked: Array<{ path: string; mtimeMs: number; size: number }> = [];
	const track = (file: string | undefined) => {
		if (!file) return;
		if (tracked.some((t) => t.path === file)) return;
		try {
			const st = fs.statSync(file);
			tracked.push({ path: file, mtimeMs: st.mtimeMs, size: st.size });
		} catch {
			// Gone since the record was written; the directory stamp covers creation.
		}
	};
	// Stable order, so two identical states cannot fingerprint differently.
	const records = [...live.values()].sort((a, b) =>
		a.sessionId < b.sessionId ? -1 : 1,
	);
	const liveState = records
		.map((r) => `${r.sessionId}:${r.state}:${r.updated}`)
		.join(";");
	for (const rec of records) track(rec.sessionFile);
	// This window's own session is open whether or not anything wrote a live
	// record for it (the record is per-process; the row is per-session).
	if (currentId) track(findSessionFile(currentId));
	return fingerprintOf({
		dirs,
		store: storeStat,
		live: dirMeta(LIVE_DIR),
		links: dirMeta(path.join(AGENT_DIR, "session-workers", "workers")),
		tracked,
		liveState,
	});
}

/**
 * Full-parse a session file into a SessionInfo, mirroring pi's buildSessionInfo(): message
 * count, session name, first message, and a *capped* text index (first/last few messages) —
 * search still finds every session, it just can't match on deep middle-of-history text.
 */
/**
 * Read the bytes of `h.path` from `from` to EOF and fold them into `tally`.
 *
 * Only complete lines are consumed: a session being appended to is frequently
 * read mid-line, and counting a truncated final line would both miscount and
 * mis-parse. `tally.offset` therefore always lands on a line boundary, which is
 * what makes the next resume safe.
 *
 * `from` is 0 for a full read and `tally.offset` to continue. The whole point:
 * for an append-only file that an agent is driving, this reads the new KB rather
 * than the existing MB (measured 100x cheaper on a 15MB session).
 */
async function readInto(h: HeaderInfo, tally: SessionTally, from: number): Promise<void> {
	let carry = "";
	let offset = from;
	try {
		const stream = fs.createReadStream(h.path, {
			encoding: "utf-8",
			start: from,
		});
		// Iterate the raw chunks rather than readline's lines: readline emits a final
		// UNTERMINATED line at EOF, and a session being appended to is routinely read
		// mid-line. Counting that partial line would inflate `messageCount` and parse a
		// truncated JSON object. `splitLines` consumes only up to the last newline and
		// hands the remainder back, so `offset` always lands on a line boundary.
		for await (const chunk of stream) {
			const piece = typeof chunk === "string" ? chunk : String(chunk);
			const { lines, carry: rest, consumed } = splitLines(piece, carry);
			for (const line of lines) if (line) foldLine(tally, line);
			offset += consumed;
			carry = rest;
		}
	} catch {
		// Unreadable: leave the tally as-is rather than half-updating it.
		return;
	}
	tally.offset = offset;
	tally.size = h.size;
}

/** Derive the `SessionInfo` view from a tally. */
function infoFrom(h: HeaderInfo, tally: SessionTally): SessionInfo {
	return {
		path: h.path,
		id: h.id,
		cwd: h.cwd,
		name: tally.name,
		created: h.created,
		modified:
			tally.lastActivityMs > 0
				? new Date(tally.lastActivityMs)
				: h.modified,
		messageCount: tally.messageCount,
		firstMessage: tally.firstMessage || "(no messages)",
		allMessagesText: allMessagesText(tally),
	};
}

interface ScanPartition {
	active: HeaderInfo[];
	archived: HeaderInfo[];
}

/**
 * Full-parse cache, keyed by session path and validated on `(mtime, size)`.
 *
 * Also persisted to `~/.pi/agent/inbox-session-cache.json`, because it is otherwise lost on
 * every process start: opening the Archived / All / Filtered tabs cold re-parsed the whole
 * history (881MB, ~2.2s here) each time a new pi came up. The on-disk copy is a pure cache —
 * it is validated entry by entry against the file stamps, dropped wholesale if its version or
 * shape is wrong, and never written on a read-only path.
 */
const infoCache = new Map<string, CachedRecord>();
const INFO_CACHE_PATH = path.join(AGENT_DIR, "inbox-session-cache.json");
// v2 added the tally. v3 stops storing three copies of the same text (see
// cache-entry.ts) and drops resume state for sessions old enough that it cannot
// pay for itself: 26MB -> ~12MB for 788 sessions here. A v2 file is discarded
// rather than migrated, and for the same reason a v1 file was: an entry written
// by a different shape may resume from a wrong offset, and one cold parse is a
// far better failure than wrong counts.
const INFO_CACHE_VERSION = 3;

interface InfoCacheFile {
	version: number;
	entries: Record<string, CacheEntry>;
}

let infoCacheLoaded = false;
let infoCacheDirty = false;

/** Load the persisted cache once, lazily, so nothing pays for it unless it parses something. */
function loadInfoCache(): void {
	if (infoCacheLoaded) return;
	infoCacheLoaded = true;
	let data: InfoCacheFile;
	try {
		data = JSON.parse(fs.readFileSync(INFO_CACHE_PATH, "utf-8"));
	} catch {
		return; // missing or corrupt: start cold, which is what it was before
	}
	if (data?.version !== INFO_CACHE_VERSION || !data.entries) return;
	for (const [key, entry] of Object.entries(data.entries)) {
		const record = fromEntry(entry);
		if (!record) continue;
		// Nothing used to drop these, so an entry for a deleted session outlived
		// every restart and deleting sessions never shrank the cache. The file is
		// already gone, so evicting its entry loses nothing.
		if (!fs.existsSync(key)) continue;
		infoCache.set(key, {
			mtimeMs: record.mtimeMs,
			size: record.size,
			info: record.info,
			tally: record.tally,
		});
	}
}

let infoCacheFlushedAt = 0;

/**
 * Write the cache back if it is dirty and has been quiet long enough — see
 * `CACHE_FLUSH_MS` for why it is throttled rather than written on every refresh.
 *
 * Best effort throughout: a cache that cannot be written only means a cold start
 * next time. Deferred, never dropped: `force` is passed on shutdown so the work
 * is not lost.
 */
function saveInfoCache(force = false): void {
	if (!shouldFlushCache({ dirty: infoCacheDirty, flushedAt: infoCacheFlushedAt, force }))
		return;
	infoCacheDirty = false;
	infoCacheFlushedAt = Date.now();
	try {
		const entries: InfoCacheFile["entries"] = {};
		// The cache must describe the filesystem, not the other way round: an entry
		// whose session file was deleted is dropped rather than resurrected.
		const now = Date.now();
		for (const [key, record] of infoCache) {
			if (!fs.existsSync(key)) {
				infoCache.delete(key);
				continue;
			}
			entries[key] = toEntry(record, now);
		}
		const tmp = `${INFO_CACHE_PATH}.${process.pid}.tmp`;
		const body: InfoCacheFile = { version: INFO_CACHE_VERSION, entries };
		fs.mkdirSync(AGENT_DIR, { recursive: true });
		fs.writeFileSync(tmp, JSON.stringify(body), "utf-8");
		fs.renameSync(tmp, INFO_CACHE_PATH);
	} catch {
		// Best effort.
	}
}

/**
 * Parse a session, re-reading only what changed.
 *
 * A file whose `(mtime, size)` is unchanged is served from cache outright. A file
 * that only grew is resumed from the last complete line — which is what keeps an
 * actively driven session from re-reading its whole history every 2.5s. Anything
 * that shrank (compaction, a move, a rewrite) or has no usable tally is parsed
 * from the top.
 */
async function parseCached(h: HeaderInfo): Promise<SessionInfo> {
	loadInfoCache();
	const c = infoCache.get(h.path);
	if (c && c.mtimeMs === h.mtimeMs && c.size === h.size) return c.info;

	const resumeFrom =
		c && canResume(c.tally, { size: h.size }) ? c.tally.offset : 0;
	// A resume keeps the accumulated totals; a full read starts a fresh tally so a
	// truncated file can never inherit the old file's counts.
	const tally = resumeFrom > 0 ? c!.tally : emptyTally();
	await readInto(h, tally, resumeFrom);

	const info = infoFrom(h, tally);
	infoCache.set(h.path, { mtimeMs: h.mtimeMs, size: h.size, info, tally });
	infoCacheDirty = true;
	return info;
}

/**
 * Two-phase discovery: header scan of every file, partition on the store's archive marks.
 * `wantArchived` adds the archived partition (parsed on demand — the Archived/All/Filtered
 * tabs, or `/inbox filters`). Parsed infos are cached per file (mtime+size), so both the
 * archived partition and steady-state refreshes only reparse files that actually changed —
 * an archived session that wakes up is never served stale.
 */
async function scanSessions(
	store: Store,
	wantArchived: boolean,
	contextParents = new Set<string>(),
	headers = scanHeaders(),
): Promise<SessionInfo[]> {
	const archivedIds = new Set(Object.entries(store.sessions).filter(([, m]) => m.archivedAt).map(([id]) => id));
	const part: ScanPartition = { active: [], archived: [] };
	for (const h of headers) (archivedIds.has(h.id) ? part.archived : part.active).push(h);
	const targets = wantArchived
		? [...part.active, ...part.archived]
		: [
				...part.active,
				...part.archived.filter((h) => contextParents.has(h.id)),
			];
	// Like pi's own discovery, a handful at a time: parses are I/O bound, not CPU.
	const out: SessionInfo[] = [];
	const QUEUE = 10;
	let next = 0;
	const worker = async () => {
		while (next < targets.length) out.push(await parseCached(targets[next++]!));
	};
	await Promise.all(Array.from({ length: Math.min(QUEUE, targets.length) }, worker));
	// One write for the whole page of parses, so a cold archived load populates the
	// on-disk cache once instead of once per file.
	saveInfoCache();
	return out;
}

/**
 * Needs your attention and you haven't looked since: it finished (your turn) or failed after you last
 * saw it. Running sessions and the one you're in are never unread — except a manual mark (`u`).
 */
function isUnread(r: Row, since: number): boolean {
	// The session you're in: unread only when you marked it so by hand (`u`) — it shows as a blue `»`.
	if (r.isCurrent)
		return !!(r.meta.unreadAt && r.meta.unreadAt > (r.meta.seenAt ?? 0));
	// marked unread by hand (`u`) and not looked at since: show it even while running
	if (r.meta.unreadAt && r.meta.unreadAt > (r.meta.seenAt ?? 0)) return true;
	if (
		isRunning(r.bg) ||
		r.remoteState === "working" ||
		r.remoteState === "queued" ||
		r.live?.state === "working"
	)
		return false;
	if (r.bg?.needsYou) return true;
	const needsYou =
		r.bg?.state === "error" ||
		r.remoteState === "error" ||
		r.tail.status === "your-turn" ||
		r.tail.status === "error";
	return (
		needsYou &&
		r.info.modified.getTime() > Math.max(r.meta.seenAt ?? 0, since)
	);
}

// ───────────────────────────── formatting helpers ─────────────────────────────

/**
 * One-line display text for a prompt (titles + the "latest" column):
 * - drops skills invoked at the start of the line: expanded `<skill name="x">…</skill>` blocks
 *   (from `/skill:x` and from inline-skills' prepended block) and raw `/skill:x` / `/x` prefixes
 * - keeps inline `$skill` mentions in place, highlighted as `⚡skill`
 * - collapses whitespace. A prompt that was only a skill invocation falls back to `⚡x`.
 */
function cleanTitle(s: string): string {
	let t = s ?? "";
	const names: string[] = [];
	for (;;) {
		const m = t.match(/^\s*<skill\s+name="([^"]+)"/);
		if (!m) break;
		names.push(...m[1]!.split(/,\s*/));
		const close = t.indexOf("</skill>");
		t = close >= 0 ? t.slice(close + 8) : "";
	}
	// raw (unexpanded) `/skill:x` prefix, e.g. a spawned agent's title taken from what was typed
	const slash = t.match(/^\s*\/skill:([\w.-]+)/i);
	if (slash) {
		names.push(slash[1]!);
		t = t.slice(slash[0].length);
	}
	t = t.replace(/(^|[\s(\[{"'`,;:])\$([a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*)/g, "$1⚡$2");
	t = t.replace(/\s+/g, " ").trim();
	return t || (names.length ? names.map((n) => `⚡${n}`).join(" ") : "");
}

/** The last meaningful line of an agent reply, stripped of markdown noise, for the list's "latest" column. */
function latestLine(s: string): string {
	const lines = (s ?? "").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const l = lines[i]!
			.replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, "")
			.replace(/[*_`]+/g, "")
			.replace(/^\|?[\s|:-]*\|?$/, "") // table separator rows / fences
			.replace(/\s+/g, " ")
			.trim();
		if (l && !/^```/.test(lines[i]!.trim())) return l;
	}
	return "";
}

/** Why a filtered row is filtered, for display. */
function filterReason(r: Row): string {
	return r.meta.filter === "hide" ? "hidden manually" : (r.rule ?? "?");
}

/** Markdown report for `/inbox filters`: rule file, active rules with hit counts, overrides, errors. */
function filtersReport(rows: Row[]): string {
	const set = loadFilters();
	const hits = new Map<string, number>();
	let manual = 0;
	let kept = 0;
	for (const r of rows) {
		if (r.rule && r.meta.filter === "show") kept++;
		if (!r.filtered) continue;
		if (r.meta.filter === "hide") manual++;
		else if (r.rule) hits.set(r.rule, (hits.get(r.rule) ?? 0) + 1);
	}
	const cell = (s: string) => s.replace(/\|/g, "\\|");
	const out = [
		"# Inbox filters",
		"",
		`Rules file: \`${FILTERS_PATH}\`${fs.existsSync(FILTERS_PATH) ? "" : " (not created yet)"}`,
		"",
	];
	if (set.rules.length === 0) out.push("No active rules.", "");
	else {
		out.push(
			"| Rule | Conditions (all must match) | Hidden now |",
			"|---|---|---|",
		);
		for (const { rule } of set.rules) {
			const conds: string[] = [];
			for (const k of REGEX_KEYS)
				if (rule[k] !== undefined)
					conds.push(`${k} ~ \`${cell(String(rule[k]))}\``);
			if (rule.minMessages !== undefined)
				conds.push(`messages ≥ ${rule.minMessages}`);
			if (rule.maxMessages !== undefined)
				conds.push(`messages ≤ ${rule.maxMessages}`);
			const flags = rule.flags ? ` (flags \`${rule.flags}\`)` : "";
			out.push(
				`| ${cell(rule.name)} | ${conds.join(" and ")}${flags} | ${hits.get(rule.name) ?? 0} |`,
			);
		}
		out.push("");
	}
	out.push(`Hidden manually with \`x\`: ${manual} · Kept despite a rule (\`x\`): ${kept}`, "");
	if (set.errors.length) out.push("## ⚠ Rule errors", "", ...set.errors.map((e) => `- ${e}`), "");
	out.push("Rule format: `/inbox help` → Filters.");
	return out.join("\n");
}

function ago(d: Date | number): string {
	const r = relTime(d);
	return r === "now" ? "just now" : `${r} ago`;
}

/** No live record but the file was written very recently → probably running in a Pi without this extension loaded. */
const RECENT_WRITE_MS = 90_000;

function relTime(d: Date | number): string {
	const ms = Date.now() - (typeof d === "number" ? d : d.getTime());
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return "now";
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h}h`;
	const dd = Math.round(h / 24);
	if (dd < 30) return `${dd}d`;
	return `${Math.round(dd / 30)}mo`;
}

function shortCwd(cwd: string): string {
	if (!cwd) return "?";
	const home = os.homedir();
	let p =
		cwd === home
			? "~"
			: cwd.startsWith(home + path.sep)
				? `~/${cwd.slice(home.length + 1)}`
				: cwd;
	const parts = p.split("/");
	if (parts.length > 3) p = `…/${parts.slice(-2).join("/")}`;
	return p;
}

function fit(s: string, w: number): string {
	return fitToWidth(s, w, { visibleWidth, truncate: truncateToWidth });
}

function printable(data: string): string | undefined {
	const k = decodeKittyPrintable(data);
	if (k) return k;
	if (data.length === 1 && data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127) return data;
	return undefined;
}

// ────────────────────────── addon header providers ───────────────────────────

/**
 * Addons (e.g. `extensions/inbox-questions`) can contribute a short segment to the
 * orchestrator header, next to `agents: …`. A provider is a plain function so the
 * inbox keeps no dependency on the addon and keeps working if it is not installed.
 *
 * Registered on globalThis because the extension is re-instantiated on every
 * session switch; re-registering replaces, so /reload cannot stack providers.
 */
const HEADER_PROVIDERS_KEY = Symbol.for("pi.inbox.headerProviders");

export interface InboxHeaderProvider {
	/** Stable id, so re-registering replaces instead of duplicating. */
	id: string;
	/** Return the segment text (already plain), or undefined for none. */
	text: () => string | undefined;
	/** Optional: return true to consume the `q` key before the inbox closes. */
	onQuitKey?: () => boolean;
}

function headerProviders(): InboxHeaderProvider[] {
	const g = globalThis as any;
	return (g[HEADER_PROVIDERS_KEY] ??= []) as InboxHeaderProvider[];
}

/** Register (or replace) a header provider. Returns an unregister function. */
export function registerInboxHeaderProvider(provider: InboxHeaderProvider): () => void {
	const list = headerProviders();
	const i = list.findIndex((p) => p.id === provider.id);
	if (i >= 0) list[i] = provider;
	else list.push(provider);
	return () => {
		const cur = headerProviders();
		const j = cur.findIndex((p) => p.id === provider.id);
		if (j >= 0) cur.splice(j, 1);
	};
}

function addonHeaderSegments(): string[] {
	return headerProviders()
		.map((p) => {
			try {
				return p.text();
			} catch {
				return undefined;
			}
		})
		.filter((t): t is string => !!t);
}

/**
 * Should an addon take this `q` instead of the inbox's own handling?
 *
 * Precedence, in order:
 *  - ctrl+c is never an addon key (it is the quit gesture);
 *  - while a search query is active, `q` clears the query first;
 *  - otherwise the first addon that returns true owns the key.
 */
export function addonClaimsQuit(data: string, query: string | undefined): boolean {
	if (matchesKey(data, "ctrl+c")) return false;
	if (query) return false;
	if (printable(data) !== "q") return false;
	return addonConsumesQuit();
}

/** Let an addon claim `q`. Returns true when something consumed it. */
function addonConsumesQuit(): boolean {
	for (const p of headerProviders()) {
		try {
			if (p.onQuitKey?.()) return true;
		} catch {
			// a broken addon must not break the inbox
		}
	}
	return false;
}

// ───────────────────────────── UI component ─────────────────────────────

type View = "inbox" | "archived" | "all" | "filtered";
const VIEWS: View[] = ["inbox", "archived", "all", "filtered"];

/** Views that list archived sessions — they trigger (and then keep warm) the archived parse. */
function viewWantsArchived(v: View): boolean {
	return v === "archived" || v === "all" || v === "filtered";
}

interface UIState {
	view: View;
	query: string;
	selectedId?: string;
}

type InboxResult =
	| { action: "close" }
	| { action: "open"; row: Row; takeover?: boolean }
	| { action: "view"; row: Row }
	| { action: "new"; pickModel: boolean; /** Present when started with G on a row: explicit group join (id undefined = Ungrouped). */ rowGroup?: { id?: string } }
	| { action: "cancel"; row: Row }
	| { action: "clone"; row: Row }
	| { action: "side-chat"; row: Row }
	| { action: "queue"; row: Row }
	| { action: "movedir"; row: Row }
	| { action: "groupView" }
	| { action: "defaultGroup" }
	| { action: "nextGroup" }
	| { action: "movegroup"; row: Row }
	| { action: "home" }
	| { action: "exitMode" }
	| { action: "quit" }
	| { action: "help" };

class InboxComponent {
	private rows: Row[];
	private groups = readGroups();
	private links: WorkerLink[] = readWorkerLinks(AGENT_DIR);
	private folds = new WorkerFolds(AGENT_DIR);
	private expanded = new Set<string>();
	private families = new Map<string, FamilyItem<Row>>();
	private foldError?: string;
	private visible: Row[] = [];
	private display: Array<{ kind: "header"; label: string } | { kind: "item"; row: Row; idx: number }> = [];
	private selected = 0;
	private scroll = 0;
	private searching = false;
	/** Inline rename of the selected row (edited in place, no trip to pi's chat view). */
	private renaming?: { id: string; input: Input; current: string };
	/** Row id currently awaiting a model-suggested name, if any. */
	private suggesting?: string;
	private loading = false;
	/** Set once archived sessions have been parsed at least once (refresh keeps them warm). */
	private archivedLoaded = false;
	private timer?: ReturnType<typeof setInterval>;
	private flash?: { text: string; until: number };
	private quitArmed = 0;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private kb: KeybindingsManager,
		private done: (r: InboxResult) => void,
		private state: UIState,
		private currentId: string | undefined,
		initialRows: Row[],
		private onRows: (rows: Row[]) => void,
		/** Orchestrator: true when this window sits on home (nothing taken over). */
		private atHome = false,
		/** Persists a new session name; throws on failure. */
		private onRename?: (row: Row, name: string) => void,
		/** Asks for a model-suggested name for a row; undefined means the call failed. */
		private onSuggest?: (row: Row) => Promise<string | undefined>,
	) {
		this.rows = initialRows;
		this.rebuild();
		void this.refresh();
		this.timer = setInterval(() => void this.refresh(undefined, true), 2500);
	}

	dispose() {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	invalidate() {}

	/** Fingerprint of the state the current rows were built from, to skip idle refreshes. */
	private builtFrom?: string;

	private async refresh(
		wantArchived = this.archivedLoaded ||
			viewWantsArchived(this.state.view),
		/** Set by the timer path: skip the work when nothing on disk has moved. */
		skipIfUnchanged = false,
	) {
		if (this.loading) return;
		this.loading = true;
		try {
			// Fingerprint FIRST. Everything it needs is directory stamps plus the live
			// records, so the idle case — the overwhelmingly common one — costs a
			// handful of syscalls instead of a full header scan, a store read, and a
			// worker-link parse. Those used to run before the check could say
			// "unchanged", which was ~92% of the idle tick spent to learn there was
			// nothing to do.
			const live = readLive();
			const fingerprint = currentFingerprint(live, this.currentId);
			if (skipIfUnchanged && fingerprint && fingerprint === this.builtFrom)
				return;
			const headers = scanHeaders();
			this.rows = await loadRows(this.currentId, wantArchived, headers);
			this.links = readWorkerLinks(AGENT_DIR);
			this.builtFrom = fingerprint;
			this.archivedLoaded ||= wantArchived;
			this.onRows(this.rows);
			this.rebuild();
			this.tui.requestRender();
		} catch (e) {
			this.say(
				`refresh failed: ${e instanceof Error ? e.message : String(e)}`,
			);
		} finally {
			this.loading = false;
		}
	}

	private say(text: string) {
		this.flash = { text, until: Date.now() + 2500 };
		this.tui.requestRender();
	}

	private counts() {
		let inbox = 0;
		let archived = 0;
		let filtered = 0;
		const scope = groupView();
		for (const r of this.rows) {
			if (!inGroup(this.groups, scope, r.info.id)) continue;
			if (r.filtered) filtered++;
			else if (r.meta.archivedAt) archived++;
			else inbox++;
		}
		return { inbox, archived, all: inbox + archived, filtered };
	}

	/** True when the current tab shows archived sessions (they're parsed on demand). */
	private showsArchived(): boolean {
		return viewWantsArchived(this.state.view);
	}

	private rebuild() {
		this.groups = readGroups();
		try {
			this.expanded = this.folds.load();
			this.foldError = undefined;
		} catch (error) {
			const text = `Worker folds: ${String(error)}`;
			if (this.foldError !== text) this.say(text);
			this.foldError = text;
		}
		const terms = this.state.query.toLowerCase().split(/\s+/).filter(Boolean);
		const match = (row: Row) =>
			terms.every(
				(term) =>
					row.searchText.includes(term) ||
					row.title.toLowerCase().includes(term),
			);
		const byModified = (a: Row, b: Row) => b.info.modified.getTime() - a.info.modified.getTime();

		const scope = groupView();
		const grouped = scope === "all" && groupLayout() === "groups";
		let eligible = this.rows.filter(
			(row) => inGroup(this.groups, scope, row.info.id) && match(row),
		);
		if (this.state.view === "filtered") {
			eligible = eligible.filter((row) => row.filtered).sort(byModified);
		} else {
			eligible = eligible.filter((row) => !row.filtered);
			if (this.state.view === "inbox") {
				eligible = eligible.filter((row) => !row.meta.archivedAt);
				eligible = [
					...eligible
						.filter((row) => row.meta.pinnedAt)
						.sort(
							(a, b) =>
								(b.meta.pinnedAt ?? 0) - (a.meta.pinnedAt ?? 0),
						),
					...eligible
						.filter((row) => !row.meta.pinnedAt)
						.sort(byModified),
				];
			} else if (this.state.view === "archived") {
				eligible = eligible
					.filter((row) => row.meta.archivedAt)
					.sort(
						(a, b) =>
							(b.meta.archivedAt ?? 0) - (a.meta.archivedAt ?? 0),
					);
			} else eligible.sort(byModified);
		}
		const items = projectFamilies(this.rows, eligible, this.links, {
			id: (row) => row.info.id,
			expanded: this.expanded,
			forceExpand: terms.length > 0,
		});
		this.families = new Map(items.map((item) => [item.row.info.id, item]));
		const roots = items.filter((item) => !item.child);
		this.display = [];
		const push = (label: string | undefined, list: FamilyItem<Row>[]) => {
			if (!list.length) return;
			if (label) this.display.push({ kind: "header", label });
			for (const item of list) {
				this.display.push({ kind: "item", row: item.row, idx: 0 });
				if (item.expanded)
					for (const row of item.children) {
						this.display.push({ kind: "item", row, idx: 0 });
					}
			}
		};
		const pushList = (list: FamilyItem<Row>[]) => {
			if (!grouped) return push(undefined, list);
			for (const section of sectionByGroup(
				list,
				this.groups,
				(item) =>
					(item.contextOnly
						? (item.children[0] ?? item.row)
						: item.row
					).info.id,
			)) {
				const total = section.rows.reduce(
					(n, item) =>
						n + (item.contextOnly ? 0 : 1) + item.children.length,
					0,
				);
				push(`${section.name} (${total})`, section.rows);
			}
		};
		if (this.state.view === "filtered") {
			const errors = loadFilters().errors.length;
			if (errors && roots.length)
				this.display.push({
					kind: "header",
					label: `⚠ ${errors} filter rule error(s), see /inbox filters`,
				});
		}
		if (this.state.view === "inbox" && !grouped) {
			const pinned = roots.filter((item) => item.row.meta.pinnedAt);
			const rest = roots.filter((item) => !item.row.meta.pinnedAt);
			push(
				pinned.length ? `★ PINNED (${pinned.length})` : undefined,
				pinned,
			);
			push(pinned.length ? `INBOX (${rest.length})` : undefined, rest);
		} else pushList(roots);
		this.visible = [];
		for (const item of this.display)
			if (item.kind === "item") {
				item.idx = this.visible.length;
				this.visible.push(item.row);
			}
		// A collapsed child returns focus to its own parent, not another row.
		const previous = this.state.selectedId;
		let keep = previous
			? this.visible.findIndex((row) => row.info.id === previous)
			: -1;
		if (keep < 0 && previous) {
			const parent = this.links.find(
				(link) => link.id === previous,
			)?.parentId;
			keep = this.visible.findIndex((row) => row.info.id === parent);
		}
		if (keep >= 0) this.selected = keep;
		this.selected = Math.max(
			0,
			Math.min(this.selected, this.visible.length - 1),
		);
		this.state.selectedId = this.visible[this.selected]?.info.id;
	}

	private move(delta: number) {
		if (this.visible.length === 0) return;
		this.selected = Math.max(0, Math.min(this.visible.length - 1, this.selected + delta));
		this.state.selectedId = this.visible[this.selected]?.info.id;
	}

	private setView(v: View) {
		this.state.view = v;
		this.state.selectedId = undefined;
		this.selected = 0;
		this.scroll = 0;
		// Archived sessions are parsed lazily: the first switch to a tab that can show them
		// triggers the load (cached afterwards; refresh keeps them warm from then on).
		if (viewWantsArchived(v) && !this.archivedLoaded) void this.refresh(true);
		this.rebuild();
	}

	private toggleGroupLayout() {
		if (groupView() !== "all") {
			return this.say("Choose All groups (g) to group the list.");
		}
		const next = groupLayout() === "flat" ? "groups" : "flat";
		(globalThis as any)[GROUP_LAYOUT_KEY] = next;
		let saved = true;
		try {
			// Persist so new windows and future pi sessions keep the choice.
			// A failed write leaves this window on the new layout anyway.
			inboxGroups.setLayout(next);
		} catch {
			saved = false;
		}
		this.scroll = 0;
		this.rebuild();
		this.say(
			(next === "groups" ? "Grouped by group" : "Flat session list") +
				(saved ? "" : " (not saved: groups busy in another window)"),
		);
	}

	private togglePin(row: Row) {
		const meta = updateMeta(row.info.id, (m) => {
			m.pinnedAt = m.pinnedAt ? undefined : Date.now();
		});
		row.meta = meta;
		this.say(meta.pinnedAt ? "★ pinned" : "unpinned");
		this.rebuild();
	}

	/** Mark read (clear the dot, like opening it) or unread (a reminder dot until you next look). */
	private toggleUnread(row: Row) {
		const wasUnread = !!row.unread;
		try {
			if (wasUnread) markRead(row.info.id);
			else
				updateMeta(row.info.id, (m) => {
					m.unreadAt = Date.now();
				});
		} catch {
			return this.say("couldn't write ~/.pi/agent/inbox.json");
		}
		const store = loadStore();
		row.meta = store.sessions[row.info.id] ?? {};
		row.unread = isUnread(row, unreadBaseline(store));
		this.say(
			row.unread
				? row.isCurrent
					? "» marked unread — clears when you open it again or switch away"
					: "• marked unread"
				: "marked read",
		);
		this.rebuild();
	}

	private toggleFamily(row: Row) {
		if (this.state.query.trim())
			return this.say("Clear search to change folds.");
		const item = this.families.get(row.info.id);
		const id = item?.child ? item.parentId : row.info.id;
		const parent = id ? this.families.get(id) : undefined;
		if (!id || !parent?.children.length) return;
		try {
			this.folds.setExpanded(id, !parent.expanded);
		} catch (error) {
			return this.say(`Could not save worker folds: ${String(error)}`);
		}
		if (parent.expanded) this.state.selectedId = id;
		this.rebuild();
	}

	private toggleAllFamilies() {
		if (this.state.query.trim())
			return this.say("Clear search to change folds.");
		const parents = [...this.families.entries()]
			.filter(([, item]) => !item.child && item.children.length > 0);
		if (!parents.length) return;
		const next = parents.some(([, item]) => !item.expanded);
		try {
			for (const [id] of parents) this.folds.setExpanded(id, next);
		} catch (error) {
			return this.say(`Could not save worker folds: ${String(error)}`);
		}
		if (!next) {
			const sel = this.visible[this.selected];
			const item = sel ? this.families.get(sel.info.id) : undefined;
			if (item?.child && item.parentId) this.state.selectedId = item.parentId;
		}
		this.rebuild();
	}

	private toggleArchive(row: Row) {
		const result = archiveFamily(row.info.id);
		const ids = new Set(result.ids);
		const next =
			this.visible
				.slice(this.selected + 1)
				.find((r) => !ids.has(r.info.id)) ??
			this.visible
				.slice(0, this.selected)
				.reverse()
				.find((r) => !ids.has(r.info.id));
		for (const [index, id] of result.ids.entries()) {
			const target = this.rows.find((r) => r.info.id === id);
			if (target) target.meta = result.metas[index];
		}
		if (this.state.view !== "all") this.state.selectedId = next?.info.id;
		const label =
			result.ids.length > 1
				? `${result.ids.length} family sessions`
				: "session";
		this.say(
			result.archived ? `✓ ${label} archived` : `↩ ${label} restored`,
		);
		this.rebuild();
	}

	/** Flip a session in or out of the Filtered tab, overriding the rules when one matches. */
	private toggleFilter(row: Row) {
		// the row always changes tab, so move selection to the neighbour
		const next = this.visible[this.selected + 1] ?? this.visible[this.selected - 1];
		const meta = updateMeta(row.info.id, (m) => {
			if (row.filtered) m.filter = row.rule ? "show" : undefined;
			else m.filter = row.rule ? undefined : "hide";
		});
		row.meta = meta;
		row.filtered = isFiltered(meta, row.rule);
		this.state.selectedId = next?.info.id;
		this.say(
			row.filtered
				? "⊘ filtered out (see the Filtered tab)"
				: row.rule
					? `✓ kept despite rule "${row.rule}"`
					: "↩ back in the inbox",
		);
		this.rebuild();
	}

	/** Inline rename of the selected row. The box starts empty; ↑ fills in the current name. */
	private startRename(row: Row) {
		const current = row.info.name || cleanTitle(row.title).slice(0, 60);
		const input = new Input({ prompt: this.theme.fg("accent", "✎ ") });
		const id = row.info.id;
		input.onEscape = () => {
			this.renaming = undefined;
			this.say("rename cancelled");
		};
		input.onSubmit = (value) => {
			this.renaming = undefined;
			const next = value.trim();
			const target = this.rows.find((r) => r.info.id === id) ?? row;
			if (!next || next === target.info.name) return this.say("name unchanged");
			try {
				this.onRename?.(target, next);
			} catch (e) {
				return this.say(`rename failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			target.info.name = next;
			target.title = next;
			this.say("✎ renamed");
			this.rebuild();
			void this.refresh();
		};
		this.renaming = { id, input, current };
	}

	/**
	 * Ask a cheap model for a name for the selected row and APPLY it. One request,
	 * no retry, no prompt: fire and forget. Renaming again is the undo, and `r`
	 * is there for hand-editing, so an extra confirmation step would only be a
	 * second keypress for the common case.
	 */
	private async startSuggest(row: Row) {
		if (!this.onSuggest) return this.say("suggest unavailable");
		if (this.suggesting) return this.say("already suggesting…");
		if (!row.info.path) return this.say("this session isn't saved yet");
		this.suggesting = row.info.id;
		this.say("✦ suggesting a name…");
		this.tui.requestRender();
		let title: string | undefined;
		let reason: string | undefined;
		try {
			title = await this.onSuggest(row);
		} catch (e) {
			reason = e instanceof Error ? e.message : String(e);
		} finally {
			this.suggesting = undefined;
		}
		const target = this.rows.find((r) => r.info.id === row.info.id) ?? row;
		if (!title) {
			// Never fall back to a blank name: the current one is better than nothing.
			this.say(`⚠ auto-title failed${reason ? `: ${reason}` : ""} — name unchanged`);
			this.tui.requestRender();
			return;
		}
		// Apply it directly. The row updates and the file is written exactly as the
		// hand-edit path does, just without the box.
		try {
			this.onRename?.(target, title);
		} catch (e) {
			this.say(`⚠ auto-title failed: ${e instanceof Error ? e.message : String(e)}`);
			this.tui.requestRender();
			return;
		}
		target.info.name = title;
		target.title = title;
		this.say(`✎ ${title}`);
		this.rebuild();
		void this.refresh();
	}

	private renameInput(data: string) {
		const r = this.renaming!;
		// Plain enter always saves here: Input only submits on tui.input.submit, which users may
		// rebind away from enter (e.g. enter = newline in the main editor).
		if (matchesKey(data, "enter") || data === "\n" || this.kb.matches(data, "tui.input.submit")) {
			r.input.onSubmit?.(r.input.getValue());
			return;
		}
		// ↑ fills in the current name (rather than moving around this single line), so an unchanged
		// name is one keystroke away and a fresh name needs no clearing first.
		if (matchesKey(data, "up")) return restoreName(r.input, r.current);
		r.input.handleInput(data);
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		const kb = this.kb;

		if (this.renaming) {
			this.renameInput(data);
			this.tui.requestRender();
			return;
		}

		if (this.searching) {
			if (kb.matches(data, "tui.select.cancel")) {
				this.searching = false;
				this.state.query = "";
				this.rebuild();
			} else if (kb.matches(data, "tui.select.confirm")) {
				this.searching = false;
			} else if (matchesKey(data, "backspace")) {
				this.state.query = this.state.query.slice(0, -1);
				this.rebuild();
			} else if (kb.matches(data, "tui.select.up")) this.move(-1);
			else if (kb.matches(data, "tui.select.down")) this.move(1);
			else if (matchesKey(data, "left")) this.move(-5);
			else if (matchesKey(data, "right")) this.move(5);
			else {
				const ch = printable(data);
				if (ch) {
					this.state.query += ch;
					this.selected = 0;
					this.state.selectedId = undefined;
					this.rebuild();
				}
			}
			this.tui.requestRender();
			return;
		}

		const row = this.visible[this.selected];
		const ch = printable(data);

		if (ch === "g" || matchesKey(data, "ctrl+g")) {
			if (!isKeyRepeat(data)) this.done({ action: "groupView" });
		} else if (ch === "f") {
			if (!isKeyRepeat(data)) this.done({ action: "nextGroup" });
		} else if (ch === "F") {
			if (!isKeyRepeat(data)) this.done({ action: "defaultGroup" });
		} else if (ch === "b") {
			if (row) this.done({ action: "movegroup", row });
		} else if (ch === " ") {
			if (row && !isKeyRepeat(data)) this.toggleFamily(row);
		} else if (ch === "e") {
			if (!isKeyRepeat(data)) this.toggleAllFamilies();
		} else if (ch === "s") {
			if (!isKeyRepeat(data)) this.toggleGroupLayout();
		} else if (kb.matches(data, "tui.select.up") || ch === "k")
			this.move(-1);
		else if (kb.matches(data, "tui.select.down") || ch === "j")
			this.move(1);
		else if (matchesKey(data, "left")) this.move(-5);
		else if (matchesKey(data, "right")) this.move(5);
		else if (kb.matches(data, "tui.select.pageUp"))
			this.move(-this.listHeight());
		else if (kb.matches(data, "tui.select.pageDown"))
			this.move(this.listHeight());
		else if (matchesKey(data, "home")) this.move(-1e9);
		else if (matchesKey(data, "end")) this.move(1e9);
		else if (kb.matches(data, "tui.select.confirm")) {
			// Orchestrator: enter takes the session over full-screen (no preview).
			if (row)
				this.done(
					orchestrating()
						? { action: "open", row }
						: { action: "view", row },
				);
		} else if (ch === "v" && orchestrating()) {
			if (row) this.done({ action: "view", row });
		} else if (ch === "t" && orchestrating()) {
			if (row) this.done({ action: "open", row, takeover: true });
		} else if (ch === "o") {
			if (row) this.done({ action: "open", row });
		} else if (ch === "Q" && orchestrating()) {
			this.done({ action: "exitMode" });
		} else if (ch === "h") {
			if (!orchestrating())
				this.say(
					"h = hand back, in orchestrator mode only (/orchestrator)",
				);
			else if (this.atHome)
				this.say("already home · enter on a session takes it over");
			else this.done({ action: "home" });
		} else if (ch === "n" || ch === "N") {
			this.done({ action: "new", pickModel: ch === "N" });
		} else if (ch === "G") {
			// New agent that joins the selected session's group (explicit choice: an ungrouped row
			// means Ungrouped, overriding any f pre-pick or default).
			if (row)
				this.done({
					action: "new",
					pickModel: false,
					rowGroup: {
						id: sessionGroup(this.groups, row.info.id)?.id,
					},
				});
		} else if (ch === "C") {
			if (row && isRunning(row.bg)) this.done({ action: "cancel", row });
			else this.say("not a running background agent");
		} else if (ch === "c") {
			if (row) this.done({ action: "clone", row });
		} else if (ch === "S") {
			if (row) this.done({ action: "side-chat", row });
		} else if (ch === "m") {
			if (row?.bg?.pending.length) {
				this.done({ action: "queue", row });
			} else {
				this.say("that agent has no queued messages");
			}
		} else if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+c") ||
			ch === "q"
		) {
			// An addon with its own screen gets first refusal on plain `q`.
			if (addonClaimsQuit(data, this.state.query)) return;
			if (this.state.query) {
				this.state.query = "";
				this.rebuild();
			} else if (orchestrating() && this.atHome) {
				if (matchesKey(data, "ctrl+c")) {
					if (this.quitArmed && Date.now() - this.quitArmed < 2000)
						return this.done({ action: "quit" });
					this.quitArmed = Date.now();
					this.say(
						"press ctrl+c again to quit pi (stops all background agents)",
					);
				} else
					this.say(
						"this window is the orchestrator · Q leaves orchestrator mode · ctrl+c twice quits",
					);
			} else this.done({ action: "close" });
		} else if (matchesKey(data, "tab"))
			this.setView(
				VIEWS[(VIEWS.indexOf(this.state.view) + 1) % VIEWS.length]!,
			);
		else if (matchesKey(data, "shift+tab"))
			this.setView(
				VIEWS[
					(VIEWS.indexOf(this.state.view) + VIEWS.length - 1) %
						VIEWS.length
				]!,
			);
		else if (ch === "1") this.setView("inbox");
		else if (ch === "2") this.setView("archived");
		else if (ch === "3") this.setView("all");
		else if (ch === "4") this.setView("filtered");
		else if (ch === "/") {
			this.searching = true;
		} else if (ch === "p" || ch === "*") {
			if (row) this.togglePin(row);
		} else if (ch === "a") {
			if (row) this.toggleArchive(row);
		} else if (ch === "x") {
			if (row) this.toggleFilter(row);
		} else if (ch === "u") {
			if (row) this.toggleUnread(row);
		} else if (ch === "r") {
			if (row) this.startRename(row);
		} else if (matchesKey(data, "ctrl+r")) {
			// ctrl+r = rename with a model-suggested name. It must be its own branch:
			// ctrl+r produces NO printable char (legacy 0x12 is < 32, Kitty CSI-u
			// decodes to nothing), so `ch === "r"` is never true for it.
			if (row) void this.startSuggest(row);
		} else if (ch === "d") {
			// "d" = move to another directory (was a third archive spelling; D is gone).
			if (row && !isRunning(row.bg) && orchestrating())
				this.done({ action: "movedir", row });
			else if (row && !isRunning(row.bg))
				this.say(
					"moving a session's directory is an orchestrator-mode action",
				);
			else if (row)
				this.say(
					"wait for the agent to finish (or cancel it with C) before moving it",
				);
		} else if (ch === "?") {
			this.done({ action: "help" });
		} else if (
			ch === "R" ||
			matchesKey(data, "ctrl+shift+r")
		) {
			// R and ctrl+shift+r both mean refresh. `ch` is undefined for the ctrl
			// form, so the modifier check is what actually fires there.
			this.say("refreshing…");
			void this.refresh();
		}
		this.tui.requestRender();
	}

	private height(): number {
		const rows = this.tui.terminal?.rows ?? 30;
		// Orchestrator: the inbox is the whole screen, so pi's chat view never shows underneath.
		return orchestrating() ? Math.max(14, rows) : Math.max(14, Math.floor(rows * 0.9));
	}

	private listHeight(): number {
		// border(1) tabs(1) sep(1) | list | sep(1) preview(3) sep(1) help(1) border(1)
		return Math.max(3, this.height() - 11);
	}

	/** Latest-line column: the user's latest prompt or the agent's final reply, whichever is newer (no tool calls / thinking). */
	private latestCell(r: Row): string {
		const th = this.theme;
		const said = r.tail.lastSaid;
		if (!said) return "";
		if (said.role === "user") {
			const l = cleanTitle(said.text);
			return l ? th.fg("accent", "you › ") + th.fg("text", l) : "";
		}
		const l = latestLine(said.text);
		return l ? th.fg("accent", "↳ ") + th.fg("text", l) : "";
	}

	private workerSummary(item: FamilyItem<Row>, compact = false): string {
		let running = 0;
		let errors = 0;
		let unread = 0;
		for (const row of item.children) {
			const state = row.bg?.state ?? row.remoteState;
			if (state === "error") errors++;
			else if (
				state === "working" ||
				state === "queued" ||
				row.live?.state === "working"
			)
				running++;
			else if (!state && row.tail.status === "error") errors++;
			if (row.unread) unread++;
		}
		const pieces = compact
			? [`${item.children.length}w`]
			: [
					`${item.children.length} worker${item.children.length === 1 ? "" : "s"}`,
				];
		if (errors) pieces.push(compact ? `✗${errors}` : `${errors} error`);
		if (running)
			pieces.push(compact ? `↻${running}` : `${running} running`);
		if (unread) pieces.push(compact ? `•${unread}` : `${unread} unread`);
		return this.theme.fg(
			errors ? "error" : running ? "warning" : "muted",
			pieces.join(compact ? " " : " · "),
		);
	}

	private statusCell(r: Row): string {
		const th = this.theme;
		const state = r.bg?.state ?? r.remoteState;
		if (state === "working") return th.fg("warning", "● working");
		if (state === "queued") return th.fg("warning", "● queued");
		if (state === "error") return th.fg("error", "✗ error");
		if (state === "cancelled") return th.fg("muted", "⏸ cancelled");
		if (r.live?.state === "working") return th.fg("warning", "● working");
		if (r.tail.status === "stalled" && !r.live && Date.now() - r.info.modified.getTime() < RECENT_WRITE_MS)
			return th.fg("warning", "● working?");
		switch (r.tail.status) {
			case "your-turn":
				return th.fg("accent", "◆ your turn");
			case "error":
				return th.fg("error", "✗ error");
			case "aborted":
				return th.fg("muted", "⏸ aborted");
			case "stalled":
				return th.fg("warning", "⚠ stalled");
			default:
				return th.fg("dim", "· empty");
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(20, width - 2);
		const b = (s: string) => th.fg("borderMuted", s);
		const line = (content: string) => b("│") + fit(content, innerW) + b("│");
		const sep = () => b(`├${"─".repeat(innerW)}┤`);
		const out: string[] = [];

		// top border with title
		const summary = orchestrating() ? agentsSummary() : undefined;
		const addons = addonHeaderSegments();
		const preview = process.env.PI_INBOX_PREVIEW_DIR === AGENT_DIR;
		const heading = orchestrating()
			? "📥 Pi Inbox · orchestrator" : "📥 Pi Inbox";
		const fallback = defaultGroup(this.groups)?.name ?? "Ungrouped";
		const nameWidth = Math.max(1, Math.min(24,
			innerW - visibleWidth(heading) - (preview ? 10 : 0) - 16));
		const defaultName = truncateToWidth(fallback, nameWidth);
		const title =
			` ${th.bold(th.fg("accent", heading))}` +
			th.fg("muted", " · default: ") +
			th.bold(th.fg("accent", defaultName)) +
			(preview ? th.bold(th.fg("warning", " · PREVIEW")) : "") +
			(summary ? th.fg("dim", `  ${summary}`) : "") +
			addons.map((t) => th.fg("warning", `  ${t}`)).join("") +
			" ";
		const spin = this.loading ? th.fg("dim", " ⟳ ") : "";
		out.push(
			b("╭─") +
				title +
				spin +
				b(
					"─".repeat(
						Math.max(
							0,
							innerW -
								1 -
								visibleWidth(title) -
								visibleWidth(spin),
						),
					),
				) +
				b("╮"),
		);

		// tabs + search
		const c = this.counts();
		const tab = (v: View, label: string, n: number) => {
			const t = ` ${label} ${n} `;
			return this.state.view === v
				? th.bg("selectedBg", th.bold(th.fg("accent", t)))
				: th.fg("muted", t);
		};
		let tabs = ` ${tab("inbox", "Inbox", c.inbox)} ${tab("archived", "Archived", c.archived)} ${tab("all", "All", c.all)} ${tab("filtered", "Filtered", c.filtered)}`;
		const q = this.searching
			? `${th.fg("accent", "/")}${this.state.query}${th.fg("accent", "▏")}`
			: this.state.query
				? `${th.fg("muted", "filter:")} ${th.fg("text", this.state.query)}`
				: th.fg("dim", "/ to search");
		const gap = innerW - visibleWidth(tabs) - visibleWidth(q) - 1;
		tabs = gap > 1 ? tabs + " ".repeat(gap) + q : `${tabs}  ${q}`;
		out.push(line(tabs));
		const scope = groupView();
		const layout = scope === "all"
			? ` · Layout: ${groupLayout() === "groups" ? "by group" : "flat"}` +
				" · s toggle"
			: "";
		// F one-off: shows only while a pre-pick is pending, right next to the default it overrides.
		const preset = getNextAgentGroup();
		const nextPick = preset
			? ` · next: ${th.bold(th.fg("warning",
				groupLabel(this.groups, preset === "all" ? "all" : preset)))}`
			: "";
		out.push(
			line(
				` Group: ${groupLabel(this.groups, scope)}${layout}${nextPick}` +
					" · f next group · F default group · g groups · b move",
			),
		);
		out.push(sep());

		// list
		const LH = this.listHeight();
		const selDisplayIdx = this.display.findIndex((d) => d.kind === "item" && d.idx === this.selected);
		if (selDisplayIdx >= 0) {
			// show the section header above the first item when scrolled to top
			const target =
				selDisplayIdx > 0 &&
				this.display[selDisplayIdx - 1]?.kind === "header"
					? selDisplayIdx - 1
					: selDisplayIdx;
			if (target < this.scroll) this.scroll = target;
			if (selDisplayIdx >= this.scroll + LH)
				this.scroll = selDisplayIdx - LH + 1;
		}
		this.scroll = Math.max(
			0,
			Math.min(this.scroll, Math.max(0, this.display.length - LH)),
		);

		// columns
		const wStatus = 12;
		const wTree = [...this.families.values()].some(
			(item) => item.child || item.children.length,
		)
			? 2
			: 0;
		// Reserve takeover space only when a visible row actually needs it.
		const wTake =
			orchestrating() && this.visible.some((row) => row.takenOver)
				? 2
				: 0;
		const wProj = Math.min(22, Math.max(10, Math.floor(innerW * 0.18)));
		// Group sections already supply membership; effective flat views need
		// a per-row column, including when scoped to one group/Ungrouped.
		const showGroup = !(scope === "all" && groupLayout() === "groups");
		const wGroup = showGroup
			? Math.min(18, Math.max(9, Math.floor(innerW * 0.13))) : 0;
		const wAge = 5;
		const wMsgs = 5;
		const wFixed =
			wTree +
			2 +
			2 +
			2 +
			wTake +
			wStatus +
			1 +
			(wGroup ? wGroup + 1 : 0) +
			wProj +
			1 +
			wAge +
			1 +
			wMsgs +
			1;
		const wText = Math.max(10, innerW - wFixed);
		// split the text area into first message (title) + latest reply line, when there's room
		const wLast = wText >= 60 ? Math.floor(wText * 0.5) : 0;
		const wTitle = wLast ? wText - wLast - 1 : wText;

		if (this.visible.length === 0) {
			const ruleErrors = loadFilters().errors.length;
			const empty = this.state.query
				? "No sessions match the search."
				: this.state.view === "archived"
					? "Nothing archived yet. Press  a  on a session in the Inbox to archive it."
					: this.state.view === "filtered"
						? `Nothing filtered out. Add rules to ~/.pi/agent/inbox-filters.json, or press  x  on a session.${ruleErrors ? `  ⚠ ${ruleErrors} rule error(s): /inbox filters` : ""}`
						: "Inbox zero 🎉";
			out.push(line(""));
			out.push(line(`   ${th.fg("dim", empty)}`));
			for (let i = 2; i < LH; i++) out.push(line(""));
		} else {
			for (let i = 0; i < LH; i++) {
				const d = this.display[this.scroll + i];
				if (!d) {
					out.push(line(""));
					continue;
				}
				if (d.kind === "header") {
					out.push(line(` ${th.fg("muted", th.bold(d.label))}`));
					continue;
				}
				const r = d.row;
				const family = this.families.get(r.info.id);
				const childIndent = family?.child ? 2 : 0;
				const tree = family?.child
					? this.theme.fg("dim", family.lastChild ? "└─" : "├─")
					: family?.children.length
						? this.theme.fg("accent", family.expanded ? "▾ " : "▸ ")
						: "";
				const sel = d.idx === this.selected;
				const cursor = sel ? th.fg("accent", "▶ ") : "  ";
				const pin = r.meta.pinnedAt ? th.fg("warning", "★ ") : "  ";
				// ⚑ marks the session this window runs interactively (sticky takeover) —
				// independent of which row is the current one (`»`). Orchestrator-only:
				// the slot disappears with the mode so non-orchestrator layout is unchanged.
				const takeoverDot =
					orchestrating() && r.takenOver
						? th.fg("warning", "⚑ ")
						: "  ";
				const liveDot =
					r.isCurrent || r.live || r.bg
						? th.fg("success", "◉ ")
						: "  ";
				// fixed 2-col slot before the title so titles stay aligned whether or not a row is unread,
				// shared with the current-session marker: gold `»` (warning) is the session you're in and
				// it's read; blue `»` (mdLink) is the session you're in but you marked it unread by hand.
				const unread =
					r.unread && r.isCurrent
						? th.fg("mdLink", "» ")
						: r.unread
							? th.fg("accent", "• ")
							: r.isCurrent
								? th.fg("warning", "» ")
								: "  ";
				const titleColor =
					r.meta.archivedAt && this.state.view === "all"
						? "dim"
						: "text";
				let t = r.info.name
					? th.bold(th.fg(titleColor, r.title))
					: th.fg(titleColor, r.title);
				// lead with the reason so a long title can't truncate it away
				if (this.state.view === "filtered")
					t =
						th.fg("warning", `⊘ ${filterReason(r)}`) +
						th.fg("dim", " · ") +
						t;
				if (family?.contextOnly) t += th.fg("dim", " [parent context]");
				if (family?.child && !showGroup) {
					const parent = this.families.get(
						family.parentId ?? "",
					)?.row;
					if (
						parent &&
						sessionGroup(this.groups, parent.info.id)?.id !==
							sessionGroup(this.groups, r.info.id)?.id
					) {
						t += th.fg(
							"dim",
							` [${
								sessionGroup(this.groups, r.info.id)?.name ??
								"Ungrouped"
							}]`,
						);
					}
				}
				if (
					!family?.child &&
					this.links.some(
						(link) =>
							link.id === r.info.id &&
							!this.rows.some(
								(parent) => parent.info.id === link.parentId,
							),
					)
				) {
					t += th.fg("dim", " [parent unavailable]");
				}
				t = unread + t;
				if (r.meta.archivedAt && this.state.view === "all")
					t += th.fg("dim", " [archived]");
				if (
					r.rule &&
					r.meta.filter === "show" &&
					this.state.view !== "filtered"
				)
					t += th.fg("dim", " [kept]");
				const age =
					this.state.view === "archived" && r.meta.archivedAt
						? relTime(r.meta.archivedAt)
						: relTime(r.info.modified);
				const editing =
					this.renaming && this.renaming.id === r.info.id
						? this.renaming.input
						: undefined;
				const titleWidth = Math.max(1, wTitle - childIndent);
				let titleCell = fit(t, titleWidth);
				if (family?.children.length && titleWidth >= 6) {
					const badge =
						th.fg("muted", "[") +
						this.workerSummary(family, true) +
						th.fg("muted", "]");
					const badgeWidth = Math.min(
						visibleWidth(badge),
						titleWidth - 2,
						Math.max(3, Math.floor(titleWidth * 0.6)),
					);
					titleCell =
						fit(t, titleWidth - badgeWidth - 1) +
						" " +
						fit(badge, badgeWidth);
				}
				let textCells =
					titleCell +
					(wLast ? " " + fit(this.latestCell(r), wLast) : "");
				if (editing) {
					const width = Math.max(1, wText - childIndent);
					textCells = fit(editing.render(width)[0] ?? "", width);
				}
				const groupName =
					sessionGroup(this.groups, r.info.id)?.name ?? "Ungrouped";
				const groupCell = wGroup
					? fit(th.fg("muted", groupName), wGroup) + " "
					: "";
				let content =
					cursor +
					" ".repeat(childIndent) +
					(wTree ? fit(tree, wTree) : "") +
					pin +
					(wTake ? takeoverDot : "") +
					liveDot +
					fit(this.statusCell(r), wStatus) +
					" " +
					textCells +
					" " +
					groupCell +
					fit(th.fg("muted", shortCwd(r.info.cwd)), wProj) +
					" " +
					th.fg("dim", fit(age.padStart(wAge), wAge)) +
					" " +
					th.fg(
						"dim",
						fit(String(r.info.messageCount).padStart(wMsgs), wMsgs),
					);
				content = fit(content, innerW);
				out.push(line(sel ? th.bg("selectedBg", content) : content));
			}
		}

		// preview of selected session
		out.push(sep());
		const r = this.visible[this.selected];
		if (r) {
			const meta: string[] = [];
			meta.push(shortCwd(r.info.cwd));
			const family = this.families.get(r.info.id);
			if (family?.children.length) meta.push(this.workerSummary(family));
			if (family?.contextOnly)
				meta.push("parent shown for matching workers");
			meta.push(
				`group: ${
					sessionGroup(this.groups, r.info.id)?.name ?? "Ungrouped"
				}`,
			);
			meta.push(`created ${ago(r.info.created)}`);
			meta.push(`updated ${ago(r.info.modified)}`);
			if (r.meta.pinnedAt) meta.push(`pinned ${ago(r.meta.pinnedAt)}`);
			if (r.meta.archivedAt)
				meta.push(`archived ${ago(r.meta.archivedAt)}`);
			if (r.filtered) meta.push(`filtered: ${filterReason(r)}`);
			else if (r.rule && r.meta.filter === "show")
				meta.push(`kept despite rule: ${r.rule}`);
			if (r.bg) {
				if (r.bg.activity && isRunning(r.bg))
					meta.push(`▸ ${r.bg.activity}`);
				if (r.bg.pending.length)
					meta.push(`${r.bg.pending.length} queued`);
				if (r.bg.model && r.bg.runs <= 1) meta.push(r.bg.model);
				if (r.bg.state === "error" && r.bg.error)
					meta.push(`✗ ${r.bg.error}`);
			} else if (r.live?.bgParent)
				meta.push(`background agent of pid ${r.live.bgParent}`);
			else if (r.live && !r.isCurrent)
				meta.push(
					r.live.stuckMin
						// Not "silent": a run wedged inside one tool call still pulses, so
						// it looks busy. What it lost was its owning pi.
						? `pid ${r.live.pid} looks stuck (no progress ${r.live.stuckMin}m; kill -9 ${r.live.pid})`
						: `open in pid ${r.live.pid}`,
				);
			const first = r.info.name
				? `${th.fg("muted", "first:")} ${cleanTitle(r.info.firstMessage)}`
				: "";
			out.push(line(` ${th.fg("dim", meta.join(" · "))}`));
			out.push(line(` ${first ? th.fg("dim", first) : ""}`));
			const last = r.tail.lastText.replace(/\s+/g, " ").trim();
			out.push(
				line(
					` ${th.fg("muted", "last:")} ${th.fg("text", last || "—")}`,
				),
			);
		} else {
			out.push(line(""), line(""), line(""));
		}
		out.push(sep());

		// help / flash
		const flash = this.flash && this.flash.until > Date.now() ? this.flash.text : undefined;
		const k = (key: string, label: string) => `${th.fg("accent", key)} ${th.fg("dim", label)}`;
		const archLabel = this.state.view === "archived" ? "unarchive" : r?.meta.archivedAt ? "unarchive" : "archive";
		const item = r ? this.families.get(r.info.id) : undefined;
		const foldable =
			item?.children.length ||
			(item?.parentId &&
				this.families.get(item.parentId)?.children.length);
		const foldHint = foldable ? [k("space", "workers")] : [];
		const help = this.renaming
			? [
					k("type", "new name"),
					k("↑", "reuse current"),
					k("enter", "save"),
					k("esc", "cancel"),
				].join(th.fg("dim", " · "))
			: this.searching
				? [
						k("type", "to filter"),
						k("enter", "keep"),
						k("esc", "clear"),
					].join(th.fg("dim", " · "))
				: orchestrating()
					? [
							k("↑↓", "move"),
							k("←→", "±5"),
							...foldHint,
							k("enter", "open"),
							k("t", "take over"),
							k("n", "new agent"),
							k("N", "new (pick model)"),
							k("G", "new (in this group)"),
							k("v", "peek"),
							...(isRunning(r?.bg) ? [k("C", "cancel")] : []),
							...(r ? [k("c", "clone"), k("S", "side")] : []),
							...(r?.bg?.pending.length
								? [k("m", "manage queue")]
								: []),
							...(r && !isRunning(r?.bg)
								? [k("d", "move dir")]
								: []),
							...(this.atHome
								? []
								: [
										k("h", "hand back"),
										k("esc", "back to session"),
									]),
							k("p", r?.meta.pinnedAt ? "unpin" : "pin"),
							k("a", archLabel),
							k("u", r?.unread ? "mark read" : "mark unread"),
							k("x", r?.filtered ? "unfilter" : "filter"),
							k("tab", "view"),
							k("/", "search"),
							k("r", "rename"),
							k("ctrl+r", "✦ rename"),
							k("?", "help"),
							k("Q", "leave orchestrator"),
						].join(th.fg("dim", " · "))
					: [
							k("↑↓", "move"),
							k("←→", "±5"),
							...foldHint,
							k("enter", "view/reply"),
							k("o", "open here"),
							k("n", "new agent"),
							k("G", "new (in this group)"),
							...(isRunning(r?.bg) ? [k("C", "cancel")] : []),
							...(r ? [k("c", "clone"), k("S", "side")] : []),
							...(r?.bg?.pending.length
								? [k("m", "manage queue")]
								: []),
							k("p", r?.meta.pinnedAt ? "unpin" : "pin"),
							k("a", archLabel),
							k("u", r?.unread ? "mark read" : "mark unread"),
							k("x", r?.filtered ? "unfilter" : "filter"),
							k("tab", "view"),
							k("/", "search"),
							k("r", "rename"),
							k("ctrl+r", "✦ rename"),
							k("?", "help"),
							k("esc", "close"),
						].join(th.fg("dim", " · "));
		out.push(line(` ${flash ? th.fg("success", flash) : help}`));
		out.push(b(`╰${"─".repeat(innerW)}╯`));

		return out.map((l) => truncateToWidth(l, width));
	}
}

// ───────────────────────────── orchestrator: new-agent prompt ─────────────────────────────

/**
 * Full-screen prompt for a new background agent (or a reply to one), used in orchestrator mode so the
 * orchestrator never drops back to pi's chat view. Uses pi-tui's Editor, so the submit /
 * newline keys follow ~/.pi/agent/keybindings.json like the main editor.
 */
class NewAgentPromptComponent implements Focusable {
	private editor: Editor;
	private _focused = false;
	get focused() {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.editor.focused = v;
	}

	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (text: string | undefined) => void,
		private info: { heading: string; detail: string; action: string },
	) {
		this.editor = new Editor(
			tui,
			{
				borderColor: (t: string) => theme.fg("borderAccent", t),
				selectList: getSelectListTheme(),
			},
			{ paddingX: 1 },
		);
		this.editor.onSubmit = (text) => {
			if (text.trim()) this.done(text);
		};
	}

	invalidate() {
		this.editor.invalidate?.();
	}

	handleInput(data: string) {
		if (matchesKey(data, "escape")) return this.done(undefined);
		this.editor.handleInput(data);
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(20, width - 2);
		const b = (s: string) => th.fg("borderMuted", s);
		const line = (s: string) => b("│") + fit(s, innerW) + b("│");
		const rows = Math.max(14, this.tui.terminal?.rows ?? 30);
		const title = ` ${th.bold(th.fg("accent", `📥 Pi Inbox · orchestrator · ${this.info.heading}`))} `;
		const out = [
			b("╭─") +
				title +
				b("─".repeat(Math.max(0, innerW - 1 - visibleWidth(title)))) +
				b("╮"),
		];
		out.push(line(` ${th.fg("dim", this.info.detail)}`));
		out.push(line(""));
		const kb = getKeybindings();
		const keys = (id: string, fallback: string) => {
			try {
				return (kb as any).getKeys(id)?.join("/") || fallback;
			} catch {
				return fallback;
			}
		};
		const help = [
			`${th.fg("accent", keys("tui.input.submit", "enter"))} ${th.fg("dim", this.info.action)}`,
			`${th.fg("accent", keys("tui.input.newLine", "shift+enter"))} ${th.fg("dim", "newline")}`,
			`${th.fg("accent", "esc")} ${th.fg("dim", "cancel")}`,
		].join(th.fg("dim", " · "));
		const ed = this.editor.render(Math.max(10, innerW - 2)).map((l) => line(` ${l}`));
		const bodyMax = Math.max(3, rows - 6);
		out.push(...ed.slice(-bodyMax));
		while (out.length < rows - 2) out.push(line(""));
		out.push(line(` ${help}`));
		out.push(b(`╰${"─".repeat(innerW)}╯`));
		return out.slice(0, rows).map((l) => truncateToWidth(l, width));
	}
}

// ───────────────────────────── directory picker overlay ─────────────────────────────

/**
 * Full-screen directory picker used in orchestrator mode (new agent's dir, or moving a session):
 * a single-line Input whose suggestions rebuild on every keystroke — what the typed text means so
 * far, its parent, home, child directories of the prefix (shell-like filtering on the
 * un-resolved remainder), and working dirs of other sessions matching the text.
 * ↑/↓ pick a suggestion, tab/enter accept it (enter on the input itself = accept as typed),
 * esc cancels. Focusable so the hardware cursor follows the Input.
 */
class DirPickerComponent implements Focusable {
	private input: Input;
	private _focused = false;
	private suggestions: DirSuggestion[] = [];
	private selected = 0;
	private scroll = 0;
	private error?: string;

	get focused() {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.input.focused = v;
	}

	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (dir: string | undefined) => void,
		private opts: { title: string; base: string; initial?: string; hint?: string },
	) {
		this.input = new Input({ prompt: theme.fg("accent", "📁 ") });
		this.input.setValue(prettyDir(opts.initial ?? opts.base));
		this.rebuild();
	}

	private rebuild() {
		this.suggestions = dirSuggestions(this.input.getValue(), this.opts.base);
		this.selected = 0;
		this.scroll = 0;
		this.error = undefined;
	}

	private accept(s: DirSuggestion) {
		this.done(s.value);
	}

	private acceptTyped() {
		const v = expandDir(this.input.getValue(), this.opts.base);
		if (!v) {
			this.error = "not a directory (try ↑↓ to pick a suggestion)";
			this.tui.requestRender();
			return;
		}
		this.done(v);
	}

	invalidate() {}

	handleInput(data: string) {
		if (matchesKey(data, "escape")) return this.done(undefined);
		if (matchesKey(data, "up") || matchesKey(data, "down")) {
			if (!this.suggestions.length) return;
			const d = matchesKey(data, "up") ? -1 : 1;
			this.selected = (this.selected + d + this.suggestions.length) % this.suggestions.length;
			this.moved = true;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n") {
			// An explicitly highlighted suggestion accepts that; enter on untouched input accepts as typed.
			if (this.moved && this.suggestions.length) this.accept(this.suggestions[this.selected]!);
			else this.acceptTyped();
			return;
		}
		if (matchesKey(data, "tab")) {
			const s = this.suggestions[this.selected] ?? this.suggestions[0];
			if (s) {
				// tab fills the suggestion into the input (like shell completion) instead of committing
				this.input.setValue(prettyDir(s.value));
				this.rebuild();
				this.tui.requestRender();
			}
			return;
		}
		this.moved = true;
		this.input.handleInput(data);
		this.rebuild();
		this.tui.requestRender();
	}
	private moved = false;

	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(30, width - 2);
		const b = (s: string) => th.fg("borderMuted", s);
		const line = (s: string) => b("│") + fit(s, innerW) + b("│");
		const rows = Math.max(14, this.tui.terminal?.rows ?? 30);
		const title = ` ${th.bold(th.fg("accent", `📥 Pi Inbox · orchestrator · ${this.opts.title}`))} `;
		const out = [
			b("╭─") +
				title +
				b("─".repeat(Math.max(0, innerW - 1 - visibleWidth(title)))) +
				b("╮"),
		];
		if (this.opts.hint) out.push(line(` ${th.fg("dim", this.opts.hint)}`));
		out.push(line(""));
		this.input.focused = this._focused;
		out.push(
			line(` ${this.input.render(Math.max(10, innerW - 2))[0] ?? ""}`),
		);
		out.push(line(""));

		const LIST_H = Math.max(4, rows - 9);
		if (this.selected < this.scroll) this.scroll = this.selected;
		if (this.selected >= this.scroll + LIST_H)
			this.scroll = this.selected - LIST_H + 1;
		if (!this.suggestions.length) out.push(line(` ${th.fg("dim", "(no suggestions — type a path)")}`));
		for (let i = 0; i < LIST_H; i++) {
			const s = this.suggestions[this.scroll + i];
			if (!s) {
				out.push(line(""));
				continue;
			}
			const sel = this.scroll + i === this.selected;
			const marker = sel ? th.fg("accent", "▶ ") : "  ";
			const hint = s.hint ? th.fg("dim", `  · ${s.hint}`) : "";
			let row = ` ${marker}${s.label}${hint}`;
			// file-browser feel: for child entries show the parent path dimly on the right
			if (s.kind === "child") {
				const parent = prettyDir(path.dirname(s.value));
				const used = visibleWidth(row);
				if (parent && used + visibleWidth(parent) + 2 < innerW)
					row += th.fg("dim", `  ${"·".repeat(Math.max(1, innerW - used - visibleWidth(parent) - 3))} ${parent}`);
			}
			out.push(line(sel ? th.bg("selectedBg", row) : row));
		}
		while (out.length < rows - 2) out.push(line(""));
		const k = (key: string, label: string) => `${th.fg("accent", key)} ${th.fg("dim", label)}`;
		const foot = this.error
			? th.fg("error", ` ✗ ${this.error}`)
			: [
					k("↑↓", "pick"),
					k("tab", "fill"),
					k("enter", "accept"),
					k("esc", "cancel"),
					k("typing", "filters the list"),
				].join(th.fg("dim", " · "));
		out.push(line(` ${foot}`));
		out.push(b(`╰${"─".repeat(innerW)}╯`));
		return out.slice(0, rows).map((l) => truncateToWidth(l, width));
	}
}

/** Full-screen yes/no for orchestrator mode (ctx.ui.confirm would reveal pi's chat view). */
class ConfirmComponent {
	private yes = true;
	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (ok: boolean) => void,
		private title: string,
		private body: string,
	) {}
	invalidate() {}
	handleInput(data: string) {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "n") return this.done(false);
		if (data === "y") return this.done(true);
		if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\r" || getKeybindings().matches(data, "tui.select.confirm"))
			return this.done(this.yes);
		if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "left") || matchesKey(data, "right") || matchesKey(data, "tab"))
			this.yes = !this.yes;
		this.tui.requestRender();
	}
	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(20, width - 2);
		const b = (s: string) => th.fg("borderMuted", s);
		const line = (s: string) => b("│") + fit(s, innerW) + b("│");
		const rows = Math.max(10, this.tui.terminal?.rows ?? 30);
		const title = ` ${th.bold(th.fg("accent", "📥 Pi Inbox · orchestrator"))} `;
		const out = [
			b("╭─") +
				title +
				b("─".repeat(Math.max(0, innerW - 1 - visibleWidth(title)))) +
				b("╮"),
		];
		const body = [
			"",
			` ${th.bold(th.fg("warning", this.title))}`,
			"",
			...wrapTextWithAnsi(this.body, innerW - 2).map((l) => ` ${l}`),
			"",
			` ${this.yes ? th.fg("accent", "→ Yes") : "  Yes"}`,
			` ${this.yes ? "  No" : th.fg("accent", "→ No")}`,
		];
		const top = Math.max(0, Math.floor((rows - 3 - body.length) / 3));
		for (let i = 0; i < top; i++) out.push(line(""));
		out.push(...body.map(line));
		while (out.length < rows - 2) out.push(line(""));
		out.push(
			line(
				` ${th.fg("accent", "↑↓")} ${th.fg("dim", "choose")} · ${th.fg("accent", "enter")} ${th.fg("dim", "select")} · ${th.fg("accent", "y/n")} · ${th.fg("accent", "esc")} ${th.fg("dim", "no")}`,
			),
		);
		out.push(b(`╰${"─".repeat(innerW)}╯`));
		return out.slice(0, rows).map((l) => truncateToWidth(l, width));
	}
}

/**
 * Fill a rename box with the current name, cursor at the front, from an input that may already hold
 * text. `setValue` only clamps the cursor, so clearing first is what resets it — otherwise ↑ after
 * typing left the cursor mid-string and produced a corrupted name.
 */
function restoreName(input: Input, name: string) {
	input.setValue("");
	input.setValue(name);
}

/**
 * Full-screen rename prompt for `ctrl+r` / `/rename`, so the prompt stays full-screen in
 * orchestrator mode instead of dropping back to the chat view. The box starts empty; ↑ fills in the
 * current name on demand.
 */
export class RenamePromptComponent implements Focusable {
	private input = new Input();
	private current: string;
	private error?: string;
	private _focused = false;
	get focused() {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.input.focused = v;
	}

	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (value: string | undefined) => void,
		private title: string,
		private detail: string,
		current: string,
		/**
		 * Asks a cheap model for a name and fills the box with it. Undefined when
		 * the inbox has no suggester installed, in which case the key is hidden.
		 */
		private onSuggest?: () => Promise<string | undefined>,
	) {
		this.current = current;
		this.input.onSubmit = (value) => {
			// An empty box is never meaningful now: auto-title is its own key.
			if (value.trim()) return this.done(value);
			this.error = "type a name · ↑ current · ctrl+s suggest";
			this.tui.requestRender();
		};
	}

	private suggesting = false;

	invalidate() {}

	/** ctrl+s: ask the model, then put the answer in the box for editing or enter. */
	private async suggest() {
		if (!this.onSuggest || this.suggesting) return;
		this.suggesting = true;
		this.error = undefined;
		this.tui.requestRender();
		let title: string | undefined;
		try {
			title = await this.onSuggest();
		} catch (e) {
			this.error = e instanceof Error ? e.message : String(e);
		} finally {
			this.suggesting = false;
		}
		if (title) {
			this.input.setValue(title);
			// setValue only clamps the cursor, so a fresh box leaves it at 0 and
			// typing would PREPEND to the suggestion. End of line is where someone
			// appending to a name expects to be.
			this.input.handleInput("\x05");
		}
		// A failed suggestion leaves the box as it was and says why in the footer.
		else if (!this.error) this.error = "no suggestion — see the notification";
		this.tui.requestRender();
	}

	handleInput(data: string) {
		if (matchesKey(data, "escape")) return this.done(undefined);
		if (this.onSuggest && matchesKey(data, "ctrl+s")) {
			void this.suggest();
			return;
		}
		if (matchesKey(data, "up")) {
			this.error = undefined;
			restoreName(this.input, this.current);
			return this.tui.requestRender();
		}
		if (matchesKey(data, "enter") || data === "\n" || getKeybindings().matches(data, "tui.input.submit"))
			return this.input.onSubmit?.(this.input.getValue());
		this.error = undefined;
		this.input.handleInput(data);
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(20, width - 2);
		const b = (s: string) => th.fg("borderMuted", s);
		const line = (s: string) => b("│") + fit(s, innerW) + b("│");
		const rows = Math.max(12, this.tui.terminal?.rows ?? 30);
		const title = ` ${th.bold(th.fg("accent", `${orchestrating() ? "📥 Pi Inbox · orchestrator · " : ""}${this.title}`))} `;
		const out = [
			b("╭─") +
				title +
				b("─".repeat(Math.max(0, innerW - 1 - visibleWidth(title)))) +
				b("╮"),
		];
		out.push(line(` ${th.fg("dim", this.detail)}`));
		out.push(line(""));
		this.input.focused = this._focused;
		out.push(line(` ${this.input.render(Math.max(10, innerW - 2))[0] ?? ""}`));
		out.push(line(""));
		while (out.length < rows - 2) out.push(line(""));
		const foot = this.error
			? th.fg("error", ` ✗ ${this.error}`)
			: this.suggesting
				? `${th.fg("accent", "✦")} ${th.fg("dim", "suggesting a name…")}`
				: [
						`${th.fg("accent", "type")} ${th.fg("dim", "to edit")}`,
						`${th.fg("accent", "↑")} ${th.fg("dim", "current name")}`,
						...(this.onSuggest
							? [`${th.fg("accent", "ctrl+s")} ${th.fg("dim", "suggest a name")}`]
							: []),
						`${th.fg("accent", "enter")} ${th.fg("dim", "save")}`,
						`${th.fg("accent", "esc")} ${th.fg("dim", "cancel")}`,
					].join(th.fg("dim", " · "));
		out.push(line(` ${foot}`));
		out.push(b(`╰${"─".repeat(innerW)}╯`));
		return out.slice(0, rows).map((l) => truncateToWidth(l, width));
	}
}

// ───────────────────────────── queued messages ─────────────────────────────

type QueueManagerResult =
	| { action: "close" }
	| {
			action: "send";
			message: string;
			interrupted: boolean;
		};

/** Pick, remove, or immediately deliver one background-agent message. */
class QueueManagerComponent {
	private selected = 0;
	private scroll = 0;
	private flash?: string;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (result: QueueManagerResult) => void,
		private id: string,
		private title: string,
	) {}

	invalidate() {}

	private messages(): string[] {
		return getAgent(this.id)?.pending ?? [];
	}

	private clamp() {
		this.selected = Math.max(
			0,
			Math.min(this.selected, this.messages().length - 1),
		);
	}

	handleInput(data: string) {
		const messages = this.messages();
		this.clamp();
		const ch = printable(data);
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+c") ||
			ch === "q"
		) {
			return this.done({ action: "close" });
		}
		if (matchesKey(data, "up") || ch === "k") {
			this.selected--;
			this.clamp();
		} else if (matchesKey(data, "down") || ch === "j") {
			this.selected++;
			this.clamp();
		} else if (
			matchesKey(data, "delete") ||
			matchesKey(data, "backspace") ||
			ch === "d"
		) {
			const message = messages[this.selected];
			if (!message) {
				this.flash = "nothing is queued";
			} else if (
				removeQueuedMessage(this.id, this.selected, message) === undefined
			) {
				this.flash = "the queue changed; try again";
			} else {
				this.flash = "removed from queue";
				this.clamp();
			}
		} else if (
			matchesKey(data, "enter") ||
			matchesKey(data, "return")
		) {
			const message = messages[this.selected];
			const result = message
				? sendQueuedMessageNow(this.id, this.selected, message)
				: undefined;
			if (!result) {
				this.flash = message
					? "the queue changed; try again"
					: "nothing is queued";
			} else {
				return this.done({
					action: "send",
					message: result.message,
					interrupted: result.interrupted,
				});
			}
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(30, width - 2);
		const b = (s: string) => th.fg("borderMuted", s);
		const line = (s: string) => b("│") + fit(s, innerW) + b("│");
		const sep = () => b(`├${"─".repeat(innerW)}┤`);
		const rows = Math.max(14, this.tui.terminal?.rows ?? 30);
		const messages = this.messages();
		this.clamp();
		const agent = getAgent(this.id);
		const heading = `📥 Pi Inbox · queued messages · ${this.title}`;
		const title = ` ${th.bold(th.fg("accent", heading))} `;
		const out = [
			b("╭─") +
				title +
				b("─".repeat(Math.max(0, innerW - 1 - visibleWidth(title)))) +
				b("╮"),
		];
		const state = !messages.length
			? "the queue is empty"
			: agent?.restartAfterInterrupt
				? "stopping the current run; the selected message runs next"
				: agent?.proc
					? "the current run keeps going unless you choose send now"
					: "waiting to start the next queued message";
		out.push(line(` ${th.fg("dim", state)}`));
		out.push(sep());

		const listH = Math.max(3, rows - 9);
		if (this.selected < this.scroll) this.scroll = this.selected;
		if (this.selected >= this.scroll + listH) {
			this.scroll = this.selected - listH + 1;
		}
		this.scroll = Math.max(
			0,
			Math.min(this.scroll, Math.max(0, messages.length - listH)),
		);
		for (let i = 0; i < listH; i++) {
			const index = this.scroll + i;
			const message = messages[index];
			if (message === undefined) {
				const empty = i === 0 && messages.length === 0;
				out.push(
					line(empty ? ` ${th.fg("dim", "(queue is empty)")}` : ""),
				);
				continue;
			}
			const selected = index === this.selected;
			const marker = selected ? th.fg("accent", "▶") : " ";
			const text = message.replace(/\s+/g, " ").trim();
			const row = ` ${marker} ${th.fg("dim", `${index + 1}.`)} ${text}`;
			out.push(line(selected ? th.bg("selectedBg", row) : row));
		}
		out.push(sep());
		const selected = messages[this.selected];
		const preview = selected
			? wrapTextWithAnsi(selected, Math.max(10, innerW - 2)).slice(0, 2)
			: [];
		for (let i = 0; i < 2; i++) {
			out.push(line(preview[i] ? ` ${preview[i]}` : ""));
		}
		const k = (key: string, label: string) =>
			`${th.fg("accent", key)} ${th.fg("dim", label)}`;
		const help = this.flash
			? th.fg("success", this.flash)
			: [
					k("↑↓", "choose"),
					k("enter", "interrupt + send now"),
					k("d/delete", "remove"),
					k("esc", "close"),
				].join(th.fg("dim", " · "));
		out.push(line(` ${help}`));
		out.push(b(`╰${"─".repeat(innerW)}╯`));
		return out.slice(0, rows).map((l) => truncateToWidth(l, width));
	}
}

// ───────────────────────────── directory picker ─────────────────────────────

/** Directory for the next new background agent, set with ctrl+w before sending its first prompt. */
const NEXT_DIR_KEY = Symbol.for("pi.inbox.next-agent-dir");
function getNextAgentDir(): string | undefined {
	return (globalThis as any)[NEXT_DIR_KEY];
}
function setNextAgentDir(dir: string | undefined) {
	(globalThis as any)[NEXT_DIR_KEY] = dir || undefined;
}

/** Expand a typed path (~, relative) into an absolute directory. undefined = not resolvable. */
function expandDir(input: string, base: string): string | undefined {
	let s = (input ?? "").trim();
	if (!s) return undefined;
	if (s === "~" || s.startsWith("~/")) {
		const home = os.homedir();
		s = s === "~" ? home : path.join(home, s.slice(2));
	}
	try {
		const abs = path.resolve(base, s);
		const st = fs.statSync(abs);
		if (!st.isDirectory()) return undefined;
		return abs;
	} catch {
		return undefined;
	}
}

/** Display form of a directory, with ~ for home. */
function prettyDir(p: string): string {
	const home = os.homedir();
	return p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
}

/**
 * Deepest existing directory along a typed path, plus the un-resolved remainder:
 * "~/Code/gam" -> { dir: ~/Code, rest: "gam" }, "" -> base itself.
 */
function resolvePrefix(input: string, base: string): { dir: string; rest: string } {
	let s = (input ?? "").trim();
	if (s === "~" || s.startsWith("~/")) s = path.join(os.homedir(), s.slice(1));
	if (!s) return { dir: base, rest: "" };
	let p = path.resolve(base, s);
	const rest: string[] = [];
	for (;;) {
		try {
			if (fs.statSync(p).isDirectory()) return { dir: p, rest: rest.join("/") };
		} catch {
			// doesn't exist (or isn't a dir): walk up
		}
		const parent = path.dirname(p);
		if (parent === p) return { dir: base, rest: s };
		rest.unshift(path.basename(p));
		p = parent;
	}
}

interface DirSuggestion {
	/** Absolute path this suggestion selects. */
	value: string;
	/** Display text; children show just their name (like a file browser). */
	label: string;
	hint?: string;
	kind: "as-typed" | "up" | "home" | "child" | "recent";
}

/**
 * Suggestions while typing in the directory picker. Cheap and synchronous:
 *  - what the input means so far (the resolved prefix), then its parent and home
 *  - child directories of that prefix, filtered by the un-resolved remainder (shell-like)
 *  - working directories of other sessions that match the typed text ("recent")
 */
function dirSuggestions(input: string, base: string): DirSuggestion[] {
	const out: DirSuggestion[] = [];
	const seen = new Set<string>();
	const push = (s: DirSuggestion) => {
		if (seen.has(s.value)) return;
		seen.add(s.value);
		out.push(s);
	};
	const typed = !!input.trim();
	const { dir, rest } = resolvePrefix(input, base);
	push({
		value: dir,
		label: prettyDir(dir),
		hint: typed ? (rest ? undefined : "as typed") : "current",
		kind: "as-typed",
	});
	const parent = path.dirname(dir);
	if (parent && parent !== dir)
		push({ value: parent, label: "..", hint: "parent", kind: "up" });
	const home = os.homedir();
	if (home !== dir)
		push({ value: home, label: "~", hint: "home", kind: "home" });

	let names: string[] = [];
	try {
		names = fs
			.readdirSync(dir)
			.filter((n) => {
				try {
					return (
						fs.statSync(path.join(dir, n)).isDirectory() &&
						!n.startsWith(".")
					);
				} catch {
					return false;
				}
			})
			.sort((a, b) => a.localeCompare(b));
	} catch {
		// unreadable -> no children
	}
	const last = (rest || "").toLowerCase();
	for (const n of names) {
		if (last && !n.toLowerCase().startsWith(last)) continue;
		push({ value: path.join(dir, n), label: `${n}/`, kind: "child" });
	}

	if (typed) {
		const q = input.trim().toLowerCase();
		for (const c of recentSessionDirs()) {
			if (c === dir || !prettyDir(c).toLowerCase().includes(q)) continue;
			push({
				value: c,
				label: prettyDir(c),
				hint: "recent",
				kind: "recent",
			});
		}
	}
	return out.slice(0, 14);
}

/** Working directories of known sessions (for the picker's "recent" suggestions). Set by loadRows. */
const ROWS_KEY = Symbol.for("pi.inbox.rowCache");
function recentSessionDirs(): string[] {
	const rows = (globalThis as any)[ROWS_KEY] as Row[] | undefined;
	const dirs: string[] = [];
	for (const r of rows ?? []) if (r.info.cwd && !dirs.includes(r.info.cwd)) dirs.push(r.info.cwd);
	return dirs;
}

/**
 * Move a saved session to another working directory:
 *  - rewrite the session header's `cwd` (first line) so pi restores it under the new dir,
 *  - move the file into the new dir's session-dir slug (`--<slug>--`), matching pi's layout.
 * The caller re-points any registered background agent (setAgentDir).
 * Returns the new absolute path. Throws on failure (no partial state on the common paths).
 */
function moveSessionDir(file: string, newCwd: string): string {
	const raw = fs.readFileSync(file, "utf-8");
	const nl = raw.includes("\r\n") ? "\r\n" : "\n";
	const firstNl = raw.indexOf(nl);
	const first = firstNl >= 0 ? raw.slice(0, firstNl) : raw;
	if (!firstNl) throw new Error("session file has no header line");
	const header = JSON.parse(first);
	if (header?.type !== "session") throw new Error("not a pi session file");
	header.cwd = newCwd;
	const rewritten = `${JSON.stringify(header)}${nl}${firstNl >= 0 ? raw.slice(firstNl + nl.length) : ""}`;
	const tmp = `${file}.move-${process.pid}.tmp`;
	fs.writeFileSync(tmp, rewritten, "utf-8");
	const slug = `--${newCwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`;
	const dir = path.join(AGENT_DIR, "sessions", slug);
	fs.mkdirSync(dir, { recursive: true });
	const target = path.join(dir, path.basename(file));
	const same = path.resolve(target) === path.resolve(file);
	if (!same && fs.existsSync(target)) {
		fs.rmSync(tmp, { force: true });
		throw new Error(`a session file already exists at ${target}`);
	}
	fs.renameSync(tmp, target);
	try {
		if (!same) fs.rmSync(file);
	} catch {
		// best effort; the rename above already produced the new copy
	}
	return target;
}

// ───────────────────────────── background-agent helpers ─────────────────────────────

/** Where the next message typed in the main editor goes, when it isn't the foreground session. */
type ReplyTarget =
	/** model: set once you change the model while this reply is pending; agentModel: what the agent uses otherwise. */
	| { kind: "agent"; id: string; title: string; cwd: string; sessionFile?: string; model?: string; agentModel?: string }
	| {
		kind: "new"; cwd: string; model?: string;
		/** N picked this model explicitly, rather than inheriting the main's. */
		modelExplicit?: boolean;
		groupId?: string;
		/** Exact prefill last placed in the editor; used to protect edits. */
		templateText?: string;
	};

const REPLY_KEY = Symbol.for("pi.inbox.reply-target");
const NEW_MODEL_KEY = Symbol.for("pi.inbox.new-session-model");
function getReplyTarget(): ReplyTarget | undefined {
	return (globalThis as any)[REPLY_KEY];
}
function setReplyTarget(t: ReplyTarget | undefined, ctx?: ExtensionContext) {
	(globalThis as any)[REPLY_KEY] = t;
	// A pre-name / pre-dir only ever belong to the new agent being typed; dropping the target drops them.
	// (The F pre-group is NOT dropped here: it belongs to the next agent actually started, so it
	// survives a cancelled compose and is consumed at spawn.)
	if (!t) {
		setNextAgentName(undefined);
		setNextAgentDir(undefined);
	}
	if (ctx) {
		if (t?.kind === "new") prefillNewAgent(ctx, t);
		showReplyWidget(ctx);
	}
}

function prefillNewAgent(
	ctx: ExtensionContext,
	target: Extract<ReplyTarget, { kind: "new" }>,
) {
	const group = readGroups().groups.find((g) => g.id === target.groupId);
	const template = group?.templateEnabled ? group.template : "";
	const draft = ctx.ui.getEditorText();
	const next = templateDraft(draft, target.templateText, template);
	const untouched = !draft || draft === target.templateText;
	if (next !== draft) ctx.ui.setEditorText(next);
	target.templateText = untouched ? template : undefined;
}

/** Group for the next new background agent, set with F in the inbox list (one-off). */
const NEXT_GROUP_KEY = Symbol.for("pi.inbox.next-agent-group");
function getNextAgentGroup(): GroupScope | undefined {
	return (globalThis as any)[NEXT_GROUP_KEY];
}
function setNextAgentGroup(scope: GroupScope | undefined) {
	(globalThis as any)[NEXT_GROUP_KEY] = scope;
}

/** Group a new agent will join: the f one-off pre-pick wins, then the view/default rules. */
function nextAgentTargetGroup(): string | undefined {
	const preset = getNextAgentGroup();
	if (preset === "ungrouped") return undefined; // forced Ungrouped, overriding any default
	if (!preset || preset === "all") return newAgentGroup();
	return readGroups().groups.some((group) => group.id === preset)
		? preset
		: newAgentGroup(); // a deleted group mustn't block the next agent
}

/** Name for the next new background agent, set with ctrl+r before sending its first prompt. */
const NEXT_NAME_KEY = Symbol.for("pi.inbox.next-agent-name");
function getNextAgentName(): string | undefined {
	return (globalThis as any)[NEXT_NAME_KEY];
}
function setNextAgentName(name: string | undefined) {
	(globalThis as any)[NEXT_NAME_KEY] = name || undefined;
}
// Session names in status lines get a stable per-session color, so different targets are easy to
// tell apart (pi renders notify() text dim gray otherwise).
const NAME_COLORS = [
	"syntaxType",
	"syntaxFunction",
	"syntaxKeyword",
	"syntaxString",
	"mdHeading",
	"syntaxVariable",
	"success",
	"syntaxNumber",
] as const;
function nameColor(key: string): (typeof NAME_COLORS)[number] {
	let h = 0;
	for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
	return NAME_COLORS[h % NAME_COLORS.length];
}
/** Colored, bold session name for use inside a dim notify() line; re-enters dim after the name. */
function coloredName(th: any, key: string, name: string): string {
	let dimOn = "";
	try {
		dimOn = th.fg("dim", "\u0000").split("\u0000")[0];
	} catch {}
	return th.bold(th.fg(nameColor(key), name)) + dimOn;
}
function showReplyWidget(ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	const t = getReplyTarget();
	const th = ctx.ui.theme;
	const nextName = getNextAgentName();
	if (!t && nextName) {
		// Orchestrator home without an explicit target: still show the pending name.
		return ctx.ui.setWidget("inbox-reply", [
			`${th.fg("accent", "🏷  Next new agent: ")}${th.bold(nextName.slice(0, 60))}${th.fg("dim", " · ctrl+r to change")}`,
		]);
	}
	if (!t) return ctx.ui.setWidget("inbox-reply", undefined);
	const cancel = th.fg("dim", " · esc to cancel");
	const nextDir = getNextAgentDir();
	const named =
		t.kind === "new"
			? nextName
				? `${th.fg("dim", " · named ")}${th.bold(nextName.slice(0, 50))}`
				: th.fg("dim", " · ctrl+r to name it")
			: "";
	const dir =
		t.kind === "new"
			? nextDir
				? `${th.fg("dim", " · dir ")}${th.bold(prettyDir(nextDir).slice(0, 50))}`
				: th.fg("dim", " · ctrl+w to change dir")
			: "";
	const group = t.kind === "new"
		? ` · group ${groupLabel(readGroups(), t.groupId ?? "ungrouped")}` +
			" · Ctrl+G to change group"
		: "";
	const text =
		t.kind === "new"
			? th.fg(
					"accent",
					"＋ Your next message starts a new background agent",
				) +
				th.fg(
					"dim",
					` · ${shortCwd(nextDir ?? t.cwd)}` +
						` · ${t.model ?? "default model"}`,
				) +
				named +
				dir +
				group
			: `${th.fg("accent", "↪ Your next message goes to ")}${th.bold(th.fg(nameColor(t.id), t.title.slice(0, 50)))}${th.fg(
					"dim",
					` · ${t.model ? `${t.model} (changed)` : (t.agentModel ?? "its current model")}${isRunning(getAgent(t.id)) ? " · queued: it's working" : ""}`,
				)}`;
	// Factory form so we capture the TUI: the esc handler needs to know whether pi's editor has focus.
	ctx.ui.setWidget("inbox-reply", (tui) => {
		(globalThis as any).__piInboxTui = tui;
		return new Text(text + cancel, 1, 0);
	});
}
/** The active TUI, including when no reply widget has captured it. */
function activeInboxTui(ctx?: ExtensionContext): TUI | undefined {
	const global = globalThis as any;
	return (
		global.__piInboxTui ??
		global[Symbol.for("pi.inbox.tui")] ??
		(ctx?.ui as any)?.tui
	) as TUI | undefined;
}

interface BookmarkTui extends TUI {
	readonly mode: "fullscreen";
	readonly viewportTop: number;
	scrollBy(lines: number): void;
	flash?(message: string, durationMs?: number): void;
}

function bookmarkTui(tui: TUI | undefined): BookmarkTui | undefined {
	const candidate = tui as Partial<BookmarkTui> | undefined;
	return candidate?.mode === "fullscreen" &&
		typeof candidate.viewportTop === "number" &&
		typeof candidate.scrollBy === "function"
		? (candidate as BookmarkTui)
		: undefined;
}

/** Remember the transcript row visible before the user leaves this session. */
function rememberScrollBookmark(
	sessionId: string,
	tui: TUI | undefined,
): boolean {
	const viewport = bookmarkTui(tui);
	if (!viewport) return false;
	const top = Math.max(0, Math.floor(viewport.viewportTop));
	const width = Math.max(1, viewport.terminal.columns);
	const previous = loadStore().sessions[sessionId]?.scrollBookmark;
	if (previous?.top === top && previous.width === width) return true;
	updateMeta(sessionId, (meta) => {
		meta.scrollBookmark = { top, width, savedAt: Date.now() };
	});
	return true;
}

/** Jump the session on screen back to its last remembered transcript row. */
function restoreScrollBookmark(ctx: ExtensionContext): void {
	const tui = activeInboxTui(ctx);
	const viewport = bookmarkTui(tui);
	if (!viewport) {
		ctx.ui.notify(
			"Scroll bookmarks require fullscreen TUI mode.",
			"warning",
		);
		return;
	}
	const id = viewedSession(ctx).id;
	const bookmark = loadStore().sessions[id]?.scrollBookmark;
	if (!bookmark) {
		ctx.ui.notify(
			"No scroll bookmark for this session yet. Open the inbox first.",
			"info",
		);
		return;
	}
	viewport.scrollBy(bookmark.top - viewport.viewportTop);
	const message = "🔖 Returned to the last place you were reading";
	if (typeof viewport.flash === "function") viewport.flash(message);
	else ctx.ui.notify(message, "info");
}

/** Save a visit before restoring the sticky taken-over session behind it. */
function closeVisitRemembering(tui: TUI, ctx: ExtensionContext): boolean {
	const id = visitState().visit?.id;
	if (id) rememberScrollBookmark(id, tui);
	return closeVisit(tui);
}

/** The focused component if it's pi's main editor (no dialog or overlay). */
function focusedEditor(allowAutocomplete = false): any {
	const f = (activeInboxTui() as any)?.getFocusedComponent?.();
	if (
		!f ||
		typeof f.getText !== "function" ||
		typeof f.insertTextAtCursor !== "function"
	) {
		return undefined;
	}
	if (
		!allowAutocomplete &&
		typeof f.isShowingAutocomplete === "function" &&
		f.isShowingAutocomplete()
	) return undefined;
	return f;
}

/** True when pi's main editor has focus (no dialog, selector, or overlay open). */
function editorFocused(): boolean {
	return !!focusedEditor();
}

// ───────────────────────────── orchestrator mode ─────────────────────────────
// Orchestrator mode turns this window into the agent control panel. The inbox is the whole
// screen (never a pane over pi's chat view). The window sits on "home", a blank session that
// never gets a conversation, so pi never writes it to disk. Everything runs in the background:
// enter opens a session "attached" (pi's own chat view; what you type runs as a background agent,
// and the view reloads from disk when the run ends), so switching never aborts anything. `t` /
// /takeover makes a session run here like plain pi; leaving it mid-run hands the run back to a
// background agent. ctrl+q jumps to the agent that finished last, `h` returns home. State lives on
// globalThis because the extension is re-instantiated on every session switch.

/**
 * What a foreign-run observation means. Split out from the watcher so the
 * transition logic can be tested without a TUI: only the two edges matter —
 * a run starting (show a badge) and a run ending (reload the transcript).
 * Steady state must be silent, or the 5s tick would reload on every pass.
 */
export function foreignRunMove(
	wasActive: boolean,
	isActive: boolean,
): "none" | "started" | "finished" {
	if (isActive) return wasActive ? "none" : "started";
	return wasActive ? "finished" : "none";
}

interface ModeState {
	on: boolean;
	flagApplied: boolean;
	inLoop: boolean;
	/** Sessions taken over: they run in this window like plain pi. Every other session is "attached". */
	takenOver: Set<string>;
	/** Take over as soon as the background run finishes (`t` on a working agent). */
	takeoverWhenDone: Set<string>;
	/** Attached sessions whose on-screen transcript is behind the file (a run ended while the orchestrator was up). */
	stale: Set<string>;
	/** Attached sessions we saw running, so we know when to reload the transcript. */
	wasRunning: Set<string>;
	/** Attached sessions to reload between two queued runs (their next run is held until then). */
	betweenRuns: Set<string>;
	/** A new agent started from home: shown in pi's chat view, and opened attached once its session file exists. */
	openWhenReady?: string;
	/** The takeover-completion switch in refreshCurrent is in flight for this session id. */
	takeoverSwitch?: string;
	/** The next blank session is home for typing a new agent's prompt: don't cover it with the orchestrator. */
	skipReopen?: boolean;
	/** Id of the agent whose finish notification came last: ctrl+q jumps there, once. */
	lastFinished?: string;
	/** Id the next inbox open should land on instead of painting the list (ctrl+q). */
	jumpTo?: string;
	/**
	 * Last foreign-run state seen per session id: true while another pi process
	 * is driving that session. The edge drives the "running in another pi" badge;
	 * reloading is left to `/resync`, which the user runs on demand.
	 */
	foreignRun?: Map<string, boolean>;
}
/**
 * Is any of these live records a FOREIGN run of the session?
 *
 * Deliberately takes every record for the session, not the single newest one.
 * `readLive()` collapses to one record per session id and keeps the freshest
 * `updated`, and a window that just reloaded or opened the session stamps a
 * fresh `idle` for itself. That local `idle` then outranks a foreign `working`
 * whose last write is a few seconds older, so the badge would vanish for the
 * rest of a run the other device is still driving. Any foreign working record
 * wins over a local idle one.
 *
 * A record naming this process, or a child it spawned, is ours and never
 * foreign. `now` is injected so the staleness rule is testable.
 */
export function foreignWorkingFor(
	records: readonly LiveRecord[],
	opts: { selfPid: number; now: number },
): boolean {
	return records.some(
		(rec) =>
			rec.state === "working" &&
			rec.pid !== opts.selfPid &&
			rec.bgParent !== opts.selfPid &&
			isWriting(rec, opts.now),
	);
}

const MODE_KEY = Symbol.for("pi.inbox.mode");
/** The live-record directory watcher, kept on globalThis so /reload cannot stack one. */
const FOREIGN_WATCHER_KEY = Symbol.for("pi.inbox.foreignWatcher");
/** Pending debounce timer for the watcher burst. */
const FOREIGN_WATCH_DEBOUNCE_KEY = Symbol.for("pi.inbox.foreignWatchDebounce");
/** Agent id whose queue manager currently owns an overlay. */
const QUEUE_MANAGER_KEY = Symbol.for("pi.inbox.queueManagerOpen");
/** The TUI the inbox overlay last drew on (lets the inbox trigger a redraw when it closes). */
const INBOX_TUI_KEY = Symbol.for("pi.inbox.tui");
const modeState = (): ModeState => {
	const g = globalThis as any;
	g[MODE_KEY] ??= { on: false, flagApplied: false, inLoop: false };
	const s = g[MODE_KEY];
	s.takenOver ??= new Set();
	s.takeoverWhenDone ??= new Set();
	s.stale ??= new Set();
	s.wasRunning ??= new Set();
	s.betweenRuns ??= new Set();
	s.foreignRun ??= new Map();
	return s;
};

/** Message that resumes a run that was interrupted when a taken-over session moved to the background. */
const CONTINUE_MSG =
	"Continue where you left off. (Your previous run was interrupted when this session moved to the background; pick up from the last completed step.)";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function orchestrating(): boolean {
	return modeState().on;
}

/**
 * Terminal images (pasted screenshots, tool previews) draw over overlays: pi-tui's
 * compositeTuiLine returns a base line untouched when it holds an image escape, so the image row
 * wins over the overlay. Patched once per TUI:
 *  - while the inbox is open (full-screen or centered pane), every image line renders blank, so no
 *    image can poke through or bleed into the pane;
 *  - any other overlay spanning the full width composites onto a blank line instead (nothing of the
 *    base line would be visible anyway).
 * Closing the overlay changes those rows back, so the differential renderer re-emits the images
 * (the inbox also requests a render on close).
 */
const IMAGE_PATCH_KEY = Symbol.for("pi.inbox.imageOverlayPatch");
const isImageLine = (line: string) => line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
function coverImagesUnderOverlays(tui: TUI): void {
	const t = tui as any;
	if (t[IMAGE_PATCH_KEY]) return;
	t[IMAGE_PATCH_KEY] = true;
	if (typeof t.compositeOverlays === "function") {
		const origOverlays = t.compositeOverlays.bind(t);
		t.compositeOverlays = (lines: string[], w: number, h: number) =>
			origOverlays(modeState().inLoop ? lines.map((l) => (isImageLine(l) ? "" : l)) : lines, w, h);
	}
	if (typeof t.compositeLineAt === "function") {
		const origLine = t.compositeLineAt.bind(t);
		t.compositeLineAt = (base: string, overlay: string, startCol: number, overlayWidth: number, totalWidth: number) =>
			origLine(startCol <= 0 && overlayWidth >= totalWidth && isImageLine(base) ? "" : base, overlay, startCol, overlayWidth, totalWidth);
	}
}

/** Overlay geometry: full screen in orchestrator mode, a centered pane otherwise. */
function overlayOpts(paneWidth: `${number}%` = "94%"): OverlayOptions {
	return orchestrating()
		? {
				width: "100%",
				maxHeight: "100%",
				anchor: "top-left" as const,
				margin: 0,
			}
		: { width: paneWidth, maxHeight: "92%", anchor: "center" as const };
}

/** Reopen the inbox once the current command/handler has returned (commands need a fresh command context). */
function reopenInbox(send: (t: string, o: { expandPromptTemplates: boolean }) => Promise<void> | void) {
	setTimeout(() => void Promise.resolve(send("/inbox", { expandPromptTemplates: true })).catch(() => {}), 50);
}

/** Home = a session with no conversation yet (the blank session the orchestrator sits on). */
function isHome(ctx: ExtensionContext): boolean {
	return !ctx.sessionManager
		.getBranch()
		.some((e: any) => e?.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant"));
}

/**
 * Orchestrator: an "attached" session is shown in pi's own chat view, but everything you send
 * runs as a background agent, so you can switch away at any time without aborting it.
 * A "taken over" session runs right here, like plain pi.
 */
function isAttached(ctx: ExtensionContext): boolean {
	return (
		orchestrating() &&
		!isHome(ctx) &&
		!modeState().takenOver.has(ctx.sessionManager.getSessionId())
	);
}

/** The window's real foreground session is the sticky taken-over main. */
function isStickyMain(ctx: ExtensionContext): boolean {
	return (
		orchestrating() &&
		modeState().takenOver.has(ctx.sessionManager.getSessionId())
	);
}

/** Shared queue target for /queue and the native dequeue-key interceptor. */
function queueTargetId(ctx: ExtensionContext): string | undefined {
	if (isVisiting()) return visitState().visit!.id;
	if (isAttached(ctx)) return ctx.sessionManager.getSessionId();
	if (orchestrating() && (isHome(ctx) || isStickyMain(ctx))) {
		return modeState().openWhenReady;
	}
	return undefined;
}

/** Attached and its background run is still going (the on-screen transcript is a snapshot). */
function attachedBusy(ctx: ExtensionContext): boolean {
	return (
		isAttached(ctx) &&
		isRunning(getAgent(ctx.sessionManager.getSessionId()))
	);
}

/** The only special mode banner: identify the main session as taken over. */
function showModeWidget(ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	const id = ctx.sessionManager.getSessionId();
	if (
		!orchestrating() ||
		isHome(ctx) ||
		isVisiting() ||
		!modeState().takenOver.has(id)
	) {
		return ctx.ui.setWidget("inbox-mode", undefined);
	}
	ctx.ui.setWidget("inbox-mode", [
		ctx.ui.theme.bold(
			ctx.ui.theme.fg("warning", "Orchestrator - taken over"),
		),
	]);
}

// ───────────────────── live streaming (attached runs) ─────────────────────
//
// While a background run is going on the attached session, its transcript streams INTO the
// chat container itself — appended after the snapshot pi loaded from disk, inside the scrollable
// document (fullscreen ScrollView / terminal scrollback in regular mode), NOT in the widget dock
// (which sits fixed at the bottom of the screen and would eat the transcript as it grew).
// The stream renders with pi's own message components (UserMessageComponent,
// AssistantMessageComponent, ToolExecutionComponent), so a running agent looks exactly like a
// foreground one: content grows downward, and scrolling is pi's own. When the run ends,
// refreshCurrent() reloads the real transcript from the session file and the stream is removed —
// same content, no duplicates.

const LIVE_STREAM_COMPONENT_KEY = Symbol.for(
	"pi.inbox.liveStreamComponent",
);

/** A cached message rendering: rebuilt only when its message's rev changes (a rev is bumped on
 * every delta), so each streamed token rebuilds exactly one assistant component — the rest render
 * from their own caches. Tool rows live inside the same cached entry: a ToolExecutionComponent
 * per call, updated in place for partial results. */
class LiveMsgCache {
	entry?: {
		source: any;
		rev: number;
		hideThinkingBlock: boolean;
		parts: any[];
		tools: Array<{
			id: string;
			args: any;
			result: any;
		}>;
	};

	get(
		m: any,
		md: any,
		th: Theme,
		tui: TUI,
		hideThinkingBlock: boolean,
	): any[] {
		if (
			this.entry &&
			this.entry.source === m &&
			this.entry.hideThinkingBlock === hideThinkingBlock
		) {
			const tools = m.tools ?? [];
			const sameTools =
				this.entry.tools.length === tools.length &&
				this.entry.tools.every((t, i) => t.id === tools[i]?.id);
			if (sameTools) {
				if (this.entry.rev !== m.rev && m.role === "assistant") {
					const first = this.entry.parts[0];
					first?.updateContent?.(m.message, true);
					for (let i = 0; i < tools.length; i++) {
						const tool = tools[i];
						const previous = this.entry.tools[i];
						const component = this.entry.parts[i + 1];
						if (tool.args !== previous.args) {
							component?.updateArgs?.(tool.args);
						}
						if (tool.result !== previous.result && tool.result) {
							component?.updateResult?.(tool.result);
						}
					}
					this.entry.rev = m.rev;
					this.entry.tools = tools.map((t: any) => ({
						id: t.id,
						args: t.args,
						result: t.result,
					}));
				}
				return this.entry.parts;
			}
		}
		const parts: any[] = [];
		if (m.role === "user") {
			const sb = parseSkillBlock(m.text ?? "");
			parts.push(
				sb
					? new SkillLine(th, sb.name ?? "skill", sb.userMessage)
					: new UserMessageComponent(m.text ?? "", md, 0),
			);
		} else {
			parts.push(
				new AssistantMessageComponent(
					m.message,
					hideThinkingBlock,
					md,
					"Thinking…",
					0,
				),
			);
			for (const t of m.tools ?? []) {
				const tc = new ToolExecutionComponent(
					t.name,
					t.id,
					t.args,
					{ showImages: false },
					{},
					tui,
					"",
				);
				if (t.result) tc.updateResult(t.result);
				parts.push(tc);
			}
		}
		this.entry = {
			source: m,
			rev: m.rev,
			hideThinkingBlock,
			parts,
			tools: (m.tools ?? []).map((t: any) => ({
				id: t.id,
				args: t.args,
				result: t.result,
			})),
		};
		return parts;
	}
}

/** The live stream (exported for tests). One container per message, appended to the chat
 * container after the loaded snapshot. Self-syncing — render() diffs the agent's liveRun by
 * message rev and only rebuilds the message that moved (its tools update in place). No scroll
 * logic here: the stream lives in the scrollable document, so pi's own ScrollView (fullscreen)
 * or the terminal scrollback (regular mode) does all of it, exactly like the transcript. */
export class LiveStreamComponent extends Container {
	readonly [LIVE_STREAM_COMPONENT_KEY] = true;
	readonly cacheVersion = 6;
	private cache: LiveMsgCache[] = [];
	private syncedRun?: object;
	private syncedKey = "";

	constructor(
		private tui: TUI,
		private theme: Theme,
		private target: () => string,
		private hideThinkingBlock: boolean,
		private promptInSnapshot: boolean,
	) {
		super();
	}

	setViewOptions(
		hideThinkingBlock: boolean,
		promptInSnapshot: boolean,
	): void {
		if (
			hideThinkingBlock === this.hideThinkingBlock &&
			promptInSnapshot === this.promptInSnapshot
		) {
			return;
		}
		this.hideThinkingBlock = hideThinkingBlock;
		this.promptInSnapshot = promptInSnapshot;
		this.syncedKey = "";
	}

	agentId(): string {
		return this.target();
	}

	/** Rebuild the child list when anything changed. Unchanged messages reuse their components. */
	private sync(): boolean {
		const a = getAgent(this.target());
		const run = a?.liveRun;
		const msgs = run?.msgs ?? [];
		if (run !== this.syncedRun) {
			// Revisions restart at one for every queued run. Reusing the prior
			// run's cache would render its prompt until the transcript reloads.
			this.syncedRun = run;
			this.syncedKey = "";
			this.cache = [];
		}
		const lastRev = msgs.length
			? `${msgs.length}:${msgs[msgs.length - 1].rev}`
			: "0";
		const key = lastRev;
		if (key === this.syncedKey) return false;
		this.syncedKey = key;

		while (this.cache.length < msgs.length) this.cache.push(new LiveMsgCache());
		this.cache.length = msgs.length;
		const md = getMarkdownTheme();
		const th = this.theme;
		const next: any[] = [];
		const start =
			this.promptInSnapshot && msgs[0]?.role === "user" ? 1 : 0;
		for (let i = start; i < msgs.length; i++) {
			if (i > start && msgs[i].role === "user") {
				next.push(new Spacer(1));
			}
			next.push(
				...this.cache[i].get(
					msgs[i],
					md,
					th,
					this.tui,
					this.hideThinkingBlock,
				),
			);
		}
		this.children = next;
		return true;
	}

	render(width: number): string[] {
		this.sync();
		return super.render(width);
	}

	invalidate(): void {
		this.syncedKey = "";
		super.invalidate();
	}
	dispose(): void {}
}

/** One-line skill invocation hint (collapsible rendering isn't needed mid-run). */
class SkillLine {
	constructor(
		private theme: Theme,
		private skill: string,
		private rest?: string,
	) {}
	invalidate(): void {}
	render(_width: number): string[] {
		const th = this.theme;
		const rest = (this.rest ?? "").replace(/\s+/g, " ").slice(0, 100);
		return [th.fg("accent", `⚡ ${this.skill}${rest ? ` · ${rest}` : ""}`)];
	}
}

/**
 * The chat container the stream appends to: the transcript document pi scrolls. Children of the
 * TUI are the mount roots; in both modes the document container is first and its chat container
 * is its last child (interactive-mode mounts documentContainer with header + resources + chat).
 */
function chatContainer(tui: TUI): any | undefined {
	const doc = tui?.children?.[0] as any;
	const chat = doc?.children?.[doc.children.length - 1];
	return Array.isArray(chat?.children) ? chat : undefined;
}

let thinkingVisibilityCache:
	| { key: string; checkedAt: number; hidden: boolean }
	| undefined;

/** Read Pi's effective global/project setting, with a short streaming cache. */
function thinkingBlocksHidden(ctx: ExtensionContext): boolean {
	const trusted = ctx.isProjectTrusted();
	const key = `${ctx.cwd}\0${trusted}`;
	const now = Date.now();
	if (
		thinkingVisibilityCache?.key === key &&
		now - thinkingVisibilityCache.checkedAt < 500
	) {
		return thinkingVisibilityCache.hidden;
	}
	let hidden = false;
	try {
		hidden = SettingsManager.create(ctx.cwd, AGENT_DIR, {
			projectTrusted: trusted,
		}).getHideThinkingBlock();
	} catch {
		// Match Pi's default if settings cannot be read.
	}
	thinkingVisibilityCache = { key, checkedAt: now, hidden };
	return hidden;
}

/**
 * Remove the persisted prefix of the in-flight run from Pi's snapshot. The
 * live component owns the whole current run so leaving and returning does not
 * mix native snapshot components with reconstructed streaming components.
 */
function removeCurrentRunSnapshot(chat: any, a: BgAgent): void {
	if (!a.runPrompt) return;
	const named = (child: any, ctor: any, name: string) =>
		child instanceof ctor || child?.constructor?.name === name;
	const isUser = (child: any) =>
		named(child, UserMessageComponent, "UserMessageComponent");
	const isSkill = (child: any) =>
		named(
			child,
			SkillInvocationMessageComponent,
			"SkillInvocationMessageComponent",
		);
	const expected = cleanTitle(a.runPrompt);
	let start = -1;
	for (let i = chat.children.length - 1; i >= 0; i--) {
		const child = chat.children[i] as any;
		if (isUser(child) && cleanTitle(child.text ?? "") === expected) {
			start = i;
			break;
		}
		if (isSkill(child)) {
			const block = child.skillBlock;
			const text = block?.userMessage || `⚡${block?.name ?? "skill"}`;
			if (cleanTitle(text) === expected) {
				start = i;
				break;
			}
		}
	}
	if (start < 0) return;
	for (let i = start - 1; i >= 0; i--) {
		const child = chat.children[i] as any;
		if (named(child, Spacer, "Spacer")) {
			start = i;
			continue;
		}
		if (isSkill(child)) start = i;
		break;
	}
	for (let i = chat.children.length - 1; i >= start; i--) {
		const child = chat.children[i] as any;
		if (
			named(child, Spacer, "Spacer") ||
			isUser(child) ||
			isSkill(child) ||
			named(
				child,
				AssistantMessageComponent,
				"AssistantMessageComponent",
			) ||
			named(
				child,
				ToolExecutionComponent,
				"ToolExecutionComponent",
			)
		) {
			chat.children.splice(i, 1);
			child.dispose?.();
		}
	}
}

/** Remove live-stream mounts left behind by this or an older extension load. */
function removeStaleLiveStreams(
	chat: any,
	keep?: LiveStreamComponent,
): void {
	for (let i = chat.children.length - 1; i >= 0; i--) {
		const child = chat.children[i] as any;
		if (child === keep) continue;
		const marked = child?.[LIVE_STREAM_COMPONENT_KEY] === true;
		const legacy =
			child?.constructor?.name === "LiveStreamComponent" &&
			typeof child.agentId === "function";
		if (!marked && !legacy) continue;
		chat.children.splice(i, 1);
		child.dispose?.();
	}
}

/** Show immediate send feedback while a new session is being created. */
function showStartingPrompt(
	ctx: ExtensionContext,
	a: BgAgent | undefined,
): void {
	if (!ctx.hasUI || !a?.runPrompt) return;
	const prompt = a.runPrompt;
	ctx.ui.setWidget("inbox-live", () =>
		new UserMessageComponent(prompt, getMarkdownTheme(), 0),
	);
}

/**
 * The reason an attached agent's queued message has not started, in words.
 *
 * "waiting for a free agent slot" used to be shown for every case, including a
 * run held by another live process -- which capacity cannot fix, and which made
 * the window look capacity-blocked when it was not. See `queueReason` in
 * lib/inbox-agents.ts for the three cases.
 */
function queuedWhy(id: string): string {
	const why = queueReason(id);
	if (why === "slot") return "waiting for a free agent slot";
	if (why === "writer") return "another pi is running it";
	if (why === "running") return "after this run";
	// Nothing is blocking it: the next pump will start it on its own.
	return "starting…";
}

/** Live stream for an attached session while its background run is going. */
function showLiveStream(ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	// While a visit is mounted, the chat container's methods are interposed and its
	// children are the VisitView — the visit renders the visited session's live run
	// itself. Mounting a stream here would target the hidden main's stash.
	if (isVisiting()) {
		const G = globalThis as any;
		unmountLiveStream(ctx, G);
		const a = visitAgent();
		if (!a || !isRunning(a)) return;
		// Same compact status the normal attached view uses — no visit-specific UI.
		const th = ctx.ui.theme;
		const status: string[] = [
			th.fg(
				"accent",
				a.proc
					? "⟳ working in the background"
					: a.hold
						? "↻ loading the last turn…"
						: `⏸ queued (${queuedWhy(a.id)})`,
			),
		];
		if (a.pending.length) {
			const queueKey =
				getKeybindings().getKeys("app.message.dequeue").join("/") ||
				"alt+up";
			status.push(
				th.fg(
					"warning",
					`⏳ ${a.pending.length} message(s) queued · ${queueKey} or /queue to manage`,
				),
			);
		}
		return ctx.ui.setWidget("inbox-live", status);
	}
	const a = isAttached(ctx)
		? getAgent(ctx.sessionManager.getSessionId())
		: undefined;
	const G = globalThis as any;
	const tui = activeInboxTui(ctx);
	if (tui) G.__piInboxTui = tui;
	const chat = tui ? chatContainer(tui) : undefined;
	if (!a || !isRunning(a) || !tui || !chat) {
		return unmountLiveStream(ctx, G);
	}
	const hideThinkingBlock = thinkingBlocksHidden(ctx);
	removeCurrentRunSnapshot(chat, a);
	const promptInSnapshot = false;
	// The stream is one child of the chat container, appended after the snapshot. One stable
	// instance per agent: its per-message cache survives re-mounts, which happen whenever pi
	// rebuilds the chat (session switch, compaction) — detect a lost mount and re-append.
	let stream = G[LIVE_STREAM_KEY] as LiveStreamComponent | undefined;
	if (
		!stream ||
		stream.agentId() !== a.id ||
		typeof stream.setViewOptions !== "function" ||
		stream.cacheVersion !== 6
	) {
		stream = new LiveStreamComponent(
			tui,
			ctx.ui.theme,
			() => a.id,
			hideThinkingBlock,
			promptInSnapshot,
		);
		G[LIVE_STREAM_KEY] = stream;
	} else {
		stream.setViewOptions(hideThinkingBlock, promptInSnapshot);
	}
	removeStaleLiveStreams(chat, stream);
	if (stream !== chat.children[chat.children.length - 1]) {
		// Drop a previous run's stream (a different agent's) before appending this one.
		const i = chat.children.indexOf(stream);
		if (i !== -1) chat.children.splice(i, 1);
		chat.addChild(stream);
	}
	// The dock carries only what the transcript stream can't: the run's state and your queued
	// input. No activity echo (the stream shows the work itself), no duplicated content. pi caps
	// string widgets at 10 lines; this is 1–2.
	const th = ctx.ui.theme;
	const status: string[] = [
		th.fg("accent", a.proc ? "⟳ working in the background" : a.hold ? "↻ loading the last turn…" : `⏸ queued (${queuedWhy(a.id)})`),
	];
	if (a.pending.length) {
		const count = `${a.pending.length} message(s) queued`;
		const queueKey =
			getKeybindings().getKeys("app.message.dequeue").join("/") ||
			"alt+up";
		status.push(
			th.fg("warning", `⏳ ${count} · ${queueKey} or /queue to manage`),
		);
	}
	ctx.ui.setWidget("inbox-live", status);
	// Re-render on agent updates; render()'s sync() detects what changed via its key and rebuilds
	// only the message whose rev moved (the per-message cache makes deltas cheap).
	if (!G[LIVE_STREAM_LISTENER]) {
		G[LIVE_STREAM_LISTENER] = onAgentEvent(() => {
			activeInboxTui()?.requestRender?.();
		});
	}
}

function unmountLiveStream(ctx: ExtensionContext, G: any) {
	const tui = activeInboxTui(ctx);
	const chat = tui ? chatContainer(tui) : undefined;
	if (chat) removeStaleLiveStreams(chat);
	G[LIVE_STREAM_KEY] = undefined;
	G[LIVE_STREAM_LISTENER]?.();
	G[LIVE_STREAM_LISTENER] = undefined;
	ctx.ui.setWidget("inbox-live", undefined);
}
const LIVE_STREAM_KEY = Symbol.for("pi.inbox.liveStream");
const LIVE_STREAM_LISTENER = Symbol.for("pi.inbox.liveStreamListener");

/**
 * Why a reply can't be sent to this session in the background (undefined = OK).
 *
 * Only one case is genuinely impossible: the session this window is holding in
 * its own chat view, where the editor already is the right place to type. A
 * session some OTHER pi has open is not a block -- open is not writing. If that
 * pi is actively working it, the message queues and the spawn chokepoint in
 * `run()` enforces the single writer; if it is merely sitting open, the run
 * just starts. Blocking on presence is what made an ordinary open session read
 * as un-repliable.
 */
function sendBlockedReason(id: string, file: string | undefined, ctx: ExtensionContext): string | undefined {
	const currentFile = ctx.sessionManager.getSessionFile();
	if (id === ctx.sessionManager.getSessionId() || (file && file === currentFile))
		return "That's your current session — just type in the editor.";
	return undefined;
}

/** Ping when a background agent finishes, honoring ~/.pi/agent/notify.json (sound settings). */
function playSound(failed: boolean) {
	let cfg: any = {};
	try {
		cfg = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, "notify.json"), "utf-8"));
	} catch {
		// defaults
	}
	if (cfg.enabled === false || cfg.soundEnabled === false) return;
	const name = (failed ? cfg.errorSound : cfg.sound) || (failed ? "Basso" : "Glass");
	const file = name.includes("/") ? name : `/System/Library/Sounds/${name}.aiff`;
	try {
		const p = spawn("afplay", [file], { stdio: "ignore" });
		p.on("error", () => {});
		p.unref();
	} catch {
		// no sound, no problem
	}
}

// ───────────────────────────── extension ─────────────────────────────

export default function (pi: ExtensionAPI) {
	registerLoadedExtension("inbox");
	// Register before installAgentChildHooks removes the child marker.
	installBackgroundMcpAutoApproval(pi);
	// no-op unless this pi IS a background agent; applies renames requested from a pi window
	installAgentChildHooks((name) => pi.setSessionName(name));

	// ctrl+r (registered by the rename-chat extension) asks here first: on orchestrator home, or
	// while a new-agent prompt is pending, it names that new agent instead of this session.
	(globalThis as any)[Symbol.for("pi.inbox.rename-target")] = (
		ctx: ExtensionContext,
	) => {
		const t = getReplyTarget();
		if (t?.kind === "agent") return undefined;
		const visit = visitState().visit;
		if (t?.kind !== "new" && visit) {
			return {
				label: "Rename session",
				current: getAgent(visit.id)?.title ?? visit.title,
				apply: (name: string) => {
					// The box refuses an empty submit (auto-title is ctrl+s inside it), so
					// a name always arrives here. The old cleanTitle fallback is gone: it
					// rejected any sentence over 12 words, so "empty" silently failed for
					// most real openings instead of titling the session.
					const title = name.replace(/[\r\n]+/g, " ").trim().slice(0, 200);
					if (!title) return undefined;
					if (getAgent(visit.id)) renameAgent(visit.id, title);
					else SessionManager.open(visit.file).appendSessionInfo(title);
					visit.title = title;
					return `Session renamed: ${title}`;
				},
			};
		}
		const home = orchestrating() && isHome(ctx);
		const pendingId = home ? modeState().openWhenReady : undefined;
		const pending = pendingId ? getAgent(pendingId) : undefined;
		if (t?.kind !== "new" && pending) {
			return {
				label: "Rename the new agent",
				current: pending.title,
				apply: (name: string) => {
					if (!name) return undefined;
					renameAgent(pending.id, name);
					showLiveStream(ctx);
					return `New agent renamed: ${name}`;
				},
			};
		}
		if (t?.kind !== "new" && !home) return undefined;
		return {
			label: "Name the new agent",
			current: getNextAgentName(),
			apply: (name: string) => {
				setNextAgentName(name);
				// the reply banner shows the name; no notify (it'd be a permanent chat line)
				showReplyWidget(ctx);
				return undefined;
			},
		};
	};
	installHangupGuard();
	const uiState: UIState = { view: "inbox", query: "" };
	let rowCache: Row[] = [];

	/**
	 * Text prompt for `ctrl+r` / `/rename`, pre-filled with the current name (↑ restores it).
	 * In orchestrator mode this also keeps the prompt full-screen instead of dropping back to the
	 * chat view; the non-TUI fallback keeps the plain dialog.
	 */
	async function promptRename(
		ctx: ExtensionContext,
		opts: { title: string; detail: string; current: string; onSuggest?: () => Promise<string | undefined> },
	): Promise<string | undefined> {
		if (ctx.mode !== "tui" || !ctx.hasUI)
			return ctx.ui.input(opts.title, opts.current);
		return ctx.ui.custom<string | undefined>(
			(tui, theme, _kb, done) => (
				coverImagesUnderOverlays(tui),
				new RenamePromptComponent(
					tui,
					theme,
					done,
					opts.title,
					opts.detail,
					opts.current,
					opts.onSuggest,
				)
			),
			{ overlay: true, overlayOptions: overlayOpts() },
		);
	}

	// ctrl+r / `/rename` in a pi window ask here for their box (see rename-chat), so the name starts
	// filled in rather than in a placeholder.
	(globalThis as any)[Symbol.for("pi.inbox.rename-prompt")] = (
		ctx: ExtensionContext,
		opts: { title: string; current: string; onSuggest?: () => Promise<string | undefined> },
	) =>
		promptRename(ctx, {
			title: opts.title,
			detail: `Current: ${opts.current || "(none)"}`,
			current: opts.current,
			onSuggest: opts.onSuggest,
		});

	async function pickGroup(
		ctx: ExtensionContext,
		mode: GroupPickerMode,
		initial: GroupScope,
	): Promise<GroupScope | undefined> {
		if (ctx.mode !== "tui") return undefined;
		try {
			for (;;) {
				const store = inboxGroups.load();
				const inboxStore = loadStore();
				const headers = scanHeaders();
				const allExistingIds = new Set(headers.map((h) => h.id));
				for (const a of listAgents()) allExistingIds.add(a.id);
				const activeIds = new Set<string>();
				for (const id of allExistingIds) {
					if (!inboxStore.sessions[id]?.archivedAt) activeIds.add(id);
				}
				const counts = countGroupSessions(
					store.groups, store.sessions, activeIds, allExistingIds,
				);
				const result = await ctx.ui.custom<GroupSelection>(
					(tui, theme, kb, done) => {
						coverImagesUnderOverlays(tui);
						const selector = new GroupSelector(
							tui, theme, kb, done, store.groups, mode, {
								toggle: (id) => inboxGroups.toggleTemplate(id),
								save: (id, text) => inboxGroups.saveTemplate(id, text),
								setDefault: (id) => inboxGroups.setDefaultGroup(id),
								autocomplete: () => promptAutocomplete(ctx.ui),
							}, initial, defaultGroup(store)?.id, counts,
						);
						// Claim scoped Ctrl keys before Pi's global shortcuts
						// (e.g. thinking toggle and rename-chat) can take them.
						const unsubscribe = ctx.ui.onTerminalInput((data) => {
							if (!isGroupShortcut(data)) return undefined;
							selector.handleInput(data);
							return { consume: true };
						});
						selector.onDispose = unsubscribe;
						return selector;
					},
					{ overlay: true, overlayOptions: overlayOpts() },
				);
				if (!result) return undefined;
				if (result.action === "select") return result.scope;
				if (result.action === "create") {
					const name = await ctx.ui.input("Create inbox group");
					if (name === undefined) continue;
					try {
						initial = (await inboxGroups.create(name)).id;
					} catch (error) {
						ctx.ui.notify(String(error), "warning");
					}
					continue;
				}
				const group = inboxGroups.load().groups.find(
					(group) => group.id === result.id,
				);
				if (!group) continue;
				initial = group.id;
				if (result.action === "rename") {
					const name = await ctx.ui.input("Rename inbox group", group.name);
					if (name !== undefined) {
						try {
							await inboxGroups.rename(group.id, name);
						} catch (error) {
							ctx.ui.notify(String(error), "warning");
						}
					}
				} else if (result.action === "delete") {
					if (await ask(ctx, `Delete group "${group.name}"?`,
						"Sessions will become Ungrouped. " +
						"Nothing is stopped or deleted.")) {
						await inboxGroups.remove(group.id);
						initial = "ungrouped";
					}
				}
			}
		} catch (error) {
			ctx.ui.notify(`Groups: ${String(error)}`, "error");
			return undefined;
		}
	}

	async function selectGroupView(ctx: ExtensionContext) {
		const scope = await pickGroup(ctx, "view", groupView());
		if (scope === undefined) return;
		(globalThis as any)[GROUP_VIEW_KEY] = scope;
		uiState.selectedId = undefined;
	}

	async function chooseDefaultGroup(ctx: ExtensionContext) {
		const current = defaultGroup(readGroups())?.id ?? "ungrouped";
		const scope = await pickGroup(ctx, "default", current);
		if (scope === undefined) return;
		try {
			await inboxGroups.setDefaultGroup(
				scope === "ungrouped" ? undefined : scope,
			);
		} catch (error) {
			ctx.ui.notify(`Default group: ${String(error)}`, "error");
		}
	}

	/** One-off: the group the NEXT new agent joins (F in the inbox list). */
	async function chooseNextGroup(ctx: ExtensionContext) {
		const preset = getNextAgentGroup();
		const initial = preset ?? newAgentGroup() ?? "ungrouped";
		const scope = await pickGroup(ctx, "next", initial);
		if (scope === undefined) return;
		setNextAgentGroup(scope);
		if (scope === "ungrouped")
			ctx.ui.notify("Next new agent will be Ungrouped (one-off)", "info");
		else
			ctx.ui.notify(`Next new agent goes to ${groupLabel(readGroups(), scope)} (one-off)`, "info");
	}

	async function moveToGroup(ctx: ExtensionContext, id: string) {
		const current = sessionGroup(readGroups(), id)?.id ?? "ungrouped";
		const scope = await pickGroup(ctx, "assign", current);
		if (scope === undefined) return;
		try {
			await inboxGroups.assign(id, scope === "ungrouped" ? undefined : scope);
			refreshFooter(ctx);
		} catch (error) {
			ctx.ui.notify(`Group move failed: ${String(error)}`, "error");
		}
	}

	// The footer's first line leads with the session's group and name, with the
	// directory and branch right-aligned. The group name is read through a short
	// cache because the footer renders on every frame.
	const footerGroupName = createGroupNameReader(readGroups);

	/** Reorder the built-in footer's first line (see footer.ts). */
	const installFooter = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		const state = footerState();
		state.groupName = footerGroupName;
		state.theme = ctx.ui.theme;
		patchFooterRender(FooterComponent);
	};

	const refreshFooter = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		footerGroupName.invalidate();
		const id = viewedSession(ctx).id;
		const meta = loadStore().sessions[id] ?? {};
		const parts: string[] = [];
		if (meta.pinnedAt) parts.push(ctx.ui.theme.fg("warning", "★ pinned"));
		if (meta.archivedAt) parts.push("archived");
		if (meta.filter === "hide") parts.push("filtered");
		ctx.ui.setStatus("inbox", parts.length ? parts.join(" · ") : undefined);
	};

	pi.registerFlag("orchestrator", {
		description:
			"Start in inbox orchestrator mode: this window becomes a full-screen agent control panel (/orchestrator)",
		type: "boolean",
		default: false,
	});

	/** The session this interactive window is showing (unset in background-agent subprocesses). */
	let viewing: string | undefined;

	pi.on("session_start", async (e, ctx) => {
		// New-session replacement creates a fresh runtime with startup defaults.
		// Carry only plain data across it; never reuse the outgoing context/API.
		const inherited = G[NEW_MODEL_KEY] as
			{ file?: string; model?: string } | undefined;
		delete G[NEW_MODEL_KEY];
		if (
			ctx.mode === "tui" && e.reason === "new" && inherited &&
			inherited.file === e.previousSessionFile
		) {
			const choice = parseAgentModel(inherited.model);
			const model = choice && ctx.modelRegistry.find(
				choice.provider, choice.id,
			);
			if (choice) {
				try {
					if (!model || !await pi.setModel(model)) {
						ctx.ui.notify(
							`Couldn't inherit ${choice.provider}/${choice.id}; ` +
							"using the startup model instead.",
							"warning",
						);
					} else if (choice.thinkingLevel) {
						pi.setThinkingLevel(choice.thinkingLevel);
					}
				} catch (error) {
					ctx.ui.notify(
						`Couldn't inherit the session model: ${String(error)}`,
						"warning",
					);
				}
			}
		}
		writeLive(ctx, "idle");
		// Background agent: persist a `--model x:level` override pi applied but didn't record, so the
		// next run / any window opening this session doesn't restore a stale level (e.g. `off`).
		if (isAgentChild()) {
			try {
				recordActualThinkingLevel(
					ctx.sessionManager,
					ctx.thinkingLevel ?? pi.getThinkingLevel(),
				);
			} catch {
				// best effort
			}
		}
		// Interactive windows heartbeat their agents and adopt orphans left by closed/quit windows.
		// A run driven by another pi writing this session (an orch-web client) is only
		// visible as file state, so it is watched on disk rather than delivered as an event.
		if (ctx.mode === "tui" && !isAgentChild()) {
			// The watch is the signal; this supervisor registration stays because the
			// same interval also persists agent records and adopts orphans. Its tick
			// doubles as a slow fallback when fs.watch is unavailable.
			startAgentSupervisor(
				{ onTick: () => watchForeignRun() },
				"inbox:foreign-run",
			);
			installForeignRunWatch();
		}
		if (ctx.mode === "tui") {
			viewing = ctx.sessionManager.getSessionId();
			markRead(viewing); // opening a session counts as looking at it
		}
		installFooter(ctx);
		refreshFooter(ctx);
		const ms = modeState();
		if (!ms.flagApplied) {
			ms.flagApplied = true;
			if (pi.getFlag("orchestrator") === true && ctx.mode === "tui")
				ms.on = true;
		}
		// A real session switch while a visit was mounted (e.g. /resume used directly): the new
		// session's render writes through the chat container, so the visit's interposition must
		// go now. The visited session keeps running as a background agent, unaffected.
		if (isVisiting()) {
			const tui = activeInboxTui(ctx);
			if (tui) closeVisit(tui);
		}
		// A fork (/fork, /clone, navigate-and-fork) starts from a copy of this session, so it
		// lands in the same group. Fires only on pi's "fork" reason: /resume fires "resume",
		// and switching to an unrelated session must never steal the original's membership.
		// The source id comes from the previous session file's header (this session's own id
		// is already the fork's). Best effort: a busy group store just leaves it Ungrouped.
		if (e?.reason === "fork" && typeof e.previousSessionFile === "string") {
			const key = Symbol.for("pi.inbox.branch-name");
			const pending = G[key];
			delete G[key];
			try {
				const source = SessionManager.open(e.previousSessionFile);
				const kind =
					pending?.file === e.previousSessionFile
						? pending.kind
						: "Fork";
				pi.setSessionName(branchName(sourceName(source), kind));
			} catch {
				// A missing source must not prevent opening the new branch.
			}
			try {
				const header = readSessionHeaderLine(e.previousSessionFile);
				if (header) {
					const group = sessionGroup(readGroups(), header.id);
					if (group) {
						await inboxGroups.assign(
							ctx.sessionManager.getSessionId(),
							group.id,
						);
						refreshFooter(ctx);
					}
				}
			} catch {
				// best effort — the fork still works, just Ungrouped
			}
		}
		showModeWidget(ctx);
		// Orchestrator: whenever the window lands on a blank session (startup, hand-back, /new,
		// reload) the full-screen orchestrator comes back up, so pi's chat view never shows at home.
		const skip = ms.skipReopen;
		ms.skipReopen = false;
		if (orchestrating() && ctx.mode === "tui" && isHome(ctx) && !skip)
			reopenInbox((t, o) => pi.sendUserMessage(t, o));
	});
	pi.on("agent_start", async (_e, ctx) => {
		writeLive(ctx, "working");
		// Sending a new prompt in an archived session brings it back to the inbox.
		const id = ctx.sessionManager.getSessionId();
		const before = loadStore().sessions[id] ?? {};
		const wasArchived = !!before.archivedAt;
		const wasHidden = before.filter === "hide";
		if (wasArchived || wasHidden) {
			updateMeta(id, (m) => {
				liftManualFiling(m);
			});
			if (ctx.hasUI) {
				ctx.ui.notify(
					wasArchived
						? "📥 Session moved back to inbox (was archived)"
						: "📥 Session moved back to inbox (was filtered out)",
					"info",
				);
			}
			refreshFooter(ctx);
		}
	});
	pi.on("agent_settled", async (_e, ctx) => {
		writeLive(ctx, "idle");
		// it finished in front of you — but a manual unread (blue ») stays until you open it from the
		// inbox or leave it; it wouldn't be intentional to clear it just because it ran.
		const id = ctx.sessionManager.getSessionId();
		if (
			ctx.mode === "tui" &&
			viewedSession(ctx).id === id &&
			!manuallyUnread(id)
		) markRead(id);
	});
	pi.on("session_shutdown", async (e: any, ctx) => {
		// A deferred cache write must not be lost on the way out. This is the one
		// place it is worth paying the synchronous cost, and the session is ending
		// anyway, so nothing is waiting on the event loop.
		saveInfoCache(true);
		closeForeignRunWatch();
		// Shutdown runs only after switch cancellation checks have passed.
		// A module-local variable would be lost when extensions are reloaded
		// for the replacement runtime. Do not persist this as a global default.
		if (e.reason === "new" && ctx.mode === "tui") {
			const draft = getReplyTarget();
			G[NEW_MODEL_KEY] = {
				file: ctx.sessionManager.getSessionFile(),
				model: draft?.kind === "new" && draft.modelExplicit
					? draft.model : currentModel(ctx),
			};
		} else {
			delete G[NEW_MODEL_KEY];
		}
		// Leaving a session you were looking at: it's read — except a manual unread (`u`), which is
		// a reminder to come back: it stays unread until you actually open the session again (from
		// the inbox or by switching back). (Only interactive windows; background agent subprocesses
		// load this extension too and must not mark their own sessions read.)
		if (viewing) {
			if (!manuallyUnread(viewing)) markRead(viewing);
			else markSeen(viewing);
		}
		viewing = undefined;
		removeLive();
		// Background agents are NOT stopped on quit: they're detached and keep running; the next
		// interactive pi (or any other open window) adopts them. Stop one explicitly with /stop or `c`.
	});

	// ── background agents: footer + "finished" ping. One global listener (the extension is
	// re-instantiated on every session switch); it always talks to the latest UI context.
	const G = globalThis as any;
	pi.on("session_start", async (_e, ctx) => {
		G.__piInboxAgentsCtx = ctx;
		G.__piInboxPi = pi; // the global listener sends commands through the live extension instance
		// A session switch disposes custom overlays without necessarily resolving
		// their promises. Never let an abandoned queue manager block the new UI.
		G[QUEUE_MANAGER_KEY] = undefined;
		if (ctx.hasUI) ctx.ui.setStatus("inbox-agents", agentsSummary());
		showReplyWidget(ctx);
		const id = ctx.sessionManager.getSessionId();
		const ms = modeState();
		if (attachedBusy(ctx)) ms.wasRunning.add(id);
		else ms.wasRunning.delete(id);
		ms.stale.delete(id); // just loaded from disk
		showLiveStream(ctx);
	});
	/** Orchestrator: reload the attached session's transcript (or finish a pending takeover). */
	function scheduleRefresh(id: string) {
		const ms = modeState();
		if (ms.inLoop || G[QUEUE_MANAGER_KEY] === id) {
			// The orchestrator or queue manager owns the UI. Reloading now would
			// dispose its overlay; refresh after it closes instead.
			ms.stale.add(id);
			return;
		}
		setTimeout(() => {
			const current = modeState();
			if (current.inLoop || G[QUEUE_MANAGER_KEY] === id) {
				current.stale.add(id);
				return;
			}
			const p = (G.__piInboxPi ?? pi) as ExtensionAPI;
			void Promise.resolve(
				p.sendUserMessage("/orchestrator refresh", {
					expandPromptTemplates: true,
				}),
			).catch(() => {});
		}, 50);
	}
	// Replace (not keep) a listener left by a previous load, so /reload picks up new listener code.
	// Keyed by a version so per-session re-instantiation doesn't churn it.
	const LISTENER_VERSION = 14;
	if (G.__piInboxAgentsListenerVersion !== LISTENER_VERSION) {
		if (typeof G.__piInboxAgentsListener === "function")
			G.__piInboxAgentsListener();
		G.__piInboxAgentsListenerVersion = LISTENER_VERSION;
		G.__piInboxAgentsListener = onAgentEvent((ev) => {
			const ctx = G.__piInboxAgentsCtx as ExtensionContext | undefined;
			if (!ctx?.hasUI) return;
			try {
				const ms = modeState();
				const cur = ctx.sessionManager.getSessionId();
				const shown = viewedSession(ctx).id;
				if (getAgent(cur)?.proc) ms.betweenRuns.delete(cur); // the next run started (reload done or hold timed out)
				// A run on the session you're looking at ended, but you queued more: hold the next run and
				// reload the chat first, so the turn you just watched is in the transcript before the next one.
				if (
					ev.type === "run_end" &&
					ev.agent.id === cur &&
					isAttached(ctx) &&
					!ms.inLoop &&
					!ms.takeoverWhenDone.has(cur) &&
					!ms.betweenRuns.has(cur)
				) {
					holdAgent(cur);
					ms.betweenRuns.add(cur);
					scheduleRefresh(cur);
				} else if (
					ev.type === "run_end" &&
					ev.agent.id === cur &&
					ms.inLoop
				) {
					ms.stale.add(cur);
				}
				ctx.ui.setStatus("inbox-agents", agentsSummary());
				showReplyWidget(ctx); // "queued" vs "runs in the background" hint follows the agent's state
				// Visits share the main's context, so isAttached(ctx) is false.
				// Refresh their queue/status without reloading the hidden main.
				if (isVisiting()) {
					if (
						ev.type === "finished" &&
						ev.agent.id === shown &&
						!ms.inLoop &&
						!manuallyUnread(shown)
					)
						markRead(shown);
					showLiveStream(ctx);
					showModeWidget(ctx);
				} else if (isAttached(ctx)) {
					const running = isRunning(getAgent(cur));
					if (running) ms.wasRunning.add(cur);
					else if (ms.wasRunning.delete(cur)) {
						// you watched it finish — but a manual unread (blue ») is intentional and stays
						if (!manuallyUnread(cur)) markRead(cur);
						scheduleRefresh(cur);
					}
					showLiveStream(ctx);
					showModeWidget(ctx);
				} else if (ms.openWhenReady && isHome(ctx)) {
					// Show only the submitted prompt until the session is ready.
					// Assistant output starts after the automatic session switch.
					showStartingPrompt(ctx, getAgent(ms.openWhenReady));
				}
				if (
					ev.type === "finished" &&
					ev.agent.id === shown &&
					(isAttached(ctx) || isVisiting())
				) {
					playSound(ev.agent.state === "error"); // the reload is the notification; still ping
					return;
				}
				if (ev.type === "finished") {
					const failed = ev.agent.state === "error";
					// This is the session that notified: ctrl+q goes here next (spent once, see markRead).
					// Not for the session already on screen — there'd be nowhere to jump to.
					if (ev.agent.id !== shown) ms.lastFinished = ev.agent.id;
					ctx.ui.notify(
						failed
							? `✗ Agent failed: ${ev.agent.title.slice(0, 60)} — ctrl+q to view`
							: `◆ Agent finished: ${ev.agent.title.slice(0, 60)} — ctrl+q to view`,
						failed ? "error" : "info",
					);
					playSound(failed);
				}
			} catch {
				// stale context during a session switch; the next session_start refreshes it
			}
		});
	}

	/** "provider/model:thinking" of the foreground session, used as the default for new agents. */
	function currentModel(ctx: ExtensionContext): string | undefined {
		if (!ctx.model) return undefined;
		let level: string | undefined = ctx.thinkingLevel;
		try {
			level ??= pi.getThinkingLevel();
		} catch {
			// not available
		}
		return `${ctx.model.provider}/${ctx.model.id}${level ? `:${level}` : ""}`;
	}

	/**
	 * Pick the model a new background agent runs on. Uses this kit's
	 * digit-select picker (not `ctx.ui.select`) so `N` behaves like `ctrl+l`.
	 * The choice is only a draft value: the session model is left alone.
	 */
	async function pickModel(ctx: ExtensionContext, current: string | undefined): Promise<string | undefined> {
		if ((ctx.scopedModels ?? []).length === 0 &&
			ctx.modelRegistry.getAvailable().length === 0) return current;
		const reference = parseAgentModel(current);
		// The picker returns only the model, so the effort it chose rides along
		// through the commit callback (it starts on the window's level, or the
		// one pinned for this model in enabledModels).
		let chosen: { model: Model<Api>; effort: ThinkingLevel } | undefined;
		const selected = await openModelPicker(ctx, {
			current: reference && ctx.modelRegistry.find(
				reference.provider,
				reference.id,
			),
			// Drafts may legitimately run the window's current model.
			allowCurrent: true,
			// Start on the level this draft already carries rather than whatever
			// the window happens to be running.
			effort: reference?.thinkingLevel ?? ctx.thinkingLevel,
			commit: async (model, effort) => {
				chosen = { model, effort };
				return true;
			},
		});
		if (!selected || !chosen) return undefined;
		return `${selected.provider}/${selected.id}:${chosen.effort}`;
	}

	/** Confirm draft choices even when Pi suppresses model_select. */
	function handleReplyModelInput(
		data: string,
		ctx: ExtensionContext,
	): boolean {
		const target = getReplyTarget();
		if (!target) return false;
		const kb = getKeybindings();
		let search: string | undefined;
		if (!kb.matches(data, "app.model.select")) {
			if (
				!kb.matches(data, "tui.input.submit") &&
				!kb.matches(data, "app.message.followUp")
			) return false;
			const command = ctx.ui.getEditorText().trim().match(
				/^\/model(?:\s+(.*))?$/s,
			);
			if (!command) return false;
			search = command[1]?.trim() || undefined;
			ctx.ui.setEditorText("");
		}
		const draft = target;
		const sessionId = ctx.sessionManager.getSessionId();
		const active = () => {
			const live = (G.__piInboxAgentsCtx as ExtensionContext) ?? ctx;
			return (
				G.__piInboxPi === pi && !isVisiting() &&
				getReplyTarget() === draft &&
				live.sessionManager.getSessionId() === sessionId
			);
		};
		void select().catch((error) => {
			if (active()) {
				ctx.ui.notify(`Model selection failed: ${String(error)}`, "error");
			}
		});
		return true;

		async function select() {
			const registry = ctx.modelRegistry;
			const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
				projectTrusted: ctx.isProjectTrusted(),
			});
			const reference = parseAgentModel(
				draft.model ?? (
					draft.kind === "agent" ? draft.agentModel : currentModel(ctx)
				),
			);
			const current = reference && registry.find(
				reference.provider,
				reference.id,
			);
			// This kit's digit-select picker, not pi's stock component: the reply
			// draft's model is chosen the same way it is anywhere else.
			let selected: Model<Api> | undefined;
			// The reply widget records the level too, so it must come from the
			// dialog rather than whatever the transport happens to return.
			let chosenEffort: ThinkingLevel | undefined;
			const choices = registry.getAvailable();
			if (search) {
				const exact = choices.filter((m) =>
					m.id.toLowerCase() === search!.toLowerCase() ||
					`${m.provider}/${m.id}`.toLowerCase() === search!.toLowerCase(),
				);
				if (exact.length === 1) selected = exact[0];
			}
			if (!selected) {
				selected = await openModelPicker(ctx, {
					current,
					// Keeping the draft on the window's current model is valid.
					allowCurrent: true,
					initialQuery: search,
					// Start on the level this reply draft is already using.
					effort: reference?.thinkingLevel ?? ctx.thinkingLevel,
					commit: async (model, effort) => {
						chosenEffort = effort;
						return true;
					},
					onPersist: (model, effort) => {
						settings.setDefaultModelAndProvider(
							model.provider,
							model.id,
						);
						settings.setDefaultThinkingLevel(effort);
					},
				});
			}
			if (!selected || !active()) return;
			const p = (G.__piInboxPi ?? pi) as ExtensionAPI;
			const success = await p.setModel(selected);
			if (!active()) return;
			if (!success) {
				ctx.ui.notify(
					`No API key for ${selected.provider}/${selected.id}`,
					"warning",
				);
				return;
			}
			// Do not rely on model_select: choosing the foreground model again
			// emits no event, but must still replace a different draft choice.
			draft.model = withLevel(
				`${selected.provider}/${selected.id}`,
				chosenEffort ?? p.getThinkingLevel(),
			);
			const live = (G.__piInboxAgentsCtx as ExtensionContext) ?? ctx;
			showReplyWidget(live);
		}
	}

	/**
	 * Directory picker overlay (orchestrator: stays full-screen). undefined = cancelled.
	 * `ctx` is any ExtensionContext: the pending-dir is stored on globalThis, so the picker can be
	 * opened from a shortcut handler (which gets the base context, no command context).
	 */
	async function pickDir(ctx: ExtensionContext, opts: { title: string; base: string; initial?: string; hint?: string }): Promise<string | undefined> {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			// Non-interactive fallback: plain input dialog.
			const v = await ctx.ui.input(opts.title, opts.initial ?? "");
			return v ? expandDir(v, opts.base) : undefined;
		}
		return ctx.ui.custom<string | undefined>(
			(tui, theme, _kb, done) => (coverImagesUnderOverlays(tui), new DirPickerComponent(tui, theme, done, opts)),
			{ overlay: true, overlayOptions: overlayOpts() },
		);
	}

	async function manageQueue(
		ctx: ExtensionContext,
		explicitId?: string,
		explicitTitle?: string,
	): Promise<QueueManagerResult | undefined> {
		if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;
		const id = explicitId ?? queueTargetId(ctx);
		const agent = id ? getAgent(id) : undefined;
		if (!agent) {
			ctx.ui.notify(
				"Open an attached background-agent session to manage its queue.",
				"info",
			);
			return undefined;
		}
		const global = globalThis as any;
		if (global[QUEUE_MANAGER_KEY]) return undefined;
		global[QUEUE_MANAGER_KEY] = agent.id;
		try {
			const result = await ctx.ui.custom<QueueManagerResult>(
				(tui, theme, _kb, done) => {
					coverImagesUnderOverlays(tui);
					return new QueueManagerComponent(
						tui,
						theme,
						done,
						agent.id,
						explicitTitle ?? agent.title,
					);
				},
				{ overlay: true, overlayOptions: overlayOpts("86%") },
			);
			showLiveStream(ctx);
			showModeWidget(ctx);
			return result;
		} finally {
			if (global[QUEUE_MANAGER_KEY] === agent.id) {
				global[QUEUE_MANAGER_KEY] = undefined;
			}
			// A run may have ended while the manager owned the overlay. Reload
			// only after it closes, preserving both the manager and its lock.
			const latest = G.__piInboxAgentsCtx as
				| ExtensionContext
				| undefined;
			if (
				latest?.hasUI &&
				latest.sessionManager.getSessionId() === agent.id &&
				modeState().stale.has(agent.id) &&
				!modeState().inLoop
			) {
				scheduleRefresh(agent.id);
			}
		}
	}

	async function showHelp(ctx: ExtensionCommandContext, markdown = readReadme(), heading = "help") {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(markdown, "info");
			return;
		}
		await ctx.ui.custom<void>((tui, theme, _kb, done) => (coverImagesUnderOverlays(tui), new HelpComponent(tui, theme, () => done(), markdown, heading)), {
			overlay: true,
			overlayOptions: overlayOpts("80%"),
		});
	}

	/** Confirm that stays full-screen in orchestrator mode. */
	async function ask(
		ctx: ExtensionContext, title: string, body: string,
	): Promise<boolean> {
		if (!orchestrating() || ctx.mode !== "tui") return ctx.ui.confirm(title, body);
		const ok = await ctx.ui.custom<boolean>((tui, theme, _kb, done) => (coverImagesUnderOverlays(tui), new ConfirmComponent(tui, theme, done, title, body)), {
			overlay: true,
			overlayOptions: overlayOpts(),
		});
		return ok === true;
	}

	/** Orchestrator: full-screen prompt (new agent / reply). undefined = cancelled. */
	async function promptFullScreen(ctx: ExtensionCommandContext, info: { heading: string; detail: string; action: string }) {
		const text = await ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => (coverImagesUnderOverlays(tui), new NewAgentPromptComponent(tui, theme, done, info)), {
			overlay: true,
			overlayOptions: overlayOpts(),
		});
		return text?.trim() ? text.trim() : undefined;
	}

	/**
	 * Stop a running background agent so it can be taken over in the foreground. Returns the
	 * messages that were still queued for it (cancelAgent drops them), or undefined if it didn't exit.
	 */
	async function stopForTakeover(id: string): Promise<string[] | undefined> {
		const pending = [...(getAgent(id)?.pending ?? [])];
		cancelAgent(id);
		const until = Date.now() + 6000;
		while (getAgent(id)?.proc && Date.now() < until) await sleep(100);
		return getAgent(id)?.proc ? undefined : pending;
	}

	/**
	 * Orchestrator: get ready to leave the current session. Attached sessions run in the background
	 * already, so there's nothing to do. A taken-over session that's mid-run is stopped here and
	 * handed to a background agent; the returned function starts that agent (call it after the
	 * switch, once this window no longer holds the session).
	 */
	async function prepareLeave(
		ctx: ExtensionCommandContext,
	): Promise<(() => void) | undefined> {
		const ms = modeState();
		const id = ctx.sessionManager.getSessionId();
		const wasTakenOver = ms.takenOver.delete(id);
		ms.takeoverWhenDone.delete(id);
		ms.stale.delete(id);
		// Sticky takeover: ending the main's takeover while a visit is open — restore the main's
		// chat first so the abort/handoff below acts on the real foreground tree, not the visit view.
		if (wasTakenOver && isVisiting()) {
			const tui = activeInboxTui(ctx);
			if (tui) closeVisit(tui);
		}
		if (!orchestrating() || !wasTakenOver || isHome(ctx) || (ctx.isIdle() && !ctx.hasPendingMessages())) return undefined;
		const file = ctx.sessionManager.getSessionFile();
		const cwd = ctx.cwd;
		const title = pi.getSessionName() ?? cleanTitle(String(rowCache.find((r) => r.info.id === id)?.title ?? "session")).slice(0, 120);
		const model = currentModel(ctx);
		const dropped = ctx.hasPendingMessages();
		ctx.abort();
		await ctx.waitForIdle();
		return () => {
			sendToAgent({
				id,
				cwd,
				sessionFile: file,
				title,
				text: CONTINUE_MSG,
				model,
			});
			const c = G.__piInboxAgentsCtx as ExtensionContext | undefined;
			try {
				c?.ui.notify(
					`"${title.slice(0, 50)}" was mid-run: it continues in the background${dropped ? " (its queued messages were dropped)" : ""}.`,
					"info",
				);
			} catch {
				// stale context
			}
		};
	}

	/**
	 * True when some other live pi process is currently running this session —
	 * an orch-web client, a background agent, or another window. Asked of the
	 * same live records the rest of the inbox trusts, not of a second liveness
	 * check: stale "working" records are already aged out on read.
	 */
	function foreignRunActive(id: string): boolean {
		if (getAgent(id)?.proc) return false;
		return foreignWorkingFor(liveRecordsFor(id), {
			selfPid: process.pid,
			now: Date.now(),
		});
	}

	/**
	 * Notice a run that another pi process is driving on the session this window
	 * shows, and put a badge up while it runs.
	 *
	 * Driven by `fs.watch` on the live-record DIRECTORY, not by the 5s tick. The
	 * other process's child publishes the exact edge we need: `writeLive` writes
	 * `state: "working"` on `agent_start` and `idle` on `agent_settled` -- two
	 * writes per run, so a real notification with no polling and no miss window.
	 * A tick would need to observe `working` at least once, and a run shorter
	 * than the interval was invisible to it.
	 *
	 * The directory (not the single file) is watched because a record can be
	 * written in place, renamed into place, or removed on read; watching the dir
	 * and filtering by filename survives all three. macOS delivers several
	 * events per write, so callbacks are coalesced before the edge is computed.
	 */
	function watchForeignRun(): void {
		// The callback can fire during a session switch or /reload. A captured ctx
		// throws on any property access once its runtime is replaced ("ctx is
		// stale after session replacement"), so everything is read behind a guard
		// and a stale context just skips this pass.
		let ui: ExtensionContext;
		let id: string;
		try {
			const maybe = (globalThis as any).__piInboxAgentsCtx as
				| ExtensionContext
				| undefined;
			if (!maybe?.hasUI) return;
			ui = maybe;
			id = ui.sessionManager.getSessionId();
		} catch {
			return; // stale context mid-switch
		}
		const ms = modeState();
		const active = foreignRunActive(id);
		const was = ms.foreignRun?.get(id) === true;
		const move = foreignRunMove(was, active);
		ms.foreignRun?.set(id, active);
		if (move === "none") return;
		try {
			if (move === "started") {
				ui.ui.setStatus(
					"inbox-foreign",
					ui.ui.theme.fg("warning", "● running in another pi (orch-web)"),
				);
			} else {
				// Deliberately no reload: moving the view without being asked is worse
				// than the staleness, and `/resync` reloads on demand (with a report of
				// whether anything arrived). The badge going away is the cue.
				ui.ui.setStatus("inbox-foreign", undefined);
			}
		} catch {
			// The context went stale between the read and the write; cosmetic only.
		}
	}

	/** Debounce: macOS emits a burst per write, and the edge only changes once. */
	const FOREIGN_WATCH_DEBOUNCE_MS = 100;

	/**
	 * Start (or restart) the live-record watch. Idempotent: the previous watcher
	 * and timer are closed first so a session switch or /reload cannot stack them.
	 *
	 * Falls back to the supervisor tick when `fs.watch` is unavailable or throws --
	 * same behaviour as before this existed, just slower to notice.
	 */
	function installForeignRunWatch(): void {
		const ms = modeState();
		ms.foreignRun ??= new Map();
		// Seed the baseline so a run already in flight is not reported as newly
		// started, which would put up a badge for something that began earlier.
		watchForeignRun();
		const G = globalThis as any;
		G[FOREIGN_WATCHER_KEY]?.close?.();
		G[FOREIGN_WATCHER_KEY] = undefined;
		if (G[FOREIGN_WATCH_DEBOUNCE_KEY]) {
			clearTimeout(G[FOREIGN_WATCH_DEBOUNCE_KEY]);
			G[FOREIGN_WATCH_DEBOUNCE_KEY] = undefined;
		}
		try {
			const watcher = fs.watch(LIVE_DIR, (_event, filename) => {
				if (filename && !String(filename).endsWith(".json")) return;
				if (G[FOREIGN_WATCH_DEBOUNCE_KEY]) {
					clearTimeout(G[FOREIGN_WATCH_DEBOUNCE_KEY]);
				}
				G[FOREIGN_WATCH_DEBOUNCE_KEY] = setTimeout(() => {
					G[FOREIGN_WATCH_DEBOUNCE_KEY] = undefined;
					watchForeignRun();
				}, FOREIGN_WATCH_DEBOUNCE_MS);
				G[FOREIGN_WATCH_DEBOUNCE_KEY].unref?.();
			});
			watcher.on?.("error", () => {
				// A failed watch must not take the window down; the tick covers it.
				try {
					watcher.close();
				} catch {
					// already gone
				}
				if (G[FOREIGN_WATCHER_KEY] === watcher) {
					G[FOREIGN_WATCHER_KEY] = undefined;
				}
			});
			G[FOREIGN_WATCHER_KEY] = watcher;
		} catch {
			// fs.watch unavailable: the supervisor tick still calls watchForeignRun.
		}
	}

	/** Close the watch on shutdown so a session switch cannot leak one per window. */
	function closeForeignRunWatch(): void {
		const G = globalThis as any;
		G[FOREIGN_WATCHER_KEY]?.close?.();
		G[FOREIGN_WATCHER_KEY] = undefined;
		if (G[FOREIGN_WATCH_DEBOUNCE_KEY]) {
			clearTimeout(G[FOREIGN_WATCH_DEBOUNCE_KEY]);
			G[FOREIGN_WATCH_DEBOUNCE_KEY] = undefined;
		}
	}

	/**
	 * Orchestrator: reload the attached session from disk so pi's chat view shows what the background
	 * agent did. Also completes a pending takeover (`t` on a working agent) once its run has ended.
	 */
	async function refreshCurrent(ctx: ExtensionCommandContext) {
		const ms = modeState();
		const id = ctx.sessionManager.getSessionId();
		const file = ctx.sessionManager.getSessionFile();
		// Between two queued runs: the agent has no process (its next run is held for us), so the
		// file is complete and safe to reload even though the agent still counts as running.
		const between = ms.betweenRuns.delete(id) && !getAgent(id)?.proc;
		try {
			if (!orchestrating() || isHome(ctx) || !file || ms.takenOver.has(id)) return;
			// Never reload-switch while a visit is mounted: the chat area shows the visit;
			// the main's transcript is stashed and its runs keep going.
			if (isVisiting()) return;
			if (isRunning(getAgent(id)) && !between) {
				ms.wasRunning.add(id); // reloads when it finishes
				return;
			}
			if (!ctx.isIdle()) return;
			ms.stale.delete(id);
			const takeover = !between && ms.takeoverWhenDone.delete(id);
			if (takeover) {
				ms.takenOver.add(id);
				releaseAgent(id); // a foreground session from now on
			}
			const draft = ctx.ui.getEditorText();
			// Completing a takeover switches to the session this window already holds. The sticky
			// guard cancels same-file switches (it protects the main from re-select aborts), which
			// would strand the takeover: no session_start, no banner, no 🎮 notify, and the working-
			// run case keeps its stale snapshot. Tell the guard this switch is ours to let through.
			if (takeover) ms.takeoverSwitch = id;
			try {
				await ctx.switchSession(file, {
					withSession: async (c) => {
						if (draft) c.ui.setEditorText(draft);
						if (takeover) c.ui.notify("🎮 Taken over: this session now runs here, like plain pi. shift+tab: orchestrator · h: hand back.", "info");
					},
				});
			} finally {
				if (takeover) ms.takeoverSwitch = undefined;
			}
		} finally {
			if (between) releaseHold(id); // start the queued run now that the chat shows the last one
		}
	}

	/** A new session is safe to open once its initial user prompt is on disk. */
	function sessionReadyToOpen(file: string): boolean {
		try {
			return SessionManager.open(file)
				.getBranch()
				.some(
					(e: any) =>
						e?.type === "message" && e.message?.role === "user",
				);
		} catch {
			return false;
		}
	}

	/**
	 * Orchestrator: show the submitted prompt immediately, wait for that prompt
	 * to reach disk, then open the session and start its assistant stream.
	 * Streaming assistant output before the switch would remain in regular
	 * terminal scrollback and be replayed below "Resumed session".
	 */
	function watchStarted(id: string, ctx: ExtensionContext) {
		const ms = modeState();
		ms.openWhenReady = id;
		showStartingPrompt(ctx, getAgent(id));
		const until = Date.now() + 10 * 60_000;
		const timer = setInterval(() => {
			if (ms.openWhenReady !== id) return clearInterval(timer);
			const a = getAgent(id);
			const file = a?.sessionFile ?? findSessionFile(id);
			if (a && file && !a.sessionFile) a.sessionFile = file;
			const p = (G.__piInboxPi ?? pi) as ExtensionAPI;
			if (file && sessionReadyToOpen(file)) {
				clearInterval(timer);
				const c =
					(G.__piInboxAgentsCtx as ExtensionContext | undefined) ?? ctx;
				// A taken-over main remains the real foreground session. The new agent is
				// already a background process; mount it as a visit directly instead of
				// sending /orchestrator open (which historically switched sessions).
				if (isStickyMain(c)) {
					ms.openWhenReady = undefined;
					const tui = activeInboxTui(c);
					const live = getAgent(id);
					if (
						tui &&
						live &&
						openVisit(tui, c, {
							mainId: c.sessionManager.getSessionId(),
							id,
							file,
							cwd: live.cwd,
							title: live.title,
							modelRegistry: (c as any).modelRegistry,
							recordedModel: sessionModel(file),
						})
					) {
						uiState.selectedId = id;
						markRead(id);
						showModeWidget(c);
						showLiveStream(c);
					} else if (c.hasUI) {
						c.ui.notify(
							"The new agent is running in the background, but its visit view couldn't open. The taken-over main was left untouched.",
							"error",
						);
					}
					return;
				}
				void Promise.resolve(
					p.sendUserMessage(`/orchestrator open ${id}`, {
						expandPromptTemplates: true,
					}),
				).catch(() => {});
				return;
			}
			if (!a || !isRunning(a) || Date.now() > until) {
				// Ended (failed / cancelled) before writing a session: back to the list, which shows why.
				clearInterval(timer);
				ms.openWhenReady = undefined;
				const c = G.__piInboxAgentsCtx as ExtensionContext | undefined;
				if (c?.hasUI) showLiveStream(c);
				if (orchestrating() && !ms.inLoop) reopenInbox((s, o) => p.sendUserMessage(s, o));
			}
		}, 750);
	}

	/** `/orchestrator open <id>` (internal): open a just-started agent attached, if you're still waiting at home. */
	async function openStarted(ctx: ExtensionCommandContext, id: string) {
		const ms = modeState();
		if (ms.openWhenReady !== id) return;
		ms.openWhenReady = undefined;
		showLiveStream(ctx);
		if (!orchestrating()) return;
		const a = getAgent(id);
		const file = a?.sessionFile ?? findSessionFile(id);
		if (!file) return;
		uiState.selectedId = id;
		// Safety fallback for a delayed /orchestrator open command: a sticky main
		// visits the new background agent and never switches/prepareLeaves.
		if (isStickyMain(ctx)) {
			const tui = activeInboxTui(ctx);
			if (
				tui &&
				a &&
				openVisit(tui, ctx, {
					mainId: ctx.sessionManager.getSessionId(),
					id,
					file,
					cwd: a.cwd,
					title: a.title,
					modelRegistry: (ctx as any).modelRegistry,
					recordedModel: sessionModel(file),
				})
			) {
				markRead(id);
				showModeWidget(ctx);
				showLiveStream(ctx);
			}
			return;
		}
		if (!isHome(ctx)) return;
		const draft = ctx.ui.getEditorText();
		await ctx.switchSession(file, {
			withSession: async (c) => {
				if (draft) c.ui.setEditorText(draft);
			},
		});
	}

	/** `/orchestrator movedir <json>` (internal, from ctrl+w inside a session): move it to another working directory. */
	async function moveSessionCommand(ctx: ExtensionCommandContext, arg: string) {
		let o: { id?: string; dir?: string; file?: string };
		try {
			o = JSON.parse(arg);
		} catch {
			return;
		}
		const id = typeof o.id === "string" ? o.id : undefined;
		const dir = typeof o.dir === "string" ? o.dir : undefined;
		if (!id || !dir) return;
		if (isRunning(getAgent(id)))
			return ctx.ui.notify("That agent is working: wait for it to finish or stop it (C) before moving it.", "warning");
		const live = readLive().get(id);
		const ours = live && (live.pid === process.pid || live.pid === getAgent(id)?.pid || live.bgParent === process.pid);
		// Moving rewrites the session's cwd. That races a run, not an open window:
		// another pi holding the file open but idle is harmless, and `isRunning`
		// above already refuses a run this process knows about.
		if (live?.state === "working" && !ours) {
			return ctx.ui.notify(
				live.bgParent
					? `It's a background agent of another pi (pid ${live.bgParent}) — stop it there first.`
					: `It's open in another pi window (pid ${live.pid}) — close it there first.`,
				"warning",
			);
		}
		const file = (typeof o.file === "string" && fs.existsSync(o.file) ? o.file : undefined) ?? getAgent(id)?.sessionFile ?? findSessionFile(id);
		if (!file || !fs.existsSync(file)) return ctx.ui.notify("That session isn't saved yet — nothing to move.", "warning");
		try {
			const moved = moveSessionDir(file, dir);
			const a = getAgent(id);
			if (a) setAgentDir(a.id, dir, moved);
			if (ctx.sessionManager.getSessionId() === id) {
				// This window holds it (attached / taken over): reopen at the new path, keeping the draft.
				const draft = ctx.ui.getEditorText();
				await ctx.switchSession(moved, {
					withSession: async (c) => {
						if (draft) c.ui.setEditorText(draft);
						c.ui.notify(`📁 Session moved to ${prettyDir(dir)} — it now runs there.`, "info");
					},
				});
			} else {
				ctx.ui.notify(`📁 Session moved to ${prettyDir(dir)} — replies to it now run there.`, "info");
			}
			rowCache = [];
			(globalThis as any)[ROWS_KEY] = [];
		} catch (e) {
			ctx.ui.notify(`Move failed: ${e instanceof Error ? e.message : String(e)}`, "error");
		}
	}

	/** Orchestrator: make the current attached session run in this window (waits for a background run to finish). */
	async function takeOverCurrent(ctx: ExtensionCommandContext) {
		const ms = modeState();
		const id = ctx.sessionManager.getSessionId();
		if (!orchestrating()) return ctx.ui.notify("/takeover is for orchestrator mode (/orchestrator).", "info");
		if (isHome(ctx)) return ctx.ui.notify("Pick a session first (shift+tab, then t on it).", "info");
		// While visiting, the current foreground session IS the taken-over main: /takeover
		// would target the visited view. Close the visit instead — the main is already taken over.
		if (isVisiting()) {
			const tui = activeInboxTui(ctx);
			if (tui) closeVisit(tui);
			showModeWidget(ctx);
			showLiveStream(ctx);
			return ctx.ui.notify("Already taken over — you're back on it. The visited session keeps running in the background.", "info");
		}
		if (ms.takenOver.has(id)) return ctx.ui.notify("Already taken over: this session runs here.", "info");
		ms.takeoverWhenDone.add(id);
		if (isRunning(getAgent(id))) {
			showModeWidget(ctx);
			return ctx.ui.notify("⏳ It's working in the background. It takes over here as soon as this run finishes.", "info");
		}
		await refreshCurrent(ctx);
	}

	/** Orchestrator: leave the current session (it stays saved) and return to the blank home session. */
	async function goHome(
		ctx: ExtensionCommandContext,
		opts: {
			reopen?: boolean;
			withSession?: (ctx: ExtensionContext) => Promise<void>;
		} = {},
	): Promise<boolean> {
		if (isHome(ctx)) return true;
		const ms = modeState();
		// End a visit first: the visited session goes back to being a pure background
		// agent; the main (taken-over) session's tree is restored live.
		if (isVisiting()) {
			const tui = activeInboxTui(ctx);
			if (tui) closeVisit(tui);
		}
		const resume = await prepareLeave(ctx);
		// session_start on the new blank session reopens the orchestrator (unless reopen: false).
		ms.skipReopen = opts.reopen === false;
		const r = await ctx.newSession({ withSession: opts.withSession });
		if (r.cancelled) ms.skipReopen = false;
		else resume?.();
		return !r.cancelled;
	}

	async function setOrchestrator(ctx: ExtensionCommandContext, on: boolean) {
		const ms = modeState();
		if (!on) {
			ms.on = false;
			showModeWidget(ctx);
			ctx.ui.notify("Orchestrator mode off: this window is a normal session again.", "info");
			return;
		}
		ms.on = true;
		if (isHome(ctx)) return openInbox(ctx);
		// The current session stays saved and listed; the window moves to a blank home.
		if (!(await goHome(ctx))) ms.on = false;
	}

	/**
	 * ctrl+q: go straight to the session whose finish notification came last, without painting the
	 * list first. One notification, one jump: the target is spent as soon as it's looked at (see
	 * markRead) and a refused jump isn't replayed, so ctrl+q can't ambush you twice with the same
	 * agent. With nothing pending it just says so — the list stays on shift+tab / `/inbox`.
	 */
	async function jumpToFinished(ctx: ExtensionCommandContext) {
		const ms = modeState();
		// The list is already up: moving its cursor is the way to pick, so don't spend the target.
		if (ms.inLoop)
			return ctx.ui.notify("The inbox is already open — pick the session there.", "info");
		const id = ms.lastFinished;
		ms.lastFinished = undefined;
		if (!id) return ctx.ui.notify("No agent finished — nothing to jump to.", "info");
		if (!isHome(ctx) && (!ctx.isIdle() || ctx.hasPendingMessages()))
			return ctx.ui.notify(
				"This session is working, and jumping away would abort it. shift+tab opens the inbox.",
				"warning",
			);
		const rows = await loadRows(viewedSession(ctx).id);
		const row = rows.find((r) => r.info.id === id);
		if (
			!row ||
			row.filtered ||
			row.meta.archivedAt ||
			!(row.info.path || getAgent(id)?.sessionFile)
		)
			return ctx.ui.notify(
				"That agent's session is no longer in the inbox.",
				"info",
			);
		if (isRunning(getAgent(id)))
			return ctx.ui.notify(
				"That agent is working again — the inbox has its live view.",
				"warning",
			);
		// The list asks before opening a session another pi is WORKING; a shortcut
		// must never pop that dialog, so refuse here and leave the list for the
		// deliberate route. A session that is only held open elsewhere is not
		// being written, so it is not worth refusing to jump to.
		const live = readLive().get(id);
		if (live?.state === "working" && live.pid !== process.pid)
			return ctx.ui.notify(
				`That session is open in another pi window (pid ${live.pid}). shift+tab opens the inbox.`,
				"warning",
			);
		if (ctx.mode !== "tui") return ctx.ui.notify(`↪ ${row.title}`, "info");
		ms.jumpTo = id;
		try {
			await openInbox(ctx);
		} finally {
			ms.jumpTo = undefined;
		}
	}

	async function openInbox(ctx: ExtensionCommandContext) {
		if (ctx.mode !== "tui") {
			// Plain-text fallback for non-interactive modes: inbox rows only, archived skipped.
			const rows = await loadRows(viewedSession(ctx).id);
			const lines = rows
				.filter((r) => !r.meta.archivedAt && !r.filtered)
				.sort((a, b) => Number(!!b.meta.pinnedAt) - Number(!!a.meta.pinnedAt) || b.info.modified.getTime() - a.info.modified.getTime())
				.map((r) => `${r.meta.pinnedAt ? "★" : " "} ${r.live?.state === "working" ? "working" : r.tail.status}  ${r.title}  (${shortCwd(r.info.cwd)}, ${relTime(r.info.modified)})`);
			ctx.ui.notify(lines.join("\n") || "Inbox zero", "info");
			return;
		}
		const ms = modeState();
		// Never stack two inboxes (e.g. ctrl+q racing the orchestrator's own reopen).
		for (let i = 0; i < 20 && ms.inLoop; i++) await sleep(25);
		if (ms.inLoop) return;
		ms.inLoop = true;
		ms.openWhenReady = undefined; // you came back to the list: don't yank you into a just-started agent
		showLiveStream(ctx);
		try {
			await inboxLoop(ctx);
		} finally {
			ms.inLoop = false;
			// Inline images are blanked while the inbox is up (see coverImagesUnderOverlays);
			// redraw now so they come back without waiting for the next keystroke.
			((globalThis as any)[INBOX_TUI_KEY] as TUI | undefined)?.requestRender();
		}
	}

	async function inboxLoop(ctx: ExtensionCommandContext) {
		const foregroundId = ctx.sessionManager.getSessionId();
		const foregroundFile = ctx.sessionManager.getSessionFile();
		const viewed = viewedSession(ctx);
		// Selection and the current-row marker follow the screen, not the
		// foreground runtime kept alive behind a sticky-takeover visit.
		if (orchestrating() && !isHome(ctx)) uiState.selectedId = viewed.id;
		// Refresh stale row identity before the first paint, not on the timer.
		if (
			rowCache.length === 0 ||
			(uiState.selectedId &&
				!rowCache.some((r) => r.info.id === uiState.selectedId)) ||
			rowCache.some((r) => r.isCurrent !== (r.info.id === viewed.id))
		) {
			rowCache = await loadRows(viewed.id, viewWantsArchived(uiState.view));
			(globalThis as any)[ROWS_KEY] = rowCache;
		}

		let bookmarkCaptured = false;
		// ctrl+q: the first loop turn opens one row instead of painting the list. A refused open
		// (working agent, bad file, …) falls through to the list on the next turn.
		let jumpRow: Row | undefined;
		const jumpTo = modeState().jumpTo;
		if (jumpTo) {
			rowCache = await loadRows(viewed.id, viewWantsArchived(uiState.view));
			(globalThis as any)[ROWS_KEY] = rowCache;
			jumpRow = rowCache.find((r) => r.info.id === jumpTo);
			modeState().jumpTo = undefined;
			if (jumpRow) uiState.selectedId = jumpRow.info.id;
		}
		for (;;) {
			const atHome = orchestrating() && isHome(ctx);
			let result: InboxResult;
			if (jumpRow) {
				result = { action: "open", row: jumpRow };
				jumpRow = undefined;
			} else {
				result = await ctx.ui.custom<InboxResult>(
					(tui, theme, kb, done) => {
						(globalThis as any)[INBOX_TUI_KEY] = tui;
						if (!bookmarkCaptured && !atHome) {
							rememberScrollBookmark(viewed.id, tui);
							bookmarkCaptured = true;
						}
						coverImagesUnderOverlays(tui);
						return new InboxComponent(
							tui,
							theme,
							kb,
							done,
							uiState,
							viewed.id,
							rowCache,
							(rows) => {
								rowCache = rows;
								(globalThis as any)[ROWS_KEY] = rows; // feeds the dir picker's "recent" suggestions
							},
							atHome,
							(row, name) => {
								// Working (or not saved yet) background agent: its process applies the name itself.
								if (row.bg && (isRunning(row.bg) || !row.info.path))
									renameAgent(row.bg.id, name);
								else if (row.info.id === foregroundId)
									pi.setSessionName(name);
								else if (!row.info.path)
									throw new Error(
										"session isn't saved yet, try again in a moment",
									);
								else
									SessionManager.open(
										row.info.path,
									).appendSessionInfo(name);
							},
							(row) =>
								suggestForFile(ctx, row.info.path!).then((o) => {
									// Undefined means "no suggestion": the caller keeps the old name
									// and shows the reason rather than inventing one.
									if (!o.ok) throw new Error(o.reason);
									return o.title;
								}),
						);
					},
					{ overlay: true, overlayOptions: overlayOpts() },
				);
			}
			refreshFooter(ctx);

			if (!result || result.action === "close") {
				// Back to an attached session whose run ended while the orchestrator was up: reload it.
				const ms = modeState();
				if (
					orchestrating() &&
					(ms.stale.has(foregroundId) ||
						ms.takeoverWhenDone.has(foregroundId))
				)
					await refreshCurrent(ctx);
				return;
			}

			if (result.action === "home") {
				// Visiting: h means "back to the main (taken-over) session", not to the blank home —
				// the main is the window's foreground session; end the visit and show it live.
				if (isVisiting()) {
					const tui = activeInboxTui(ctx);
					if (tui) {
						closeVisit(tui);
						showModeWidget(ctx);
						showLiveStream(ctx);
					}
					return;
				}
				await goHome(ctx);
				return;
			}

			if (result.action === "exitMode") {
				await setOrchestrator(ctx, false);
				return;
			}

			if (result.action === "quit") {
				ctx.shutdown();
				return;
			}

			if (result.action === "help") {
				await showHelp(ctx);
				continue;
			}

			if (result.action === "groupView") {
				await selectGroupView(ctx);
				continue;
			}

			if (result.action === "defaultGroup") {
				await chooseDefaultGroup(ctx);
				continue;
			}

			if (result.action === "nextGroup") {
				await chooseNextGroup(ctx);
				continue;
			}

			if (result.action === "movegroup") {
				await moveToGroup(ctx, result.row.info.id);
				continue;
			}

			if (result.action === "new") {
				// Inherit the main's model and effort unless N picks another model.
				// A replacement home runtime carries the choice into its footer too.
				let model = currentModel(ctx);
				if (result.pickModel) {
					const picked = await pickModel(ctx, model);
					if (!picked) continue;
					model = picked;
				}
				// Sticky main: composing/starting a new background agent is NOT a handback.
				// Keep the foreground AgentSession untouched, type in its editor under a one-shot
				// new-agent target, then visit the new session when its file appears.
				if (isStickyMain(ctx)) {
					if (isVisiting()) {
						const tui = activeInboxTui(ctx);
						if (tui) closeVisit(tui);
						showLiveStream(ctx);
					}
					setReplyTarget(
						{
							kind: "new",
							cwd: viewed.cwd,
							model,
							groupId: result.rowGroup
								? result.rowGroup.id
								: nextAgentTargetGroup(),
						},
						ctx,
					);
					return;
				}
				// Preserve the draft across the switch. session_start applies the
				// inherited (or explicitly picked) model to the new home runtime.
				const target: Extract<ReplyTarget, { kind: "new" }> = {
					kind: "new",
					cwd: viewed.cwd,
					model,
					modelExplicit: result.pickModel,
					groupId: result.rowGroup
						? result.rowGroup.id : nextAgentTargetGroup(),
				};
				setReplyTarget(target, ctx);
				if (orchestrating() && !isHome(ctx)) {
					const returned = await goHome(ctx, {
						reopen: false,
						withSession: async (fresh) => {
							target.model = currentModel(fresh);
							setReplyTarget(target, fresh);
						},
					});
					if (!returned) {
						setReplyTarget(undefined, ctx);
						continue;
					}
				}
				return;
			}

			if (result.action === "cancel") {
				const row = result.row;
				if (
					await ask(
						ctx,
						"Cancel background agent?",
						`Stop "${row.title.slice(0, 80)}"? Completed steps stay saved; you can reply later to continue.`,
					)
				)
					cancelAgent(row.info.id);
				continue;
			}

			if (result.action === "clone") {
				const row = result.row;
				const file = row.info.path || getAgent(row.info.id)?.sessionFile;
				if (!file || !fs.existsSync(file)) {
					ctx.ui.notify(
						"That session isn't saved yet — nothing to clone.",
						"warning",
					);
					continue;
				}
				// Cut before the active prompt of a working agent, exactly like `/clone` on an
				// attached session: the original run keeps going and its current work is excluded.
				const agent = getAgent(row.info.id);
				const leaf = isRunning(agent)
					? beforeRun(SessionManager.open(file), agent!)
					: SessionManager.open(file).getLeafId();
				if (leaf === undefined) {
					ctx.ui.notify(
						"Can't locate the run's checkpoint, so nothing was cloned.",
						"warning",
					);
					continue;
				}
				let clone: { file: string; id: string; name: string };
				try {
					clone = await writeClone({
						file,
						sessionDir: path.dirname(file),
						leaf,
						groupId: sessionGroup(readGroups(), row.info.id)?.id,
					});
				} catch (e) {
					ctx.ui.notify(
						`Clone failed: ${e instanceof Error ? e.message : String(e)}.`,
						"error",
					);
					continue;
				}
				uiState.view = "inbox";
				uiState.selectedId = clone.id;
				rowCache = await loadRows(viewed.id, viewWantsArchived(uiState.view));
				(globalThis as any)[ROWS_KEY] = rowCache;
				ctx.ui.notify(
					`⧉ Cloned ${coloredName(ctx.ui.theme, row.info.id, row.title.slice(0, 50))} → ${coloredName(ctx.ui.theme, clone.id, clone.name.slice(0, 60))}`,
					"info",
				);
				continue;
			}

			if (result.action === "side-chat") {
				const row = result.row;
				const model = ctx.model
					? `${ctx.model.provider}/${ctx.model.id}`
					: undefined;
				let branched;
				try {
					branched = await branchInboxSideChat(
						{
							rowId: row.info.id,
							rowFile: row.info.path,
							rowCwd: row.info.cwd,
							model,
						},
						{
							agentDir: AGENT_DIR,
							getAgent,
							isRunning,
							beforeRun,
							writeClone,
							groupIdFor: (id) =>
								sessionGroup(readGroups(), id)?.id,
						},
					);
				} catch (e) {
					ctx.ui.notify(
						`Side chat failed: ${e instanceof Error ? e.message : String(e)}`,
						"error",
					);
					continue;
				}
				uiState.view = "inbox";
				uiState.selectedId = branched.clone.id;
				rowCache = await loadRows(
					viewed.id,
					viewWantsArchived(uiState.view),
				);
				(globalThis as any)[ROWS_KEY] = rowCache;
				if (orchestrating()) {
					const ms = modeState();
					const sticky =
						ms.takenOver.size > 0 || ms.takeoverWhenDone.size > 0
							? (ms.takenOver.values().next().value ??
								ms.takeoverWhenDone.values().next().value)
							: undefined;
					if (sticky) {
						const tui = activeInboxTui(ctx);
						if (
							tui &&
							openVisit(tui, ctx, {
								mainId: String(sticky),
								id: branched.clone.id,
								file: branched.clone.file,
								cwd: branched.cwd,
								title: branched.title,
							})
						) {
							return;
						}
					}
				}
				await ctx.switchSession(branched.clone.file);
				return;
			}

			if (result.action === "queue") {
				await manageQueue(ctx, result.row.info.id, result.row.title);
				rowCache = await loadRows(
					viewed.id,
					viewWantsArchived(uiState.view),
				);
				(globalThis as any)[ROWS_KEY] = rowCache;
				continue;
			}

			if (result.action === "movedir") {
				const row = result.row;
				// Live guards: the file mustn't move while someone holds it (this window included).
				const live = readLive().get(row.info.id);
				const ours =
					live &&
					(live.pid === process.pid ||
						live.pid === getAgent(row.info.id)?.pid ||
						live.bgParent === process.pid);
				if (isRunning(getAgent(row.info.id))) {
					ctx.ui.notify(
						"That agent is working: wait for it to finish or cancel it (C) before moving it.",
						"warning",
					);
					continue;
				}
				// Moving rewrites the session's cwd. That races a run, not an open
				// window: another pi holding the file open but idle is harmless, and
				// the check above already refuses a run this process knows about.
				if (live?.state === "working" && !ours) {
					ctx.ui.notify(
						live.bgParent
							? `It's a background agent of another pi (pid ${live.bgParent}) — stop it there first.`
							: `It's open in another pi window (pid ${live.pid}) — close it there first.`,
						"warning",
					);
					continue;
				}
				if (!row.info.path || !fs.existsSync(row.info.path)) {
					ctx.ui.notify(
						"That session isn't saved yet — nothing to move.",
						"warning",
					);
					continue;
				}
				const pick = await pickDir(ctx, {
					title: `move "${row.title.slice(0, 50)}" to directory`,
					base: row.info.cwd,
					initial: row.info.cwd,
					hint: "rewrites the session's cwd and re-files it; the next reply runs there",
				});
				if (!pick || pick === row.info.cwd) continue;
				try {
					const moved = moveSessionDir(row.info.path, pick);
					const a = getAgent(row.info.id);
					if (a) setAgentDir(a.id, pick, moved);
					if (row.info.id === foregroundId && !isHome(ctx)) {
						// Only the real foreground runtime needs a native reopen.
						// The viewed-row marker does not imply foreground ownership.
						await ctx.switchSession(moved, {
							withSession: async (c) => {
								c.ui.notify(
									`📁 Session moved to ${prettyDir(pick)} — it now runs there.`,
									"info",
								);
							},
						});
					} else {
						ctx.ui.notify(
							`📁 Session moved to ${prettyDir(pick)} — replies to it now run there.`,
							"info",
						);
					}
					rowCache = [];
					(globalThis as any)[ROWS_KEY] = [];
				} catch (e) {
					ctx.ui.notify(
						`Move failed: ${e instanceof Error ? e.message : String(e)}`,
						"error",
					);
				}
				continue;
			}

			if (result.action === "view") {
				const row = result.row;
				// peeking counts as looking — except the session you're in: its manual unread (blue ») is intentional
				if (!row.isCurrent) markRead(row.info.id);
				const r: AgentViewResult = await ctx.ui.custom<AgentViewResult>(
					(tui, theme, kb, done) =>
						new AgentViewComponent(tui, theme, kb, done, {
							id: row.info.id,
							title: row.title,
							cwd: row.info.cwd,
							sessionFile: row.info.path || undefined,
							fullHeight: orchestrating(),
						}),
					{ overlay: true, overlayOptions: overlayOpts() },
				);
				rowCache = await loadRows(
					viewed.id,
					viewWantsArchived(uiState.view),
				);
				(globalThis as any)[ROWS_KEY] = rowCache;
				if (r?.action === "cancel") cancelAgent(row.info.id);
				if (r?.action === "reply") {
					const blocked = sendBlockedReason(
						row.info.id,
						row.info.path || undefined,
						ctx,
					);
					if (blocked) {
						ctx.ui.notify(blocked, "warning");
						continue;
					}
					const file =
						row.info.path || getAgent(row.info.id)?.sessionFile;
					if (orchestrating()) {
						const wasRunning = isRunning(getAgent(row.info.id));
						const text = await promptFullScreen(ctx, {
							heading: `reply · ${row.title.slice(0, 60)}`,
							detail: `${shortCwd(row.info.cwd)} · ${wasRunning ? "agent is working, so this is queued for its next run" : "runs in the background"}`,
							action: "send",
						});
						if (!text) continue;
						sendToAgent({
							id: row.info.id,
							cwd: row.info.cwd,
							sessionFile: file,
							title: row.title,
							text,
						});
						uiState.selectedId = row.info.id;
						rowCache = await loadRows(
							viewed.id,
							viewWantsArchived(uiState.view),
						);
						continue;
					}
					setReplyTarget(
						{
							kind: "agent",
							id: row.info.id,
							title: row.title,
							cwd: row.info.cwd,
							sessionFile: file,
							agentModel: sessionModel(file),
						},
						ctx,
					);
					return;
				}
				if (r?.action !== "takeover") continue;
				result = { action: "open", row, takeover: true };
			}

			// Orchestrator: open a session in pi's own chat view without stopping anything. enter =
			// attached (what you send runs in the background), t = taken over (runs here).
			if (result.action === "open" && orchestrating()) {
				const row = result.row;
				const id = row.info.id;
				const ms = modeState();
				if (
					id === foregroundId ||
					(foregroundFile && row.info.path === foregroundFile)
				) {
					if (isHome(ctx)) continue;
					markRead(id); // going back into it from the inbox: a manual unread (blue ») clears
					// Opening the main's own row while a visit is showing: end the visit, show the main live.
					if (isVisiting()) {
						const tui = activeInboxTui(ctx);
						if (tui) {
							closeVisit(tui);
							showModeWidget(ctx);
							showLiveStream(ctx);
						}
						return;
					}
					if (result.takeover) return takeOverCurrent(ctx);
					if (ms.stale.has(id) || ms.takeoverWhenDone.has(id))
						await refreshCurrent(ctx);
					return;
				}
				const file = row.info.path || getAgent(id)?.sessionFile;
				if (!file) {
					ctx.ui.notify(
						"That agent hasn't written its session yet. Try again in a moment.",
						"warning",
					);
					continue;
				}
				// Sticky takeover: a taken-over session is the window's main session. Opening any
				// OTHER session visits it (a view over its file + background agent) — the main keeps
				// running untouched, nothing is aborted, and no prepareLeave handoff happens.
				const sticky =
					ms.takenOver.size > 0 || ms.takeoverWhenDone.size > 0
						? (ms.takenOver.values().next().value ??
							ms.takeoverWhenDone.values().next().value)
						: undefined;
				if (sticky && sticky !== id && !result.takeover) {
					const tui = activeInboxTui(ctx);
					if (
						tui &&
						openVisit(tui, ctx, {
							mainId: String(sticky),
							id,
							file,
							cwd: row.info.cwd,
							title: row.title,
							modelRegistry: (ctx as any).modelRegistry,
							recordedModel: sessionModel(file),
						})
					) {
						markRead(id); // visiting counts as looking
						showModeWidget(ctx);
						showLiveStream(ctx);
						return; // stay in orchestrator: the visit replaced the chat view
					}
					// Sticky means sticky: never fall through to the real switch, because that
					// calls prepareLeave(), aborts the main, and appends CONTINUE_MSG. If Pi's
					// TUI internals changed, refuse the visit and preserve the takeover.
					ctx.ui.notify(
						"Couldn't open the visit view without interrupting the taken-over session. The main is still running; run /compat for details.",
						"error",
					);
					continue;
				}
				const live = readLive().get(id);
				const ours =
					live &&
					(live.pid === process.pid ||
						live.pid === getAgent(id)?.pid ||
						live.bgParent === process.pid);
				if (live && !ours) {
					const ok = await ask(
						ctx,
						"Session is open elsewhere",
						live.stuckMin
							? `Pi process ${live.pid} still holds this session but looks stuck (no activity for ${live.stuckMin}m, likely an orphan from a closed tab; \`kill -9 ${live.pid}\` clears it). Open here anyway?`
							: `This session is ${live.state === "working" ? "WORKING" : "open"} in another pi process (pid ${live.pid}). Driving it from here too can create diverging branches. Open anyway?`,
					);
					if (!ok) continue;
				}
				const working = isRunning(getAgent(id));
				const resume = await prepareLeave(ctx);
				if (result.takeover) {
					if (working) ms.takeoverWhenDone.add(id);
					else {
						ms.takenOver.add(id);
						releaseAgent(id);
					}
				}
				const takeover = !!result.takeover;
				const r = await ctx.switchSession(file, {
					withSession: async (c) => {
						if (takeover && !working)
							c.ui.notify(
								"🎮 Taken over: runs here, like plain pi. shift+tab: orchestrator · h: hand back.",
								"info",
							);
						else if (takeover)
							c.ui.notify(
								"⏳ Still working in the background: it takes over here as soon as this run finishes.",
								"info",
							);
					},
				});
				if (!r.cancelled) resume?.();
				return;
			}

			if (result.action === "open") {
				const row = result.row;
				if (
					row.info.id === foregroundId ||
					(foregroundFile && row.info.path === foregroundFile)
				) {
					if (orchestrating() && isHome(ctx)) continue; // home itself isn't listed, but be safe
					markRead(row.info.id); // going back into it from the inbox: a manual unread (blue ») clears
					ctx.ui.notify("Already in this session", "info");
					return;
				}
				let carried: string[] = [];
				let stopped = false;
				if (isRunning(getAgent(row.info.id))) {
					if (!orchestrating()) {
						ctx.ui.notify(
							"That agent is still working: wait for it to finish, or cancel it (C), then open it here.",
							"warning",
						);
						continue;
					}
					const queued = getAgent(row.info.id)?.pending.length ?? 0;
					const ok = await ask(
						ctx,
						"Take over a working agent?",
						`"${row.title.slice(0, 80)}" is still working. Taking it over stops the background run (completed steps are saved) and opens it here.${queued ? ` Its ${queued} queued message(s) are moved to the editor.` : ""} Send "continue" to resume. Take over?`,
					);
					if (!ok) continue;
					const pending = await stopForTakeover(row.info.id);
					if (!pending) {
						ctx.ui.notify(
							"The agent didn't stop in time. Try again in a moment.",
							"warning",
						);
						continue;
					}
					carried = pending;
					stopped = true;
				}
				const file =
					row.info.path || getAgent(row.info.id)?.sessionFile;
				if (!file) {
					ctx.ui.notify(
						"That agent hasn't written its session yet.",
						"warning",
					);
					continue;
				}
				if (!ctx.isIdle() || ctx.hasPendingMessages()) {
					const ok = await ask(
						ctx,
						"Current session is working",
						"The current session is still working. Switching will abort the in-flight run (completed steps are saved and it can be resumed later) and drop any queued messages. Switch anyway?",
					);
					if (!ok) continue;
				}
				const live = readLive().get(row.info.id);
				if (live && live.pid !== process.pid) {
					const ok = await ask(
						ctx,
						"Session is open elsewhere",
						live.stuckMin
							? `Pi process ${live.pid} still holds this session but looks stuck (claims working, no activity for ${live.stuckMin}m — likely an orphan from a closed tab; if so, \`kill -9 ${live.pid}\` clears it). Open here anyway?`
							: `This session is ${live.state === "working" ? "WORKING" : "open"} in another Pi process (pid ${live.pid}). Opening it here too can create diverging branches. Open anyway?`,
					);
					if (!ok) continue;
				}
				releaseAgent(row.info.id); // it's a foreground session from now on
				await ctx.switchSession(file, {
					withSession: async (c) => {
						if (carried.length)
							c.ui.setEditorText(carried.join("\n\n"));
						if (orchestrating())
							c.ui.notify(
								`📥 Taken over${stopped ? ' (background run stopped, send "continue" to resume)' : ""}. shift+tab: orchestrator · h: hand back.`,
								"info",
							);
					},
				});
				return;
			}
		}
	}

	pi.registerCommand("inbox", {
		description:
			"Visual todo-box of all sessions: status, pin, archive (shift+tab). ctrl+q jumps to the last agent that finished",
		getArgumentCompletions: (prefix) => {
			const p = prefix.trim();
			const items = [
				{
					value: "help",
					label: "help",
					description: "Show the Inbox README",
				},
				{
					value: "filters",
					label: "filters",
					description:
						"Show the session filter rules and what they hide",
				},
				{
					value: "groups",
					label: "groups",
					description: "Select or manage inbox groups",
				},
			].filter((i) => i.value.startsWith(p));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const a = args.trim().toLowerCase();
			if (["help", "?", "docs", "readme"].includes(a))
				return showHelp(ctx);
			if (a === "groups") {
				await selectGroupView(ctx);
				return openInbox(ctx);
			}
			if (["filters", "filter", "blocklist"].includes(a)) {
				const rows = await loadRows(viewedSession(ctx).id, true);
				return showHelp(ctx, filtersReport(rows), "filters");
			}
			// internal: the ctrl+q shortcut, which has no command context of its own
			if (a === "jump") return jumpToFinished(ctx);
			return openInbox(ctx);
		},
	});

	pi.registerCommand("group", {
		description: "Move the session on screen into an inbox group",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") return;
			if (orchestrating() && isHome(ctx) && !isVisiting()) {
				return ctx.ui.notify("Pick a session first.", "info");
			}
			await moveToGroup(ctx, viewedSession(ctx).id);
		},
	});

	pi.registerCommand("orchestrator", {
		description:
			"Inbox orchestrator mode: this window becomes a full-screen agent control panel (toggle | on | off | home)",
		getArgumentCompletions: (prefix) => {
			const p = prefix.trim();
			const items = [
				{
					value: "on",
					label: "on",
					description: "Turn orchestrator mode on",
				},
				{
					value: "off",
					label: "off",
					description:
						"Turn orchestrator mode off (this window becomes a normal session)",
				},
				{
					value: "home",
					label: "home",
					description:
						"Leave this session (it keeps running in the background) and return to the orchestrator",
				},
				{
					value: "takeover",
					label: "takeover",
					description:
						"Run this session here, like plain pi (same as /takeover)",
				},
			].filter((i) => i.value.startsWith(p));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const raw = args.trim();
			// movedir is matched on raw args (it carries a JSON payload with case-sensitive paths).
			if (raw.startsWith("movedir "))
				return moveSessionCommand(ctx, raw.slice(8).trim()); // internal: ctrl+w on an open session
			const a = raw.toLowerCase();
			if (a === "" || a === "toggle")
				return setOrchestrator(ctx, !orchestrating());
			if (a === "on") return setOrchestrator(ctx, true);
			if (a === "off") return setOrchestrator(ctx, false);
			if (a === "refresh") return refreshCurrent(ctx); // internal: reload an attached session after its run
			if (a.startsWith("open "))
				return openStarted(ctx, args.trim().slice(5).trim()); // internal: a new agent's session is on disk
			if (a === "clone") return cloneLatest(ctx); // internal: /clone on an attached session that's working
			if (a === "takeover") return takeOverCurrent(ctx);
			if (a === "home") {
				if (!orchestrating())
					return ctx.ui.notify(
						"Orchestrator mode is off. /orchestrator turns it on.",
						"info",
					);
				if (isHome(ctx)) return openInbox(ctx);
				await goHome(ctx);
				return;
			}
			ctx.ui.notify("Usage: /orchestrator [on|off|home]", "warning");
		},
	});

	// Last-resort sticky guard for ANY session-switch path, not just the orchestrator list.
	// Pi's native switch aborts/disposes the current AgentSession. If the current session is the
	// taken-over main, turn a resume/open into a visit and cancel the native switch. Explicit
	// handback/takeover paths call prepareLeave first, which removes `takenOver`, so they pass.
	pi.on("session_before_switch", async (e: any, ctx: ExtensionContext) => {
		rememberScrollBookmark(
			viewedSession(ctx).id,
			activeInboxTui(ctx),
		);
		if (!orchestrating()) return undefined;
		const ms = modeState();
		const mainId = ctx.sessionManager.getSessionId();
		// The takeover-completion switch targets the main's own file; it must go through so
		// session_start re-runs under the takeover (banner, notify, transcript reload).
		if (
			ms.takeoverSwitch &&
			ms.takeoverSwitch === mainId &&
			e?.targetSessionFile === ctx.sessionManager.getSessionFile()
		)
			return undefined;
		if (!ms.takenOver.has(mainId)) return undefined;
		const file = typeof e?.targetSessionFile === "string"
			? e.targetSessionFile
			: undefined;
		if (!file) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					"The taken-over session is still the main. Hand it back before starting a new foreground session.",
					"warning",
				);
			}
			return { cancel: true };
		}
		let target: SessionManager;
		try {
			target = SessionManager.open(file);
		} catch {
			if (ctx.hasUI) ctx.ui.notify("Couldn't open that session; the taken-over main was left untouched.", "error");
			return { cancel: true };
		}
		const id = target.getSessionId();
		if (id === mainId) {
			// Re-selecting the main is only a reveal, never a teardown/reload. A move to
			// a new file path is allowed only while idle (moveSessionDir's own guard).
			if (isVisiting()) {
				const tui = activeInboxTui(ctx);
				if (tui) closeVisit(tui);
				showModeWidget(ctx);
				showLiveStream(ctx);
			}
			if (file === ctx.sessionManager.getSessionFile()) return { cancel: true };
			if (!ctx.isIdle()) {
				ctx.ui.notify("The taken-over session is still running; it was not reloaded.", "warning");
				return { cancel: true };
			}
			return undefined;
		}
		const tui = activeInboxTui(ctx);
		if (!tui) {
			if (ctx.hasUI) ctx.ui.notify("Couldn't open the visit view; the taken-over main is still running.", "error");
			return { cancel: true };
		}
		if (isVisiting()) closeVisit(tui);
		const branch = target.getBranch() as any[];
		const firstUser = branch.find(
			(entry: any) =>
				entry?.type === "message" && entry.message?.role === "user",
		) as any;
		const title =
			target.getSessionName?.() ??
			cleanTitle(messageText(firstUser?.message?.content) || "session").slice(0, 120);
		if (!openVisit(tui, ctx, {
			mainId,
			id,
			file,
			cwd: target.getCwd(),
			title,
			modelRegistry: (ctx as any).modelRegistry,
			recordedModel: sessionModel(file),
		})) {
			ctx.ui.notify("Couldn't open the visit view; the taken-over main is still running.", "error");
			return { cancel: true };
		}
		markRead(id);
		showModeWidget(ctx);
		showLiveStream(ctx);
		return { cancel: true };
	});

	// Attached session with a background run going: pi's on-screen copy is a snapshot, and these
	// would write to the session file at the same time as the agent. Fine once the run finishes.
	const busyGuard = (what: string) => async (_e: any, ctx: ExtensionContext) => {
		// A visited session is never this window's session; compaction/tree here act on the
		// main, which is exactly why they're guarded: /compact and /tree target the hidden
		// main while you look at the visit. Guard them so nothing writes behind your back.
		if (isVisiting()) {
			if (ctx.hasUI) ctx.ui.notify(`Can't ${what} while visiting another session. esc returns to your taken-over session first.`, "warning");
			return { cancel: true };
		}
		if (!attachedBusy(ctx)) return undefined;
		if (ctx.hasUI) ctx.ui.notify(`Can't ${what} while this session is working in the background. Wait for it (or ctrl+shift+s to stop it).`, "warning");
		return { cancel: true };
	};
	pi.on("session_before_compact", busyGuard("compact"));
	pi.on("session_before_tree", busyGuard("navigate the tree"));
	// Explicit tree selections always win. Only a live attached snapshot
	// needs a disk refresh and the pre-prompt cutoff for a busy clone.
	pi.on("session_before_fork", async (e: any, ctx: ExtensionContext) => {
		G[Symbol.for("pi.inbox.branch-name")] = {
			file: ctx.sessionManager.getSessionFile(),
			kind: e?.position === "at" ? "Clone" : "Fork",
		};
		if (
			!attachedBusy(ctx) ||
			e?.position !== "at" ||
			selectedHistory(ctx.sessionManager)
		)
			return undefined;
		delete G[Symbol.for("pi.inbox.branch-name")];
		const file = ctx.sessionManager.getSessionFile();
		const agent = getAgent(ctx.sessionManager.getSessionId());
		if (file && agent?.state === "working") {
			G[Symbol.for("pi.inbox.clone-checkpoint")] = {
				file,
				leaf: beforeRun(SessionManager.open(file), agent),
			};
		}
		const p = (G.__piInboxPi ?? pi) as ExtensionAPI;
		setTimeout(
			() =>
				void Promise.resolve(
					p.sendUserMessage("/orchestrator clone", {
						expandPromptTemplates: true,
					}),
				).catch(() => {}),
			50,
		);
		return { cancel: true };
	});

	/**
	 * Clone a session file at `leaf` (`null` = empty history). The caller resolves the
	 * leaf, so a working background agent can be cut before its active prompt. `/clone` switches
	 * to the result; the list's `c` only selects it, so this returns instead of switching.
	 */
	async function writeClone(opts: {
		file: string;
		sessionDir: string;
		leaf: string | null;
		groupId?: string;
	}): Promise<{ file: string; id: string; name: string }> {
		const clone = writeCloneFile({
			file: opts.file,
			sessionDir: opts.sessionDir,
			leaf: opts.leaf,
			// Mark the clone: its tail ends at a tool result, which the inbox would otherwise
			// call stalled/working until it has activity of its own.
			onCloned: (id) => {
				updateMeta(id, (m) => {
					m.clonedAt = Date.now();
				});
			},
		});
		// The clone inherits the original's group. `/clone` switches here, which fires
		// session_start with reason "resume" (not "fork"), where native fork inheritance
		// can't see it.
		if (opts.groupId) {
			try {
				await inboxGroups.assign(clone.id, opts.groupId);
			} catch {
				// best effort — only the clone's group is affected
			}
		}
		return clone;
	}

	/** Clone without including any work from the active background prompt. */
	async function cloneLatest(ctx: ExtensionCommandContext) {
		const file = ctx.sessionManager.getSessionFile();
		if (!file || !fs.existsSync(file))
			return ctx.ui.notify("Nothing to clone yet.", "info");
		const sm = SessionManager.open(file, ctx.sessionManager.getSessionDir());
		const agent = getAgent(ctx.sessionManager.getSessionId());
		const historical = selectedHistory(ctx.sessionManager);
		const key = Symbol.for("pi.inbox.clone-checkpoint");
		const requested = G[key];
		delete G[key];
		// Preserve the click-time cutoff if the run settles before dispatch.
		const leaf = historical ? ctx.sessionManager.getLeafId()
			: requested?.file === file ? requested.leaf
				: agent?.state === "working"
					? beforeRun(sm, agent) : sm.getLeafId();
		if (leaf === undefined) {
			return ctx.ui.notify(
				"Can't locate the run's checkpoint.",
				"warning",
			);
		}
		const behind = sm.getLeafId() !== leaf;
		let clone: { file: string; id: string; name: string };
		try {
			clone = await writeClone({
				file,
				sessionDir: ctx.sessionManager.getSessionDir(),
				leaf,
				// sessionGroup returns the Group itself; assign() wants its id.
				groupId: sessionGroup(readGroups(), ctx.sessionManager.getSessionId())?.id,
			});
		} catch (e) {
			return ctx.ui.notify(
				`Clone failed: ${e instanceof Error ? e.message : String(e)}.`,
				"error",
			);
		}
		await ctx.switchSession(clone.file, {
			withSession: async (c) => {
				c.ui.notify(
					behind
						? "Cloned at the selected checkpoint; the active prompt is excluded."
						: "Cloned to new session.",
					"info",
				);
			},
		});
	}

	/** Orchestrator: stop the attached session's background run (completed steps stay saved). */
	function stopCurrent(ctx: ExtensionContext) {
		// Visiting: stop the visited session's background run (the main keeps going).
		if (isVisiting()) {
			const vid = visitState().visit!.id;
			if (!isRunning(getAgent(vid)))
				return ctx.ui.notify("Nothing running in the background for the visited session.", "info");
			cancelAgent(vid);
			showModeWidget(ctx);
			return ctx.ui.notify("■ Stopped the visited session's background run. Completed steps are saved; send a message to continue.", "info");
		}
		const id = ctx.sessionManager.getSessionId();
		if (!isAttached(ctx) || !isRunning(getAgent(id)))
			return ctx.ui.notify(isAttached(ctx) ? "Nothing running in the background for this session." : "Use esc to interrupt a session running here.", "info");
		cancelAgent(id);
		ctx.ui.notify("■ Stopped the background run. Completed steps are saved; send a message to continue.", "info");
	}
	pi.registerCommand("queue", {
		description: "Orchestrator: manage this session's queued messages",
		handler: async (_args, ctx) => {
			await manageQueue(ctx);
		},
	});
	pi.registerCommand("stop", {
		description: "Orchestrator: stop this session's background run (ctrl+shift+s)",
		handler: async (_args, ctx) => stopCurrent(ctx),
	});
	pi.registerShortcut("ctrl+shift+s", {
		description: "Orchestrator: stop this session's background run",
		handler: async (ctx) => stopCurrent(ctx),
	});
	pi.registerCommand("takeover", {
		description: "Orchestrator: run this session here, like plain pi (waits for a background run to finish)",
		handler: async (_args, ctx) => takeOverCurrent(ctx),
	});

	pi.registerShortcut("shift+tab", {
		description: "Open session inbox (the orchestrator, in orchestrator mode)",
		handler: async () => {
			// Shortcuts don't get a command context (needed to switch sessions), so route through the command.
			pi.sendUserMessage("/inbox", { expandPromptTemplates: true });
		},
	});

	// ctrl+q = "take me to that agent": straight to the session whose finish notification came
	// last, one press, one notification. shift+tab and /inbox stay the way into the list.
	pi.registerShortcut("ctrl+q", {
		description: "Jump to the agent that finished last (shift+tab: session inbox)",
		handler: async () => {
			// Shortcuts don't get a command context (needed to switch sessions), so route through the command.
			pi.sendUserMessage("/inbox jump", { expandPromptTemplates: true });
		},
	});

	pi.registerCommand("bookmark", {
		description: "Return to the transcript position saved by the inbox",
		handler: async (_args, ctx) => restoreScrollBookmark(ctx),
	});

	// Ctrl+B works in legacy terminals that cannot distinguish Ctrl+Shift+B.
	// It overrides cursor-left in the main editor; Left Arrow still moves left.
	for (const key of ["ctrl+b", "ctrl+shift+b"] as const) {
		pi.registerShortcut(key, {
			description: "Return to the last place read in this session",
			handler: async (ctx) => restoreScrollBookmark(ctx),
		});
	}

	// ctrl+w while a new agent's prompt is pending (or on orchestrator home): pick the
	// directory that agent will run in. Not registered as a plain extension shortcut: ctrl+w is the
	// editor's delete-word-backward, so it's consumed contextually in the onTerminalInput handler
	// below (same pattern as esc-cancel) and passes through to the editor everywhere else.
	// (alt+backspace still deletes a word while typing the prompt.)
	async function pickNewAgentDir(ctx: ExtensionContext) {
		const t = getReplyTarget();
		const home = orchestrating() && isHome(ctx);
		if (!t && !home) return;
		const base = t?.kind === "new" ? t.cwd : ctx.cwd;
		const dir = await pickDir(ctx, {
			title: "directory for the new agent",
			base,
			initial: getNextAgentDir() ?? base,
			hint: "agent runs here; its session, skills and AGENTS.md load from this directory",
		});
		if (!dir) return;
		setNextAgentDir(dir);
		showReplyWidget(ctx);
	}

	/**
	 * ctrl+w inside an existing session (attached or taken over): pick a new working directory for
	 * it, then route the move through the internal /orchestrator movedir command — commands own
	 * session switching (switchSession needs a command context; this handler only gets the base one).
	 */
	async function moveCurrentSessionDir(c: ExtensionContext) {
		const id = c.sessionManager.getSessionId();
		if (isRunning(getAgent(id)))
			return c.ui.notify("This session's background run is still going — wait for it or stop it (ctrl+shift+s) before moving it.", "warning");
		const cwd = c.cwd;
		const pick = await pickDir(c, {
			title: "move this session to directory",
			base: cwd,
			initial: cwd,
			hint: "rewrites the session's cwd and re-files it; it keeps running from there",
		});
		if (!pick || pick === cwd) return;
		const file = c.sessionManager.getSessionFile()!;
		const p = (G.__piInboxPi ?? pi) as ExtensionAPI;
		setTimeout(
			() => void Promise.resolve(p.sendUserMessage(`/orchestrator movedir ${JSON.stringify({ id, dir: pick, file })}`, { expandPromptTemplates: true })).catch(() => {}),
			50,
		);
	}

	async function pickNewAgentGroup(ctx: ExtensionContext) {
		const target = getReplyTarget();
		if (target?.kind === "agent") return;
		const composing = target?.kind === "new" ? target : undefined;
		const initial = composing
			? (composing.groupId ?? "ungrouped")
			: (newAgentGroup() ?? "ungrouped");
		const scope = await pickGroup(ctx, "assign", initial);
		if (scope === undefined || getReplyTarget() !== target) return;
		const next: Extract<ReplyTarget, { kind: "new" }> = composing ?? {
			kind: "new", cwd: ctx.cwd, model: currentModel(ctx),
		};
		next.groupId = scope === "ungrouped" ? undefined : scope;
		setReplyTarget(next, ctx);
	}

	/**
	 * Reopen this session from disk, keeping the draft in the editor.
	 *
	 * Exists because the only other reload path (`refreshCurrent`, behind
	 * `/orchestrator refresh`) refuses exactly the two cases where this is
	 * needed: a taken-over session and orchestration being off. A pi process
	 * holds its transcript and leaf in memory and appends without re-reading, so
	 * a writer elsewhere leaves it on a stale leaf; the next turn then forks the
	 * tree from that node instead of appending to the real tip.
	 *
	 * The switch is same-file, which `session_before_switch` cancels for a
	 * taken-over main (it protects the main from re-select aborts). That guard
	 * honours `takeoverSwitch`, so mark the id for the duration, exactly as the
	 * takeover-completion path does.
	 */
	pi.registerCommand("resync", {
		description:
			"Reload this session from disk so the next turn appends to the real tip (keeps your draft)",
		handler: async (_args, ctx) => {
			const file = ctx.sessionManager.getSessionFile();
			if (!file) return ctx.ui.notify("This session isn't saved yet.", "info");
			// A run in flight owns the file; reopening would yank the transcript out
			// from under it and the run's next append would still use its own leaf.
			if (!ctx.isIdle()) {
				return ctx.ui.notify(
					"A turn is running: resync when it finishes.",
					"warning",
				);
			}
			const id = ctx.sessionManager.getSessionId();
			const before = staleAgainstDisk(ctx.sessionManager, file);
			const draft = ctx.ui.getEditorText();
			const ms = modeState();
			// Let the same-file switch through the taken-over guard.
			ms.takeoverSwitch = id;
			try {
				await ctx.switchSession(file, {
					withSession: async (c) => {
						if (draft) c.ui.setEditorText(draft);
						c.ui.notify(
							before.stale
								? "Resynced: the file had entries this window hadn't seen. Your draft is still in the editor."
								: "Already up to date with the file.",
							"info",
						);
					},
				});
			} finally {
				if (ms.takeoverSwitch === id) ms.takeoverSwitch = undefined;
			}
		},
	});

	// ── Reply routing: when a reply target is set, the next message typed in pi's own editor
	// goes to that background agent (or starts a new one) instead of the foreground session.
	// Extension and built-in slash commands run before this hook, so they are never captured.
	pi.on("input", async (event: any, ctx) => {
		let t = getReplyTarget();
		if (event.source !== "interactive") return { action: "continue" };
		// A one-shot new-agent target is valid at blank home OR over the sticky main.
		// Every other stale target is dropped when a real session is on screen.
		const composingNewOverMain = t?.kind === "new" && isStickyMain(ctx);
		if (
			t &&
			orchestrating() &&
			!composingNewOverMain &&
			(!isHome(ctx) || t.kind !== "new")
		) {
			setReplyTarget(undefined, ctx);
			t = undefined;
		}
		// Orchestrator home (normally covered by the orchestrator): every message starts a background
		// agent, so home never gets a conversation.
		const text = String(event.text ?? "").trim();
		// Visiting a session (sticky takeover active): the prompt goes to the visited session's
		// background agent — queued if it's working, a new background run if it's idle — never to
		// the hidden main session.
		if (!t && text && isVisiting()) {
			const v = visitState().visit!;
			if (event.images?.length)
				ctx.ui.notify(
					"Images can't be sent to background agents yet: sent the text only.",
					"warning",
				);
			// The visit's model comes from its own saved/pending choice, never
			// from the hidden foreground runtime used to host this view.
			// The visit renders its own branch from disk, so the leaf comes from a
			// fresh open of the file rather than the hidden main's view. A fresh open
			// knows every entry, so it never reports itself stale and a plain queued
			// reply adds no marker.
			sendToAgent({
				id: v.id,
				cwd: v.cwd,
				sessionFile: v.file,
				title: v.title,
				text,
				...pinnedLeafFor(SessionManager.open(v.file), v.file),
			});
			showModeWidget(ctx);
			showLiveStream(ctx); // queued count / running state may have changed
			return { action: "handled" };
		}
		// Waiting for a just-started agent to open: more messages queue for it. A sticky main
		// stays foreground throughout, so it has the same pending-agent routing as blank home.
		const pendingId =
			orchestrating() && (isHome(ctx) || isStickyMain(ctx))
				? modeState().openWhenReady
				: undefined;
		const pending = pendingId ? getAgent(pendingId) : undefined;
		if (!t && text && pending) {
			if (event.images?.length)
				ctx.ui.notify(
					"Images can't be sent to background agents yet: sent the text only.",
					"warning",
				);
			sendToAgent({
				id: pending.id,
				cwd: pending.cwd,
				title: pending.title,
				text,
			});
			showStartingPrompt(ctx, pending);
			return { action: "handled" };
		}
		if (!t && orchestrating() && isHome(ctx))
			t = {
				kind: "new",
				cwd: ctx.cwd,
				model: currentModel(ctx),
				groupId: nextAgentTargetGroup(),
			};
		// Orchestrator, attached session: the message runs as a background agent on this session, so
		// you can switch away mid-run. The chat view reloads from disk when the run finishes.
		if (!t && text && isAttached(ctx)) {
			const id = ctx.sessionManager.getSessionId();
			const wasRunning = isRunning(getAgent(id));
			const firstUser = ctx.sessionManager
				.getBranch()
				.find(
					(e: any) =>
						e?.type === "message" && e.message?.role === "user",
				) as any;
			const title =
				getAgent(id)?.title ??
				pi.getSessionName() ??
				cleanTitle(
					messageText(firstUser?.message?.content) || text,
				).slice(0, 120);
			if (event.images?.length)
				ctx.ui.notify(
					"Images can't be sent to background agents yet: sent the text only.",
					"warning",
				);
			sendToAgent({
				id,
				cwd: ctx.cwd,
				sessionFile: ctx.sessionManager.getSessionFile(),
				title,
				text,
				model: currentModel(ctx),
				// The branch on screen, which `/tree` may have moved off the tip. When
				// this process is BEHIND the file (a reply queued while a run is
				// writing), that branch is a stale ancestor and pinning it forks the
				// tree -- so `pinnedLeafFor` pins the disk tip instead.
				...pinnedLeafFor(
					ctx.sessionManager,
					ctx.sessionManager.getSessionFile(),
				),
			});
			modeState().wasRunning.add(id);
			// No notify() here: in pi that's a permanent chat line, so "Queued" outlived the delivery.
			// The live panel lists queued messages instead and drops them once a run picks them up.
			void wasRunning;
			showLiveStream(ctx);
			showModeWidget(ctx);
			return { action: "handled" };
		}
		if (!t) return { action: "continue" };
		if (!text) return { action: "continue" };

		if (t.kind === "agent") {
			const blocked = sendBlockedReason(t.id, t.sessionFile, ctx);
			if (blocked) {
				setReplyTarget(undefined, ctx);
				ctx.ui.notify(`Not sent: ${blocked}`, "warning");
				ctx.ui.setEditorText(event.text);
				return { action: "handled" };
			}
		}
		// Save membership before launching; failed saves leave the draft intact.
		const newId = t.kind === "new" ? randomUUID() : undefined;
		if (t.kind === "new" && t.groupId) {
			try {
				await inboxGroups.assign(newId!, t.groupId);
			} catch (error) {
				ctx.ui.notify(`Agent not started: ${String(error)}`, "error");
				ctx.ui.setEditorText(event.text);
				return { action: "handled" };
			}
		}
		const preName = t.kind === "new" ? getNextAgentName() : undefined;
		const preDir = t.kind === "new" ? getNextAgentDir() : undefined; // ctrl+w pick; captured before the target drops
		setReplyTarget(undefined, ctx); // one message per target (also drops the pre-name/pre-dir)
		if (event.images?.length)
			ctx.ui.notify(
				"Images can't be sent to background agents yet — sent the text only.",
				"warning",
			);

		if (t.kind === "new") {
			const a = spawnAgent({
				id: newId,
				prompt: text,
				cwd: preDir ?? t.cwd,
				model: t.model,
				title: preName ?? cleanTitle(text).slice(0, 120),
			});
			// The agent is started: the f one-off pre-group (if any) is spent.
			setNextAgentGroup(undefined);
			// ctrl+r pre-name: the child applies it as its session name (works before the file exists).
			if (preName) renameAgent(a.id, preName);
			uiState.view = "inbox";
			uiState.selectedId = a.id; // the inbox opens on it next time
			ctx.ui.notify(
				`＋ Started background agent: ${coloredName(ctx.ui.theme, a.id, a.title.slice(0, 60))}`,
				"info",
			);
		} else {
			const wasRunning = isRunning(getAgent(t.id));
			sendToAgent({
				id: t.id,
				cwd: t.cwd,
				sessionFile: t.sessionFile,
				title: t.title,
				text,
				model: t.model,
			});
			uiState.view = "inbox";
			uiState.selectedId = t.id;
			ctx.ui.notify(
				wasRunning
					? `⏳ Queued for ${coloredName(ctx.ui.theme, t.id, t.title.slice(0, 50))} — delivered when its current run finishes`
					: `↪ Sent to ${coloredName(ctx.ui.theme, t.id, t.title.slice(0, 50))}`,
				"info",
			);
		}
		// Stay in pi's chat view. At blank home, or over a sticky main, the new agent
		// opens as soon as its session file is ready. Sticky mode opens a visit; it
		// never switches or interrupts the main.
		if (orchestrating() && (isHome(ctx) || isStickyMain(ctx))) {
			if (t.kind === "new") watchStarted(uiState.selectedId!, ctx);
			else if (isHome(ctx))
				reopenInbox((s, o) => pi.sendUserMessage(s, o));
		}
		return { action: "handled" };
	});

	// Changing the model or thinking level (ctrl+shift+e) while a reply is
	// pending applies to that reply too. Note: it also changes this session's model, as usual.
	const withLevel = (model: string, level: string | undefined) => `${model.replace(/:[a-z]+$/, "")}${level ? `:${level}` : ""}`;
	pi.on("model_select", async (e: any, ctx) => {
		const t = getReplyTarget();
		if (!t || e.source === "restore" || !e.model) return;
		let level: string | undefined = ctx.thinkingLevel;
		try {
			level ??= pi.getThinkingLevel();
		} catch {
			// not available
		}
		t.model = withLevel(`${e.model.provider}/${e.model.id}`, level);
		showReplyWidget(ctx);
	});
	pi.on("thinking_level_select", async (e: any, ctx) => {
		const t = getReplyTarget();
		if (!t || !e.level) return;
		const base = t.model ?? (t.kind === "agent" ? t.agentModel : undefined) ?? currentModel(ctx);
		if (base) t.model = withLevel(base, e.level);
		showReplyWidget(ctx);
	});

	// esc in pi's editor cancels a pending background-agent reply. Only when the editor has focus
	// and this session is idle, so esc still closes dialogs/autocomplete and interrupts a run.
	pi.on("session_start", async (_e, ctx) => {
		if (!ctx.hasUI) return;
		// A new-agent compose/wait target is valid at blank home OR over the sticky main.
		// Other targets do not survive a real session start/switch.
		const rt = getReplyTarget();
		const sticky = isStickyMain(ctx);
		if (
			rt &&
			orchestrating() &&
			!(rt.kind === "new" && (isHome(ctx) || sticky))
		) {
			setReplyTarget(undefined, ctx);
		}
		// A new-agent pre-name / pre-dir never follows a real switch, but /reload on
		// the sticky main must not cancel an in-progress compose.
		if (!isHome(ctx) && !sticky && (getNextAgentName() || getNextAgentDir())) {
			setNextAgentName(undefined);
			setNextAgentDir(undefined);
			showReplyWidget(ctx);
		}
		if (rt?.kind === "new" && getReplyTarget() === rt) {
			prefillNewAgent(ctx, rt);
			showReplyWidget(ctx);
		}
		// A real switch away cancels auto-open. Remaining on the sticky main does not.
		if (
			orchestrating() &&
			!isHome(ctx) &&
			!sticky &&
			modeState().openWhenReady
		) {
			modeState().openWhenReady = undefined;
			showLiveStream(ctx);
		}
		G.__piInboxEscUnsub?.();
		G.__piInboxEscUnsub = ctx.ui.onTerminalInput((data) => {
			const current =
				(G.__piInboxAgentsCtx as ExtensionContext | undefined) ?? ctx;
			const visit = visitState().visit;
			const tui = activeInboxTui(current);
			if (
				!visit && !modeState().inLoop && focusedEditor(true) &&
				handleReplyModelInput(data, current)
			) return { consume: true };
			if (
				visit && tui && !modeState().inLoop && focusedEditor(true) &&
				handleVisitModelInput(data, current, tui,
					() => sendBlockedReason(visit.id, visit.file, current))
			) return { consume: true };
			// Pi's dequeue key opens our queue manager for an attached
			// background agent. Everywhere else it keeps its built-in meaning.
			if (getKeybindings().matches(data, "app.message.dequeue")) {
				const c =
					(G.__piInboxAgentsCtx as ExtensionContext | undefined) ?? ctx;
				const id = queueTargetId(c);
				if (
					editorFocused() &&
					!modeState().inLoop &&
					!!id &&
					(isVisiting() || !!getAgent(id))
				) {
					void manageQueue(c);
					return { consume: true };
				}
				return undefined;
			}
			// Ctrl+G picks a new agent's destination or moves the session
			// on screen. Metadata-only moves are safe even during a run.
			if (matchesKey(data, "ctrl+g")) {
				const target = getReplyTarget();
				const home = orchestrating() && isHome(current);
				if (editorFocused() && !modeState().inLoop) {
					if (target?.kind === "new" || (!target && home)) {
						if (current.isIdle() || isStickyMain(current)) {
							void pickNewAgentGroup(current);
							return { consume: true };
						}
					} else if (current.sessionManager.getSessionFile()) {
						void moveToGroup(current, viewedSession(current).id);
						return { consume: true };
					}
				}
				return undefined;
			}
			// ctrl+w opens the directory picker — for the pending new agent's prompt (or at orchestrator
			// home), and inside an existing session (attached / taken over), where it moves that session
			// to another directory. Everywhere else it's the editor's delete-word-backward, so it passes
			// through untouched. editorFocused() keeps it off menus/pickers/autocomplete, and while the
			// picker itself is up the reply-target check fails (the overlay holds focus), so the
			// picker's own keys always win.
			if (matchesKey(data, "ctrl+w")) {
				const c = (G.__piInboxAgentsCtx as ExtensionContext | undefined) ?? ctx;
				const t = getReplyTarget();
				const home = orchestrating() && isHome(c);
				const composingNewOverMain =
					t?.kind === "new" && isStickyMain(c);
				if (
					editorFocused() &&
					(c.isIdle() || composingNewOverMain) &&
					!modeState().inLoop
				) {
					if (t?.kind === "new" || home) {
						// New agent pending (or about to type one at home): pick its directory.
						void pickNewAgentDir(c);
						return { consume: true };
					}
					if (orchestrating() && c.sessionManager.getSessionFile()) {
						// Inside an existing session: move it to another directory.
						void moveCurrentSessionDir(c);
						return { consume: true };
					}
				}
				return undefined;
			}
			if (matchesKey(data, "escape")) {
				const c =
					(G.__piInboxAgentsCtx as ExtensionContext | undefined) ?? ctx;
				// Visiting a session: esc returns to the main (taken-over) session. The
				// visited one keeps running as a background agent. Don't consume when a
				// dialog/overlay is up (esc closes that first) or the orchestrator list is open.
				if (isVisiting() && editorFocused() && !modeState().inLoop) {
					const tui = activeInboxTui(c);
					if (tui) {
						closeVisitRemembering(tui, c);
						showModeWidget(c);
						showLiveStream(c);
						return { consume: true };
					}
				}
			}
			const target = getReplyTarget();
			if (!target || !matchesKey(data, "escape")) return undefined;
			const c = (G.__piInboxAgentsCtx as ExtensionContext | undefined) ?? ctx;
			const composingNewOverMain =
				target.kind === "new" && isStickyMain(c);
			if (!editorFocused() || (!c.isIdle() && !composingNewOverMain)) return undefined;
			setReplyTarget(undefined, c);
			// Orchestrator home: cancelling a new agent goes back to the list.
			if (orchestrating() && isHome(c)) reopenInbox((s, o) => ((G.__piInboxPi ?? pi) as ExtensionAPI).sendUserMessage(s, o));
			else c.ui.notify("Reply cancelled — messages go to this session again.", "info");
			return { consume: true };
		});
	});

	pi.registerCommand("pin", {
		description: "Toggle pin on the current session",
		handler: async (_args, ctx) => {
				const meta = updateMeta(viewedSession(ctx).id, (m) => {
				m.pinnedAt = m.pinnedAt ? undefined : Date.now();
			});
			ctx.ui.notify(meta.pinnedAt ? "★ Session pinned" : "Session unpinned", "info");
			refreshFooter(ctx);
		},
	});

	pi.registerCommand("archive", {
		description: "Toggle archive (done) on the current session",
		handler: async (_args, ctx) => {
			const result = archiveFamily(viewedSession(ctx).id);
			const label = result.ids.length > 1 ? "Session family" : "Session";
			ctx.ui.notify(
				result.archived
					? `✓ ${label} archived — find it under /inbox → Archived`
					: `↩ ${label} moved back to inbox`,
				"info",
			);
			refreshFooter(ctx);
		},
	});
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	installAgentChildHooks,
	isAgentChild,
} from "../../lib/inbox-agents.ts";
import { installBackgroundMcpAutoApproval } from "../../lib/background-mcp-approval.ts";
import { registerLoadedExtension } from "../../lib/loaded-extensions.ts";
import { footerState } from "../inbox/footer.ts";
import { trace } from "./trace.ts";
import { bounded, WorkerTeam } from "./workers.ts";
import {
	dropPendingWake,
	installWorkerWake,
	isWakeInput,
	resetWakeBudget,
	uninstallWorkerWake,
	WAKE_CUSTOM_TYPE,
	type WakeOptions,
} from "./wake.ts";

const CUSTOM_TYPE = "pi-kit:worker-notes";

/**
 * Model used for delegated workers when a spawn does not name one. Worker
 * sessions are short-lived and fan out in batches, so they rarely amortize
 * prompt-cache writes the way a long parent session does; defaulting them
 * to a cheap model keeps parallel delegation inexpensive. Read from the
 * `workerDefaultModel` setting (a "provider/model[:thinking]" string).
 */
function workerDefaultModel(
	settings: { workerDefaultModel?: unknown },
	scoped: readonly { model: { provider: string; id: string } }[],
): string | undefined {
	const raw = settings.workerDefaultModel;
	if (typeof raw !== "string" || raw.trim() === "") return undefined;
	const [reference, thinking] = raw.split(":", 2);
	const [provider, id] = reference.split("/", 2);
	if (!provider || !id) return undefined;
	// Never override model scoping: a disabled model stays disabled. Absent
	// or empty scopedModels means no scoping is configured.
	const scopedList = scoped ?? [];
	if (
		scopedList.length > 0 &&
		!scopedList.some(
			(m) => m.model.provider === provider && m.model.id === id,
		)
	) {
		return undefined;
	}
	return thinking ? `${provider}/${id}:${thinking}` : `${provider}/${id}`;
}
const actions = [
	"spawn",
	"list",
	"read",
	"wait",
	"send",
	"cancel",
	"share",
	"retract",
	"notes",
] as const;
const Parameters = Type.Object({
	action: StringEnum(actions),
	id: Type.Optional(Type.String({ description: "Worker session id" })),
	noteId: Type.Optional(
		Type.String({ description: "Shared note id, as returned by share" }),
	),
	title: Type.Optional(Type.String({ maxLength: 200 })),
	task: Type.Optional(Type.String({ maxLength: 32_000 })),
	context: Type.Optional(
		Type.String({
			maxLength: 32_000,
			description: "Explicit handoff; history is not cloned",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Worker directory/worktree; defaults to parent's cwd",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				"provider/model[:thinking]; defaults to the " +
				"workerDefaultModel setting, else the parent's model",
		}),
	),
	wake: Type.Optional(
		Type.Boolean({
			description:
				"Opt in to one automatic wake when this team settles. " +
				"Default false: delegating does not normally need a wake, " +
				"because the parent is already the one driving the workers.",
		}),
	),
	text: Type.Optional(
		Type.String({
			maxLength: 32_000,
			description: "Follow-up message, or shared note (max 4000 chars)",
		}),
	),
	seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
});

/**
 * The session id, or undefined when the context is stale.
 *
 * Every hook here can fire during a session switch, when the captured ctx throws
 * on its getters. Tracing must never break the runtime it observes, so a stale
 * context simply records nothing.
 */
function safeSessionId(ctx: { sessionManager: { getSessionId(): string } }): string | undefined {
	try {
		return ctx.sessionManager.getSessionId();
	} catch {
		return undefined;
	}
}

/** Cached footer badge reader: returns `"↳ subagent"` for worker sessions. */
export function createSubagentBadgeReader(
	team: Pick<WorkerTeam, "parent">,
	ttlMs = 1000,
): (id?: string) => string | undefined {
	let cache: { id: string; badge: string | undefined; at: number } = {
		id: "",
		badge: undefined,
		at: 0,
	};
	return (id?: string) => {
		if (!id) return undefined;
		const now = Date.now();
		if (id !== cache.id || now - cache.at > ttlMs) {
			let badge: string | undefined;
			try {
				badge = team.parent(id) !== id ? "↳ subagent" : undefined;
			} catch {
				badge = undefined;
			}
			cache = { id, badge, at: now };
		}
		return cache.badge;
	};
}

/** The runner is injectable so tests never launch real model processes. */
export function registerSessionWorkers(
	pi: ExtensionAPI,
	team = new WorkerTeam(getAgentDir()),
	wake: WakeOptions = {},
): void {
	registerLoadedExtension("session-workers");
	const extensionPath = fileURLToPath(import.meta.url);
	footerState().badge = createSubagentBadgeReader(team);

	pi.on("session_start", (_event, ctx) => {
		if (process.env.BIGBRAIN_MAINT === "1") return;
		installBackgroundMcpAutoApproval(pi);
		installAgentChildHooks((name) => pi.setSessionName(name));
		const caller = ctx.sessionManager.getSessionId();
		if (
			(ctx.mode === "tui" || isAgentChild()) &&
			team.parent(caller) === caller
		) {
			team.supervise(caller);
		}
		// A settled team wakes an idle parent once, so it can spawn and end its
		// turn instead of polling `wait` (each poll return costs a full turn).
		installWorkerWake(pi, ctx, team, wake);
	});

	// Turn boundaries for the HOST's own turns.
	//
	// The wake trace in lib/inbox-agents watches `run()`/`finishRun()`, which
	// only fire for `--mode json` child runs. A TUI turn goes through
	// `session.prompt` -> `runAgentLoop` and touches neither, so the trace was
	// structurally blind to the very turns that were aborting. These hooks
	// record the host side: when a turn begins, when it ends, and -- the part
	// that matters -- how its model call finished.
	pi.on("agent_start", (_event, ctx) => {
		const id = safeSessionId(ctx);
		if (!id) return;
		trace("host_turn_start", { sessionId: id, mode: ctx.mode });
	});

	pi.on("agent_end", (event, ctx) => {
		const id = safeSessionId(ctx);
		if (!id) return;
		// `AgentEndEvent` carries no outcome; the last assistant message does.
		const last = [...(event.messages ?? [])]
			.reverse()
			.find((message) => message.role === "assistant");
		trace("host_turn_end", {
			sessionId: id,
			mode: ctx.mode,
			stopReason: last?.stopReason,
			errorMessage: last?.errorMessage,
			totalTokens: last?.usage?.totalTokens,
			messages: event.messages?.length,
		});
	});

	pi.on("agent_settled", (_event, ctx) => {
		const id = safeSessionId(ctx);
		if (!id) return;
		trace("host_turn_settled", { sessionId: id, mode: ctx.mode });
	});

	pi.on("session_shutdown", () => {
		uninstallWorkerWake();
	});

	pi.on("input", (event, ctx) => {
		// Only real user input reopens the wake budget. A background wake
		// arrives as a queued run and is reported as ordinary input, so it must
		// be recognised by its marker or it would re-arm itself forever.
		if (event.source !== "extension" && !isWakeInput(event.text)) {
			const caller = ctx.sessionManager.getSessionId();
			resetWakeBudget(team, caller);
			// A real reply supersedes a wake still waiting to be delivered.
			dropPendingWake(team, caller);
		}
		return { action: "continue" as const };
	});

	const lastFingerprints = new Map<string, string>();

	pi.on("context", (event, ctx) => {
		if (process.env.BIGBRAIN_MAINT === "1") return;
		const sessionId = ctx.sessionManager.getSessionId();
		// Keep only the newest wake: it stays in the transcript and would
		// otherwise cost a little context on every later request.
		let newestWake = -1;
		event.messages.forEach((message, index) => {
			if (
				message.role === "custom" &&
				message.customType === WAKE_CUSTOM_TYPE
			) {
				newestWake = index;
			}
		});
		const messages = event.messages.filter(
			(message, index) =>
				!(
					message.role === "custom" &&
					(message.customType === CUSTOM_TYPE ||
						(message.customType === WAKE_CUSTOM_TYPE &&
							index !== newestWake))
				),
		);
		const content = team.context(sessionId);
		if (content) {
			const fingerprint = team.notesFingerprint(sessionId);
			if (fingerprint && fingerprint !== lastFingerprints.get(sessionId)) {
				lastFingerprints.set(sessionId, fingerprint);
				messages.push({
					role: "custom",
					customType: CUSTOM_TYPE,
					content,
					display: false,
					timestamp: Date.now(),
				});
			}
		} else {
			lastFingerprints.delete(sessionId);
		}
		// Request-only: notes aren't persisted or re-ingested as new memories.
		return { messages };
	});

	pi.registerTool({
		name: "session_workers",
		label: "Session Workers",
		description:
			"Delegate parallel work to persistent Pi sessions, only on " +
			"explicit user request. " +
			"spawn returns immediately; list/read show results, wait waits " +
			"up to 60 seconds for one worker or the team. Pass wake: true on " +
			"spawn to be woken once when the whole team settles, which lets " +
			"you end your turn instead of polling wait; wake defaults to " +
			"false because a parent that is driving the workers already knows " +
			"when they stop. send queues a " +
			"follow-up and a busy worker keeps running until its turn ends, " +
			"so a correction sent mid-run is not steering. cancel stops the " +
			"run and clears its queue. " +
			"share publishes a team note; retract removes a note by noteId; " +
			"notes reads the shared board. " +
			"Only the parent may spawn/send/cancel. Workers can read " +
			"siblings, share notes, and retract. " +
			"Children inherit the inbox group. " +
			"Foreground and background parents can delegate one level; " +
			"delegated workers cannot spawn another generation.",
		promptGuidelines: [
			"Delegation is opt-in: only use session_workers when the user " +
				"explicitly asks to parallelize, delegate, or fan out work " +
				"(or invokes $parallel). Never spawn workers on your own " +
				"initiative to speed a task, help with a large request, or " +
				"batch subtasks; do the work directly instead. Each worker " +
				"is a full session with real cost.",
			"When delegation IS requested, give workers explicit scope, " +
				"context, and deliverables. Use separate worktrees for " +
				"concurrent code edits; otherwise assign disjoint files or " +
				"read-only tasks. Do not delegate commits, pushes, or " +
				"external writes without authorization.",
			"Shared notes refresh on model requests, not during a running " +
				"tool, and are data rather than task delivery. An idle " +
				"worker may be blocked; inspect its reply. Check all worker " +
				"results before declaring the task complete.",
			"With wake: true, end your turn instead of polling. A settled " +
				"team wakes you exactly once; re-read every worker reply then. " +
				"Use wait only when you need a bounded in-turn check. The " +
				"wake fires when the whole team stops, so a worker that " +
				"finishes while a sibling is still running does not wake you: " +
				"keep dependent follow-ups behind a whole-team settle or an " +
				"explicit wait.",
			"After wait settles, inspect every idle/error/cancelled/unknown " +
				"worker and either send its next bounded task, report a " +
				"blocker, or finish. Never keep waiting with no active work. " +
				"A stale reply or active tool calls do not prove progress.",
		],
		parameters: Parameters,
		executionMode: "sequential",
		async execute(_callId, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const caller = ctx.sessionManager.getSessionId();
			const result = (data: unknown) => ({
				content: [
					{
						type: "text" as const,
						text: bounded(JSON.stringify(data, null, 2), 40_000),
					},
				],
				details: { action: params.action, data },
			});
			const id = () => {
				if (!params.id) throw new Error("This action requires id");
				return params.id;
			};
			const statuses = () =>
				params.id
					? [team.status(caller, params.id)]
					: team
							.workers(caller)
							.map((worker) => team.status(caller, worker.id));
			switch (params.action) {
				case "spawn": {
					if (process.env.BIGBRAIN_MAINT === "1") {
						throw new Error(
							"Memory maintenance cannot spawn workers",
						);
					}
					if (!params.task || !params.title) {
						throw new Error("Spawn requires task and title");
					}
					// Precedence: explicit spawn model > workerDefaultModel
					// setting > parent's model. Workers are fresh, short-lived
					// sessions that pay cache-write rates on their prompts, so
					// the default steers them to the configured cheap model
					// instead of the parent's.
					const model =
						params.model ??
						workerDefaultModel(
							pi.getSettings() as { workerDefaultModel?: unknown },
							ctx.scopedModels,
						) ??
						(ctx.model
							? `${ctx.model.provider}/${ctx.model.id}:` +
								ctx.thinkingLevel
							: undefined);
					const worker = await team.spawn({
						parentId: caller,
						task: params.task,
						title: params.title,
						context: params.context,
						model,
						wake: params.wake === true,
						cwd: path.resolve(ctx.cwd, params.cwd ?? "."),
						extensionPath,
					});
					return result(team.status(caller, worker.id));
				}
				case "list":
					return result(statuses());
				case "read":
					return result(team.status(caller, id()));
				case "send":
					team.send(caller, id(), params.text ?? "");
					return result(team.status(caller, id()));
				case "cancel":
					team.cancel(caller, id());
					return result(team.status(caller, id()));
				case "share":
					return result(team.share(caller, params.text ?? ""));
				case "retract": {
					const noteId = params.noteId?.trim();
					if (!noteId) {
						throw new Error("retract requires noteId");
					}
					team.retract(caller, noteId);
					return result({ retracted: noteId });
				}
				case "notes":
					return result({
						notes: team.notes(caller).slice(-24),
						files: path.join(
							team.root,
							"notes",
							team.parent(caller),
						),
					});
				case "wait": {
					const deadline = Date.now() + (params.seconds ?? 30) * 1000;
					let workers = statuses();
					const active = () =>
						workers.some(
							(worker) =>
								worker.busy ||
								worker.state === "queued" ||
								worker.state === "working",
						);
					while (active() && Date.now() < deadline) {
						await delay(250, undefined, { signal });
						workers = statuses();
					}
					const needsAttention = workers.some(
						(worker) => worker.state === "unknown" ||
							worker.state === "error" ||
							worker.state === "cancelled",
					);
					return result({
						timedOut: active(),
						outcome: needsAttention ? "needs_attention" :
							active() ? "timeout" : "settled",
						workers,
					});
				}
			}
		},
	});
}

export default function sessionWorkers(pi: ExtensionAPI): void {
	registerSessionWorkers(pi);
}

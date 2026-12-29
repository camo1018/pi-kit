import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { findSessionFile, type AgentRecord } from "../../lib/inbox-agents.ts";
import { SIDE_CHAT_DEFAULT_TITLE } from "../side-chat/index.ts";
import { WorkerTeam, type Worker } from "../session-workers/workers.ts";

const SESSION_WORKERS_EXT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../session-workers/index.ts",
);

export interface InboxSideChatClone {
	file: string;
	id: string;
	name: string;
}

export interface InboxSideChatDeps {
	agentDir: string;
	team?: Pick<WorkerTeam, "parent" | "spawnBranched">;
	findSession?: (id: string) => string | undefined;
	existsSync?: (p: string) => boolean;
	getAgent: (id: string) => AgentRecord | undefined;
	isRunning: (agent: AgentRecord | undefined) => boolean;
	beforeRun: (
		sm: ReturnType<typeof SessionManager.open>,
		agent: AgentRecord,
	) => string | null | undefined;
	openSession?: (
		file: string,
	) => Pick<
		ReturnType<typeof SessionManager.open>,
		"getLeafId" | "getCwd"
	>;
	writeClone: (opts: {
		file: string;
		sessionDir: string;
		leaf: string | null;
		groupId?: string;
	}) => Promise<InboxSideChatClone>;
	renameSession?: (file: string, title: string) => void;
	groupIdFor: (sessionId: string) => string | undefined;
	extensionPath?: string;
	rmSync?: (file: string) => void;
}

export interface InboxSideChatInput {
	rowId: string;
	rowFile?: string;
	rowCwd: string;
	model?: string;
}

export interface InboxSideChatResult {
	clone: InboxSideChatClone;
	worker: Worker;
	parentId: string;
	cwd: string;
	title: string;
}

/**
 * Create a side-chat child from a selected inbox row.
 *
 * Matches `/side` inside a session: if the selected row is already a
 * subagent/worker, resolves to its root parent and branches from the parent's
 * current context (cutting before an active background run if the parent is
 * currently working).
 */
export async function branchInboxSideChat(
	input: InboxSideChatInput,
	deps: InboxSideChatDeps,
): Promise<InboxSideChatResult> {
	const team = deps.team ?? new WorkerTeam(deps.agentDir);
	const rootParentId = team.parent(input.rowId);
	const findFn = deps.findSession ?? findSessionFile;
	const exists = deps.existsSync ?? fs.existsSync;

	const sourceFile =
		rootParentId === input.rowId
			? input.rowFile || deps.getAgent(rootParentId)?.sessionFile
			: findFn(rootParentId) || deps.getAgent(rootParentId)?.sessionFile;

	if (!sourceFile || !exists(sourceFile)) {
		throw new Error(
			rootParentId === input.rowId
				? "That session isn't saved yet — nothing to branch."
				: `Could not find parent session file (${rootParentId}).`,
		);
	}

	const openFn =
		deps.openSession ?? ((f: string) => SessionManager.open(f));
	const parentSm = openFn(sourceFile);
	const parentAgent = deps.getAgent(rootParentId);
	const leaf = deps.isRunning(parentAgent)
		? deps.beforeRun(
				parentSm as ReturnType<typeof SessionManager.open>,
				parentAgent!,
			)
		: parentSm.getLeafId();

	if (leaf === undefined) {
		throw new Error(
			"Can't locate the run's checkpoint, so nothing was branched.",
		);
	}

	const title = SIDE_CHAT_DEFAULT_TITLE;
	const clone = await deps.writeClone({
		file: sourceFile,
		sessionDir: path.dirname(sourceFile),
		leaf,
		groupId: deps.groupIdFor(rootParentId),
	});

	const renameSession =
		deps.renameSession ??
		((clonedFile: string, name: string) => {
			SessionManager.open(clonedFile).appendSessionInfo(name);
		});
	renameSession(clone.file, title);

	const cwd = parentSm.getCwd() || input.rowCwd;
	let worker: Worker;
	try {
		worker = await team.spawnBranched({
			id: clone.id,
			sessionFile: clone.file,
			parentId: rootParentId,
			title,
			cwd,
			model: input.model,
			extensionPath: deps.extensionPath ?? SESSION_WORKERS_EXT,
			wake: false,
		});
	} catch (error) {
		try {
			(deps.rmSync ?? ((f) => fs.rmSync(f, { force: true })))(
				clone.file,
			);
		} catch {
			// best effort cleanup of orphan clone
		}
		throw error;
	}

	return { clone, worker, parentId: rootParentId, cwd, title };
}

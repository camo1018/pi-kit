/**
 * Side-chat extension: branch the current session at its current leaf,
 * register it as a `session-workers` child under the current session, and
 * switch straight into it.
 *
 * Trigger: `/side` command or `ctrl+shift+b` shortcut.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	getAgentDir,
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { findSessionFile } from "../../lib/inbox-agents.ts";
import { writeClone, type CloneResult } from "../../lib/session-clone.ts";
import { WorkerTeam, type Worker } from "../session-workers/workers.ts";

export const SIDE_CHAT_SHORTCUT = "ctrl+shift+b";
export const SIDE_CHAT_DEFAULT_TITLE = "New sidechat";

const SESSION_WORKERS_EXT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../session-workers/index.ts",
);

export interface SideChatDeps {
	clone?: typeof writeClone;
	team?: Pick<WorkerTeam, "parent" | "spawnBranched">;
	findSession?: (id: string) => string | undefined;
	openSession?: (file: string) => Pick<
		ReturnType<typeof SessionManager.open>,
		"getLeafId" | "getSessionDir"
	>;
	renameSession?: (file: string, title: string) => void;
	extensionPath?: string;
}

export interface SideChatResult {
	clone: CloneResult;
	worker: Worker;
	title: string;
}

/**
 * Clone the root parent session at its current leaf, register it as a
 * `session-workers` child (no wake), and switch to it. When invoked from
 * inside an existing side-chat/worker, clones the root parent's history
 * rather than the current side-chat's history.
 */
export async function startSideChat(
	ctx: ExtensionCommandContext,
	deps: SideChatDeps = {},
): Promise<SideChatResult> {
	const currentFile = ctx.sessionManager.getSessionFile();
	if (!currentFile) {
		throw new Error("Side chat requires a saved session file");
	}
	const currentId = ctx.sessionManager.getSessionId();
	const cwd = ctx.sessionManager.getCwd();
	const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const title = SIDE_CHAT_DEFAULT_TITLE;
	const team = deps.team ?? new WorkerTeam(getAgentDir());
	const rootParentId = team.parent(currentId);

	let sourceFile = currentFile;
	let sessionDir = ctx.sessionManager.getSessionDir();
	let leaf = ctx.sessionManager.getLeafId();

	if (rootParentId !== currentId) {
		const findFn = deps.findSession ?? findSessionFile;
		const parentFile = findFn(rootParentId);
		if (!parentFile) {
			throw new Error(`Could not find parent session file (${rootParentId})`);
		}
		const openFn = deps.openSession ?? ((f: string) => SessionManager.open(f));
		const parentSm = openFn(parentFile);
		sourceFile = parentFile;
		sessionDir = parentSm.getSessionDir();
		leaf = parentSm.getLeafId();
	}

	const cloneFn = deps.clone ?? writeClone;
	const cloned = cloneFn({ file: sourceFile, sessionDir, leaf });

	const renameSession =
		deps.renameSession ??
		((clonedFile: string, name: string) => {
			SessionManager.open(clonedFile).appendSessionInfo(name);
		});
	renameSession(cloned.file, title);

	let worker: Worker;
	try {
		worker = await team.spawnBranched({
			id: cloned.id,
			sessionFile: cloned.file,
			parentId: rootParentId,
			title,
			cwd,
			model,
			extensionPath: deps.extensionPath ?? SESSION_WORKERS_EXT,
			wake: false,
		});
	} catch (error) {
		try {
			fs.rmSync(cloned.file, { force: true });
		} catch {
			// best effort cleanup of orphan clone
		}
		throw error;
	}

	await ctx.switchSession(cloned.file);
	return { clone: cloned, worker, title };
}

export default function sideChatExtension(pi: ExtensionAPI) {
	pi.registerCommand("side", {
		description:
			"Branch a side-chat sub-agent from the current session position and switch to it",
		handler: async (_args, ctx) => {
			try {
				await startSideChat(ctx);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Side chat failed: ${msg}`, "error");
			}
		},
	});

	pi.registerShortcut(SIDE_CHAT_SHORTCUT, {
		description:
			"Branch a side-chat sub-agent from the current session position and switch to it",
		handler: async () => {
			// Shortcuts don't receive a command context (needed for switchSession),
			// so route through `/side`.
			pi.sendUserMessage("/side", { expandPromptTemplates: true });
		},
	});
}

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sideChatExtension, {
	SIDE_CHAT_DEFAULT_TITLE,
	SIDE_CHAT_SHORTCUT,
	startSideChat,
} from "./index.ts";
import { composeFooterLine } from "../inbox/footer.ts";
import { createSubagentBadgeReader } from "../session-workers/index.ts";
import { WorkerTeam } from "../session-workers/workers.ts";

test("startSideChat clones at current leaf, registers child worker without prompt, and switches to it", async () => {
	const calls: Record<string, unknown> = {};
	const fakeCtx = {
		model: { provider: "example-provider", id: "model-1" },
		sessionManager: {
			getSessionFile: () => "/tmp/parent.jsonl",
			getSessionDir: () => "/tmp/sessions",
			getLeafId: () => "leaf-1234",
			getSessionId: () => "11111111-1111-4111-8111-111111111111",
			getCwd: () => "/tmp/repo",
			getSessionName: () => "Parent session",
			getBranch: () => [],
		},
		async switchSession(file: string) {
			calls.switchedTo = file;
			return { cancelled: false };
		},
	} as never;

	const res = await startSideChat(fakeCtx, {
		clone(opts) {
			calls.clone = opts;
			return {
				file: "/tmp/sessions/cloned.jsonl",
				id: "22222222-2222-4222-8222-222222222222",
				name: "Parent session - Clone",
			};
		},
		renameSession(file, title) {
			calls.rename = { file, title };
		},
		team: {
			parent(id) {
				return id;
			},
			async spawnBranched(opts) {
				calls.spawnBranched = opts;
				return {
					id: opts.id,
					parentId: opts.parentId,
					title: opts.title,
					cwd: opts.cwd,
					extensionPath: opts.extensionPath,
					createdAt: 1,
					ownerPid: process.pid,
					wake: opts.wake,
				};
			},
		},
		extensionPath: "/ext/session-workers/index.ts",
	});

	assert.deepEqual(calls.clone, {
		file: "/tmp/parent.jsonl",
		sessionDir: "/tmp/sessions",
		leaf: "leaf-1234",
	});
	assert.deepEqual(calls.rename, {
		file: "/tmp/sessions/cloned.jsonl",
		title: SIDE_CHAT_DEFAULT_TITLE,
	});
	assert.deepEqual(calls.spawnBranched, {
		id: "22222222-2222-4222-8222-222222222222",
		sessionFile: "/tmp/sessions/cloned.jsonl",
		parentId: "11111111-1111-4111-8111-111111111111",
		title: SIDE_CHAT_DEFAULT_TITLE,
		cwd: "/tmp/repo",
		model: "example-provider/model-1",
		extensionPath: "/ext/session-workers/index.ts",
		wake: false,
	});
	assert.equal(calls.switchedTo, "/tmp/sessions/cloned.jsonl");
	assert.equal(res.title, "New sidechat");
});

test("startSideChat from inside a side-chat clones the root parent's history, not the side-chat's", async () => {
	const calls: Record<string, unknown> = {};
	const rootId = "11111111-1111-4111-8111-111111111111";
	const sideId = "22222222-2222-4222-8222-222222222222";
	const newSideId = "33333333-3333-4333-8333-333333333333";

	const fakeCtx = {
		model: { provider: "example-provider", id: "model-1" },
		sessionManager: {
			getSessionFile: () => "/tmp/sessions/side-a.jsonl",
			getSessionDir: () => "/tmp/sessions",
			getLeafId: () => "side-a-leaf",
			getSessionId: () => sideId,
			getCwd: () => "/tmp/repo",
		},
		async switchSession(file: string) {
			calls.switchedTo = file;
			return { cancelled: false };
		},
	} as never;

	await startSideChat(fakeCtx, {
		team: {
			parent(id) {
				assert.equal(id, sideId);
				return rootId;
			},
			async spawnBranched(opts) {
				calls.spawnBranched = opts;
				return {
					id: opts.id,
					parentId: opts.parentId,
					title: opts.title,
					cwd: opts.cwd,
					extensionPath: opts.extensionPath,
					createdAt: 1,
					ownerPid: process.pid,
					wake: opts.wake,
				};
			},
		},
		findSession(id) {
			assert.equal(id, rootId);
			return "/tmp/sessions/root-parent.jsonl";
		},
		openSession(file) {
			assert.equal(file, "/tmp/sessions/root-parent.jsonl");
			return {
				getLeafId: () => "root-leaf-999",
				getSessionDir: () => "/tmp/sessions",
			};
		},
		clone(opts) {
			calls.clone = opts;
			return {
				file: "/tmp/sessions/side-b.jsonl",
				id: newSideId,
				name: "Root - Clone",
			};
		},
		renameSession() {},
		extensionPath: "/ext/session-workers/index.ts",
	});

	assert.deepEqual(calls.clone, {
		file: "/tmp/sessions/root-parent.jsonl",
		sessionDir: "/tmp/sessions",
		leaf: "root-leaf-999",
	});
	assert.equal(
		(calls.spawnBranched as { parentId: string }).parentId,
		rootId,
	);
	assert.equal(calls.switchedTo, "/tmp/sessions/side-b.jsonl");
});

test("startSideChat rejects unsaved sessions", async () => {
	const fakeCtx = {
		sessionManager: {
			getSessionFile: () => undefined,
		},
	} as never;
	await assert.rejects(() => startSideChat(fakeCtx), /saved session file/);
});

test("WorkerTeam.spawnBranched without prompt registers worker without starting a background run", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "side-chat-team-"));
	const sessionFile = path.join(tmp, "branched.jsonl");
	fs.writeFileSync(sessionFile, "{}\n");
	const sent: unknown[] = [];
	const renamed: unknown[] = [];
	const fakeRunner = {
		spawn() {
			throw new Error("should not call spawn");
		},
		send(opts: unknown) {
			sent.push(opts);
			return {} as never;
		},
		cancel() {},
		get() {
			return undefined;
		},
		find() {
			return undefined;
		},
		writerElsewhere() {
			return undefined;
		},
		rename(id: string, title: string) {
			renamed.push({ id, title });
		},
		supervise() {},
	};

	const team = new WorkerTeam(tmp, fakeRunner as never);
	const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

	const worker = await team.spawnBranched({
		id: childId,
		sessionFile,
		parentId,
		title: "Parent - Side",
		cwd: tmp,
		model: "example/model-1",
		extensionPath: "/ext/session-workers/index.ts",
		wake: false,
	});

	assert.equal(worker.id, childId);
	assert.equal(worker.parentId, parentId);
	assert.equal(worker.wake, false);
	assert.equal(renamed.length, 1);
	assert.equal(sent.length, 0);

	// Branching from inside a worker attaches to the same root parent.
	const grandChildId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	const grandChildFile = path.join(tmp, "branched-2.jsonl");
	fs.writeFileSync(grandChildFile, "{}\n");
	const sibling = await team.spawnBranched({
		id: grandChildId,
		sessionFile: grandChildFile,
		parentId: childId,
		title: "Parent - Side",
		cwd: tmp,
		model: "example/model-1",
		extensionPath: "/ext/session-workers/index.ts",
		wake: false,
	});
	assert.equal(sibling.id, grandChildId);
	assert.equal(sibling.parentId, parentId);

	fs.rmSync(tmp, { recursive: true, force: true });
});

test("extension registers /side command and ctrl+shift+b shortcut routing to /side", async () => {
	const commands: string[] = [];
	const shortcuts = new Map<string, () => Promise<void>>();
	const sent: Array<{ text: string; opts: unknown }> = [];
	sideChatExtension({
		registerCommand(name: string) {
			commands.push(name);
		},
		registerShortcut(key: string, spec: { handler: () => Promise<void> }) {
			shortcuts.set(key, spec.handler);
		},
		sendUserMessage(text: string, opts: unknown) {
			sent.push({ text, opts });
		},
	} as never);
	assert.deepEqual(commands, ["side"]);
	assert.ok(shortcuts.has(SIDE_CHAT_SHORTCUT));
	await shortcuts.get(SIDE_CHAT_SHORTCUT)!();
	assert.deepEqual(sent, [
		{ text: "/side", opts: { expandPromptTemplates: true } },
	]);
});

test("subagent badge renders after group and before title on the footer line", () => {
	const team = {
		parent: (id: string) => (id === "child-1" ? "parent-1" : id),
	};
	const badge = createSubagentBadgeReader(team, 0);
	assert.equal(badge("child-1"), "↳ subagent");
	assert.equal(badge("parent-1"), undefined);

	const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const line = composeFooterLine(
		{
			group: "Payments",
			badge: badge("child-1"),
			name: "New sidechat",
			dir: "~/Code/pi-kit",
			branch: "main",
		},
		100,
		plain,
	);
	assert.ok(line?.startsWith("Payments • ↳ subagent • New sidechat"));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { SIDE_CHAT_DEFAULT_TITLE } from "../side-chat/index.ts";
import { branchInboxSideChat } from "./side-chat.ts";

test("branchInboxSideChat on a normal row clones it and registers a child under it", async () => {
	const calls: Record<string, unknown> = {};
	const res = await branchInboxSideChat(
		{
			rowId: "parent-1",
			rowFile: "/tmp/sessions/parent-1.jsonl",
			rowCwd: "/tmp/repo",
			model: "example-provider/model-1",
		},
		{
			agentDir: "/tmp/agent",
			team: {
				parent: (id) => id,
				spawnBranched: async (opts) => {
					calls.spawn = opts;
					return { id: opts.id, parentId: opts.parentId } as any;
				},
			},
			existsSync: () => true,
			getAgent: () => undefined,
			isRunning: () => false,
			beforeRun: () => {
				throw new Error("should not call beforeRun when idle");
			},
			openSession: () => ({
				getLeafId: () => "leaf-1",
				getCwd: () => "/tmp/repo",
			}),
			writeClone: async (opts) => {
				calls.clone = opts;
				return {
					file: "/tmp/sessions/side-1.jsonl",
					id: "side-1",
					name: "old",
				};
			},
			renameSession: (file, title) => {
				calls.rename = { file, title };
			},
			groupIdFor: (id) => (id === "parent-1" ? "grp-1" : undefined),
			extensionPath: "/ext/session-workers/index.ts",
		},
	);

	assert.equal(res.parentId, "parent-1");
	assert.equal(res.clone.id, "side-1");
	assert.deepEqual(calls.clone, {
		file: "/tmp/sessions/parent-1.jsonl",
		sessionDir: "/tmp/sessions",
		leaf: "leaf-1",
		groupId: "grp-1",
	});
	assert.deepEqual(calls.rename, {
		file: "/tmp/sessions/side-1.jsonl",
		title: SIDE_CHAT_DEFAULT_TITLE,
	});
	assert.deepEqual(calls.spawn, {
		id: "side-1",
		sessionFile: "/tmp/sessions/side-1.jsonl",
		parentId: "parent-1",
		title: SIDE_CHAT_DEFAULT_TITLE,
		cwd: "/tmp/repo",
		model: "example-provider/model-1",
		extensionPath: "/ext/session-workers/index.ts",
		wake: false,
	});
});

test("branchInboxSideChat on a subagent row branches from the root parent's context", async () => {
	const calls: Record<string, unknown> = {};
	const res = await branchInboxSideChat(
		{
			rowId: "sub-1",
			rowFile: "/tmp/sessions/sub-1.jsonl",
			rowCwd: "/tmp/sub-cwd",
			model: "example-provider/model-1",
		},
		{
			agentDir: "/tmp/agent",
			team: {
				parent: (id) => (id === "sub-1" ? "root-parent" : id),
				spawnBranched: async (opts) => {
					calls.spawn = opts;
					return { id: opts.id, parentId: opts.parentId } as any;
				},
			},
			findSession: (id) =>
				id === "root-parent"
					? "/tmp/sessions/root-parent.jsonl"
					: undefined,
			existsSync: () => true,
			getAgent: (id) =>
				id === "root-parent" ? ({ id: "root-parent" } as any) : undefined,
			isRunning: (a) => Boolean(a),
			beforeRun: () => "parent-checkpoint-leaf",
			openSession: (file) => {
				calls.opened = file;
				return {
					getLeafId: () => "should-not-use-active-leaf",
					getCwd: () => "/tmp/parent-cwd",
				};
			},
			writeClone: async (opts) => {
				calls.clone = opts;
				return {
					file: "/tmp/sessions/side-2.jsonl",
					id: "side-2",
					name: "old",
				};
			},
			renameSession: () => {},
			groupIdFor: (id) => (id === "root-parent" ? "grp-root" : undefined),
			extensionPath: "/ext/session-workers/index.ts",
		},
	);

	assert.equal(res.parentId, "root-parent");
	assert.equal(calls.opened, "/tmp/sessions/root-parent.jsonl");
	assert.deepEqual(calls.clone, {
		file: "/tmp/sessions/root-parent.jsonl",
		sessionDir: "/tmp/sessions",
		leaf: "parent-checkpoint-leaf",
		groupId: "grp-root",
	});
	assert.equal((calls.spawn as any).parentId, "root-parent");
	assert.equal((calls.spawn as any).cwd, "/tmp/parent-cwd");
});

test("branchInboxSideChat cleans up orphan clone if spawnBranched fails", async () => {
	let removed: string | undefined;
	await assert.rejects(
		() =>
			branchInboxSideChat(
				{
					rowId: "parent-1",
					rowFile: "/tmp/sessions/parent-1.jsonl",
					rowCwd: "/tmp/repo",
				},
				{
					agentDir: "/tmp/agent",
					team: {
						parent: (id) => id,
						spawnBranched: async () => {
							throw new Error("boom");
						},
					},
					existsSync: () => true,
					getAgent: () => undefined,
					isRunning: () => false,
					beforeRun: () => null,
					openSession: () => ({
						getLeafId: () => "leaf-1",
						getCwd: () => "/tmp/repo",
					}),
					writeClone: async () => ({
						file: "/tmp/sessions/orphan.jsonl",
						id: "orphan",
						name: "old",
					}),
					renameSession: () => {},
					groupIdFor: () => undefined,
					rmSync: (f) => {
						removed = f;
					},
				},
			),
		/boom/,
	);
	assert.equal(removed, "/tmp/sessions/orphan.jsonl");
});

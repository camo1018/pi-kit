/**
 * The model-call glue for auto-titling: read the config file, sample a session
 * file, and run ONE request through pi's model registry.
 *
 * Kept apart from `session-title.ts` so the pure logic there stays importable
 * without pi, and kept apart from the TUI so both entry points (inbox `ctrl+r+`
 * and the session shortcut) share exactly one implementation.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Completer,
	type SessionTitleConfig,
	mergeConfig,
	readTranscript,
	suggestTitle,
	type SuggestOutcome,
} from "./session-title.ts";

const AGENT_DIR = path.join(os.homedir(), ".pi", "agent");
export const CONFIG_PATH = path.join(AGENT_DIR, "session-title.json");

/** Never throws: a missing or broken config file means "use the defaults". */
export function loadConfig(): SessionTitleConfig {
	try {
		if (!fs.existsSync(CONFIG_PATH)) return mergeConfig(undefined);
		return mergeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")));
	} catch {
		return mergeConfig(undefined);
	}
}

/**
 * A model call bound to one `ctx`, through the registry's request-time auth.
 *
 * Uses `complete`, not `completeSimple`: ModelRegistry exposes `complete`,
 * `stream` and `streamSimple` only -- `completeSimple` lives on the lower-level
 * ModelRuntime and is NOT on the registry the extension context hands us.
 * `complete` already resolves credentials at request time, so no separate
 * `getApiKeyAndHeaders` call is needed (and resolving it twice would be a
 * second credential lookup per suggestion).
 *
 * A thinking level goes through `streamSimple(...).result()` instead, because
 * it is a provider-neutral option: `complete`'s per-API option type has no
 * `reasoning` field (`ApiStreamOptions` narrows to `OpenAICompletionsOptions`,
 * which only carries the provider-native `reasoningEffort`). Passing
 * `reasoning` there would need a cast and would skip pi's level clamping, so
 * the level would not survive a model whose `thinkingLevelMap` lacks it.
 * `streamSimple` is the same request through the same registry auth -- just the
 * path that clamps and maps the level per model.
 */
export function registryCompleter(ctx: ExtensionContext): Completer {
	return async ({ provider, id, prompt, maxTokens, thinking, signal }) => {
		const model = ctx.modelRegistry.find(provider, id);
		if (!model) throw new Error(`model ${provider}/${id} not found`);
		const context = { messages: [{ role: "user" as const, content: prompt }] };
		const options = { maxTokens, temperature: 0, signal, maxRetries: 0 };
		const res = thinking
			? await ctx.modelRegistry
					.streamSimple(model, context, { ...options, reasoning: thinking })
					.result()
			: await ctx.modelRegistry.complete(model, context, options);
		if (res.stopReason === "error") throw new Error(res.errorMessage || "model error");
		if (res.stopReason === "aborted") throw new Error("aborted");
		// "length" means the budget ran out mid-answer. With a reasoning model that
		// is the common outcome at a low cap: the thinking block consumes every
		// token and no text is produced at all, which otherwise reads as a useless
		// "empty response" and sends you looking at the wrong thing.
		if (res.stopReason === "length") {
			throw new Error(
				`hit the ${maxTokens}-token cap before answering (raise maxTokens)`,
			);
		}
		const text = (res.content ?? [])
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			// Join on a space, not "": providers split one answer across blocks at
			// arbitrary points, so "Allowlist" + "gap" is one name, not a newline.
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		return text || undefined;
	};
}

/**
 * Read a session file and ask for a title.
 *
 * Reads only the head and tail of large files: a 30k-turn session does not need
 * to be loaded whole to name it, and the sample only keeps the opener plus a few
 * recent prompts anyway.
 */
export async function suggestForFile(
	ctx: ExtensionContext,
	file: string,
	cfg: SessionTitleConfig = loadConfig(),
): Promise<SuggestOutcome> {
	let jsonl: string;
	try {
		jsonl = readCapped(file);
	} catch (e) {
		return {
			ok: false,
			reason: e instanceof Error ? e.message : String(e),
			ms: 0,
		};
	}
	const sample = readTranscript(jsonl);
	// Inherit the session's own model when the config names none.
	const own = ctx.model;
	const fallbackRef = own ? `${own.provider}/${own.id}` : undefined;
	return suggestTitle(sample, cfg, registryCompleter(ctx), fallbackRef);
}

/** Whole file under the cap, else the first and last slice (opener + recent). */
function readCapped(file: string, cap = 4 * 1024 * 1024): string {
	const size = fs.statSync(file).size;
	if (size <= cap) return fs.readFileSync(file, "utf-8");
	const fd = fs.openSync(file, "r");
	try {
		const half = Math.floor(cap / 2);
		const head = Buffer.alloc(half);
		const tail = Buffer.alloc(half);
		fs.readSync(fd, head, 0, half, 0);
		fs.readSync(fd, tail, 0, half, Math.max(0, size - half));
		// Split on newlines so neither half starts or ends mid-record.
		const headText = head.toString("utf-8").split("\n").slice(0, -1).join("\n");
		const tailText = tail.toString("utf-8").split("\n").slice(1).join("\n");
		return `${headText}\n${tailText}`;
	} finally {
		fs.closeSync(fd);
	}
}

// Extensions load through jiti, whose TypeScript parser REJECTS things node's
// type stripping happily ignores — most importantly a duplicate type/destructure
// declaration. That shipped once: a `type ScreenAction` was left behind when a
// second one was added, every unit test passed (node strips types without a
// redeclaration check, and test files import the module the "wrong" way for this
// class of error to surface), and pi refused to start with
//   ParseError: Identifier 'ScreenAction' has already been declared.
//
// So the suite parses every extension entry point with the SAME jiti build pi
// uses. No pi install / no jiti means skip, not fail: the check is a guard, not
// a dependency.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/** The jiti that ships inside the managed pi install, if there is one. */
function piJiti(): string | undefined {
	const root = join(homedir(), ".pi", "agent", "install");
	let version: string | undefined;
	try {
		version = readFileSync(join(root, "current-version"), "utf-8").trim();
	} catch {
		return undefined;
	}
	if (!version) return undefined;
	const jiti = join(root, "releases", version, "node_modules", "jiti", "lib", "jiti.cjs");
	const release = join(root, "releases", version, "node_modules");
	return existsSync(jiti) ? JSON.stringify({ jiti, release }) : undefined;
}

/** Parse a file the way the loader does, and report the error message if any. */
function parseWith(jitiPath: string, release: string, file: string): string | undefined {
	const script = `
		const jiti = require(${JSON.stringify(jitiPath)});
		const j = jiti.createJiti(${JSON.stringify(release + "/")});
		const fs = require("fs");
		const file = process.argv[1];
		try {
			j.evalModule(fs.readFileSync(file, "utf8"), { filename: file, async: false, cache: false });
		} catch (e) {
			process.stdout.write(String(e && e.message || e));
		}
	`;
	try {
		const out = execFileSync(process.execPath, ["-e", script, file], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return out.trim() || undefined;
	} catch (e: any) {
		return String(e?.stderr || e?.message || e);
	}
}

const found = piJiti();
const cfg = found ? JSON.parse(found) : undefined;

test("every extension entry point parses under pi's own jiti", { skip: !cfg }, () => {
	const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8"));
	const entries: string[] = pkg.pi?.extensions ?? [];
	assert.ok(entries.length > 0, "package.json lists no extensions");
	for (const rel of entries) {
		const file = new URL(`../../${rel}`, import.meta.url).pathname;
		assert.ok(existsSync(file), `${rel} is listed in package.json but does not exist`);
		const error = parseWith(cfg.jiti, cfg.release, file);
		assert.equal(error, undefined, `${rel} fails to load under jiti: ${error}`);
	}
});

test("the check actually catches a duplicate declaration", { skip: !cfg }, () => {
	// Ablation for the guard itself: if this passes against a broken file, the
	// check above is decoration.
	const home = mkdtempSync(join(tmpdir(), "pi-parse-"));
	const broken = join(home, "broken.ts");
	writeFileSync(
		broken,
		"type Dup = { a: string };\ntype Dup = { b: string };\nexport const x: Dup = { b: \"x\" };\n",
	);
	try {
		const error = parseWith(cfg.jiti, cfg.release, broken);
		assert.match(error ?? "", /already been declared/, "the guard must reject it");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

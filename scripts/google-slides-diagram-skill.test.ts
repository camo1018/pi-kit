import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SKILL_DIR = join(ROOT, "skills/google-slides-diagram");
const SKILL_PATH = join(SKILL_DIR, "SKILL.md");

const skill = readFileSync(SKILL_PATH, "utf8");
const patterns = readFileSync(
	join(SKILL_DIR, "references/api-patterns.md"),
	"utf8",
);

const fenced = (language: string) =>
	[...patterns.matchAll(
		new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\\n\`\`\``, "g"),
	)].map((match) => match[1]);

// Offline checks: never call Google or create live test files.
test("portable skill metadata", () => {
	const header = skill.match(/^---\n([\s\S]*?)\n---\n/);
	assert.ok(header);
	const name = header[1].match(/^name: (.+)$/m)?.[1];
	assert.equal(name, "google-slides-diagram");
	assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
	assert.ok(name.length <= 64);
	const description = header[1]
		.split("description: >\n")[1]
		?.split("\n")
		.map((line) => line.trim())
		.join(" ")
		.trim();
	assert.ok(description && description.length <= 1024);
});

test("unsupported tabs get a Slides link without Doc writes", () => {
	assert.ok(skill.includes("## Placement preference"));
	assert.match(skill, /intended location on the\s+first tab/);
	assert.match(skill, /intended location is on a secondary tab/);
	assert.match(skill, /return the editable Slides link in chat/);
	assert.match(skill, /leave the Doc\s+unchanged/);
	assert.match(skill, /Do not add placeholder paragraphs/);
	assert.match(skill, /Skip all Doc text, formatting, source-link/);
	assert.match(skill, /Do not ask for placement confirmation again/);
	assert.match(patterns, /leave the Doc unchanged/);
	assert.match(patterns, /Do not relocate the image or\s+source link/);
	assert.match(patterns, /Skip all Doc\s+text, formatting, source-link/);
	assert.ok(!skill.includes("**top of the first tab**"));
	assert.ok(!skill.includes("top-of-first-tab fallback"));
	assert.ok(!patterns.includes("let the user move them"));
});

test("embedding and refresh require supported target placement", () => {
	const embed = skill.split("### Embed the PNG and source link\n")[1];
	assert.match(embed, /^\nRun this section only when the image tool supports/);
	assert.ok(
		embed.indexOf("before checking this condition") <
			embed.indexOf("1. Recheck"),
	);
	assert.match(skill, /If the tool supports the intended secondary-tab/);
	assert.match(skill, /update the Slides source\s+only/);
	assert.match(skill, /existing embedded PNG\s+still needs manual refresh/);
	assert.match(patterns, /Run the Doc edit examples below only when/);
});

test("companion skills and reference paths exist", () => {
	for (const path of [
		"../google-drive/SKILL.md",
		"../google-doc-style/SKILL.md",
		"references/api-patterns.md",
	]) {
		assert.ok(skill.includes(path));
		assert.ok(readFileSync(join(SKILL_DIR, path), "utf8").length);
	}
});

test("request examples are JSON and use correct native fill fields", () => {
	const examples = fenced("json").map((code) => JSON.parse(code));
	assert.equal(examples.length, 2);
	for (const requests of examples) {
		assert.ok(Array.isArray(requests));
		assert.ok(requests.length <= 100);
		for (const request of requests) {
			assert.equal(Object.keys(request).length, 1);
		}
	}
	const shape = examples[0].find((r) => r.updateShapeProperties)
		.updateShapeProperties.shapeProperties;
	assert.ok(shape.outline.outlineFill.solidFill);
	assert.equal(shape.outline.solidFill, undefined);
	const line = examples[1].find((r) => r.updateLineProperties)
		.updateLineProperties.lineProperties;
	assert.ok(line.lineFill.solidFill);
	assert.equal(line.endArrow, "FILL_ARROW");
});

test("JavaScript examples parse without executing tool calls", () => {
	const examples = fenced("javascript");
	assert.equal(examples.length, 2);
	for (const code of examples) {
		assert.doesNotThrow(() => new Function(code));
	}
});

test("code examples stay within the copy-safe line width", () => {
	for (const language of ["json", "javascript"]) {
		for (const code of fenced(language)) {
			assert.ok(
				code.split("\n").every((line) => line.length < 80),
			);
		}
	}
});

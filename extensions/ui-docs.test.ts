import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const copyPairs = ["ask-question", "worker", "codex-fast", "sol-pi", "autoname", "filter-output"];
function guide(name: string, language: string) {
	const source = readFileSync(new URL(`./${name}/README${language}.md`, import.meta.url), "utf8");
	assert.ok(source.split("\n").slice(0, 6).join("\n").includes(language ? "](README.md)" : "](README_EN.md)"), "language link must be at the top");
	return source;
}
function examples(name: string, language: string) {
	const source = guide(name, language);
	return [...source.matchAll(/(?:~~~|```)json(c?)\s*\n([\s\S]*?)\n(?:~~~|```)/g)].map((match, index) => {
		// The Worker example uses only full-line comments.
		const json = match[1] ? match[2].replace(/^\s*\/\/.*$/gm, "") : match[2];
		try { return JSON.parse(json); }
		catch (error) { throw new Error(`${name}/README${language}.md JSON example ${index + 1}: ${error}`); }
	});
}

test("persistent-reasoning: both standalone guides explain native max without a separate UI", () => {
	for (const language of ["", "_EN"]) {
		const source = guide("persistent-reasoning", language);
		assert.match(source, language ? /no UI of its own/ : /没有自有 UI/);
		assert.ok(source.includes(`](../README${language}.md)`));
		assert.ok(source.includes("extensions/persistent-reasoning/index.ts --model openai/gpt-6.3-astra --thinking max"));
	}
});

for (const name of ["ask-question", "worker", "sol-pi", "autoname"]) test(`${name}: bilingual tool and configuration examples agree`, () => {
	const values = examples(name, "");
	assert.ok(values.length > 0, "expected a tool or configuration example");
	assert.deepEqual(values, examples(name, "_EN"));
});

test("each copy-pair guide documents the same explicit UI registration layout", () => {
	for (const name of copyPairs) {
		// One capability guide owns both entries of the portable copy pair.
		for (const directory of [name, `pi-ui/${name}`]) {
			assert.ok(existsSync(new URL(`./${directory}/index.ts`, import.meta.url)), `${directory} entry must exist`);
		}
		for (const language of ["", "_EN"]) {
			const source = guide(name, language);
			assert.ok(source.includes(`cp -R "$SRC/${name}/." "$DEST/${name}/"`));
			assert.ok(source.includes(`cp -R "$SRC/pi-ui/${name}/." "$DEST/ui/${name}/"`));
			assert.ok(source.includes(`import registerUI from "./ui/${name}/index.ts";`));
		}
	}
});

for (const language of ["", "_EN"]) {
	test(`Pi UI ${language || "default"}: guides cover standard dialogs and commands`, () => {
		const ui = guide("pi-ui", language);
		for (const method of ["select", "input", "confirm"]) {
			assert.ok(ui.includes(`\`${method}\``));
			assert.ok(guide("ask-question", language).includes(`\`${method}\``));
		}
		for (const [name, command] of [["worker", "/worker_settings"], ["worker", "/worker_stop"], ["codex-fast", "/codex-fast"]]) {
			assert.ok(ui.includes(command));
			assert.ok(guide(name, language).includes(command));
		}
	});
}

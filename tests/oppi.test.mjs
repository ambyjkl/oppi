import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

const install = join(homedir(), ".pi/agent/install");
const piDir =
	process.env.OPPI_TEST_PI ??
	join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules/@earendil-works/pi-coding-agent");
registerHooks({
	resolve: (specifier, context, next) =>
		next(specifier, /^(@earendil-works\/|typebox)/.test(specifier) ? { ...context, parentURL: pathToFileURL(join(piDir, "package.json")).href } : context),
});
const extension = new URL("../extension/oppi.ts", import.meta.url);
const { default: oppi, applyPrompt, collapseCarriageReturns, truncateMiddle } = await import(extension);
const { buildSystemPrompt, normalizeBuildSystemPromptOptions } = await import(pathToFileURL(join(piDir, "dist/core/system-prompt.js")).href);

const tools = {};
oppi({ registerTool: (tool) => (tools[tool.name] = tool), on() {} });

const work = mkdtempSync(join(tmpdir(), "oppi-test-"));
const sessions = [];
const session = (name) => {
	const id = `oppi-test-${process.pid}-${name}`;
	sessions.push(id);
	return { cwd: work, sessionManager: { getSessionId: () => id, getSessionFile: () => undefined }, dir: `/tmp/${id}/tool-output` };
};
after(() => {
	rmSync(work, { recursive: true, force: true });
	for (const id of sessions) rmSync(join("/tmp", id), { recursive: true, force: true });
});
const bash = async (command, ctx, { timeout, signal, onUpdate } = {}) => {
	const result = await tools.bash.execute("id", { command, timeout }, signal, onUpdate, ctx);
	return { ...result, text: result.content[0].text };
};

test("bash: short output, exit code, session variables, no output directory", async () => {
	const ctx = session("short");
	const ok = await bash("echo $PI_SESSION_ID", ctx);
	assert.equal(ok.text, ctx.sessionManager.getSessionId());
	assert.ok(!ok.isError);
	const failed = await bash("echo out; echo err >&2; exit 3", ctx);
	assert.equal(failed.text, "out\nerr\n[exit code 3]");
	assert.equal(failed.isError, true);
	assert.equal(failed.structuredContent.exit_code, 3);
	assert.equal((await bash("true", ctx)).text, "(no output)");
	assert.ok(!existsSync(ctx.dir));
});

// 20 KB: Pi keeps it whole, so oppi writes the file. 350 KB: oppi moves Pi's. 3 MB: only the ends are read.
for (const [name, last] of [["20KB", 4_000], ["350KB", 60_000], ["3MB", 450_000]]) {
	test(`bash: long output (${name}) keeps both ends and the full file`, async () => {
		const ctx = session(name);
		let piFile;
		const onUpdate = (update) => (piFile = update.details?.fullOutputPath ?? piFile);
		const { text, details, structuredContent, isError } = await bash(`echo FIRST; seq 1 ${last}; echo LAST; exit 2`, ctx, { onUpdate });
		assert.ok(text.startsWith("FIRST\n1\n") && text.endsWith("\nLAST\n[exit code 2]"));
		assert.ok(text.length < 12_300);
		assert.equal(isError, true);
		assert.ok(details.fullOutputPath.startsWith(`${ctx.dir}/`) && text.includes(details.fullOutputPath));
		assert.equal(readFileSync(details.fullOutputPath, "utf8").split("\n").length, last + 3);
		assert.equal(statSync(details.fullOutputPath).mode & 0o777, 0o600);
		if (name !== "20KB") assert.ok(piFile && !existsSync(piFile));
		if (name === "3MB") assert.equal(structuredContent.full_output_path, details.fullOutputPath);
	});
}

test("bash: timeout and abort", async () => {
	const ctx = session("timeout");
	assert.match((await bash("echo begin; sleep 20", ctx, { timeout: 0.5 })).text, /^begin\n\[Command timed out after 0.5 seconds\]\n\[Running when the command was stopped, with time since start:\nsleep 20 \(\ds\)\]$/);

	const long = await bash("echo FIRST; seq 1 60000; echo LAST; sleep 20", ctx, { timeout: 1 });
	assert.ok(long.text.startsWith("FIRST\n") && /\nLAST\n\[Command timed out after 1 seconds\]\n\[Running[^\n]*\nsleep 20 \(1s\)\]$/.test(long.text));
	assert.ok(long.text.length < 12_300 && long.isError && existsSync(long.details.fullOutputPath));

	const abort = new AbortController();
	setTimeout(() => abort.abort(), 300);
	assert.match((await bash("echo begin; sleep 20", ctx, { signal: abort.signal })).text, /^begin\n\[Command aborted\]\n\[Running when the command was stopped, with time since start:\nsleep 20 \(\ds\)\]$/);
	const early = await bash("touch ran", ctx, { signal: abort.signal });
	assert.deepEqual([early.text, early.isError], ["(no output)\n[Command aborted]", true]);
	assert.ok(!existsSync(join(work, "ran")));
	await assert.rejects(bash("true", ctx, { timeout: 0 }), /Invalid timeout/);
	await assert.rejects(bash("true", { ...ctx, cwd: "/nonexistent" }), /Working directory does not exist/);
});

test("bash: a timeout reports what was running", { skip: process.platform !== "linux" }, async () => {
	const ctx = session("running");
	const running = async (command) => {
		const { text } = await bash(command, ctx, { timeout: 0.7 });
		return text.slice(text.indexOf("seconds]\n") + 9).replace(/\(\ds/g, "(Ns");
	};
	const tree = (...lines) => `[Running when the command was stopped, with time since start:\n${lines.join("\n")}]`;
	assert.equal(await running("sleep 0.1; for i in 21 22; do sleep $i; done; echo never"), tree("sleep 21 (Ns)"));
	assert.equal(await running("sleep 23 | (cat; true) & sleep 24; wait"), tree("sleep 23 (Ns)", "cat (Ns)", "sleep 24 (Ns)"));
	assert.equal(await running("echo a; bash -c 'sleep 25\n  true'; true"), tree("bash -c 'sleep 25 true' (Ns)", "  sleep 25 (Ns)"));
	assert.equal(await running("env -i sleep 26; true"), tree("sleep 26 (Ns)"));
	assert.equal(await running("echo a; read x < <(sleep 27)"), tree("sleep 27 (Ns)"));
	assert.equal(await running("mkfifo p; read x <> p; true"), "[No child process was running, only the shell itself (a builtin or a loop)]");
	assert.match(await running("for i in $(seq 25); do sleep 28 & done; wait"), /(\nsleep 28 \(Ns\)){20}\n\.\.\. 5 more\]$/);

	writeFileSync(join(work, "thread.cjs"), `new (require("worker_threads").Worker)("require('child_process').spawn('sleep', ['32'])", { eval: true })`);
	assert.equal(await running("node thread.cjs; true"), tree("node thread.cjs (Ns)", "  sleep 32 (Ns)"));

	const other = session("running2");
	const both = await Promise.all([bash("sleep 33", ctx, { timeout: 0.5 }), bash("sleep 34", other, { timeout: 0.5 })]);
	assert.deepEqual(both.map(({ text }) => text.match(/sleep \d+/g).join()), ["sleep 33", "sleep 34"]);

	// Pi explains this one: the shell is gone, but a background process holds its output open
	const { text } = await bash("(while echo x; do sleep 0.01; done) &", ctx, { timeout: 0.7 });
	assert.match(text, /\[Command timed out after 0\.7 seconds\. The shell exited with code 0 [^\n]*\]$/);

	const survivor = await running("setsid sleep 29 > /dev/null 2>&1 & sleep 30");
	const pid = Number(/^sleep 29 \(Ns, NOT stopped, pid (\d+)\)$/m.exec(survivor)?.[1]);
	assert.ok(pid, survivor);
	process.kill(pid);
	assert.match(survivor, /^sleep 30 \(Ns\)\]$/m);
});

test("bash: a parallel build does not hide the other running processes", { skip: process.platform !== "linux" }, async () => {
	const ctx = session("build");
	const script = (name, text) => writeFileSync(join(work, name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
	const run = async (command) => {
		const { text } = await bash(command, ctx, { timeout: 1.5 });
		for (const [, pid] of text.matchAll(/NOT stopped, pid (\d+)/g)) process.kill(Number(pid));
		return text.replace(/\(\ds/g, "(Ns").replace(/pid \d+/g, "pid N").split("\n").slice(3);
	};
	const flags = Array.from({ length: 1000 }, (_, i) => `-I../../third_party/include${i}`).join(" ");
	script("clang++", "sleep 50; true");
	script("ninja", `for i in $(seq 40); do ./clang++ -MMD ${flags} -c ../../base/file$i.cc -o obj/base/file$i.o & done; wait`);
	const build = await run("./ninja -C out chrome & sleep 0.3; setsid sleep 51 > /dev/null 2>&1");
	assert.equal(build.length, 21);
	assert.equal(build[0], "/bin/bash ./ninja -C out chrome (Ns)");
	for (const line of build.slice(1, 19)) assert.match(line, /^  \/bin\/bash \.\/clang\+\+ -MMD -I.* \.\.\. .* -c \.\.\/\.\.\/base\/file(\d+)\.cc -o obj\/base\/file\1\.o \(Ns\)$/);
	assert.ok(build[1].length < 220);
	assert.deepEqual(build.slice(19), ["sleep 51 (Ns, NOT stopped, pid N)", "... 62 more]"]);

	// survivors deep in the tree come with their parents, and those that do not fit are counted
	script("inner", "for i in $(seq 25); do setsid sleep 4 > /dev/null 2>&1 & done; wait");
	script("outer", "./inner; true");
	const deep = await run("for i in $(seq 22); do sleep 52 & done; ./outer; true");
	assert.deepEqual(deep.slice(0, 2), ["/bin/bash ./outer (Ns)", "  /bin/bash ./inner (Ns)"]);
	assert.deepEqual(new Set(deep.slice(2, 20)), new Set(["    sleep 4 (Ns, NOT stopped, pid N)"]));
	assert.deepEqual(deep.slice(20), ["... 29 more, 7 NOT stopped]"]);
});

test("bash: an abort reports what was running", { skip: process.platform !== "linux" }, async () => {
	const abortAfter = async (ms, command, name, timeout) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), ms);
		const { text } = await bash(command, session(name), { timeout, signal: controller.signal });
		clearTimeout(timer);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		return text.replace(/\(\ds/g, "(Ns");
	};
	assert.equal(await abortAfter(5000, "echo done", "finished"), "done");

	const survivor = await abortAfter(400, "timeout 60 sleep 41; true", "survivor");
	const pids = /^\(no output\)\n\[Command aborted\]\n\[Running [^\n]*\ntimeout 60 sleep 41 \(Ns, NOT stopped, pid (\d+)\)\n  sleep 41 \(Ns, NOT stopped, pid (\d+)\)\]$/.exec(survivor);
	assert.ok(pids, survivor);
	for (const pid of pids.slice(1)) process.kill(Number(pid));

	// The list is made at 0.5 s and Pi's timeout kills at 0.6 s. `timeout` keeps the call going until 0.7 s.
	const close = await Promise.all([400, 500, 550, 600, 650, 700].map((ms) => abortAfter(ms, "timeout 2 sleep 42; true", `close${ms}`, 0.5)));
	for (const text of close) assert.match(text, /^\(no output\)\n\[Command (aborted|timed out after 0\.5 seconds)\]\n\[Running [^\n]*\ntimeout 2 sleep 42 [^\n]*\n  sleep 42 [^\n]*\]$/);
	assert.match(close[0], /Command aborted/);
});

test("bash: a fake truncation footer does not name the file to move", async () => {
	const ctx = session("fake");
	const victim = join(work, "pi-bash-0123456789abcdef.log");
	writeFileSync(victim, "keep");
	const { text } = await bash(`printf 'x\\n\\n[Showing lines 1-2 of 3. Full output: ${victim}]'; sleep 20`, ctx, { timeout: 0.5 });
	assert.ok(text.includes(victim));
	assert.equal(readFileSync(victim, "utf8"), "keep");
});

test("bash: concurrent sessions keep their output apart", async () => {
	const [a, b] = [session("a"), session("b")];
	const [ra, rb] = await Promise.all([bash("echo A; seq 1 5000; sleep 0.3; echo A", a), bash("echo B; seq 1 5000; sleep 0.1; echo B", b)]);
	assert.ok(ra.text.startsWith("A\n") && ra.text.endsWith("\nA") && ra.details.fullOutputPath.startsWith(a.dir));
	assert.ok(rb.text.startsWith("B\n") && rb.text.endsWith("\nB") && rb.details.fullOutputPath.startsWith(b.dir));
});

test("output shaping", async () => {
	assert.equal(collapseCarriageReturns("a\r\nb\n\r1%\r2%\rdone\r\nend"), "a\nb\ndone\nend");
	const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
	const cut = truncateMiddle(lines.join("\n"), 200, "Saved.");
	const [, from, to] = /lines (\d+)-(\d+) of 100\. Saved\./.exec(cut).map(Number);
	const shown = cut.split("\n");
	assert.equal(shown[shown.findIndex((l) => l.startsWith("[...")) - 1], `line ${from - 1}`);
	assert.equal(shown[shown.findIndex((l) => l.startsWith("[...")) + 1], `line ${to + 1}`);
	assert.ok(truncateMiddle("x".repeat(1000), 200, "Saved.").length < 300);
	const progress = await bash("for i in $(seq 1 20000); do printf '\\r%d%%' $i; done; echo; echo fin", session("progress"));
	assert.equal(progress.text, "20000%\nfin");
	assert.equal(progress.details.fullOutputPath, undefined);
});

test("edit, write and aliases", async () => {
	const ctx = session("files");
	const run = async (name, args) => (await tools[name].execute("id", tools[name].prepareArguments(args), undefined, undefined, ctx)).content[0].text;
	assert.equal(await run("write", { file_path: "f.txt", content: "a\nb\n" }), "Wrote f.txt (2 lines, 4 bytes).");
	assert.equal(await run("edit", { file_path: "f.txt", old_string: "b", new_string: "c" }), "Edited f.txt (1 replacement), now at line 2.");
	assert.equal(readFileSync(join(work, "f.txt"), "utf8"), "a\nc\n");
	assert.throws(() => tools.bash.prepareArguments({}), /missing required argument "command"/);
});

test("edit: the result says where the new text is now", async () => {
	const ctx = session("edit");
	const path = join(work, "e.txt");
	const edit = async (content, expected, ...edits) => {
		writeFileSync(path, content);
		const { content: [{ text }], details } = await tools.edit.execute("id", { path: "e.txt", edits: edits.map(([oldText, newText]) => ({ oldText, newText })) }, undefined, undefined, ctx);
		assert.equal(readFileSync(path, "utf8"), expected);
		assert.ok(details.diff && details.patch && details.firstChangedLine);
		return text.replace(/^Edited e\.txt \(\d replacements?\), /, "");
	};
	const file = "a\nb\nc\nd\ne\nf\n";
	// earlier edits shift later ones, whatever their order in the call
	assert.equal(await edit(file, "a\nb\nd\nE1\nE2\nE3\nF\n", ["f", "F"], ["e\n", "E1\nE2\nE3\n"], ["c\n", ""]), "now at lines 4-6, 7; text deleted at line 3.");
	assert.equal(await edit(file, "a\nB1\nB2\nc\nd\nE\nf\n", ["b", "B1\nB2"], ["e", "E"]), "now at lines 2-3, 6.");
	assert.equal(await edit(file.replaceAll("\n", "\r\n"), "a\r\nB1\r\nB2\r\nd\r\nE\r\nf\r\n", ["b\r\nc", "B1\r\nB2"], ["e\n", "E\n"]), "now at lines 2-3, 5.");
	assert.equal(await edit("a b c\nd\n", "A\nb C\nD\n", ["a ", "A\n"], ["c", "C"], ["d", "D"]), "now at lines 1, 2, 3.");
	assert.equal(await edit("a b c\n", "A b C\n", ["a", "A"], ["c", "C"]), "now at line 1.");
	// only deletions: whole lines, part of a line, the end of the file
	assert.equal(await edit(file, "a\nd\ne\nf\n", ["b\nc\n", ""]), "text deleted at line 2.");
	assert.equal(await edit("a b\nc\nd\n", "a\nc\n", [" b", ""], ["d\n", ""]), "text deleted at lines 1, 3.");
	// unchanged lines inside newText belong to the range
	assert.equal(await edit(file, "a\nB\nc\nD\ne\nf\n", ["b\nc\nd", "B\nc\nD"]), "now at lines 2-4.");
	// lines that look like a diff, and repeated lines, for which a diff would mark lines 3-5
	assert.equal(await edit("+1 x\n-2 y\n 3 z\n@@ -1 +1 @@\n", "+1 x\n+9 new\n-9 new\n 3 z\n4\n", ["-2 y", "+9 new\n-9 new"], ["@@ -1 +1 @@", "4"]), "now at lines 2-3, 5.");
	assert.equal(await edit("f {\n1\n}\n\nh {\n1\n}\n", "f {\n1\n}\n\ng {\n1\n}\n\nh {\n1\n}\n", ["h {", "g {\n1\n}\n\nh {"]), "now at lines 5-9.");
	// one loose match, next to an exact one; a byte order mark
	assert.equal(await edit("\uFEFFone  \nsay “hi”  \nx\ny\n", '\uFEFFone  \nsay "ho"\nthere\nx\nY\n', ['say "hi"\n', 'say "ho"\nthere\n'], ["y\n", "Y\n"]), "now at lines 2-3, 5.");
});

test("edit: a failed call explains every edit that is not found or matches more than once", async () => {
	const ctx = session("hints");
	const fail = async (content, ...edits) => {
		writeFileSync(join(work, "h.txt"), content);
		const error = await tools.edit.execute("id", { path: "h.txt", edits: edits.map((oldText) => ({ oldText, newText: "new" })) }, undefined, undefined, ctx).then(() => assert.fail("applied"), (e) => e);
		assert.equal(readFileSync(join(work, "h.txt"), "utf8"), content);
		return error.message;
	};
	const several = await fail("def f(x):\n\tif x:\n\t\treturn 1\n\treturn 2\n", "if x:\n    return 1", "return 2", "zzz qqq");
	assert.match(several, /^Could not find edits\[0\]/);
	assert.match(several, /edits\[0\] not found\. Same text with different whitespace at line 2 \(→ is a tab\):\n2\| →if x:\n3\| →→return 1/);
	assert.ok(!several.includes("edits[1]"));
	assert.match(several, /edits\[2\] not found\. Nothing similar in the file\.$/);

	// the first line is stale, but a later one matches
	assert.match(await fail("a();\nconst total = 1;\nreturn total;\n", "const sum = 1;\nreturn total;"), /Closest text at line 2:\n2\| const total = 1;\n3\| return total;/);
	// no line matches
	assert.match(await fail("x\nconst total = add(a, b, c);\ny\n", "const total = add(a, b);"), /Closest text at line 2:\n2\| const total = add\(a, b, c\);/);
	// the difference is far into a long block
	const block = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
	assert.match(await fail(block.join("\n"), block.join("\n").replace("line 30", "line XX")), /Closest text at line 29:\n29\| line 29\n30\| line 30\n/);
	// more than one match, counted like Pi: without overlap, ignoring quotes and trailing spaces
	const unique = "Please provide more context to make it unique. No edit was applied.";
	assert.equal(await fail("a\nb\na\n", "a"), `Found 2 occurrences of the text in h.txt. The text must be unique. ${unique}\nedits[0] matches 2 times, at lines 1, 3.`);
	assert.match(await fail("x\r\nx\r\nx\r\n“q”  \r\ny\r\nx\r\nx\r\n\"q\"\r\ny\r\n", '"q"\ny', "x\nx\n"), /^Found 2 [^\n]*\nedits\[0\] matches 2 times, at lines 4, 8\.\nedits\[1\] matches 2 times, at lines 1, 6\.$/);
	assert.match(await fail("b\na a a\n", "a"), /^Found 3 [^\n]*\nedits\[0\] matches 3 times, at line 2\.$/);
	assert.match(await fail("a\n".repeat(14), "a"), /\nedits\[0\] matches 14 times, at lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 4 more\.$/);
	// both kinds, whichever Pi stops at
	const notes = ["edits[0] not found. Closest text at line 2:\n2| const b = 1;\n3| a", "edits[2] matches 2 times, at lines 1, 3."];
	const mixed = ["const b = 2;", "b = 1", "a"];
	assert.equal(await fail("a\nconst b = 1;\na\n", ...mixed), [`Could not find edits[0] in h.txt. The oldText must match exactly including all whitespace and newlines. No edit was applied.`, ...notes].join("\n"));
	const reversed = await fail("a\nconst b = 1;\na\n", ...mixed.toReversed());
	assert.match(reversed, /^Found 2 occurrences of edits\[0\][^\n]*\nedits\[0\] matches 2 times, at lines 1, 3\.\nedits\[2\] not found\. Closest text at line 2:/);
	assert.match(await fail("a b\nc d\n", " "), /\nedits\[0\] is only whitespace, which matches everywhere\.$/);
	// quotes Pi would have matched are not reported; other errors are Pi's
	assert.ok(!(await fail("say “hi”\nfoo\n", 'say "hi"', "nope")).includes("edits[0] not found"));
	assert.match(await fail("a\nb\n", "a\nb", "b"), /^edits\[0\] and edits\[1\] overlap in [^\n]*$/);
	assert.match(await fail("new\n", "new"), /^No changes made to [^\n]*$/);
	assert.match(await fail("a\na\n", "a", ""), /^edits\[1\]\.oldText must not be empty in [^\n]*$/);
	assert.match(await tools.edit.execute("id", { path: "none", edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, ctx).catch((e) => e.message), /ENOENT/);
});

test("prompt: replaces only Pi's generic part", () => {
	const input = {
		cwd: "/x",
		selectedTools: ["bash", "other", "hidden"],
		hiddenTools: ["hidden"],
		toolGuidelines: { bash: tools.bash.promptGuidelines, other: ["OTHER_RULE"], hidden: ["HIDDEN_RULE"] },
		promptGuidelines: ["CUSTOM_RULE"],
		appendSystemPrompt: "APPENDED",
		sections: { ext: "EXT_SECTION" },
		contextFiles: [{ path: "/x/AGENTS.md", content: "PROJECT" }],
		skills: [{ name: "SKILL", description: "d", filePath: "/s/SKILL.md", baseDir: "/s" }],
		model: { id: "MODEL", name: "MODEL", provider: "p" },
	};
	const render = (extra) => {
		const options = normalizeBuildSystemPromptOptions({ ...input, ...extra });
		applyPrompt(options);
		return buildSystemPrompt(options);
	};
	const prompt = render();
	for (const kept of ["OTHER_RULE", "CUSTOM_RULE", "APPENDED", "EXT_SECTION", "PROJECT", "SKILL", "MODEL"]) assert.ok(prompt.includes(kept), kept);
	for (const gone of ["HIDDEN_RULE", "<docs>", "<tools>", "running inside pi"]) assert.ok(!prompt.includes(gone), gone);
	const custom = { ...input, customPrompt: "SUBAGENT" };
	assert.equal(render(custom), buildSystemPrompt(custom));
});

/** Runs Pi with a mock model that makes these tool calls and then answers "done". Returns the request bodies. */
async function runPi(calls, args, talk) {
	const requests = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d)).on("end", () => {
			requests.push(JSON.parse(body));
			const toolCalls = calls.map(([name, args], index) => ({ index, id: `call_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));
			const delta = requests.length === 1 ? { role: "assistant", tool_calls: toolCalls } : { role: "assistant", content: "done" };
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }])
				res.write(`data: ${JSON.stringify({ id: "m", object: "chat.completion.chunk", model: "mock", choices: [{ index: 0, ...choice }] })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const agentDir = mkdtempSync(join(tmpdir(), "oppi-test-agent-"));
	try {
		const model = { id: "mock", contextWindow: 200000, maxTokens: 8000, input: ["text"], compat: { supportsDeveloperRole: false } };
		const provider = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "x", api: "openai-completions", models: [model] };
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { mock: provider } }));
		const common = [join(piDir, "dist/cli.js"), "--offline", "--no-session", "--no-extensions", "--provider", "mock", "--model", "mock", "-e", extension.pathname];
		const child = spawn(process.execPath, [...common, ...args], { cwd: work, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: [talk ? "pipe" : "ignore", "pipe", "pipe"], timeout: 60_000 });
		let output = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
		talk?.(child);
		const code = await new Promise((resolve) => child.once("close", resolve));
		assert.equal(code, 0, output);
		assert.equal(requests.length, 2, output);
		return requests;
	} finally {
		server.close();
		rmSync(agentDir, { recursive: true, force: true });
	}
}
const messageText = (m) => (typeof m.content === "string" ? m.content : m.content.map((c) => c.text).join(""));
const toolResults = (request) => request.messages.filter((m) => m.role === "tool").map((m) => messageText(m).trim());

test("in Pi: bash + read + bash in one message run in order", async () => {
	const calls = [["bash", { command: "sleep 0.5; echo one > o.txt" }], ["read", { path: "o.txt" }], ["bash", { command: "echo two > o.txt; cat o.txt" }]];
	const requests = await runPi(calls, ["--print", "go"]);
	assert.deepEqual(toolResults(requests[1]), ["(no output)", "one", "two"]);
	assert.match(messageText(requests[0].messages[0]), /^You are a coding agent running in Pi\./);
});

test("in Pi: after an abort, the next request says what was running", { skip: process.platform !== "linux" }, async () => {
	const requests = await runPi([["bash", { command: "echo begin; sleep 43" }]], ["--mode", "rpc"], ({ stdin, stdout }) => {
		const send = (command) => stdin.write(`${JSON.stringify(command)}\n`);
		send({ type: "prompt", message: "go" });
		createInterface({ input: stdout }).on("line", (line) => {
			const event = JSON.parse(line);
			if (event.type === "tool_execution_start") setTimeout(send, 500, { type: "abort" });
			if (event.type === "response" && event.command === "abort") send({ type: "prompt", message: "What happened?" });
			if (event.type === "message_end" && event.message.role === "assistant" && messageText(event.message) === "done") stdin.end();
		});
	});
	assert.match(toolResults(requests[1]).join(), /^begin\n\[Command aborted\]\n\[Running [^\n]*\nsleep 43 \(\ds\)\]$/);
	assert.equal(messageText(requests[1].messages.at(-1)), "What happened?");
});

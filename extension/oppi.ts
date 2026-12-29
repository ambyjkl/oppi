/**
 * oppi: a Pi extension that wraps Pi's four default tools and replaces the generic part of its system prompt.
 *
 *   prompt a short preamble instead of Pi's preamble, tool list, rules and docs. Everything else Pi puts in
 *          the prompt (project context, skills, appended text, other extensions' sections and guidelines,
 *          model, cwd) stays, and a custom prompt (SYSTEM.md, --system-prompt, a subagent's) is left alone.
 *   bash   Pi's bash, plus a default timeout and shorter results: long output keeps 1/3 head + 2/3 tail, cut
 *          on line boundaries, with the full output saved in /tmp/<session id>/tool-output; progress bars
 *          that use carriage returns are collapsed. A timeout or abort reports the processes that were
 *          running (Linux). Runs sequentially, so tool calls in the same message
 *          take effect in order (https://github.com/earendil-works/pi/issues/11950).
 *   read   Pi's read, but an image result names its file.
 *   edit   Pi's multi-edit, but the result says at which lines the new text is now, and a failed call
 *          names every edit that was not found, with the closest lines in the file, and every edit that
 *          matches more than once, with the lines where it does.
 *   write  Pi's write, but the result says what was written.
 *   all    common argument aliases (file_path, cmd, old_string, ...) are accepted; a missing argument is
 *          reported with every parameter the tool takes.
 *
 * Settings (environment): OPPI_BASH_TIMEOUT (seconds, default 300), OPPI_MAX_OUTPUT_CHARS (default 12000).
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", 300);
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", 12_000);
/** Larger output files are not loaded whole: only this much, half from each end. */
const MAX_READ_BYTES = 1024 * 1024;
const HINT_LINES = 12;
const MAX_MATCH_LINES = 10;
const MAX_PROCESSES = 20;
const PROCESS_CHARS = 200;
const KILL_MARGIN_S = 0.1;

// ---------------------------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------------------------

const PREAMBLE =
	"You are a coding agent running in Pi. Carry requested changes through to completion and verify them; " +
	"if asked a question or for a review, answer without making changes. " +
	"Make reasonable assumptions on minor points and state them. " +
	"Ask only when the answer would materially change the work, or before destructive or irreversible actions.";

/**
 * Edits Pi's prompt options in place, so Pi still renders, diffs and caches the sections itself.
 * With a custom prompt Pi leaves out its tools, rules and docs sections; the rules that other
 * extensions contributed are put back.
 */
export function applyPrompt(options: any): void {
	if (options.customPrompt) return;
	options.customPrompt = PREAMBLE;
	const active: string[] = (options.selectedTools ?? []).filter((name: string) => !options.hiddenTools?.includes(name));
	const rules = [...active.flatMap((name) => options.toolGuidelines?.[name] ?? []), ...(options.promptGuidelines ?? [])];
	const unique = [...new Set(rules.map((rule: string) => rule.trim()).filter(Boolean))];
	if (unique.length > 0 && !options.sections.rules) options.sections.rules = unique.map((rule) => `- ${rule}`).join("\n");
}

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `saved` says where the complete output is. `partial`: `text` already lacks its middle,
 * so line numbers and counts would be wrong.
 */
export function truncateMiddle(text: string, limit: number, saved: string, partial = false): string {
	if (text.length <= limit) return text;
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget) + 1;
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	const earliestTail = text.length - tailBudget;
	let tailStart = text.indexOf("\n", earliestTail) + 1;
	if (tailStart === 0 || tailStart - earliestTail > tailBudget / 2) tailStart = earliestTail;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = head.split("\n").length;
	const lastOmitted = text.slice(0, tailStart).replace(/\n$/, "").split("\n").length;
	const omitted = partial
		? "middle of the output omitted"
		: `${tailStart - headEnd} chars omitted, lines ${firstOmitted}-${lastOmitted} of ${countLines(text)}`;
	return `${head}${head.endsWith("\n") ? "" : "\n"}[... ${omitted}. ${saved} ...]\n${tail}`;
}

/** The text of an output file; of a large one, the start and the end. */
function readOutput(path: string): { text: string; partial: boolean } {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		if (size <= MAX_READ_BYTES) return { text: readFileSync(fd, "utf8"), partial: false };
		const half = MAX_READ_BYTES / 2;
		const ends = Buffer.alloc(MAX_READ_BYTES);
		readSync(fd, ends, 0, half, 0);
		readSync(fd, ends, half, half, size - half);
		return { text: `${ends.toString("utf8", 0, half)}\n${ends.toString("utf8", half)}`, partial: true };
	} finally {
		closeSync(fd);
	}
}

/** Saves full output for this session: moves the file Pi already wrote, or writes `text`. */
function saveOutput(sessionId: string, text: string, piFile?: string): string {
	const dir = join("/tmp", sessionId, "tool-output");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `bash-${randomBytes(4).toString("hex")}.log`);
	if (!piFile) {
		writeFileSync(path, text, { mode: 0o600, flag: "wx" });
		return path;
	}
	try {
		renameSync(piFile, path);
	} catch {
		copyFileSync(piFile, path); // TMPDIR on another file system
		rmSync(piFile, { force: true });
	}
	return path;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String(),
	timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` })),
});

/** Children of every thread of a process (Linux). Empty if it is gone. */
function childPids(pid: number): number[] {
	try {
		return readdirSync(`/proc/${pid}/task`).flatMap((thread) => {
			try {
				return (readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8").match(/\d+/g) ?? []).map(Number);
			} catch {
				return []; // the thread ended
			}
		});
	} catch {
		return [];
	}
}

/** Start time in seconds since boot. Undefined if the process is gone or a zombie. */
function startTime(pid: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // the name before it can contain anything
		return fields[0] === "Z" || fields[0] === "X" ? undefined : Number(fields[19]) / 100; // always 100 ticks per second
	} catch {
		return undefined;
	}
}

/** `parent` is the nearest listed ancestor. */
type Running = { pid: number; started: number; seconds: number; command: string; parent?: Running; depth: number };

/**
 * The process tree under the session's shell, without that shell and its subshells. The shell is the child
 * of this process with the session's PI_SESSION_ID: bash is sequential, so there is only one. Undefined if
 * there is none, because it exited or this is not Linux.
 */
function runningProcesses(sessionId: string, command: string): Running[] | undefined {
	const shell = childPids(process.pid).find((pid) => {
		try {
			return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`PI_SESSION_ID=${sessionId}`);
		} catch {
			return false;
		}
	});
	if (shell === undefined) return undefined;
	const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
	const found: Running[] = [];
	const visited = new Set<number>(); // children files are not reliable while processes exit
	const visit = (pid: number, parent?: Running, parentCmdline?: string) => {
		if (visited.has(pid)) return;
		visited.add(pid);
		const started = startTime(pid);
		if (started === undefined) return;
		let cmdline: string;
		try {
			cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
		} catch {
			return;
		}
		const args = cmdline.replace(/\0$/, "").split("\0");
		// The shell can also have replaced itself with its last command, which is then worth showing.
		const isShell = cmdline === parentCmdline || (pid === shell && args.at(-2) === "-c" && args.at(-1) === command);
		let self = parent;
		if (!isShell) {
			let line = args.map((arg) => (arg === "" || /\s/.test(arg) ? `'${arg.trim().replace(/\s+/g, " ")}'` : arg)).join(" ");
			// Compilers have the source file at the end, so both ends stay.
			if (line.length > PROCESS_CHARS) line = `${line.slice(0, PROCESS_CHARS * 0.4)} ... ${line.slice(-PROCESS_CHARS * 0.6)}`;
			self = { pid, started, seconds: Math.max(0, Math.round(uptime - started)), command: line, parent, depth: parent ? parent.depth + 1 : 0 };
			found.push(self);
		}
		for (const child of childPids(pid)) visit(child, self, cmdline);
	};
	visit(shell);
	return found;
}

/**
 * Call after Pi's kill: processes that are still there were not stopped. If there are too many processes, those
 * come first, then the ones nearest to the shell, so that a parallel build does not hide the rest. A listed
 * process always has its parent listed too.
 */
async function describeRunning(running: Running[]): Promise<string> {
	if (running.length === 0) return "No child process was running, only the shell itself (a builtin or a loop)";
	const isAlive = ({ pid, started }: Running) => startTime(pid) === started;
	if (running.some(isAlive)) await delay(100); // a killed process can take a moment to go
	const alive = new Set(running.filter(isAlive));
	const first = new Set<Running>(); // survivors and their ancestors
	for (const survivor of alive) for (let p: Running | undefined = survivor; p && !first.has(p); p = p.parent) first.add(p);
	const ranked = [...running].sort((a, b) => Number(first.has(b)) - Number(first.has(a)) || a.depth - b.depth);
	const listed = new Set(ranked.slice(0, MAX_PROCESSES));
	const lines = running
		.filter((process) => listed.has(process))
		.map((process) => {
			const survived = alive.has(process) ? `, NOT stopped, pid ${process.pid}` : "";
			return `${"  ".repeat(process.depth)}${process.command} (${process.seconds}s${survived})`;
		});
	const rest = ranked.slice(MAX_PROCESSES);
	if (rest.length > 0) {
		const survivors = rest.filter((process) => alive.has(process)).length;
		lines.push(`... ${rest.length} more${survivors > 0 ? `, ${survivors} NOT stopped` : ""}`);
	}
	return `Running when the command was stopped, with time since start:\n${lines.join("\n")}`;
}

/** Pi throws on timeout and abort, with the output and the reason in the message. Undefined: some other failure. */
function parseShellError(message: string): { output: string; status: string } | undefined {
	const at = Math.max(message.lastIndexOf("Command timed out after "), message.lastIndexOf("Command aborted"));
	if (at === -1 || (at > 0 && !message.startsWith("\n\n", at - 2))) return undefined;
	return { output: message.slice(0, Math.max(0, at - 2)), status: message.slice(at) };
}

function bashTool(cwd: string) {
	const base = createBashToolDefinition(cwd);

	/** The text for the model, and the path of the full output if some of it was left out. */
	const shape = (ctx: any, raw: string, partial: boolean, notes: string[], piFile?: string) => {
		let output = collapseCarriageReturns(raw);
		let fullOutputPath = piFile;
		if (output.length > MAX_OUTPUT_CHARS || partial) {
			let saved: string;
			try {
				if (partial && !piFile) throw new Error("Pi could not write its output file");
				fullOutputPath = saveOutput(ctx.sessionManager.getSessionId(), raw, piFile);
				saved = `Full output: ${fullOutputPath}`;
			} catch (error) {
				saved = piFile ? `Full output: ${piFile}` : `Could not save the full output: ${error instanceof Error ? error.message : error}`;
			}
			output = output.length > MAX_OUTPUT_CHARS ? truncateMiddle(output, MAX_OUTPUT_CHARS, saved, partial) : `${output}\n[${saved}]`;
		} else if (piFile) {
			rmSync(piFile, { force: true }); // only progress bars were cut
			fullOutputPath = undefined;
		}
		const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
		const text = [body, ...notes.map((note) => `[${note}]`)].join("\n");
		return { content: [{ type: "text" as const, text }], fullOutputPath };
	};

	return {
		...base,
		executionMode: "sequential" as const,
		description: `Run in fresh shell in cwd; return combined stdout+err. Stopped after ${DEFAULT_TIMEOUT_S}s by default. Output over ${MAX_OUTPUT_CHARS} chars keeps start and end, full output is saved to a file.`,
		promptGuidelines: [],
		parameters: bashSchema,
		prepareArguments: (args: unknown) => {
			const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(id: string, params: { command: string; timeout?: number }, abort: any, onUpdate: any, ctx: any) {
			// Pi's file with the full output. A thrown error has the path only as text, which a command could fake.
			let piFile: string | undefined;
			const trackFile = (update: any) => {
				piFile = update.details?.fullOutputPath ?? piFile;
				onUpdate?.(update);
			};
			const timeout = params.timeout ?? DEFAULT_TIMEOUT_S;
			// Pi kills the processes when its timer fires, so it gets a little longer than this one.
			const piTimeout = timeout > 0 ? timeout + KILL_MARGIN_S : timeout;
			// Only the first list counts: after a timeout and an abort in quick succession, a second one could be empty.
			let running: Running[] | undefined;
			const listRunning = () => {
				running ??= runningProcesses(ctx.sessionManager.getSessionId(), params.command);
			};
			const timer = setTimeout(listRunning, Math.min(timeout * 1000, 2 ** 31 - 1));
			// Listeners run in the order they were added. Pi adds the one that kills the processes later, in base.execute.
			abort?.addEventListener("abort", listRunning, { once: true });
			let result: any;
			try {
				result = await base.execute(id, { ...params, timeout: piTimeout }, abort, trackFile, ctx);
			} catch (error) {
				const failed = error instanceof Error ? parseShellError(error.message) : undefined;
				if (!failed) throw error;
				const notes = [failed.status.replace(/^(Command timed out after )\S+/, `$1${timeout}`)];
				if (running) notes.push(await describeRunning(running));
				const { text, partial } = piFile ? readOutput(piFile) : { text: failed.output, partial: false };
				const { content, fullOutputPath } = shape(ctx, text, partial, notes, piFile);
				return { content, details: { fullOutputPath }, isError: true };
			} finally {
				clearTimeout(timer);
				abort?.removeEventListener("abort", listRunning);
			}
			const { output, truncated, exit_code, wall_time_seconds } = result.structuredContent;
			const notes: string[] = [];
			if (exit_code !== 0) notes.push(`exit code ${exit_code}`);
			if (wall_time_seconds >= 30) notes.push(`took ${wall_time_seconds}s`);
			const { content, fullOutputPath } = shape(ctx, output, truncated, notes, piFile);
			const structuredContent = { ...result.structuredContent };
			if (structuredContent.full_output_path) structuredContent.full_output_path = fullOutputPath;
			// Without Pi's details.truncation: its renderer would look for Pi's footer in the text.
			return { ...result, content, details: { fullOutputPath }, structuredContent };
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		promptGuidelines: [],
		description:
			"Read text (up to 2000 lines or 50KB per call; use offset/limit for more) or image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs("read", alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result = await base.execute(id, params, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				block.type === "text" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
					: block,
			);
			return { ...result, content };
		},
	};
}

/** Pi's edit matches with LF line endings. */
const lf = (text: string) => text.replace(/\r\n?/g, "\n");
const countNewlines = (text: string) => text.split("\n").length - 1;
/** "line 12" or "lines 12-18, 40" */
const nameLines = (lines: string[]) => `line${lines.length === 1 && !lines[0].includes("-") ? "" : "s"} ${lines.join(", ")}`;

/** The differences Pi's edit ignores when it looks for oldText. The number of lines stays the same. */
const loosen = (text: string) =>
	text
		.normalize("NFKC")
		.replace(/[^\S\n]+(?=\n|$)/g, "")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

/** Where the file has something close to `oldText`: numbered lines, from just before the first difference. */
export function closestLines(content: string, oldText: string): string | undefined {
	const key = (line: string) => loosen(line).trim().replace(/\s+/g, " ");
	const file = content.replace(/\n$/, "").split("\n");
	const want = oldText.replace(/\n$/, "").split("\n");
	const fileKeys = file.map(key);
	const wantKeys = want.map(key);

	// Every line the two have in common votes for a position of the block; lines like "}" do not.
	const linesByKey = new Map<string, number[]>();
	wantKeys.forEach((k, j) => k.length >= 3 && linesByKey.set(k, [...(linesByKey.get(k) ?? []), j]));
	const votes = new Map<number, number>();
	fileKeys.forEach((k, i) => linesByKey.get(k)?.forEach((j) => votes.set(i - j, (votes.get(i - j) ?? 0) + 1)));
	let start: number | undefined;
	for (const [at, count] of votes) if (start === undefined || count > votes.get(start)!) start = at;

	if (start === undefined) {
		// No line in common: the line that shares the most words with the longest line of oldText
		const words = (k: string) => new Set(k.match(/\w+/g) ?? []);
		const longest = wantKeys.reduce((best, k, j) => (k.length > wantKeys[best].length ? j : best), 0);
		const wanted = words(wantKeys[longest]);
		let bestScore = 0.5;
		fileKeys.forEach((k, i) => {
			const have = words(k);
			const score = (2 * [...wanted].filter((word) => have.has(word)).length) / (wanted.size + have.size);
			if (score > bestScore) [start, bestScore] = [i - longest, score];
		});
		if (start === undefined) return undefined;
	}

	const at = start;
	const onlySpacing = wantKeys.every((k, j) => fileKeys[at + j] === k);
	const firstDifference = Math.max(0, want.findIndex((line, j) => file[at + j] === undefined || loosen(file[at + j]) !== loosen(line)));
	const from = Math.max(0, Math.min(at + Math.max(0, firstDifference - 1), file.length - 1));
	const to = Math.min(file.length, Math.max(from + 3, at + want.length), from + HINT_LINES);
	const shown = file.slice(from, to).map((line, i) => `${String(from + i + 1).padStart(String(to).length)}| ${line}`).join("\n");
	const tabs = shown.includes("\t") ? " (→ is a tab)" : "";
	return `${onlySpacing ? "Same text with different whitespace" : "Closest text"} at line ${from + 1}${tabs}:\n${shown.replace(/\t/g, "→")}`;
}

/** Pi's error names only the first edit that is not found or matches more than once; this covers all of them. */
function explainBadEdits(message: string, content: string, edits: { oldText: string }[]): string {
	const file = lf(content);
	const looseFile = loosen(file);
	const notes = edits.flatMap(({ oldText }, i) => {
		const wanted = loosen(lf(oldText));
		if (wanted === "") return [`edits[${i}] is only whitespace, which matches everywhere.`];
		const before = looseFile.split(wanted).slice(0, -1); // the text before each match; Pi counts the same way
		if (before.length === 0) return [`edits[${i}] not found. ${closestLines(file, lf(oldText)) ?? "Nothing similar in the file."}`];
		if (before.length === 1) return [];
		let line = 1;
		const starts = before.map((text, j) => (line += countNewlines(text) + (j > 0 ? countNewlines(wanted) : 0)));
		const lines = [...new Set(starts)].map(String);
		const more = lines.length > MAX_MATCH_LINES ? ` and ${lines.length - MAX_MATCH_LINES} more` : "";
		return [`edits[${i}] matches ${before.length} times, at ${nameLines(lines.slice(0, MAX_MATCH_LINES))}${more}.`];
	});
	return [`${message} No edit was applied.`, ...notes].join("\n");
}

/**
 * After a successful edit: the lines of the new file that hold each newText. Not taken from Pi's diff, which
 * leaves out the lines that newText has in common with oldText and can align repeated lines differently.
 */
function describeEdits(content: string, edits: { oldText: string; newText: string }[]): string {
	// Like Pi: if one edit has no exact match, all are matched in the loosened text.
	const exact = edits.every(({ oldText }) => lf(content).includes(lf(oldText)));
	const file = exact ? lf(content) : loosen(lf(content));
	const found = edits.map((edit) => {
		const oldText = file.includes(lf(edit.oldText)) ? lf(edit.oldText) : loosen(lf(edit.oldText));
		return { at: file.indexOf(oldText), oldText, newText: lf(edit.newText) };
	});
	const ranges: { start: number; end: number }[] = [];
	const deletions = new Set<number>();
	let added = 0; // lines added by the edits before this one
	for (const { at, oldText, newText } of found.sort((a, b) => a.at - b.at)) {
		const start = countNewlines(file.slice(0, at)) + 1 + added;
		const end = start + countLines(newText) - 1;
		const last = ranges.at(-1);
		if (newText === "") deletions.add(start);
		else if (last && start <= last.end) last.end = end; // both on one line
		else ranges.push({ start, end });
		added += countNewlines(newText) - countNewlines(oldText);
	}
	const parts: string[] = [];
	if (ranges.length > 0) parts.push(`now at ${nameLines(ranges.map(({ start, end }) => (start === end ? `${start}` : `${start}-${end}`)))}`);
	if (deletions.size > 0) parts.push(`text deleted at ${nameLines([...deletions].map(String))}`);
	return parts.join("; ");
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
});

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		promptGuidelines: [],
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result says at which lines the new text is now.",
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }) as Record<string, any>;
			if (Array.isArray(out?.edits))
				out.edits = out.edits.map((e: unknown) => alias(e, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }));
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			let original: string | undefined;
			const operations = {
				access: (path: string) => access(path, constants.R_OK | constants.W_OK),
				readFile: async (path: string) => {
					const buffer = await readFile(path);
					original = buffer.toString("utf8");
					return buffer;
				},
				writeFile: (path: string, content: string) => writeFile(path, content, "utf8"),
			};
			let result: any;
			try {
				result = await createEditToolDefinition(cwd, { operations }).execute(id, params, abort, onUpdate, ctx);
			} catch (error) {
				if (original === undefined || !(error instanceof Error) || !/^(Could not find|Found \d+ occurrences of) /.test(error.message)) throw error;
				throw new Error(explainBadEdits(error.message, original, params.edits));
			}
			const n = params.edits.length;
			const text = `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}), ${describeEdits(original!, params.edits)}.`;
			return { ...result, content: [{ type: "text", text }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		promptGuidelines: [],
		prepareArguments: (args: unknown) =>
			requireArgs("write", alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

export default function oppi(pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(bashTool(cwd) as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	pi.on("before_agent_start", (event) => applyPrompt(event.systemPromptOptions));
}

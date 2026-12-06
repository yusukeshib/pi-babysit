/**
 * pi-babysit: run ANY shell command under babysit — one context-safe supervision
 * substrate for quick commands, background processes, AND pi subagents. Retires both `pi-processes`
 * (the `process` tool) and `pi-subagent`.
 *
 * Every session is a babysit-supervised PTY (state in $PI_BABYSIT_DIR,
 * default ~/.pi-babysit, namespaced per pi session). Two KINDS of session:
 *
 *   kind=process   `babysit_run { command }` — builds, tests, dev servers,
 *                  watchers, interactive TUIs. Completion = process exit.
 *                  On exit a notification message is injected (triggerTurn),
 *                  so the agent can END ITS TURN after starting and be resumed
 *                  automatically — same contract as the old `process` tool.
 *                  Being a PTY, the agent can also TYPE into it (babysit_send
 *                  text/keys) and read the rendered screen (babysit_check
 *                  { screen: true }) — full interactive-program driving.
 *
 *   kind=subagent  `babysit_run { profile: "subagent", task }` — a long-lived
 *                  `pi --mode rpc` worker. Tasks are injected as RPC `prompt`
 *                  commands over stdin, completion is detected from the JSONL
 *                  event stream (`agent_settled`), NOT process exit; the session
 *                  remains reusable during its configured idle grace. Same design as the
 *                  old pi-subagent extension.
 *
 * The "profile" is a tool-parameter, not a separate tool set: one small tool
 * surface (babysit_run/check/send/wait/kill) covers both, and domain knowledge
 * (RPC bookkeeping, byte offsets, parked-turn detection) stays in code.
 *
 * Tools (LLM):  babysit_run, babysit_check, babysit_send, babysit_wait, babysit_kill
 * Commands:     /babysit (arrow-key picker: attach/tail/inspect)
 * Widget:       live counts (processes running · subagents working · idle)
 */

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { copyToClipboard, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text, truncateToWidth, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Type, type TSchema } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents";
import {
	ACTIVE_LEASE_PREFIX,
	AUTOMATIC_GC_INTERVAL_MS,
	type BabysitGcOptions,
	type BabysitGcResult,
	GC_LOCK_FILE,
	GC_STAMP_FILE,
	gcBabysitRoots,
	isConfirmedTerminalState,
} from "./gc.mjs";

export { type BabysitGcResult, gcBabysitRoots, isConfirmedTerminalState };

const descriptionSchema = Type.String({
	minLength: 1,
	pattern: "\\S",
	description: "Required short human-readable purpose for this operation. Explain what it does and why; shown prominently to the user.",
});

function requireDescription(value: unknown): void {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error("`description` is required and must be a non-blank string for every babysit tool call.");
	}
}

// Dedicated babysit state root so pi-managed sessions never collide with the
// user's own manual `babysit` sessions. The base is namespaced per pi session
// on session_start (BABYSIT_DIR=<base>/<session-id>), so each pi session only
// sees its own sessions in list/widget/kill.
const ROOT_BASE = process.env.PI_BABYSIT_DIR ?? path.join(os.homedir(), ".pi-babysit");
let ROOT = ROOT_BASE;
const PI_BIN = process.env.PI_BABYSIT_BIN ?? "pi";
const BABYSIT_BIN = process.env.PI_BABYSIT_CLI ?? "babysit";
const SHELL = process.env.SHELL ?? "sh";
const SUBAGENT_DEPTH_ENV = "PI_BABYSIT_INTERNAL_SUBAGENT_DEPTH";
const SUBAGENT_MAX_DEPTH_ENV = "PI_BABYSIT_INTERNAL_SUBAGENT_MAX_DEPTH";
const DEFAULT_SUBAGENT_MAX_DEPTH = 1;

export type SubagentSpawnPlan =
	| { allowed: true; childDepth: number; maxDepth: number }
	| { allowed: false; error: string };

/**
 * Plan a subagent spawn without letting an already-spawned worker raise its
 * inherited recursion allowance. Depth 0 is the user-facing pi process; the
 * first worker is depth 1 and is allowed by default, but that worker cannot
 * create depth 2 unless its top-level parent explicitly opted in.
 */
export function planSubagentSpawn(
	requestedMaxDepth?: number,
	env: Record<string, string | undefined> = process.env,
): SubagentSpawnPlan {
	if (
		requestedMaxDepth !== undefined &&
		(!Number.isInteger(requestedMaxDepth) || requestedMaxDepth < 1)
	) {
		return { allowed: false, error: "`maxDepth` must be a positive integer." };
	}

	const rawDepth = env[SUBAGENT_DEPTH_ENV];
	let currentDepth = 0;
	if (rawDepth !== undefined) {
		currentDepth = Number(rawDepth);
		if (!Number.isInteger(currentDepth) || currentDepth < 0) {
			return {
				allowed: false,
				error: `Invalid inherited subagent depth ${JSON.stringify(rawDepth)}; refusing to spawn recursively.`,
			};
		}
	}

	const nested = currentDepth > 0;
	if (nested && requestedMaxDepth !== undefined) {
		return {
			allowed: false,
			error:
				`Nested subagents cannot override \`maxDepth\` (current depth ${currentDepth}). ` +
				"Only the top-level parent may opt in when it creates the first subagent.",
		};
	}

	let maxDepth = requestedMaxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
	if (nested) {
		const rawMaxDepth = env[SUBAGENT_MAX_DEPTH_ENV];
		// Missing/corrupt inherited state fails closed at the current depth.
		maxDepth = rawMaxDepth === undefined ? currentDepth : Number(rawMaxDepth);
		if (!Number.isInteger(maxDepth) || maxDepth < currentDepth) {
			return {
				allowed: false,
				error: `Invalid inherited max subagent depth ${JSON.stringify(rawMaxDepth)}; refusing to spawn recursively.`,
			};
		}
	}

	const childDepth = currentDepth + 1;
	if (childDepth > maxDepth) {
		return {
			allowed: false,
			error:
				`Nested subagent creation is disabled at depth ${currentDepth}: spawning would reach depth ${childDepth}, ` +
				`but the inherited maxDepth is ${maxDepth}. Have the top-level parent explicitly opt in with ` +
				`babysit_run { description, profile: "subagent", task, maxDepth: ${childDepth} } when creating the first worker.`,
		};
	}
	return { allowed: true, childDepth, maxDepth };
}

// Marker embedded in babysit_run's tool RESULT text for kind=process runs.
// It is how "the turn parked awaiting a process-exit notification" is told
// apart from any other turn end (see isParkedMessages / self-reap.ts).
export const NOTIFY_MARKER = "[notify-on-exit]";

// Human-readable view for the subagent's Pi RPC event stream when a human
// attaches. Set PI_BABYSIT_VIEW_CMD="" to disable formatting, or provide a
// custom command.
const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const VIEW_CMD =
	process.env.PI_BABYSIT_VIEW_CMD ??
	`${shq(process.execPath)} ${shq(path.join(EXT_DIR, "format-stream.mjs"))}`;

// Appended to every subagent's system prompt. The subagent is a long-lived
// headless `pi --mode rpc` worker: turns can end and resume, so babysit_run
// (process kind) works normally inside it. It just cannot talk to a human.
export function subagentGuidance(
	depth: number,
	maxDepth: number,
	directBashAvailable: boolean,
	babysitRunAvailable = true,
): string {
	const shellGuidance = directBashAvailable
		? "Direct bash is available, and babysit_run can supervise longer commands."
		: babysitRunAvailable
			? "Direct bash is unavailable; run shell commands with babysit_run { description, command }."
			: "No shell execution tool is available in this task's tool allowlist; do not attempt shell commands.";
	const nestingGuidance = depth >= maxDepth
		? `You are at the inherited subagent depth limit (${depth}/${maxDepth}); do not attempt to spawn another subagent.`
		: `Your inherited subagent depth is ${depth}/${maxDepth}; child subagents may not exceed maxDepth ${maxDepth}.`;
	return [
		"You are a headless background worker driven over pi's RPC protocol.",
		"Work autonomously: you cannot ask the user questions, so state assumptions",
		"in your final answer instead.",
		shellGuidance,
		nestingGuidance,
		"When your task is complete, produce a final answer message summarizing the outcome —",
		"your controller reads it from the event stream.",
	].join(" ");
}
/** Remote status cadence per host (each query is an SSH round trip). */
const POLL_MS = 2500;
/** Background poller tick; local status is a few small file reads. */
const LOCAL_POLL_MS = 250;
const KILL_CONFIRM_TIMEOUT_MS = 4_000;

interface BsSession {
	id: string;
	state: string; // "running" | "exited" | "dead" ...
	alive?: boolean; // whether the PTY worker process is still live
	exit_code?: number | null;
	note?: string | null;
	output_bytes?: number;
	screen_seq?: number | null;
	host?: string;
	transportError?: string;
	started_at?: string;
	last_change?: string;
	/** Local only: whether the babysit supervisor process still exists. */
	supervisorAlive?: boolean;
}

// A worker whose PTY process is gone (alive:false) can still report state
// "running" if it crashed BEFORE recording its exit transition (e.g. the child
// died in the first few ms). Treat that as finished so it never shows or counts
// as running. This normalizes at the source so every downstream
// `state === "running"` check is correct.
//
// babysit also reports a brief "starting" state before the PTY child exists.
// It is live work, so report it as running (or dead when its owner is gone)
// instead of letting `state !== "running"` checks mistake it for an exit.
export function normalizeSession(s: BsSession): BsSession {
	if (s.state !== "running" && s.state !== "starting") return s;
	if (s.alive === false) {
		return { ...s, state: s.exit_code != null ? "exited" : "dead" };
	}
	return s.state === "starting" ? { ...s, state: "running" } : s;
}

// ---------------------------------------------------------------------------
// babysit CLI helpers
// ---------------------------------------------------------------------------

// Async, NON-BLOCKING spawn. Using spawnSync here would block Node's event
// loop (and thus freeze the whole TUI) for the entire duration of the child —
// which for `babysit wait` can be minutes or forever. A streamed async spawn
// keeps the UI responsive while the child runs. An optional AbortSignal lets a
// long wait be interrupted (Ctrl-C) by killing the child.
async function bs(
	args: string[],
	opts: {
		cwd?: string;
		signal?: AbortSignal;
		env?: Record<string, string | undefined>;
		host?: string;
		/** Return complete stdout even for remote log reads (log mirroring). */
		unboundedStdout?: boolean;
	} = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
	const sessionIndex = args.indexOf("-s");
	const meta = sessionIndex >= 0 ? readMeta(args[sessionIndex + 1]) : null;
	const host = opts.host ?? meta?.host;
	// A tracked "remote" host that is actually this machine (written by older
	// versions, which SSHed to themselves) is served by the local CLI against
	// the default registry a self-SSH would have used — no SSH round trip that
	// may not even authenticate.
	const selfHost = Boolean(host && host !== "local" && (await isSelfHost(host)));
	if (host && host !== "local") {
		args = [...args];
		if (meta?.remoteId) args[sessionIndex + 1] = meta.remoteId;
		if (!selfHost) args.unshift("--host", host);
	}
	return new Promise((resolve) => {
		if (opts.signal?.aborted) {
			resolve({ stdout: "", stderr: "aborted", code: 130 });
			return;
		}
		const env: NodeJS.ProcessEnv = { ...process.env };
		for (const [name, value] of Object.entries(opts.env ?? {})) {
			if (value === undefined) delete env[name];
			else env[name] = value;
		}
		// A self-routed remote session lives in babysit's default registry (what a
		// non-interactive SSH login would use), never in this Pi namespace.
		if (selfHost) delete env.BABYSIT_DIR;
		else env.BABYSIT_DIR = ROOT;
		// Own a process group: remote commands run `ssh` as a grandchild that
		// shares our pipes, so signalling only the CLI would leave the transport
		// alive and `close` (and therefore cancellation) blocked on it.
		const child = spawn(BABYSIT_BIN, args, {
			cwd: opts.cwd,
			env,
			detached: true,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const settle = (result: { stdout: string; stderr: string; code: number }) => {
			if (settled) return;
			settled = true;
			opts.signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const onAbort = () => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGTERM");
				else child.kill("SIGTERM");
			} catch {
				child.kill("SIGTERM");
			}
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const boundStdout = host && host !== "local" && !opts.unboundedStdout && (args.includes("log") || args.includes("screenshot"));
		child.stdout?.on("data", (d) => {
			stdout += d.toString();
			// Drain output but bound remote log/screen memory even for a huge single line.
			if (boundStdout && Buffer.byteLength(stdout) > 32_000) stdout = Buffer.from(stdout).subarray(-32_000).toString("utf8");
		});
		child.stderr?.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("error", (e) => {
			const installHint = babysitSpawnInstallHint(e);
			if (installHint) {
				babysitPreflightError = installHint;
				babysitPreflightCheckedAt = Date.now();
			}
			settle({ stdout, stderr: installHint ?? stderr + String(e), code: 1 });
		});
		child.on("exit", (code) => {
			// After cancellation, a descendant that escaped the process group must
			// not keep the caller blocked on inherited pipes.
			if (!opts.signal?.aborted) return;
			child.stdout?.destroy();
			child.stderr?.destroy();
			settle({ stdout, stderr: stderr || "aborted", code: code ?? 130 });
		});
		child.on("close", (code) => {
			settle({ stdout, stderr, code: code ?? 1 });
		});
	});
}

// ---------------------------------------------------------------------------
// preflight: the `babysit` binary must be on PATH
// ---------------------------------------------------------------------------

// Every session shells out to `babysit`; without it the extension can do
// nothing. We don't auto-install (that's the user's job) — we fail loudly with
// install instructions the moment a tool or command is used.
const INSTALL_STEPS =
	`Install babysit 0.13.0 or newer, then retry:\n` +
	`  cargo install --git https://github.com/yusukeshib/babysit\n` +
	`or download a prebuilt binary from https://github.com/yusukeshib/babysit/releases and put it on your PATH.\n` +
	`(Override the binary path with $PI_BABYSIT_CLI.)`;
const INSTALL_HINT =
	`The \`babysit\` binary was not found (tried "${BABYSIT_BIN}").\n` + INSTALL_STEPS;
const MIN_BABYSIT_VERSION = [0, 13, 0] as const;

export function babysitSpawnInstallHint(error: unknown): string | null {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? INSTALL_HINT : null;
}

export function isSupportedBabysitVersion(output: string): boolean {
	const match = /\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b/.exec(output);
	if (!match) return false;
	const actual = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
	for (let i = 0; i < MIN_BABYSIT_VERSION.length; i++) {
		if (actual[i] !== MIN_BABYSIT_VERSION[i]) return actual[i] > MIN_BABYSIT_VERSION[i];
	}
	return match[4] === undefined;
}

// Cached preflight. A supported binary stays cached until a later spawn reports
// ENOENT; failures are retried after a short delay so installation can recover.
// undefined = not probed, null = supported, string = actionable error.
let babysitPreflightError: string | null | undefined;
let babysitPreflightCheckedAt = 0;
async function babysitAvailable(): Promise<boolean> {
	if (babysitPreflightError === null) return true;
	// Briefly negative-cache failures so repeated mistaken calls do not fork a
	// version probe each time, while still recovering quickly after installation.
	if (babysitPreflightError && Date.now() - babysitPreflightCheckedAt < 2_000) return false;
	const r = await bs(["--version"]);
	babysitPreflightCheckedAt = Date.now();
	if (r.code !== 0) {
		babysitPreflightError = INSTALL_HINT;
	} else if (!isSupportedBabysitVersion(r.stdout)) {
		babysitPreflightError =
			`pi-babysit requires babysit 0.13.0 or newer; found ${r.stdout.trim() || "an unknown version"}.\n` +
			INSTALL_STEPS;
	} else {
		babysitPreflightError = null;
	}
	return babysitPreflightError === null;
}

// Throwing form for tool `execute` handlers: a thrown error marks the tool
// result isError and reports the preflight error to the model.
async function requireBabysit(): Promise<void> {
	if (!(await babysitAvailable())) throw new Error(babysitPreflightError ?? INSTALL_HINT);
}

// ---------------------------------------------------------------------------
// local registry: read babysit's on-disk session state directly
// ---------------------------------------------------------------------------

// Every `babysit` exec costs a process spawn, which is slow on hosts with
// endpoint security (hundreds of ms each). Local status is therefore read from
// babysit's documented layout `<root>/sessions/<id>/{meta.json,status.json,note}`
// with the same rules as `babysit list --json`: unreadable meta skips the
// session, a missing status means "starting", and an owner is alive while the
// state is non-terminal and its supervisor pid exists. Remote hosts still go
// through the CLI.

/** `babysit run -d` returns before its detached worker creates the session dir. */
export const LOCAL_STARTUP_GRACE_MS = 15_000;
const pendingLocalStarts = new Map<string, number>();

export function pidAlive(pid: unknown): boolean {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

type LocalSessionRecord = BsSession & { lastChange: number };

/** Read one babysit session directory; null when it is not (yet) a session. */
export function readLocalSessionDir(dir: string, id: string): LocalSessionRecord | null {
	let meta: { babysit_pid?: unknown; started_at?: unknown };
	try {
		meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
	} catch {
		return null;
	}
	if (!meta || typeof meta.babysit_pid !== "number") return null;
	let status: { state?: unknown; exit_code?: unknown; last_change?: unknown } = {};
	try {
		status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")) ?? {};
	} catch {
		// babysit treats a missing or torn status as "starting".
	}
	const state = typeof status.state === "string" ? status.state : "starting";
	const supervisorAlive = pidAlive(meta.babysit_pid);
	let note: string | null = null;
	try {
		note = fs.readFileSync(path.join(dir, "note"), "utf8").trim();
	} catch {
		// not flagged
	}
	const lastChange = typeof status.last_change === "string" ? Date.parse(status.last_change) : Number.NaN;
	return {
		...normalizeSession({
			id,
			state,
			alive: (state === "starting" || state === "running") && supervisorAlive,
			exit_code: typeof status.exit_code === "number" ? status.exit_code : null,
			note,
			...(typeof meta.started_at === "string" ? { started_at: meta.started_at } : {}),
			...(typeof status.last_change === "string" ? { last_change: status.last_change } : {}),
			supervisorAlive,
		}),
		lastChange: Number.isFinite(lastChange) ? lastChange : Date.now(),
	};
}

/**
 * List the local registry. `skip` names terminal sessions whose state cannot
 * change any more (the poller's settled set), so they are not re-read.
 */
export function readLocalRegistry(
	root: string,
	options: { ids?: readonly string[]; skip?: ReadonlySet<string> } = {},
	pending: Map<string, number> = new Map(),
	now = Date.now(),
): { sessions: BsSession[]; error?: string } {
	const dir = path.join(root, "sessions");
	let names: string[];
	if (options.ids) {
		names = [...options.ids];
	} else {
		try {
			names = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				return { sessions: [], error: `cannot read babysit registry ${dir}: ${error instanceof Error ? error.message : String(error)}` };
			}
			names = [];
		}
	}
	const sessions: LocalSessionRecord[] = [];
	const found = new Set<string>();
	for (const id of names) {
		// Caller-supplied ids must never escape the sessions directory.
		if (!id || id === "." || id === ".." || /[\\/]/.test(id)) continue;
		if (options.skip?.has(id)) continue;
		const session = readLocalSessionDir(path.join(dir, id), id);
		if (!session) continue;
		sessions.push(session);
		found.add(id);
	}
	for (const [id, launchedAt] of pending) {
		if (found.has(id) || now - launchedAt > LOCAL_STARTUP_GRACE_MS) {
			// Registered (or never will be): from now on the registry is authoritative.
			pending.delete(id);
			continue;
		}
		if (options.ids && !options.ids.includes(id)) continue;
		if (options.skip?.has(id)) continue;
		sessions.push({ id, state: "running", alive: true, exit_code: null, note: null, lastChange: now });
	}
	sessions.sort((a, b) => b.lastChange - a.lastChange);
	return { sessions: sessions.map(({ lastChange: _lastChange, ...session }) => session) };
}

// Error-aware: `babysit list` failing is NOT the same as "no sessions" —
// callers that show state to the agent must surface the error instead of
// silently reporting an empty registry (which reads like lost sessions).
async function localSessions(
	host?: string,
	options: { ids?: readonly string[]; skip?: ReadonlySet<string> } = {},
): Promise<{ sessions: BsSession[]; error?: string }> {
	if (!host) return readLocalRegistry(ROOT, options, pendingLocalStarts);
	const r = await bs(["list", "--json"], { host });
	if (r.code !== 0) {
		return {
			sessions: [],
			error: r.stderr || r.stdout || `babysit list failed (exit ${r.code}, no output)`,
		};
	}
	try {
		const parsed = JSON.parse(r.stdout);
		const raw: BsSession[] = Array.isArray(parsed) ? parsed : (parsed.sessions ?? []);
		return { sessions: raw.map(normalizeSession) };
	} catch {
		return { sessions: [], error: `could not parse babysit list output: ${r.stdout.slice(0, 200)}` };
	}
}

// Remote status costs an SSH round trip per host. The background poller backs
// off hosts that keep failing (transport error, or none of the tracked
// sessions found) so an unreachable host or a lost remote session cannot make
// it SSH every POLL_MS forever. Explicit tool calls always query.
export const REMOTE_BACKOFF_FREE_FAILURES = 2;
export const REMOTE_BACKOFF_MAX_MS = 60_000;
export function remoteBackoffDelayMs(failures: number): number {
	if (failures <= REMOTE_BACKOFF_FREE_FAILURES) return 0;
	return Math.min(POLL_MS * 2 ** (failures - REMOTE_BACKOFF_FREE_FAILURES), REMOTE_BACKOFF_MAX_MS);
}
const remoteHostBackoff = new Map<string, { failures: number; nextAt: number; error: string }>();
const remoteBackoffUntil = (host: string): number | undefined => remoteHostBackoff.get(host)?.nextAt;

const unknownRemoteSession = (id: string, host: string, error: string): BsSession => ({
	id,
	host,
	state: "running",
	transportError: error,
	note: `status unknown on ${host}: ${error}`,
});

/**
 * Persisted remote states that can never change again: an observed exit/kill,
 * or `dead` when the host's registry was listed successfully and no longer (or
 * never) contained the worker.
 */
export function isResolvedRemoteState(state: string | undefined): state is string {
	return state !== undefined && (isConfirmedTerminalState(state) || state === "dead");
}

export function missingRemoteNote(host: string, remoteId: string | undefined): string {
	return `remote worker ${remoteId ?? "?"} is not in ${host}'s babysit registry (it never started, or its record was removed)`;
}

/**
 * Last persisted terminal state of a tracked remote session. Used when the host
 * cannot be queried: a finished session must not reappear as running/unknown.
 */
export function persistedRemoteSession(
	id: string,
	host: string,
	meta: Pick<Meta, "remoteId" | "remoteTerminalState" | "remoteExitCode" | "remoteTiming" | "remoteTerminalNote">,
): BsSession | null {
	const state = meta.remoteTerminalState;
	if (!isResolvedRemoteState(state)) return null;
	return {
		id,
		host,
		state,
		alive: false,
		exit_code: meta.remoteExitCode ?? null,
		...meta.remoteTiming,
		note: meta.remoteTerminalNote ?? (state === "dead" ? missingRemoteNote(host, meta.remoteId) : null),
	};
}

/**
 * babysit enforces a process's absolute `--timeout` on the remote worker
 * itself, so once it (plus a grace period) has elapsed the worker has stopped
 * whether or not its host can still be reached.
 */
export const REMOTE_TIMEOUT_GRACE_MS = 60_000;
export function remoteTimeoutElapsed(meta: Pick<Meta, "startedAt" | "timeoutMs">, now = Date.now()): boolean {
	return meta.startedAt !== undefined && meta.timeoutMs !== undefined && now > meta.startedAt + meta.timeoutMs + REMOTE_TIMEOUT_GRACE_MS;
}

export function unreachableTimeoutNote(host: string, timeoutMs: number, error: string): string {
	const reason = error.trim().split("\n").find((line) => line.trim()) ?? "SSH failed";
	return `${host} is unreachable (${reason.trim().slice(0, 200)}), but the worker's ${fmtDuration(timeoutMs)} timeout has elapsed, so it has stopped; exit status and output are unavailable`;
}

/**
 * A tracked remote session whose host cannot be queried resolves as `dead`
 * once its timeout guarantees the worker stopped; otherwise it would stay
 * "running · status unknown" (and be polled) forever.
 */
function unreachableTimedOutSession(id: string, host: string, meta: Meta, error: string): BsSession | null {
	if (meta.remoteTerminalState !== undefined || !remoteTimeoutElapsed(meta)) return null;
	const note = unreachableTimeoutNote(host, meta.timeoutMs!, error);
	const current = readMeta(id);
	if (current) writeMeta(id, { ...current, remoteTerminalState: "dead", remoteExitCode: undefined, remoteTerminalNote: note });
	meta.remoteTerminalState = "dead";
	meta.remoteTerminalNote = note;
	return { id, host, state: "dead", alive: false, exit_code: null, note };
}

/**
 * `babysit run -d` can return before the detached worker registers itself, and
 * an in-flight launch has not registered yet either. Only after that window is
 * a worker missing from a successfully listed registry known not to exist.
 */
export const REMOTE_STARTUP_GRACE_MS = LOCAL_STARTUP_GRACE_MS;
const pendingRemoteStarts = new Map<string, number>();

export function remoteAbsenceIsAuthoritative(
	startedAt: number | undefined,
	launchSettledAt: number | undefined,
	now = Date.now(),
): boolean {
	if (launchSettledAt !== undefined && !(now - launchSettledAt > REMOTE_STARTUP_GRACE_MS)) return false;
	return startedAt === undefined || now - startedAt > REMOTE_STARTUP_GRACE_MS;
}

// The poller ticks quickly because local status is a few file reads, but
// remote status costs an SSH round trip. Each host is therefore queried at
// most once per POLL_MS; ticks in between reuse that host's last poll result.
const remotePollCache = new Map<string, { at: number; sessions: Map<string, BsSession> }>();

/**
 * List local sessions plus tracked remote sessions. With `poll: true` (the
 * background poller), settled sessions are skipped, hosts with only settled
 * sessions are not contacted, hosts are queried at most once per POLL_MS, and
 * failing hosts are retried with backoff.
 * `ids` limits which tracked remote sessions (and therefore hosts) are queried;
 * `localIds` limits which local sessions are read; `local: false` skips the
 * local registry.
 */
async function listSessions(
	options: { poll?: boolean; ids?: readonly string[]; localIds?: readonly string[]; local?: boolean } = {},
): Promise<{ sessions: BsSession[]; error?: string }> {
	const local: { sessions: BsSession[]; error?: string } =
		options.local === false
			? { sessions: [] }
			: await localSessions(undefined, { ids: options.localIds, skip: options.poll ? settledSessionIds : undefined });
	const known = remoteMetadata().filter(
		({ id }) => (!options.poll || !settledSessionIds.has(id)) && (!options.ids || options.ids.includes(id)),
	);
	await Promise.all([...new Set(known.map(({ meta }) => meta.host!))].map(async (host) => {
		const tracked = known.filter((entry) => entry.meta.host === host);
		const backoff = remoteHostBackoff.get(host);
		if (options.poll && backoff && Date.now() < backoff.nextAt) {
			const retry = Math.ceil((backoff.nextAt - Date.now()) / 1000);
			for (const { id, meta } of tracked) {
				local.sessions.push(
					persistedRemoteSession(id, host, meta) ??
						unreachableTimedOutSession(id, host, meta, backoff.error) ??
						unknownRemoteSession(id, host, `${backoff.error} (retrying in ${retry}s)`),
				);
			}
			return;
		}
		const cached = options.poll ? remotePollCache.get(host) : undefined;
		if (cached && Date.now() - cached.at < POLL_MS && tracked.every(({ id }) => cached.sessions.has(id))) {
			for (const { id } of tracked) local.sessions.push(cached.sessions.get(id)!);
			return;
		}
		const queriedAt = Date.now();
		const remote = await localSessions(host);
		const observed = new Map<string, BsSession>();
		for (const { id, meta } of tracked) {
			if (remote.error) {
				// Transport failure: status is unknown, never a fabricated exit. A
				// terminal state persisted earlier stays final, though.
				observed.set(
					id,
					persistedRemoteSession(id, host, meta) ??
						unreachableTimedOutSession(id, host, meta, remote.error) ??
						unknownRemoteSession(id, host, remote.error),
				);
				continue;
			}
			const found = remote.sessions.find((session) => session.id === meta.remoteId);
			if (found) {
				pendingRemoteStarts.delete(id);
				observed.set(id, { ...found, id, host });
				const terminalState = isConfirmedTerminalState(found.state) ? found.state : undefined;
				const exitCode = terminalState ? (found.exit_code ?? undefined) : undefined;
				const remoteTiming = terminalState ? { started_at: found.started_at, last_change: found.last_change } : undefined;
				if (meta.remoteTerminalState !== terminalState || meta.remoteExitCode !== exitCode || meta.remoteTerminalNote !== undefined ||
					meta.remoteTiming?.started_at !== remoteTiming?.started_at || meta.remoteTiming?.last_change !== remoteTiming?.last_change) {
					// An observed state supersedes one inferred while the host was unreachable.
					writeMeta(id, { ...readMeta(id)!, remoteTerminalState: terminalState, remoteExitCode: exitCode, remoteTiming, remoteTerminalNote: undefined });
				}
			} else if (remoteAbsenceIsAuthoritative(meta.startedAt, pendingRemoteStarts.get(id))) {
				// The host answered and the worker is not registered: an unverified
				// launch that never started, or a record removed on the host. Resolve
				// it as dead so it can be notified, killed, and collected instead of
				// staying "running · status unknown" forever.
				pendingRemoteStarts.delete(id);
				if (meta.remoteTerminalState === undefined || meta.remoteTerminalNote !== undefined) {
					writeMeta(id, { ...readMeta(id)!, remoteTerminalState: meta.remoteTerminalState ?? "dead", remoteExitCode: meta.remoteTerminalState ? meta.remoteExitCode : undefined, remoteTerminalNote: undefined });
					meta.remoteTerminalState ??= "dead";
					meta.remoteTerminalNote = undefined;
				}
				observed.set(id, {
					...persistedRemoteSession(id, host, meta)!,
					note: missingRemoteNote(host, meta.remoteId),
				});
			} else {
				// Launch in flight or still registering: report it like a pending local start.
				observed.set(id, { id, host, state: "running", alive: true, exit_code: null, note: null });
			}
		}
		local.sessions.push(...observed.values());
		if (options.poll) remotePollCache.set(host, { at: queriedAt, sessions: observed });
		if (!remote.error) {
			remoteHostBackoff.delete(host);
		} else if (options.poll) {
			const failures = (backoff?.failures ?? 0) + 1;
			remoteHostBackoff.set(host, {
				failures,
				nextAt: Date.now() + remoteBackoffDelayMs(failures),
				error: remote.error,
			});
		}
	}));
	return local;
}

/**
 * When every reason to keep polling is a remote session on a backed-off host,
 * return the earliest retry time so the poller can sleep until then (0 = poll
 * normally).
 */
export function pollDeferredUntil(
	sessions: Array<{ id: string; state: string; host?: string; transportError?: string }>,
	metaFor: (id: string) => Meta | null,
	backoffUntil: (host: string) => number | undefined,
	now = Date.now(),
): number {
	let earliest = Infinity;
	for (const session of sessions) {
		if (!shouldKeepPolling([session], metaFor)) continue;
		const until = session.host && session.transportError ? backoffUntil(session.host) : undefined;
		if (until === undefined || until <= now) return 0;
		earliest = Math.min(earliest, until);
	}
	return Number.isFinite(earliest) ? earliest : 0;
}

async function lookupStatus(
	id: string,
): Promise<{ session: BsSession | null; error?: string }> {
	// `list --json` already carries every lifecycle field used by the extension,
	// including `alive` and `note`. Using it directly avoids the old
	// status-then-list pair (two CLI subprocesses for every status lookup).
	try {
		// Only contact the registry that owns this session: a local lookup must not
		// SSH to every remote host, and a remote one needs no local list.
		const remote = Boolean(readMeta(id)?.host);
		const listed = await listSessions({ ids: [id], localIds: [id], local: !remote });
		const session = listed.sessions.find((session) => session.id === id) ?? null;
		if (session?.transportError) return { session: null, error: `${session.host}: ${session.transportError}` };
		if (listed.error && !readMeta(id)?.host) return { session: null, error: listed.error };
		return { session };
	} catch (error) {
		return { session: null, error: error instanceof Error ? error.message : String(error) };
	}
}

async function statusOf(id: string): Promise<BsSession | null> {
	return (await lookupStatus(id)).session;
}

export function validateKillResponse(stdout: string): string | null {
	try {
		const response = JSON.parse(stdout);
		if (response.killed !== true || response.confirmed === false) {
			return `Kill was not confirmed by babysit: ${stdout.trim()}`;
		}
		return null;
	} catch {
		return `Invalid kill response from babysit: ${stdout.trim() || "(empty)"}`;
	}
}

export function resolveKillConfirmation(
	id: string,
	backendError: string | null,
	state: string | undefined,
): { confirmed: true; warning?: string } | { confirmed: false; error: string } {
	// `dead` has no live babysit worker left to signal, so a kill can never make
	// progress; failing here would leave the session impossible to dismiss.
	if (state && (isConfirmedTerminalState(state) || state === "dead")) {
		return backendError ? { confirmed: true, warning: backendError } : { confirmed: true };
	}
	if (backendError) return { confirmed: false, error: backendError };
	if (!state) return { confirmed: false, error: `Kill could not be verified: session ${id} disappeared.` };
	return {
		confirmed: false,
		error: `Kill was acknowledged but ${id} is still ${state}; completion notifications were restored.`,
	};
}

async function awaitConfirmedTermination(id: string): Promise<BsSession | null> {
	const initial = await statusOf(id);
	if (!initial || isConfirmedTerminalState(initial.state) || initial.state === "dead") {
		return initial;
	}
	// New babysit versions return only after persistence, so this is normally
	// skipped. It is a bounded compatibility guard for older binaries that
	// acknowledged signal delivery before the process actually exited.
	await waitForStop(id, KILL_CONFIRM_TIMEOUT_MS);
	return statusOf(id);
}

export function shouldTerminateSessionsOnShutdown(reason: string | undefined): boolean {
	return reason === "quit";
}

async function terminateRunningSessions(): Promise<void> {
	let listed: Awaited<ReturnType<typeof listSessions>>;
	try {
		listed = await listSessions();
	} catch (error) {
		console.error(`Babysit shutdown cleanup unknown: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	if (listed.error) console.error(`Local babysit shutdown cleanup unknown: ${listed.error}`);

	// A namespace may contain many independent commands and agents. Terminate
	// them concurrently so quitting Pi does not wait for serial kill timeouts.
	// allSettled ensures one unreachable worker cannot skip cleanup for others.
	await Promise.allSettled(
		listed.sessions
			.filter((session) => session.state === "running")
			.map(async (session) => {
				const result = await bs(["kill", "-s", session.id, "--json"]);
				if (session.host) {
					const terminal = await awaitConfirmedTermination(session.id);
					if (!terminal || !isConfirmedTerminalState(terminal.state)) {
						console.error(`Remote cleanup unverified for ${session.id} on ${session.host}: ${result.stderr || "terminal state unavailable"}`);
						return;
					}
				} else if (result.code !== 0 || validateKillResponse(result.stdout)) return;
				// A later resume of this Pi session must not turn intentional shutdown
				// cleanup into a process-completion notification.
				suppressNotify(session.id, "kill");
			}),
	);
}

// ---------------------------------------------------------------------------
// per-session metadata
// ---------------------------------------------------------------------------

// kind=process: name/command + `notified` (exit notification dedup).
// kind=subagent: task + the raw-log byte offset of the last prompt, which lets
// check/wait analyze only the CURRENT task's events (important for follow-ups).
export interface SubagentBudget {
	maxCost?: number;
	maxTurns?: number;
	maxToolCalls?: number;
	maxUsageTokens?: number;
}

interface Meta {
	host?: string;
	remoteId?: string;
	/** Final remote state: observed `exited`/`killed`, or `dead` when the host no longer lists the worker. */
	remoteTerminalState?: string;
	remoteExitCode?: number;
	remoteTiming?: Pick<BsSession, "started_at" | "last_change">;
	/** Why a remote session was resolved without an observed exit (shown as its note). */
	remoteTerminalNote?: string;
	/** Remote process absolute timeout; absent when unbounded or written by older versions. */
	timeoutMs?: number;
	kind: "process" | "subagent";
	/** Human-facing purpose. Optional only for metadata written by older versions. */
	description?: string;
	// process
	name?: string;
	command?: string;
	notificationGroup?: string;
	notified?: boolean;
	// A confirmed kill permanently owns completion delivery. An interrupted
	// concurrent wait must not re-enable the automatic notification afterward.
	killNotificationSuppressed?: boolean;
	// Temporary reservation while kill is in flight. Unlike `notified`, this
	// must be cleared on failure so a real completion remains deliverable.
	notificationPaused?: boolean;
	// Concurrent explicit waits share a reference-counted notification claim.
	// A timeout must not re-enable the poller while another wait still owns it.
	waitReservations?: number;
	waitCompletionClaimed?: boolean;
	startedAt?: number;
	// subagent
	task?: string;
	launchCommand?: string;
	/** Worker working directory. */
	cwd?: string;
	reapAfter?: string;
	promptOffset?: number;
	model?: string;
	tools?: string[];
	messageTempDirs?: Array<{ dir: string; afterAgentEnd: number }>;
	depth?: number;
	maxDepth?: number;
	budget?: SubagentBudget;
	/** Soft-limit warning (80% by default) was accepted for this task. */
	budgetWarnedAt?: number;
	budgetWarningReason?: string;
	/** Hard limit was first observed; grace is measured from observation, not RPC acceptance. */
	budgetExceededAt?: number;
	budgetReason?: string;
	budgetKilled?: boolean;
	/** Prompt offset whose nested usage has already been charged to the parent session. */
	usageReportedOffset?: number;
	/** Prompt offset explicitly collected by foreground mode or babysit_wait. */
	subagentCollectedOffset?: number;
	/** Prompt offset whose ready-to-collect reminder was sent to the parent. */
	subagentNotifiedOffset?: number;
}

const metaDir = () => path.join(ROOT, "meta");

/** Prefer the human-facing purpose while preserving previews for old sessions. */
export function sessionPreview(meta: Pick<Meta, "description" | "kind" | "task" | "command"> | undefined): string {
	return meta?.description?.trim() || (meta?.kind === "subagent" ? meta.task : meta?.command) || "";
}
const localLogPath = (id: string) => path.join(ROOT, "sessions", id, "output.log");
const logPath = (id: string) => {
	const meta = readMeta(id);
	return meta?.host ? `${shq(BABYSIT_BIN)} --host ${shq(meta.host)} log -s ${shq(meta.remoteId!)}` : localLogPath(id);
};

// Which sessions are remote is fixed when their metadata is created, and every
// writeMeta creates + renames a file in the meta directory, which changes the
// directory's mtime. Rescan the directory only when it changed; the metadata
// itself is still read through the stat-validated readMeta cache.
let remoteIndex: { dir: string; stat: FileIdentity; ids: string[] } | undefined;

function remoteMetadata(): Array<{ id: string; meta: Meta }> {
	const dir = metaDir();
	let stat: fs.Stats;
	try {
		stat = fs.statSync(dir);
	} catch {
		return [];
	}
	if (!remoteIndex || remoteIndex.dir !== dir || !sameFile(remoteIndex.stat, stat)) {
		let files: string[];
		try {
			files = fs.readdirSync(dir);
		} catch {
			return [];
		}
		const ids = files
			.filter((file) => file.endsWith(".json"))
			.map((file) => file.slice(0, -5))
			.filter((id) => {
				const meta = readMeta(id);
				return Boolean(meta?.host && meta.remoteId);
			});
		remoteIndex = { dir, stat: { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino }, ids };
	}
	return remoteIndex.ids.flatMap((id) => {
		const meta = readMeta(id);
		return meta?.host && meta.remoteId ? [{ id, meta }] : [];
	});
}

/**
 * Terminal sessions with nothing left to deliver (completion notified, kill
 * suppressed, or subagent result collected). The poller skips them so a long
 * Pi session with hundreds of finished workers does not re-read every
 * metadata file each tick. A restarted session reports `running` again and is
 * therefore never filtered out; any metadata write re-evaluates the session.
 */
const settledSessionIds = new Set<string>();

function writeMeta(id: string, m: Meta): boolean {
	const target = path.join(metaDir(), `${id}.json`);
	const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
	metaCache.delete(target);
	settledSessionIds.delete(id);
	try {
		fs.mkdirSync(metaDir(), { recursive: true });
		fs.writeFileSync(temp, JSON.stringify(m));
		fs.renameSync(temp, target);
		return true;
	} catch {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			/* best-effort */
		}
		return false;
	}
}

function removeMeta(id: string): void {
	const target = path.join(metaDir(), `${id}.json`);
	metaCache.delete(target);
	settledSessionIds.delete(id);
	fs.rmSync(target, { force: true });
}

export function claimFileOnce(file: string, payload: string): boolean {
	let fd: number;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fd = fs.openSync(file, "wx");
	} catch {
		return false;
	}
	try {
		fs.writeFileSync(fd, payload);
	} finally {
		fs.closeSync(fd);
	}
	return true;
}

// The poller and tool paths read metadata many times per tick. Cache parsed
// metadata per file and revalidate with a stat: writeMeta always renames a new
// temp file into place, so any write (from this or another Pi process sharing
// the root) changes the inode and mtime. Callers mutate the returned object
// before writing it back, so every read returns a private copy.
interface FileIdentity {
	mtimeMs: number;
	size: number;
	ino: number;
}
const sameFile = (a: FileIdentity, b: FileIdentity) =>
	a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
const metaCache = new Map<string, { stat: FileIdentity; meta: Meta }>();

function readMeta(id: string): Meta | null {
	const file = path.join(metaDir(), `${id}.json`);
	try {
		const stat = fs.statSync(file);
		const cached = metaCache.get(file);
		if (cached && sameFile(cached.stat, stat)) return structuredClone(cached.meta);
		const meta = JSON.parse(fs.readFileSync(file, "utf-8")) as Meta;
		metaCache.set(file, { stat: { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino }, meta });
		return structuredClone(meta);
	} catch {
		metaCache.delete(file);
		return null;
	}
}

function automaticGcDue(now = Date.now()): boolean {
	try {
		return now - fs.statSync(path.join(ROOT_BASE, GC_STAMP_FILE)).mtimeMs >= AUTOMATIC_GC_INTERVAL_MS;
	} catch {
		return true;
	}
}

function markAutomaticGc(now = new Date()): void {
	try {
		fs.mkdirSync(ROOT_BASE, { recursive: true });
		fs.writeFileSync(path.join(ROOT_BASE, GC_STAMP_FILE), now.toISOString());
	} catch {
		/* best-effort; GC safety does not depend on this throttle stamp */
	}
}

function acquireRootLease(root: string): string | null {
	fs.mkdirSync(root, { recursive: true });
	const leasePath = path.join(
		root,
		`${ACTIVE_LEASE_PREFIX}${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
	);
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; attempt < 100; attempt++) {
		if (fs.existsSync(path.join(root, GC_LOCK_FILE))) {
			Atomics.wait(sleeper, 0, 0, 50);
			continue;
		}
		try {
			fs.writeFileSync(leasePath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), {
				flag: "wx",
			});
			if (!fs.existsSync(path.join(root, GC_LOCK_FILE))) return leasePath;
			fs.rmSync(leasePath, { force: true });
		} catch {
			/* retry while a collector owns the namespace */
		}
		Atomics.wait(sleeper, 0, 0, 50);
	}
	return null;
}

function releaseRootLease(leasePath: string | undefined): void {
	if (!leasePath) return;
	try {
		fs.rmSync(leasePath, { force: true });
	} catch {
		/* best-effort */
	}
}

/**
 * Run a GC pass in a child process. Collection walks every file under every
 * root (hundreds of milliseconds for a large ~/.pi-babysit), so it must not run
 * on Pi's event loop. The lease/lock protocol in gc.mjs is cross-process.
 */
export function runGcWorker(options: BabysitGcOptions): Promise<BabysitGcResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [path.join(EXT_DIR, "gc.mjs"), JSON.stringify(options)], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (data) => {
			stdout += data;
		});
		child.stderr?.on("data", (data) => {
			stderr += data;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code !== 0) {
				reject(new Error(stderr.trim() || `babysit GC worker exited with code ${code}`));
				return;
			}
			try {
				resolve(JSON.parse(stdout) as BabysitGcResult);
			} catch {
				reject(new Error(`babysit GC worker returned invalid output: ${stdout.slice(0, 200)}`));
			}
		});
	});
}

function cleanupMessageTempDirs(id: string, meta: Meta, agentEnds: number): void {
	if (!meta.messageTempDirs?.length) return;
	const keep: NonNullable<Meta["messageTempDirs"]> = [];
	for (const entry of meta.messageTempDirs) {
		if (entry.afterAgentEnd > agentEnds) {
			keep.push(entry);
			continue;
		}
		try {
			fs.rmSync(entry.dir, { recursive: true, force: true });
		} catch {
			/* best-effort */
		}
	}
	if (keep.length > 0) meta.messageTempDirs = keep;
	else delete meta.messageTempDirs;
	writeMeta(id, meta);
}

export function shouldDeliverProcessCompletion(
	meta: Meta | null,
): meta is Meta & { kind: "process" } {
	return meta?.kind === "process" && !meta.notified && !meta.notificationPaused;
}

export function shouldDeliverSubagentCompletion(meta: Meta | null): meta is Meta & { kind: "subagent" } {
	if (meta?.kind !== "subagent") return false;
	const offset = meta.promptOffset ?? 0;
	return (
		meta.usageReportedOffset !== offset &&
		meta.subagentCollectedOffset !== offset &&
		meta.subagentNotifiedOffset !== offset
	);
}

/** A finished session whose metadata leaves nothing to notify or collect. */
export function isSettledSession(meta: Meta | null): boolean {
	return !shouldDeliverProcessCompletion(meta) && !shouldDeliverSubagentCompletion(meta);
}

export function isNotificationGroupReady(
	meta: Meta,
	sessions: BsSession[],
	metaFor: (id: string) => Meta | null,
): boolean {
	if (!meta.notificationGroup) return true;
	return !sessions.some(
		(session) =>
			session.state === "running" &&
			metaFor(session.id)?.notificationGroup === meta.notificationGroup,
	);
}

export function shouldDeferCompletionNotification(agentIsIdle: boolean): boolean {
	return !agentIsIdle;
}

export function shouldKeepPolling(
	sessions: Array<{ id: string; state: string }>,
	metaFor: (id: string) => Meta | null,
): boolean {
	return sessions.some((session) => {
		const meta = metaFor(session.id);
		return (
			session.state === "running" ||
			shouldDeliverProcessCompletion(meta) ||
			(session.state !== "running" && shouldDeliverSubagentCompletion(meta))
		);
	});
}

export function shouldKeepPollingAfterList(
	listed: { sessions: Array<{ id: string; state: string }>; error?: string },
	metaFor: (id: string) => Meta | null,
): boolean {
	return Boolean(listed.error) || shouldKeepPolling(listed.sessions, metaFor);
}

const kindOf = (id: string): "process" | "subagent" => readMeta(id)?.kind ?? "process";

// Compact elapsed formatting: "42s", "3m12s", "1h04m".
function fmtDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

// Both timestamps come from the same babysit host. Never use the time the
// extension observed the exit: a busy turn or SSH outage can delay delivery.
export function processRuntime(session: BsSession): string | undefined {
	if (!isConfirmedTerminalState(session.state) || session.transportError) return;
	const start = Date.parse(session.started_at ?? "");
	const end = Date.parse(session.last_change ?? "");
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
	return fmtDuration(end - start);
}

// Elapsed since a session started, from its recorded startedAt (null if unknown).
function elapsedOf(id: string): string | null {
	const started = readMeta(id)?.startedAt;
	return started ? fmtDuration(Date.now() - started) : null;
}

// ---------------------------------------------------------------------------
// RPC plumbing over babysit (subagent kind: send a command, await its response)
// ---------------------------------------------------------------------------

// `babysit send --json` returns the raw-log byte offset just BEFORE the input
// was injected — pass it to `expect --since` to wait for the reply race-free.
async function sendRpc(
	id: string,
	cmd: Record<string, unknown>,
): Promise<{ offset: number } | { error: string }> {
	const r = await bs(["send", "-s", id, "--json", JSON.stringify(cmd)]);
	if (r.code !== 0) return { error: r.stderr || r.stdout || "send failed" };
	try {
		return { offset: JSON.parse(r.stdout).offset as number };
	} catch {
		return { error: `could not parse send output: ${r.stdout}` };
	}
}

export function parseRpcResponseBytes(
	bytes: Buffer,
	since: number,
	command: string,
):
	| { ok: true; data?: Record<string, unknown>; offset: number }
	| { ok: false; error: string } {
	let start = 0;
	while (start < bytes.length) {
		const newline = bytes.indexOf(0x0a, start);
		const end = newline < 0 ? bytes.length : newline + 1;
		const line = bytes
			.subarray(start, newline < 0 ? end : newline)
			.toString("utf8")
			.replace(/\r$/, "")
			.trim();
		if (line.startsWith("{")) {
			try {
				const event = JSON.parse(line);
				if (event.type === "response" && event.command === command) {
					if (event.success === false) {
						return { ok: false, error: clip(String(event.error ?? `${command} failed`)) };
					}
					return {
						ok: true,
						data: event.data as Record<string, unknown> | undefined,
						offset: since + end,
					};
				}
			} catch {
				/* partial line */
			}
		}
		start = end;
	}
	return { ok: false, error: `no ${command} response found in log` };
}

// Wait for `{"type":"response","command":<command>}` after `since`, then parse
// it. Distinguishes: success, explicit failure (success:false → the error
// message, e.g. "No API key found for …"), subagent death, and timeout — this
// is what makes bad-model/config failures LOUD instead of silent.
export function rpcResponsePattern(command: string): string {
	const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// Match only a complete response record. A loose `"command":"…"` can occur
	// in assistant/tool text, and matching before the terminating newline can
	// race the writer while the JSON record is still partial.
	return `(?m)^\\{(?:"id":"[^"\\n]*",)?"type":"response","command":"${escaped}"[^\\n]*\\}\\r?\\n`;
}

export function readLogBytesFrom(file: string, since: number): Buffer {
	const size = fs.statSync(file).size;
	const offset = Math.min(Math.max(0, since), size);
	const length = size - offset;
	const bytes = Buffer.allocUnsafe(length);
	const fd = fs.openSync(file, "r");
	let read = 0;
	try {
		while (read < length) {
			const count = fs.readSync(fd, bytes, read, length - read, offset + read);
			if (count === 0) break;
			read += count;
		}
	} finally {
		fs.closeSync(fd);
	}
	return bytes.subarray(0, read);
}

const RPC_RESPONSE_WINDOW_MAX_BYTES = 1_000_000;
function readLogWindowFrom(
	file: string,
	since: number,
	maxBytes = RPC_RESPONSE_WINDOW_MAX_BYTES,
): { bytes: Buffer; offset: number } {
	const size = fs.statSync(file).size;
	const requested = Math.min(Math.max(0, since), size);
	const offset = Math.max(requested, size - maxBytes);
	return { bytes: readLogBytesFrom(file, offset), offset };
}

async function rpcResponse(
	id: string,
	since: number,
	command: string,
	timeout = "30s",
	signal?: AbortSignal,
): Promise<
	| { ok: true; data?: Record<string, unknown>; offset: number }
	| { ok: false; error: string }
> {
	const e = await bs(
		[
			"expect",
			"-s",
			id,
			"--since",
			String(since),
			"--timeout",
			timeout,
			rpcResponsePattern(command),
		],
		{ signal },
	);
	if (e.code !== 0) {
		const st = await statusOf(id);
		if (st && st.state !== "running") {
			let structuredError = "";
			try {
				// Long-lived follow-up workers can have very large historical logs. Read
				// only the response window rather than synchronously loading all history.
				const window = readLogWindowFrom(logPath(id), since);
				structuredError = parseEvents(window.bytes.toString("utf8")).errorMsg ?? "";
			} catch {
				/* full log path below remains the diagnostic source */
			}
			return {
				ok: false,
				error:
					`subagent exited (exit_code=${st.exit_code ?? "?"}) before responding to ${command}.` +
					(structuredError ? `\n${structuredError}` : "") +
					`\nFull log: ${logPath(id)}`,
			};
		}
		return {
			ok: false,
			error:
				e.code === 124
					? `timed out waiting for ${command} response (${timeout})`
					: e.stderr || `expect failed (code ${e.code})`,
		};
	}
	try {
		const window = readLogWindowFrom(logPath(id), since);
		return parseRpcResponseBytes(window.bytes, window.offset, command);
	} catch (error) {
		return { ok: false, error: `could not read ${command} response: ${String(error)}` };
	}
}

// "5m" / "30s" / "2h" → milliseconds (null = no limit).
function parseDurMs(s?: string): number | null {
	if (!s || s === "none" || s === "0") return null;
	const m = /^(\d+)(ms|s|m|h)?$/.exec(s.trim());
	if (!m) return null;
	const n = Number(m[1]);
	const u = m[2] ?? "s";
	return n * (u === "ms" ? 1 : u === "s" ? 1000 : u === "m" ? 60_000 : 3_600_000);
}

const QUICK_COMMAND_GRACE_MS = parseDurMs(process.env.PI_BABYSIT_QUICK_GRACE ?? "2s") ?? 2_000;

// ---------------------------------------------------------------------------
// Context-size guard — every string that flows back into the agent's context
// passes through clip(). Log tails are line-capped upstream (`--tail N`), but
// a single pathological line (minified JS, a giant JSON blob) can still be
// megabytes, so we also cap bytes, eliding the middle so both the head and
// the tail of the output stay visible.

function byteLimitFromEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw == null || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

const TAIL_MAX_BYTES = byteLimitFromEnv("PI_BABYSIT_TAIL_MAX_BYTES", 4_000);
// Direct run/wait results can carry more context because the caller explicitly
// requested them. Unsolicited completion notifications default much smaller.
const INLINE_OUTPUT_MAX_BYTES = byteLimitFromEnv("PI_BABYSIT_INLINE_OUTPUT_MAX_BYTES", 8_000);
const NOTIFY_OUTPUT_MAX_BYTES = byteLimitFromEnv("PI_BABYSIT_NOTIFY_OUTPUT_MAX_BYTES", 2_000);
const NOTIFY_COMMAND_MAX_BYTES = byteLimitFromEnv("PI_BABYSIT_NOTIFY_COMMAND_MAX_BYTES", 240);
const NOTIFY_BATCH_MAX_BYTES = byteLimitFromEnv("PI_BABYSIT_NOTIFY_BATCH_MAX_BYTES", 8_000);
const ANSWER_MAX_BYTES = 24_000; // single subagent answers / structured error messages
const MAX_MULTI_WAIT_SESSIONS = 32;
const SUBAGENT_BUDGET_GRACE_MS =
	parseDurMs(process.env.PI_BABYSIT_BUDGET_GRACE ?? "90s") ?? 90_000;
const SUBAGENT_REAP_AFTER =
	process.env.PI_BABYSIT_REAP_AFTER ?? process.env.PI_SUBAGENT_REAP_AFTER ?? "120s";
export function subagentReuseHint(reapAfter = SUBAGENT_REAP_AFTER): string {
	return ["0", "off", "none"].includes(reapAfter)
		? "Session remains available until its absolute timeout."
		: `Session remains available for follow-ups during the ${reapAfter} idle grace.`;
}

export function clip(s: string, maxBytes = TAIL_MAX_BYTES): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(s, "utf8");
	if (buf.length <= maxBytes) return s;

	// The marker counts toward the limit. Recompute a few times because the
	// omitted-byte count can change the marker's digit width.
	let available = maxBytes;
	let marker = "";
	for (let i = 0; i < 3; i++) {
		marker = `\n… [${buf.length - available} bytes elided] …\n`;
		available = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
	}
	if (Buffer.byteLength(marker, "utf8") > maxBytes) return truncateUtf8End(marker, maxBytes);
	const headBytes = Math.floor(available / 2);
	const tailBytes = available - headBytes;
	// Strip replacement chars from a mid-codepoint cut at either boundary.
	const head = buf.subarray(0, headBytes).toString("utf8").replace(/\uFFFD+$/, "");
	const tail = buf.subarray(buf.length - tailBytes).toString("utf8").replace(/^\uFFFD+/, "");
	return `${head}${marker}${tail}`;
}

export function clipMultiWaitResult(
	value: string,
	maxBytes = INLINE_OUTPUT_MAX_BYTES,
): string {
	return clip(value, Math.min(maxBytes, ANSWER_MAX_BYTES));
}

interface SearchLogCacheEntry {
	size: number;
	mtimeMs: number;
	text: string;
}
const searchLogCache = new Map<string, SearchLogCacheEntry>();

async function searchLog(
	id: string,
	pattern: string,
	maxLines: number,
	signal?: AbortSignal,
	maxBytes = TAIL_MAX_BYTES,
): Promise<{ text: string; error?: string }> {
	if (readMeta(id)?.host) {
		const result = await bs(["log", "-s", id, "--grep", pattern, "--tail", String(maxLines)], { signal });
		return result.code === 0 ? { text: clip(result.stdout.trimEnd(), maxBytes) } : { text: "", error: result.stderr || result.stdout || "Remote log search failed" };
	}
	const file = logPath(id);
	if (!fs.existsSync(file)) return { text: "", error: `Log file is missing: ${file}` };
	if (signal?.aborted) return { text: "", error: "Log search was interrupted." };
	const stat = fs.statSync(file);
	const cacheKey = `${file}\u0000${pattern}\u0000${maxLines}\u0000${maxBytes}`;
	const cached = searchLogCache.get(cacheKey);
	if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs) return { text: cached.text };

	// Run regex evaluation out of process so catastrophic backtracking or a huge
	// no-newline log cannot freeze or exhaust pi's main Node process. The helper
	// clips each retained line; this parent also enforces a hard wall-clock limit.
	return new Promise((resolve) => {
		const helper = path.join(EXT_DIR, "search-log.mjs");
		const nodeOptions = [process.env.NODE_OPTIONS, "--max-old-space-size=32"]
			.filter(Boolean)
			.join(" ");
		const child = spawn(process.execPath, [helper, file, pattern, String(maxLines)], {
			env: { ...process.env, NODE_OPTIONS: nodeOptions },
		});
		let stdout = "";
		let stderr = "";
		let finished = false;
		let timedOut = false;
		const finish = (result: { text: string; error?: string }) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const onAbort = () => {
			child.kill("SIGTERM");
			finish({ text: "", error: "Log search was interrupted." });
		};
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, 3_000);
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (data) => {
			stdout += data.toString();
		});
		child.stderr?.on("data", (data) => {
			stderr = clip(stderr + data.toString());
		});
		child.on("error", (error) => {
			finish({ text: "", error: `Could not start log search: ${String(error)}` });
		});
		child.on("close", (code) => {
			if (timedOut) {
				finish({ text: "", error: "Log search timed out after 3s; narrow the pattern or log." });
			} else if (code !== 0) {
				finish({ text: "", error: stderr.trim() || `Log search failed (exit ${code ?? "?"}).` });
			} else {
				const text = clip(stdout.trimEnd(), maxBytes);
				searchLogCache.set(cacheKey, { size: stat.size, mtimeMs: stat.mtimeMs, text });
				while (searchLogCache.size > 64) searchLogCache.delete(searchLogCache.keys().next().value as string);
				finish({ text });
			}
		});
	});
}

/**
 * Text view of a raw PTY log, matching `babysit log` (strip-ansi-escapes on a
 * VT parser): printable characters (including DEL) and line feeds survive;
 * other C0/C1 controls, escape/CSI sequences, and OSC/DCS/SOS/PM/APC strings are removed.
 * Invalid UTF-8 becomes U+FFFD.
 */
export function stripTerminalOutput(bytes: Uint8Array): string {
	const text = new TextDecoder("utf-8").decode(bytes);
	let out = "";
	let state: "ground" | "escape" | "intermediate" | "csi" | "osc" | "string" = "ground";
	for (const ch of text) {
		const c = ch.codePointAt(0)!;
		if (c === 0x18 || c === 0x1a) {
			state = "ground";
			continue;
		}
		if (c === 0x1b) {
			state = "escape";
			continue;
		}
		switch (state) {
			case "ground":
				// DEL is printed by the VT parser; C1 controls are executed (dropped).
				if (c === 0x0a || (c >= 0x20 && !(c >= 0x80 && c <= 0x9f))) out += ch;
				break;
			case "escape":
			case "intermediate":
				if (c < 0x20) {
					if (c === 0x0a) out += ch;
				} else if (c <= 0x2f) {
					state = "intermediate";
				} else if (c === 0x7f) {
					// ignored
				} else if (state === "escape" && c === 0x5b) {
					state = "csi";
				} else if (state === "escape" && c === 0x5d) {
					state = "osc";
				} else if (state === "escape" && (c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f)) {
					state = "string";
				} else {
					state = "ground";
				}
				break;
			case "csi":
				if (c < 0x20) {
					if (c === 0x0a) out += ch;
				} else if (c >= 0x40 && c <= 0x7e) {
					state = "ground";
				}
				break;
			case "osc":
				if (c === 0x07) state = "ground";
				break;
			case "string":
				break;
		}
	}
	return out;
}

/** Last `n` lines, matching babysit's `--tail` (a trailing newline is kept). */
export function lastLines(text: string, n: number): string {
	if (n <= 0) return "";
	const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
	let start = trimmed.length;
	for (let seen = 0; seen < n; seen++) {
		const index = trimmed.lastIndexOf("\n", start - 1);
		if (index < 0) return text;
		start = index;
	}
	return text.slice(start + 1);
}

/** Tail reads never parse more than this many trailing bytes of a local log. */
const LOCAL_TAIL_WINDOW_BYTES = 1_048_576;

/**
 * `babysit log [-s id] [--tail n]` without a CLI spawn for local sessions.
 * Remote sessions still go through `babysit --host`.
 */
async function readSessionLog(
	id: string,
	tail?: number,
	signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number }> {
	if (readMeta(id)?.host) {
		return bs(["log", "-s", id, ...(tail != null ? ["--tail", String(tail)] : [])], { signal });
	}
	const file = localLogPath(id);
	let bytes: Buffer;
	try {
		if (tail == null) {
			bytes = fs.readFileSync(file);
		} else {
			const size = fs.statSync(file).size;
			const length = Math.min(size, LOCAL_TAIL_WINDOW_BYTES);
			bytes = readLogBytesFrom(file, size - length);
			if (length < size) {
				// The window may start mid-line or mid-sequence: drop that first line.
				const newline = bytes.indexOf(0x0a);
				bytes = newline >= 0 ? bytes.subarray(newline + 1) : Buffer.alloc(0);
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			return { stdout: "", stderr: `cannot read ${file}: ${String(error)}`, code: 1 };
		}
		if (!fs.existsSync(path.dirname(file)) && !localStatusOf(id)) {
			return { stdout: "", stderr: `babysit: no such session: ${id}`, code: 1 };
		}
		bytes = Buffer.alloc(0);
	}
	const text = stripTerminalOutput(bytes);
	return { stdout: tail == null ? text : lastLines(text, tail), stderr: "", code: 0 };
}

export function shouldInlineCompleteOutput(outputBytes: number, maxBytes: number): boolean {
	return maxBytes > 0 && outputBytes <= maxBytes;
}

async function inlineOutput(
	id: string,
	status: BsSession,
	maxBytes = INLINE_OUTPUT_MAX_BYTES,
): Promise<string> {
	if (readMeta(id)?.host) {
		const result = await bs(["log", "-s", id, "--tail", "200"]);
		if (result.code !== 0) return `\nRemote output unavailable: ${clip(result.stderr || result.stdout, maxBytes)}`;
		const output = clip(result.stdout.trimEnd(), maxBytes);
		return output ? `\n\nRemote output (200 lines max):\n${output}` : "";
	}
	let bytes = status.output_bytes;
	if (bytes == null) {
		try {
			bytes = fs.statSync(logPath(id)).size;
		} catch {
			bytes = Number.POSITIVE_INFINITY;
		}
	}
	if (!shouldInlineCompleteOutput(bytes, maxBytes)) {
		const size = Number.isFinite(bytes) ? `${bytes} bytes` : "size unavailable";
		return `\nOutput omitted (${size}; inline limit ${maxBytes}).`;
	}
	const result = await readSessionLog(id);
	if (result.code !== 0) return `\nOutput unavailable: ${clip(result.stderr || result.stdout, maxBytes)}`;
	const output = result.stdout.trimEnd();
	if (Buffer.byteLength(output) > maxBytes) {
		return `\nOutput omitted (exceeds inline limit ${maxBytes} bytes).`;
	}
	return output ? `\n\nOutput:\n${output}` : "";
}

interface ProcessOutputSelection {
	pattern?: string;
	lines?: number;
	maxBytes?: number;
}

async function selectedProcessOutput(
	id: string,
	status: BsSession,
	selection?: ProcessOutputSelection,
	signal?: AbortSignal,
): Promise<string> {
	if (!selection || (!selection.pattern && selection.lines == null && selection.maxBytes == null)) {
		return inlineOutput(id, status);
	}
	const maxBytes = selection.maxBytes ?? INLINE_OUTPUT_MAX_BYTES;
	const lines = Math.min(Math.max(1, Math.floor(selection.lines ?? 30)), 200);
	if (selection.pattern) {
		const result = await searchLog(id, selection.pattern, lines, signal, maxBytes);
		if (result.error) return `\nOutput filter failed: ${result.error}`;
		const body = result.text || `(no output matching /${selection.pattern}/)`;
		return `\n\nSelected output /${selection.pattern}/:\n${clip(body, maxBytes)}`;
	}
	const result = await readSessionLog(id, lines, signal);
	if (result.code !== 0) return `\nOutput unavailable: ${clip(result.stderr || result.stdout, maxBytes)}`;
	const tail = result.stdout.trimEnd();
	return tail ? `\n\nSelected tail (${lines} lines max):\n${clip(tail, maxBytes)}` : "";
}

function escapeCommandForDisplay(command: string): string {
	return command
		.replace(/\r/g, "\\r")
		.replace(/\n/g, "\\n")
		.replace(/\t/g, "\\t")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, (char) =>
			`\\x${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
		);
}

function renderOperationCall(name: string, args: Record<string, unknown> | undefined, theme: Theme) {
	const { description, ...operationArgs } = args ?? {};
	const purpose = typeof description === "string" ? description.trim() : "";
	const title = theme.fg("muted", theme.bold(name));
	const heading = purpose
		? `${title}  ${theme.fg("warning", theme.bold(escapeCommandForDisplay(purpose)))}`
		: title;
	const raw = Object.keys(operationArgs).length ? JSON.stringify(operationArgs) : "";
	return new Text(heading + (raw ? `\n${theme.fg("muted", escapeCommandForDisplay(raw))}` : ""), 0, 0);
}

export function readableLaunchCommand(command: string): string {
	// Older sessions quoted every argv element, including safe paths and flags.
	if (!command.startsWith("'") || !command.endsWith("'") || !command.includes("' '")) return command;
	return command.slice(1, -1).split("' '").map((arg) => arg.replace(/'\\''/g, "'")).join(" ");
}

export function summarizeNotificationCommand(command: string | undefined): string {
	const preview = escapeCommandForDisplay((command ?? "?").trim()) || "?";
	const bytes = Buffer.from(preview, "utf8");
	if (bytes.length <= NOTIFY_COMMAND_MAX_BYTES) return preview;
	if (NOTIFY_COMMAND_MAX_BYTES === 0) return "";
	const ellipsis = Buffer.from("…", "utf8");
	if (NOTIFY_COMMAND_MAX_BYTES <= ellipsis.length) {
		return ".".repeat(NOTIFY_COMMAND_MAX_BYTES);
	}
	const prefix = bytes
		.subarray(0, NOTIFY_COMMAND_MAX_BYTES - ellipsis.length)
		.toString("utf8")
		.replace(/\uFFFD+$/, "");
	return `${prefix}…`;
}

type CompletionStatus = "success" | "failed" | "terminated";

export interface ProcessCompletionNotice {
	id: string;
	exitCode: number | null | undefined;
	success: boolean;
	status: CompletionStatus;
	runtime?: string;
	summary: string;
	description?: string;
	command: string | undefined;
	logPath: string;
	output: string;
}

interface ProcessCompletionMessage {
	customType: "pi-babysit-process-end";
	content: string;
	display: true;
	details: {
		id?: string;
		exitCode?: number | null;
		success: boolean;
		status: CompletionStatus;
		runtime?: string;
		logPath?: string;
		command?: string;
		description?: string;
		count: number;
		totalCount: number;
		remainingCount: number;
		processes: Array<{
			id: string;
			exitCode: number | null | undefined;
			success: boolean;
			status: CompletionStatus;
			runtime?: string;
			command: string | undefined;
			description?: string;
			logPath: string;
		}>;
	};
}

const COMPLETION_FOOTER =
	"Automatic completion notification. Inspect the bounded log with babysit_check only if needed.";
const AGGREGATE_OUTPUT_OMISSION = "\nOutput omitted from aggregate notification; inspect log.";

function truncateUtf8End(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const bytes = Buffer.from(value, "utf8");
	if (bytes.length <= maxBytes) return value;
	const suffix = Buffer.from("…", "utf8");
	if (maxBytes <= suffix.length) return ".".repeat(maxBytes);
	const prefix = bytes
		.subarray(0, maxBytes - suffix.length)
		.toString("utf8")
		.replace(/\uFFFD+$/, "");
	return `${prefix}…`;
}

/** Build one bounded message for as many deliverable completions as fit. */
export function buildProcessCompletionMessage(
	notices: ProcessCompletionNotice[],
	maxBytes = NOTIFY_BATCH_MAX_BYTES,
): ProcessCompletionMessage {
	if (notices.length === 0) throw new Error("At least one completion notice is required.");

	const totalCount = notices.length;
	const footer = `\n\n${COMPLETION_FOOTER}`;
	const header = (count: number) =>
		totalCount === 1
			? ""
			: count === totalCount
				? `${count} processes completed:\n\n`
				: `${count} of ${totalCount} processes completed:\n\n`;
	const deferred = (count: number) =>
		count < totalCount
			? `\n\n${totalCount - count} completion${totalCount - count === 1 ? "" : "s"} deferred to the next poll.`
			: "";
	const noticeSummary = (notice: ProcessCompletionNotice) =>
		notice.summary + (notice.description ? `\nDescription: ${summarizeNotificationCommand(notice.description)}` : "");
	const renderCompact = (batch: ProcessCompletionNotice[]) =>
		header(batch.length) +
		batch.map((notice) => `${noticeSummary(notice)}\nLog: ${notice.logPath}`).join("\n\n") +
		deferred(batch.length) +
		footer;

	// If every summary and log path cannot fit, notify the largest fitting prefix
	// and leave the rest unacknowledged for a later poll. Always make progress for
	// pathological single ids/paths by delivering one UTF-8-truncated entry.
	let batch = notices;
	if (Buffer.byteLength(renderCompact(batch), "utf8") > maxBytes) {
		let low = 1;
		let high = notices.length - 1;
		let fittedCount = 0;
		while (low <= high) {
			const mid = Math.floor((low + high) / 2);
			if (Buffer.byteLength(renderCompact(notices.slice(0, mid)), "utf8") <= maxBytes) {
				fittedCount = mid;
				low = mid + 1;
			} else {
				high = mid - 1;
			}
		}
		batch = fittedCount > 0 ? notices.slice(0, fittedCount) : [notices[0]];
	}

	const blockBase = (notice: ProcessCompletionNotice) =>
		`${noticeSummary(notice)}\nCommand: ${summarizeNotificationCommand(notice.command)}\nLog: ${notice.logPath}`;
	const outputs = batch.map((notice) =>
		notice.output.startsWith("\n\nOutput:") ? AGGREGATE_OUTPUT_OMISSION : notice.output,
	);
	const renderDetailed = () =>
		header(batch.length) +
		batch.map((notice, i) => blockBase(notice) + outputs[i]).join("\n\n") +
		deferred(batch.length) +
		footer;

	let content = renderDetailed();
	let contentBytes = Buffer.byteLength(content, "utf8");
	if (contentBytes <= maxBytes) {
		// Spend the remaining aggregate budget on complete inline outputs without
		// repeatedly rebuilding the entire batch for every candidate.
		for (let i = 0; i < batch.length; i++) {
			if (!batch[i].output.startsWith("\n\nOutput:")) continue;
			const delta =
				Buffer.byteLength(batch[i].output, "utf8") - Buffer.byteLength(outputs[i], "utf8");
			if (contentBytes + delta > maxBytes) continue;
			outputs[i] = batch[i].output;
			contentBytes += delta;
		}
		content = renderDetailed();
	} else {
		content = truncateUtf8End(renderCompact(batch), maxBytes);
	}

	const statuses = new Set(batch.map((notice) => notice.status));
	const status: CompletionStatus = statuses.has("failed")
		? "failed"
		: statuses.has("terminated")
			? "terminated"
			: "success";
	const processes = batch.map((notice) => ({
		id: notice.id,
		exitCode: notice.exitCode,
		success: notice.success,
		status: notice.status,
		runtime: notice.runtime,
		command: notice.command,
		description: notice.description,
		logPath: notice.logPath,
	}));
	const single = totalCount === 1 ? batch[0] : undefined;
	return {
		customType: "pi-babysit-process-end",
		content,
		display: true,
		details: {
			id: single?.id,
			exitCode: single?.exitCode,
			success: batch.every((notice) => notice.success),
			status,
			runtime: single?.runtime,
			logPath: single?.logPath,
			command: single?.command,
			description: single?.description,
			count: batch.length,
			totalCount,
			remainingCount: totalCount - batch.length,
			processes,
		},
	};
}

/** Send once and only acknowledge notices represented in the accepted batch. */
export function deliverProcessCompletionMessage(
	notices: ProcessCompletionNotice[],
	send: (
		message: ProcessCompletionMessage,
		options: { triggerTurn: true; deliverAs: "steer" },
	) => void,
	onSent: (notice: ProcessCompletionNotice) => void,
): boolean {
	if (notices.length === 0) return false;
	let message: ProcessCompletionMessage;
	try {
		message = buildProcessCompletionMessage(notices);
		send(message, { triggerTurn: true, deliverAs: "steer" });
	} catch {
		return false;
	}
	const deliveredIds = new Set(message.details.processes.map(({ id }) => id));
	for (const notice of notices) {
		if (deliveredIds.has(notice.id)) onSent(notice);
	}
	return true;
}

// ---------------------------------------------------------------------------
// parked-turn detection (shared rule with self-reap.ts)
// ---------------------------------------------------------------------------

// A turn that ends after `babysit_run { command }` can be parked awaiting an
// automatic process-exit notification. A later terminal babysit_wait/kill for
// that same id consumes the start, however, so it must not make a completed
// subagent task look parked. (A subagent-profile run does not carry the marker.)
// `process` is the legacy pi-processes tool and remains conservative because it
// does not expose equivalent structured collection metadata.
type ParkedMessage = {
	role?: string;
	toolName?: string;
	content?: unknown;
	details?: {
		id?: string;
		kind?: string;
		status?: string | { id?: string; state?: string };
		results?: Array<{ id?: string; kind?: string }>;
		first?: { id?: string; kind?: string };
	};
};

function isParkedMessages(messages: ParkedMessage[] | undefined): boolean {
	if (!messages) return false;
	const terminalCounts = new Map<string, number>();
	const addTerminal = (id: string) => terminalCounts.set(id, (terminalCounts.get(id) ?? 0) + 1);

	// Walk backwards so only a terminal collection that occurred after a start
	// can consume it. Counts preserve repeated starts that reuse the same id.
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "toolResult") continue;
		if (message.toolName === "babysit_wait") {
			const status = message.details?.status;
			if (
				status &&
				typeof status === "object" &&
				typeof status.id === "string" &&
				typeof status.state === "string" &&
				status.state !== "running"
			) {
				addTerminal(status.id);
			}
			for (const result of message.details?.results ?? []) {
				if (result.kind === "exited" && typeof result.id === "string") addTerminal(result.id);
			}
			const first = message.details?.first;
			if (first?.kind === "exited" && typeof first.id === "string") addTerminal(first.id);
			continue;
		}
		if (
			message.toolName === "babysit_kill" &&
			typeof message.details?.id === "string" &&
			["exited", "killed", "dead"].includes(String(message.details.status))
		) {
			addTerminal(message.details.id);
			continue;
		}
		if (message.toolName === "process") return true; // legacy pi-processes
		if (message.toolName !== "babysit_run") continue;
		const text = Array.isArray(message.content)
			? message.content
					.filter((part): part is { type: "text"; text: string } =>
						Boolean(part && typeof part === "object" && part.type === "text" && typeof part.text === "string"),
					)
					.map((part) => part.text)
					.join("")
			: typeof message.content === "string"
				? message.content
				: "";
		const textMatch = /^Process started \(id: ([^)]+)\)\. \[notify-on-exit\]\nLog: /.exec(text);
		const structuredStart =
			message.details?.kind === "process" && message.details.status === "started";
		if (!structuredStart && !textMatch) continue;
		const id = typeof message.details?.id === "string" ? message.details.id : textMatch?.[1];
		if (!id) return true;
		const count = terminalCounts.get(id) ?? 0;
		if (count === 0) return true;
		if (count === 1) terminalCounts.delete(id);
		else terminalCounts.set(id, count - 1);
	}
	return false;
}

// ---------------------------------------------------------------------------
// parse a subagent's RPC event stream (from its babysit log)
// ---------------------------------------------------------------------------

interface ToolCall {
	name: string;
	summary: string;
}
export interface Progress {
	turns: number;
	/** Bounded recent calls for status rendering. */
	toolCalls: ToolCall[];
	/** Exact count, independent of the bounded recent-call ring. */
	toolCallCount: number;
	finalText: string;
	/** Best-effort text from the currently streaming assistant message. */
	streamingText: string;
	/** Recent readable RPC output, independent of the latest assistant message. */
	logText: string;
	/** Context size reported by the most recent assistant response. */
	tokens?: number;
	/** Cumulative model usage for the current subagent task. */
	modelCalls: number;
	usageTokens: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	cost: number;
	inputCost: number;
	outputCost: number;
	cacheReadCost: number;
	cacheWriteCost: number;
	errorMsg?: string;
	// RPC lifecycle bookkeeping (computed over the analyzed log slice):
	agentStarts: number;
	agentEnds: number;
	agentSettled: number;
	lastEndWasProcessWait: boolean;
	running: boolean; // an agent run is in flight right now
	waitingOnProcess: boolean; // idle, but a process resume is pending
	done: boolean; // task genuinely complete
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
	const s = (v: unknown, n = 60) => {
		const str = String(v ?? "");
		return str.length > n ? `${str.slice(0, n - 1)}\u2026` : str;
	};
	switch (name) {
		case "bash":
			return `$ ${s(args.command)}`;
		case "read":
			return `read ${s(args.file_path ?? args.path)}`;
		case "write":
			return `write ${s(args.file_path ?? args.path)}`;
		case "edit":
			return `edit ${s(args.file_path ?? args.path)}`;
		case "grep":
			return `grep /${s(args.pattern, 40)}/`;
		case "find":
			return `find ${s(args.pattern ?? args.path, 40)}`;
		case "ls":
			return `ls ${s(args.path)}`;
		case "babysit_run":
			return `babysit ${s(args.command ?? args.task, 50)}`;
		default:
			return `${name} ${s(JSON.stringify(args), 40)}`;
	}
}

function emptyProgress(): Progress {
	return {
		turns: 0,
		toolCalls: [],
		toolCallCount: 0,
		finalText: "",
		streamingText: "",
		logText: "",
		modelCalls: 0,
		usageTokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		cost: 0,
		inputCost: 0,
		outputCost: 0,
		cacheReadCost: 0,
		cacheWriteCost: 0,
		agentStarts: 0,
		agentEnds: 0,
		agentSettled: 0,
		lastEndWasProcessWait: false,
		running: false,
		waitingOnProcess: false,
		done: false,
	};
}

export function subagentBudgetViolation(
	progress: Progress,
	budget?: SubagentBudget,
): string | null {
	if (!budget) return null;
	if (budget.maxCost != null && progress.cost >= budget.maxCost) {
		return `cost $${progress.cost.toFixed(4)} reached maxCost $${budget.maxCost.toFixed(4)}`;
	}
	if (budget.maxTurns != null && progress.turns >= budget.maxTurns) {
		return `${progress.turns} turns reached maxTurns ${budget.maxTurns}`;
	}
	if (budget.maxToolCalls != null && progress.toolCallCount >= budget.maxToolCalls) {
		return `${progress.toolCallCount} tool calls reached maxToolCalls ${budget.maxToolCalls}`;
	}
	if (budget.maxUsageTokens != null && progress.usageTokens >= budget.maxUsageTokens) {
		return `${progress.usageTokens} usage tokens reached maxUsageTokens ${budget.maxUsageTokens}`;
	}
	return null;
}

export function subagentBudgetSoftViolation(
	progress: Progress,
	budget?: SubagentBudget,
	ratio = 0.8,
): string | null {
	if (!budget || ratio <= 0 || ratio >= 1) return null;
	if (budget.maxCost != null && progress.cost >= budget.maxCost * ratio) {
		return `cost $${progress.cost.toFixed(4)} reached ${Math.round(ratio * 100)}% of maxCost $${budget.maxCost.toFixed(4)}`;
	}
	if (budget.maxTurns != null && progress.turns >= Math.max(1, Math.ceil(budget.maxTurns * ratio))) {
		return `${progress.turns} turns reached ${Math.round(ratio * 100)}% of maxTurns ${budget.maxTurns}`;
	}
	if (
		budget.maxToolCalls != null &&
		progress.toolCallCount >= Math.max(1, Math.ceil(budget.maxToolCalls * ratio))
	) {
		return `${progress.toolCallCount} tool calls reached ${Math.round(ratio * 100)}% of maxToolCalls ${budget.maxToolCalls}`;
	}
	if (
		budget.maxUsageTokens != null &&
		progress.usageTokens >= Math.max(1, Math.ceil(budget.maxUsageTokens * ratio))
	) {
		return `${progress.usageTokens} usage tokens reached ${Math.round(ratio * 100)}% of maxUsageTokens ${budget.maxUsageTokens}`;
	}
	return null;
}

export function subagentBudgetAction(
	progress: Progress,
	budget: SubagentBudget | undefined,
	exceededAt: number | undefined,
	now: number,
	graceMs: number,
): { action: "none" | "steer" | "kill"; reason?: string } {
	const reason = subagentBudgetViolation(progress, budget);
	if (!reason) return { action: "none" };
	if (exceededAt == null) return { action: "steer", reason };
	return now - exceededAt >= graceMs
		? { action: "kill", reason }
		: { action: "none", reason };
}

function updateProgressState(progress: Progress): Progress {
	progress.running = progress.agentStarts > progress.agentEnds;
	progress.waitingOnProcess =
		!progress.running && progress.agentEnds > 0 && progress.lastEndWasProcessWait;
	// `agent_end` is not final: Pi may still retry, compact-and-retry, or process
	// queued continuations. `agent_settled` is the authoritative completion event.
	progress.done =
		!progress.running &&
		progress.agentSettled > 0 &&
		!progress.lastEndWasProcessWait;
	return progress;
}

function appendProgressLog(progress: Progress, text: string, separate = false): void {
	if (!text) return;
	const separator = separate && progress.logText && !progress.logText.endsWith("\n") ? "\n" : "";
	progress.logText = (progress.logText + separator + text).split("\n").slice(-50).join("\n");
}

function parseEventLine(progress: Progress, raw: string): void {
	const line = raw.replace(/\r$/, "").trim();
	if (!line.startsWith("{")) return;
	let event: Record<string, unknown>;
	try {
		event = JSON.parse(line);
	} catch {
		return; // partial trailing line, etc.
	}
	switch (event.type) {
		case "turn_start":
			progress.turns++;
			progress.streamingText = "";
			break;
		case "message_update": {
			const update = event.assistantMessageEvent as
				| { type?: string; delta?: string }
				| undefined;
			if (update?.type === "text_delta" && typeof update.delta === "string") {
				appendProgressLog(progress, update.delta, !progress.streamingText);
				progress.streamingText = clip(progress.streamingText + update.delta, ANSWER_MAX_BYTES);
			}
			break;
		}
		case "tool_execution_start": {
			const name = String(event.toolName ?? "tool");
			appendProgressLog(progress, summarizeToolCall(name, (event.args as Record<string, unknown>) ?? {}), true);
			progress.toolCallCount++;
			progress.toolCalls.push({
				name,
				summary: summarizeToolCall(name, (event.args as Record<string, unknown>) ?? {}),
			});
			// Open-ended workers must not retain an unbounded tool history in Pi.
			if (progress.toolCalls.length > 200) progress.toolCalls.splice(0, progress.toolCalls.length - 200);
			break;
		}
		case "message_end": {
			const message = event.message as
				| {
						role?: string;
						content?: { type: string; text?: string }[];
						stopReason?: string;
						errorMessage?: string;
						usage?: {
							input?: number;
							output?: number;
							cacheRead?: number;
							cacheWrite?: number;
							reasoning?: number;
							totalTokens?: number;
							cost?: {
								input?: number;
								output?: number;
								cacheRead?: number;
								cacheWrite?: number;
								total?: number;
							};
						};
					}
				| undefined;
			// Compact RPC logs omit successful tool_execution_end payloads, but
			// retain the corresponding toolResult message once.
			if (message?.role === "toolResult") {
				for (const block of message.content ?? []) {
					if (block.type === "text" && block.text) appendProgressLog(progress, block.text, true);
				}
			}
			if (message?.role === "assistant") {
				const text = (message.content ?? [])
					.filter((content) => content.type === "text" && content.text)
					.map((content) => content.text)
					.join("");
				if (text.trim()) {
					if (!progress.streamingText) appendProgressLog(progress, text, true);
					progress.finalText = clip(text, ANSWER_MAX_BYTES);
				}
				if (message.stopReason === "error") {
					progress.errorMsg = message.errorMessage || "subagent model request failed";
				}
				progress.streamingText = "";
				if (message.usage) {
					const finite = (value: number | undefined) =>
						typeof value === "number" && Number.isFinite(value) ? value : 0;
					progress.modelCalls++;
					progress.tokens = message.usage.totalTokens;
					progress.usageTokens += finite(message.usage.totalTokens);
					progress.inputTokens += finite(message.usage.input);
					progress.outputTokens += finite(message.usage.output);
					progress.cacheReadTokens += finite(message.usage.cacheRead);
					progress.cacheWriteTokens += finite(message.usage.cacheWrite);
					progress.reasoningTokens += finite(message.usage.reasoning);
					progress.inputCost += finite(message.usage.cost?.input);
					progress.outputCost += finite(message.usage.cost?.output);
					progress.cacheReadCost += finite(message.usage.cost?.cacheRead);
					progress.cacheWriteCost += finite(message.usage.cost?.cacheWrite);
					progress.cost += finite(message.usage.cost?.total);
				}
			}
			break;
		}
		case "agent_start":
			progress.agentStarts++;
			break;
		case "agent_end":
			progress.agentEnds++;
			progress.lastEndWasProcessWait = isParkedMessages(
				Array.isArray(event.messages) ? (event.messages as ParkedMessage[]) : undefined,
			);
			break;
		case "agent_settled":
			progress.agentSettled++;
			break;
		case "response":
			if (event.success === false) {
				progress.errorMsg = String(event.error ?? `rpc ${event.command ?? "command"} failed`);
			}
			break;
		case "error":
			progress.errorMsg = String(event.message ?? event.error ?? line);
			break;
		case "extension_error": {
			const extension = event.extensionPath ? `${String(event.extensionPath)}: ` : "";
			progress.errorMsg = `${extension}${String(event.error ?? "extension failed")}`;
			break;
		}
	}
}

export function parseEvents(logText: string): Progress {
	const progress = emptyProgress();
	for (const line of logText.split("\n")) parseEventLine(progress, line);
	return updateProgressState(progress);
}

export function buildSubagentDoneResult(
	progress: Progress,
): { body: string; ok: boolean } {
	const finalText = progress.finalText.trim();
	return {
		body: clip(
			progress.errorMsg
				? `Extension error: ${progress.errorMsg}` +
					(finalText ? `\n\n--- final answer ---\n${finalText}` : "")
				: finalText || "(no answer text)",
			ANSWER_MAX_BYTES,
		),
		ok: !progress.errorMsg,
	};
}

export function buildSubagentExitDiagnostic(
	progress: Progress,
	fullLogPath: string,
): string {
	const body = clip(
		progress.errorMsg ||
			progress.streamingText.trim() ||
			progress.finalText.trim() ||
			"(no structured error was emitted; inspect the full log)",
		ANSWER_MAX_BYTES,
	);
	return `${body}\n\nFull log: ${fullLogPath}`;
}

interface TaskProgressCache {
	base: number;
	offset: number;
	pending: Buffer;
	progress: Progress;
}
const taskProgressCache = new Map<string, TaskProgressCache>();

/**
 * Drop cached state for sessions that are no longer running, except `keep`
 * (finished sessions whose result has not been delivered or collected yet).
 */
export function pruneTerminalSessionCache<T>(
	cache: Map<string, T>,
	sessions: Array<{ id: string; state: string }>,
	keep: ReadonlySet<string> = new Set(),
): number {
	const running = new Set(
		sessions.filter((session) => session.state === "running").map((session) => session.id),
	);
	let removed = 0;
	for (const id of cache.keys()) {
		if (running.has(id) || keep.has(id)) continue;
		cache.delete(id);
		removed++;
	}
	return removed;
}

/** Parse only bytes appended since the previous observation of this task. */
function taskProgressOf(id: string): { progress: Progress; offset: number } {
	const base = readMeta(id)?.promptOffset ?? 0;
	const file = logPath(id);
	const size = fs.statSync(file).size;
	let cached = taskProgressCache.get(id);
	if (!cached || cached.base !== base || size < cached.offset) {
		cached = { base, offset: base, pending: Buffer.alloc(0), progress: emptyProgress() };
		taskProgressCache.set(id, cached);
	}
	if (size > cached.offset) {
		const added = Buffer.allocUnsafe(size - cached.offset);
		const fd = fs.openSync(file, "r");
		let read = 0;
		try {
			while (read < added.length) {
				const count = fs.readSync(fd, added, read, added.length - read, cached.offset + read);
				if (count === 0) break;
				read += count;
			}
		} finally {
			fs.closeSync(fd);
		}
		cached.offset += read;
		const bytes = cached.pending.length
			? Buffer.concat([cached.pending, added.subarray(0, read)])
			: added.subarray(0, read);
		let start = 0;
		for (let index = 0; index < bytes.length; index++) {
			if (bytes[index] !== 0x0a) continue;
			parseEventLine(cached.progress, bytes.subarray(start, index).toString("utf8"));
			start = index + 1;
		}
		cached.pending = Buffer.from(bytes.subarray(start));
	}
	updateProgressState(cached.progress);
	const currentMeta = readMeta(id);
	if (currentMeta?.budgetKilled && currentMeta.budgetReason) {
		cached.progress.errorMsg = `Subagent budget exceeded: ${currentMeta.budgetReason}`;
	}
	if (cached.progress.agentEnds > 0) {
		const meta = currentMeta;
		if (meta) cleanupMessageTempDirs(id, meta, cached.progress.agentEnds);
	}
	// If the writer was observed mid-record, let `babysit expect --since` start
	// before that partial line so a split agent_settled marker cannot be missed.
	return {
		progress: cached.progress,
		offset: cached.offset - cached.pending.length,
	};
}

// ---------------------------------------------------------------------------
// spawning — kind=process
// ---------------------------------------------------------------------------

// Friendly name → unique babysit session id (babysit ids allow [\w.-]).
const reservedSessionIds = new Set<string>();

async function reserveUniqueSessionId(name: string): Promise<string> {
	const base = name.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "proc";
	// Remote ids come from local metadata; querying remote hosts adds nothing here.
	const taken = new Set((await listSessions({ ids: [] })).sessions.map((s) => s.id));
	for (const { id } of remoteMetadata()) taken.add(id);
	for (const id of reservedSessionIds) taken.add(id);
	let id = base;
	for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
	reservedSessionIds.add(id);
	return id;
}

/** Resolve a bounded execution deadline before invoking the supervisor. */
export function resolveRunTimeout(timeout: string | undefined, isSubagent: boolean, waitsInline: boolean): string {
	const value = timeout === undefined ? (isSubagent ? "15m" : "60s") : timeout.trim().toLowerCase();
	if (value === "none") {
		if (waitsInline) {
			throw new Error('timeout: "none" requires a background run; foreground and non-interactive runs need a finite timeout.');
		}
		return value;
	}
	// babysit also accepts empty/zero/off/never as infinite deadlines. Do not
	// forward those aliases: unbounded execution must be an explicit "none".
	const match = /^(\d+)\s*(ms|s|m|h|d)?$/.exec(value);
	const amount = match ? Number(match[1]) : NaN;
	const unit = match?.[2] ?? "s";
	const multipliers: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
	const multiplier = multipliers[unit]!;
	if (!Number.isSafeInteger(amount * multiplier) || amount <= 0) {
		throw new Error('Invalid timeout: use a positive duration (e.g. "60s", "10m") or explicit "none" for a background run.');
	}
	return `${amount}${unit}`;
}

interface ProcOpts {
	description: string;
	name?: string;
	command: string;
	cwd?: string;
	host?: string;
	env?: Record<string, string | undefined>;
	timeout: string; // resolved to 60s unless explicitly overridden
	idleTimeout?: string;
	pty: boolean;
	notificationGroup?: string;
}

export function processSessionEnvironment(
	ctx: ExtensionContext,
	reasoningLevel = (ctx as ExtensionContext & { thinkingLevel?: string }).thinkingLevel,
): Record<string, string | undefined> {
	return {
		PI_SESSION_ID: ctx.sessionManager.getSessionId(),
		PI_SESSION_FILE: ctx.sessionManager.getSessionFile(),
		PI_PROVIDER: ctx.model?.provider,
		PI_MODEL: ctx.model?.id,
		PI_REASONING_LEVEL: reasoningLevel,
	};
}

// babysit session ids are limited to 64 ASCII characters. Names stay in local
// metadata; a fixed namespace hash plus full UUID keeps remote ids at 52 bytes.
export function remoteProcessId(namespace: string): string {
	return `pi-${createHash("sha256").update(namespace).digest("hex").slice(0, 12)}-${randomUUID()}`;
}

export function validateProcessHost(host?: string): void {
	if (host && host !== "local" && (!/^[A-Za-z0-9][A-Za-z0-9_.@:\[\]-]*$/.test(host) || host.startsWith("-"))) {
		throw new Error("Invalid host: use an SSH destination or config alias, not options or whitespace.");
	}
}

/** Names and addresses under which this machine can be the target of `ssh`. */
export interface LocalIdentity {
	user: string;
	hostnames: string[];
	addresses: string[];
}

export function localIdentity(): LocalIdentity {
	const full = os.hostname().toLowerCase();
	const addresses = new Set<string>();
	for (const list of Object.values(os.networkInterfaces())) {
		for (const entry of list ?? []) addresses.add(entry.address.toLowerCase().replace(/%.*$/, ""));
	}
	let user = process.env.USER ?? "";
	try {
		user = os.userInfo().username;
	} catch {
		/* keep $USER */
	}
	return { user, hostnames: [...new Set([full, full.split(".")[0], "localhost"])], addresses: [...addresses] };
}

/** Short hostname shown to the model so it does not SSH to the machine it runs on. */
export const LOCAL_HOSTNAME = os.hostname().split(".")[0];

/**
 * Whether resolved `ssh -G <host>` output points at this machine as the current
 * user. Conservative: another user, a non-default port (often a container or
 * tunnel), or any proxy means a real SSH hop to somewhere else.
 */
export function sshConfigTargetsLocalMachine(sshConfig: string, local: LocalIdentity): boolean {
	const values = new Map<string, string>();
	for (const line of sshConfig.split("\n")) {
		const match = /^(\S+)\s+(.*)$/.exec(line.trim());
		if (match && !values.has(match[1].toLowerCase())) values.set(match[1].toLowerCase(), match[2].trim());
	}
	const hostname = values.get("hostname")?.toLowerCase().replace(/^\[(.*)\]$/, "$1");
	if (!hostname || values.get("user") !== local.user || (values.get("port") ?? "22") !== "22") return false;
	for (const key of ["proxyjump", "proxycommand"]) {
		const value = values.get(key);
		if (value && value.toLowerCase() !== "none") return false;
	}
	return local.hostnames.includes(hostname) || local.addresses.includes(hostname);
}

const selfHostCache = new Map<string, Promise<boolean>>();

/**
 * Whether an SSH destination is this machine. Resolved with `ssh -G` (local
 * config evaluation, no network) using the same `BABYSIT_SSH` override the
 * babysit CLI uses, and cached per destination. Any failure means "not self",
 * which preserves the ordinary remote path.
 */
export function isSelfHost(host: string): Promise<boolean> {
	if (host === "local") return Promise.resolve(true);
	let cached = selfHostCache.get(host);
	if (!cached) {
		cached = new Promise<boolean>((resolve) => {
			const ssh = process.env.BABYSIT_SSH || "ssh";
			execFile(ssh, ["-G", "--", host], { timeout: 3_000, encoding: "utf8" }, (error, stdout) => {
				if (error) return resolve(false);
				try {
					resolve(sshConfigTargetsLocalMachine(stdout, localIdentity()));
				} catch {
					resolve(false);
				}
			});
		});
		selfHostCache.set(host, cached);
	}
	return cached;
}

/**
 * OpenSSH errors that occur before a session channel exists (name resolution,
 * TCP connect, host key, authentication). With one of these the remote command
 * was never sent, so a failed launch definitely started nothing.
 */
export function sshFailedBeforeSession(stderr: string): boolean {
	return (
		/^ssh: Could not resolve hostname /m.test(stderr) ||
		/^ssh: connect to host \S+ port \d+: /m.test(stderr) ||
		/^\S+: Permission denied \([^)]*\)\.?\s*$/m.test(stderr) ||
		/^Host key verification failed\.\s*$/m.test(stderr)
	);
}

export function remoteProcessCommand(command: string, cwd?: string, env: Record<string, string | undefined> = {}): string {
	const assignments = Object.entries(env).filter(([key, value]) => value !== undefined && key !== "PI_SESSION_FILE" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)).map(([key, value]) => `${key}=${shq(value!)}`);
	return `${cwd !== undefined ? `cd ${shq(cwd)} && ` : ""}exec env ${assignments.join(" ")} sh -c ${shq(command)}`;
}

async function spawnProcess(opts: ProcOpts): Promise<{ id: string } | { error: string }> {
	validateProcessHost(opts.host);
	const remote = !!opts.host && opts.host !== "local";
	const bsArgs = ["run", "-d", "--json", "--size", "120x40"];
	if (!opts.pty) bsArgs.push("--no-tty");
	if (opts.timeout !== "none") bsArgs.push("--timeout", opts.timeout);
	if (opts.idleTimeout && opts.idleTimeout !== "none")
		bsArgs.push("--idle-timeout", opts.idleTimeout);
	const reservedId = remote ? await reserveUniqueSessionId(opts.name ?? "remote-proc") : opts.name ? await reserveUniqueSessionId(opts.name) : undefined;
	const remoteId = remote ? remoteProcessId(ROOT) : undefined;
	if (reservedId) bsArgs.push("--id", remoteId ?? reservedId);
	if (remote && !writeMeta(reservedId!, { kind: "process", host: opts.host, remoteId, name: opts.name ?? reservedId, description: opts.description, command: opts.command, notificationGroup: opts.notificationGroup, notified: false, startedAt: Date.now(), timeoutMs: parseDurMs(opts.timeout) ?? undefined })) {
		reservedSessionIds.delete(reservedId!);
		return { error: "Cannot persist remote identity; process was not started." };
	}
	bsArgs.push("--", remote ? "sh" : SHELL, "-c", remote ? remoteProcessCommand(opts.command, opts.cwd, opts.env) : opts.command);

	let r: Awaited<ReturnType<typeof bs>>;
	// Until the launch returns (plus the registration grace), a worker missing
	// from the host's registry is not evidence that it never started.
	if (remote) pendingRemoteStarts.set(reservedId!, Number.POSITIVE_INFINITY);
	try {
		r = await bs(bsArgs, { cwd: remote ? undefined : opts.cwd, env: remote ? undefined : opts.env, host: opts.host });
	} finally {
		if (reservedId) reservedSessionIds.delete(reservedId);
		if (remote) pendingRemoteStarts.set(reservedId!, Date.now());
	}
	if (remote) {
		if (r.code !== 0 && sshFailedBeforeSession(r.stderr)) {
			// SSH never opened a session, so nothing can be running remotely. Tracking
			// it would only leave a "status unknown" session that can never resolve.
			pendingRemoteStarts.delete(reservedId!);
			removeMeta(reservedId!);
			return { error: `SSH to ${opts.host} failed before the command was sent; nothing was started or tracked: ${(r.stderr || r.stdout).trim()}` };
		}
		if (r.code !== 0) return { error: `Remote launch on ${opts.host} is unverified: ${r.stderr || r.stdout}. Tracked id: ${reservedId}; use check/kill to reconcile. Do not blindly retry.` };
		try {
			if (JSON.parse(r.stdout).id !== remoteId) throw new Error("unexpected remote id");
		} catch { return { error: `Remote launch response is unverified on ${opts.host}; tracked id: ${reservedId}. Use check/kill to reconcile; do not retry.` }; }
		return { id: reservedId! };
	}
	if (r.code !== 0) {
		return {
			error:
				r.stderr || r.stdout ||
				`babysit run failed (exit ${r.code}, no output) — check that \`${BABYSIT_BIN}\` works and ${ROOT} is writable`,
		};
	}
	let id: string;
	try {
		id = JSON.parse(r.stdout).id;
	} catch {
		return { error: `could not parse id from: ${r.stdout}` };
	}
	pendingLocalStarts.set(id, Date.now());
	writeMeta(id, {
		kind: "process",
		name: opts.name ?? id,
		description: opts.description,
		command: opts.command,
		notificationGroup: opts.notificationGroup,
		notified: false,
		startedAt: Date.now(),
	});
	return { id };
}

// ---------------------------------------------------------------------------
// spawning — kind=subagent
// ---------------------------------------------------------------------------

function writePromptTempFile(agentName: string, prompt: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-babysit-"));
	const safe = agentName.replace(/[^\w.-]+/g, "_");
	const file = path.join(dir, `prompt-${safe}.md`);
	fs.writeFileSync(file, prompt, "utf-8");
	return file;
}

// RPC messages are injected into the subagent's PTY stdin via `babysit send`.
// A PTY input queue is tiny (~1KB canonical limit on macOS), so long messages
// get truncated/dropped, mangling the RPC JSON and silently breaking spawn.
// Anything over this budget is written to a file instead, and only a short
// "read this file" instruction travels through the PTY.
const PTY_SAFE_MESSAGE_BYTES = 600;
const messageNeedsReadTool = (text: string): boolean =>
	Buffer.byteLength(text, "utf-8") > PTY_SAFE_MESSAGE_BYTES;

interface DeliverableMessage {
	message: string;
	tempDir?: string;
}

function deliverableMessage(kind: "task" | "steering message", text: string): DeliverableMessage {
	if (!messageNeedsReadTool(text)) return { message: text };
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-babysit-msg-"));
	const file = path.join(dir, "message.md");
	fs.writeFileSync(file, text, "utf-8");
	return {
		message: `Your full ${kind} is in the file ${file} — read it with the Read tool FIRST, then carry it out exactly as written.`,
		tempDir: dir,
	};
}

function discardDelivery(delivery: DeliverableMessage): void {
	if (!delivery.tempDir) return;
	try {
		fs.rmSync(delivery.tempDir, { recursive: true, force: true });
	} catch {
		/* best-effort */
	}
}

interface SubagentOpts {
	description: string;
	name?: string;
	agent?: AgentConfig;
	task: string;
	model?: string;
	tools?: string[];
	cwd: string;
	depth: number;
	maxDepth: number;
	budget?: SubagentBudget;
	reapAfter?: string;
	// Idle-timeout is OFF by default: an RPC-mode pi is silent while it works,
	// so idle detection would false-kill a busy subagent. The absolute timeout
	// is the safety valve instead.
	idleTimeout?: string;
	timeout: string;
}

async function spawnSubagent(
	opts: SubagentOpts,
): Promise<{ id: string; model?: string } | { error: string }> {
	const reapAfter = opts.reapAfter?.trim() ?? SUBAGENT_REAP_AFTER;
	if (opts.reapAfter !== undefined && !["0", "off", "none"].includes(reapAfter) &&
		(!/^\d+(ms|s|m|h)?$/.test(reapAfter) || !Number.isFinite(parseDurMs(reapAfter)))) {
		return { error: "Invalid reapAfter: use a duration such as 30s or 5m, or none/off/0 to disable." };
	}
	// Long-lived RPC worker: the task is NOT passed as argv — it is injected
	// below as an RPC `prompt` command, whose response we validate so spawn
	// failures (bad model, missing API key) are loud instead of a silent exit=1.
	const piArgs: string[] = ["--mode", "rpc"];
	const model = opts.model ?? opts.agent?.model;
	if (model) piArgs.push("--model", model);
	const tools = opts.tools ?? opts.agent?.tools;
	if (messageNeedsReadTool(opts.task) && tools?.length && !tools.includes("read")) {
		return {
			error:
				"This task exceeds the PTY-safe inline limit and must be delivered through a file, " +
				"but the subagent tool allowlist excludes `read`. Add `read` or shorten the task.",
		};
	}
	if (tools && tools.length > 0) piArgs.push("--tools", tools.join(","));
	piArgs.push(
		"--append-system-prompt",
		subagentGuidance(
			opts.depth,
			opts.maxDepth,
			isAllowedDirectBash("") && (!tools || tools.includes("bash")),
			!tools || tools.includes("babysit_run"),
		),
	);
	let promptTempFile: string | undefined;
	if (opts.agent?.systemPrompt?.trim()) {
		promptTempFile = writePromptTempFile(opts.agent.name, opts.agent.systemPrompt);
		piArgs.push("--append-system-prompt", promptTempFile);
	}
	const cleanupPromptTemp = () => {
		if (!promptTempFile) return;
		try {
			fs.rmSync(path.dirname(promptTempFile), { recursive: true, force: true });
		} catch {
			/* best-effort */
		}
		promptTempFile = undefined;
	};
	// Self-reaper: a finished subagent exits after a short idle grace instead of
	// lingering until the absolute --timeout. Cancelled by a follow-up task, and
	// it never reaps a turn parked on a process-exit notification. See self-reap.ts.
	piArgs.push("--extension", path.join(EXT_DIR, "self-reap.ts"));

	// A real PTY is used (NOT --no-tty): it lets a human `attach` and fully
	// take over the subagent.
	const bsArgs = [
		"run",
		"-d",
		"--json",
		"--size",
		"120x40",
		"--timeout",
		opts.timeout,
	];
	// Pretty-print the JSONL stream for humans who `attach`. The log is Pi's
	// RPC event stream as-is.
	if (VIEW_CMD.trim()) bsArgs.push("--view-cmd", VIEW_CMD);
	if (opts.idleTimeout && opts.idleTimeout !== "none") {
		bsArgs.push("--idle-timeout", opts.idleTimeout);
	}
	const reservedId = opts.name ? await reserveUniqueSessionId(opts.name) : undefined;
	if (reservedId) bsArgs.push("--id", reservedId);
	bsArgs.push(
		"--",
		PI_BIN,
		...piArgs,
	);
	const launchCommand = bsArgs.slice(bsArgs.indexOf("--") + 1).join(" ");

	let r: Awaited<ReturnType<typeof bs>>;
	try {
		r = await bs(bsArgs, {
			cwd: opts.cwd,
			env: {
				PI_BABYSIT_REAP_AFTER: reapAfter,
				[SUBAGENT_DEPTH_ENV]: String(opts.depth),
				[SUBAGENT_MAX_DEPTH_ENV]: String(opts.maxDepth),
			},
		});
	} finally {
		if (reservedId) reservedSessionIds.delete(reservedId);
	}
	if (r.code !== 0) {
		cleanupPromptTemp();
		return { error: r.stderr || r.stdout || `babysit run failed (exit ${r.code}, no output) — check that \`${BABYSIT_BIN}\` works and ${ROOT} is writable` };
	}
	let id: string;
	try {
		id = JSON.parse(r.stdout).id;
	} catch {
		cleanupPromptTemp();
		return { error: `could not parse id from: ${r.stdout}` };
	}
	pendingLocalStarts.set(id, Date.now());

	// Stamp the kind IMMEDIATELY (with notified:true) so that if validation
	// below fails and we kill the session, the exit poller does NOT mistake it
	// for an un-notified process and fire a spurious process-end notification.
	// The success path overwrites this with the full task meta.
	writeMeta(id, {
		kind: "subagent",
		name: opts.name ?? id,
		description: opts.description,
		task: opts.task,
		launchCommand,
		notified: true,
		depth: opts.depth,
		maxDepth: opts.maxDepth,
		budget: opts.budget,
		reapAfter,
	});

	// Wait for pi to boot (first JSON event in the log), then inject the task.
	// Pi has loaded --append-system-prompt before emitting that event, so the
	// anonymous prompt file can be removed immediately instead of leaking.
	const boot = await bs(["expect", "-s", id, "--timeout", "30s", '\\{"type"']);
	cleanupPromptTemp();
	if (boot.code !== 0) {
		await bs(["kill", "-s", id]);
		return {
			error: boot.code === 124
				? `subagent ${id} did not emit an RPC startup event within 30s`
				: boot.stderr || `subagent ${id} startup probe failed (code ${boot.code})`,
		};
	}
	const delivery = deliverableMessage("task", opts.task);
	const sent = await sendRpc(id, {
		type: "prompt",
		message: `Task: ${delivery.message}`,
	});
	if ("error" in sent) {
		discardDelivery(delivery);
		await bs(["kill", "-s", id]);
		return { error: `could not send task to subagent ${id}: ${sent.error}` };
	}
	// Validate the prompt was ACCEPTED (this is where "No API key found for …"
	// and similar config errors surface — fail the spawn loudly).
	const resp = await rpcResponse(id, sent.offset, "prompt", "60s");
	if (!resp.ok) {
		discardDelivery(delivery);
		await bs(["kill", "-s", id]);
		return { error: `subagent ${id} rejected the task: ${resp.error}` };
	}
	// Prompt acceptance does not guarantee provider authentication: Pi reports
	// failures that occur after acceptance through the event stream. Probe a short
	// window so immediate missing-key/config errors fail the spawn instead of
	// creating a zero-work worker that the caller must discover later.
	const startupProbe = await bs([
		"expect",
		"-s",
		id,
		"--since",
		String(resp.offset),
		"--timeout",
		"500ms",
		'(?m)^\\{"type":"(?:message_end|error|extension_error|agent_settled)"',
	]);
	if (startupProbe.code === 0) {
		try {
			const window = readLogWindowFrom(logPath(id), resp.offset);
			const initialProgress = parseEvents(window.bytes.toString("utf8"));
			if (initialProgress.errorMsg && initialProgress.modelCalls === 0) {
				discardDelivery(delivery);
				await bs(["kill", "-s", id]);
				return { error: `subagent ${id} failed before its first model response: ${initialProgress.errorMsg}` };
			}
		} catch {
			/* normal startup continues; the full stream remains available to check/wait */
		}
	}
	// Report the RESOLVED model (a fuzzy pattern may match something unexpected;
	// null means nothing resolved at all).
	let resolvedModel: string | undefined;
	const gs = await sendRpc(id, { type: "get_state" });
	if (!("error" in gs)) {
		const st = await rpcResponse(id, gs.offset, "get_state", "15s");
		if (st.ok && st.data) {
			const m = (st.data as { model?: { id?: string } | null }).model;
			if (m === null) {
				discardDelivery(delivery);
				await bs(["kill", "-s", id]);
				return {
					error: `subagent ${id} has no usable model${opts.model ? ` (requested "${opts.model}")` : ""} — check the model name with \`pi --list-models\`.`,
				};
			}
			resolvedModel = m?.id;
		}
	}

	writeMeta(id, {
		kind: "subagent",
		name: opts.name ?? id,
		description: opts.description,
		task: opts.task,
		launchCommand,
		promptOffset: resp.offset,
		model: resolvedModel,
		tools,
		messageTempDirs: delivery.tempDir
			? [{ dir: delivery.tempDir, afterAgentEnd: 1 }]
			: undefined,
		cwd: path.resolve(opts.cwd),
		depth: opts.depth,
		maxDepth: opts.maxDepth,
		budget: opts.budget,
		reapAfter,
		startedAt: Date.now(),
	});
	return { id, model: resolvedModel };
}

// ---------------------------------------------------------------------------
// widget (passive running-session list)
// ---------------------------------------------------------------------------

export function widgetSessionGroups(sessions: BsSession[], startedAt: (id: string) => number) {
	const active = sessions.filter((session) => session.state === "running");
	const started = new Map(active.map((session) => [session.id, startedAt(session.id)]));
	active.sort((a, b) => (started.get(b.id) ?? 0) - (started.get(a.id) ?? 0) || b.id.localeCompare(a.id));
	return { active };
}

// A subagent whose task is done stays alive as an idle RPC worker (for
// follow-ups), so "running" in babysit does NOT mean "working" — count
// processes / busy subagents / idle subagents separately.
export type WidgetSessionKind = "process" | "agent";
export type WidgetSessionState = "running" | "idle" | "finished" | "failed";

export function widgetSummaryText(procs: number, busy: number, idle: number): string {
	const sections: string[] = [];
	const running: string[] = [];
	if (procs > 0) running.push(`${procs} process${procs > 1 ? "es" : ""}`);
	if (busy > 0) running.push(`${busy} agent${busy > 1 ? "s" : ""}`);
	if (running.length > 0) sections.push(`RUNNING ${running.join(" ")}`);
	if (idle > 0) sections.push(`IDLE ${idle} agent${idle > 1 ? "s" : ""}`);
	return sections.join(" ");
}

export function widgetSessionHeader(
	id: string,
	kind: WidgetSessionKind,
	state: WidgetSessionState,
	elapsed?: string,
): string {
	const icon = state === "running" ? "▶" : state === "failed" ? "✗" : "○";
	return `  ${icon} ${id} ${kind.toUpperCase()} ${state.toUpperCase()}${elapsed ? ` age ${elapsed}` : ""}`;
}

function renderWidgetLines(procs: number, busy: number, idle: number, theme: Theme): string[] {
	if (procs === 0 && busy === 0 && idle === 0) return [];
	const sections: string[] = [];
	const running: string[] = [];
	if (procs > 0) running.push(`${procs} process${procs > 1 ? "es" : ""}`);
	if (busy > 0) running.push(`${busy} agent${busy > 1 ? "s" : ""}`);
	if (running.length > 0) {
		sections.push(`${theme.fg("success", theme.bold("RUNNING"))} ${running.join(" ")}`);
	}
	if (idle > 0) {
		sections.push(`${theme.fg("muted", theme.bold("IDLE"))} ${idle} agent${idle > 1 ? "s" : ""}`);
	}
	return [theme.bg("toolPendingBg", ` ${sections.join(" ")} `)];
}

function renderWidgetSessionHeader(
	id: string,
	kind: WidgetSessionKind,
	state: WidgetSessionState,
	elapsed: string,
	theme: Theme,
): string {
	const color = state === "running" ? "success" : state === "failed" ? "error" : "muted";
	const icon = theme.fg(color, state === "running" ? "▶" : state === "failed" ? "✗" : "○");
	const kindLabel = theme.fg(kind === "process" ? "accent" : "warning", theme.bold(kind.toUpperCase()));
	const stateLabel = theme.fg(color, theme.bold(state.toUpperCase()));
	return `  ${icon} ${id} ${kindLabel} ${stateLabel}${elapsed ? theme.fg("dim", ` age ${elapsed}`) : ""}`;
}

export interface WidgetSessionDisplay {
	id: string;
	header: string;
	description?: string;
}

/** Running-session list with an optional copy-log icon; never reads logs. */
export function createWidgetComponent(
	summaryLines: string[],
	sessions: WidgetSessionDisplay[],
	onCopy?: (id: string) => void | Promise<void>,
	requestRender: () => void = () => {},
) {
	let renderedWidth = 0;
	let disposed = false;
	const copyTargets = new Map<number, string>();
	const feedback = new Map<string, { icon: string; timer?: ReturnType<typeof setTimeout> }>();
	const clearFeedback = (id: string) => {
		clearTimeout(feedback.get(id)?.timer);
		feedback.delete(id);
	};
	const copy = (id: string) => {
		if (!onCopy || feedback.get(id)?.icon === "…") return;
		clearFeedback(id);
		const state: { icon: string; timer?: ReturnType<typeof setTimeout> } = { icon: "…" };
		feedback.set(id, state);
		requestRender();
		const finish = (icon: string) => {
			if (disposed || feedback.get(id) !== state) return;
			state.icon = icon;
			state.timer = setTimeout(() => {
				if (feedback.get(id) !== state) return;
				feedback.delete(id);
				requestRender();
			}, 2000);
			state.timer.unref?.();
			requestRender();
		};
		try {
			void Promise.resolve(onCopy(id)).then(() => finish("✓"), () => finish("!"));
		} catch {
			finish("!");
		}
	};
	return {
		update(summary: string[], rows: WidgetSessionDisplay[]) {
			// The poller ticks several times per second; only repaint on change.
			if (JSON.stringify([summary, rows]) === JSON.stringify([summaryLines, sessions])) return;
			summaryLines = summary;
			sessions = rows;
			copyTargets.clear();
			const ids = new Set(rows.map((row) => row.id));
			for (const id of feedback.keys()) if (!ids.has(id)) clearFeedback(id);
			requestRender();
		},
		render(width: number): string[] {
			renderedWidth = Math.max(0, width);
			copyTargets.clear();
			const lines = summaryLines.map((line) => truncateToWidth(line, renderedWidth, "…"));
			for (const session of sessions) {
				const text = `${session.header}${session.description ? ` ${session.description}` : ""}`;
				if (onCopy && renderedWidth >= 3) {
					const content = truncateToWidth(text, renderedWidth - 2, "…");
					copyTargets.set(lines.length, session.id);
					lines.push(`${content}${" ".repeat(renderedWidth - 1 - visibleWidth(content))}${feedback.get(session.id)?.icon ?? "⧉"}`);
				} else {
					lines.push(truncateToWidth(text, renderedWidth, "…"));
				}
			}
			return lines;
		},
		handleMouse(event: TuiMouseEvent) {
			if (disposed || !onCopy || event.width !== renderedWidth || event.x !== renderedWidth - 1 ||
				event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
			const id = copyTargets.get(event.y);
			if (!id) return undefined;
			if (event.type === "press") {
				copy(id);
				return { handled: true, render: true };
			}
			// Pi synthesizes a click after press/release; do not copy twice.
			if (event.type === "click" || event.type === "release") return { handled: true, render: false };
			return undefined;
		},
		invalidate() { copyTargets.clear(); },
		dispose() {
			disposed = true;
			copyTargets.clear();
			for (const id of feedback.keys()) clearFeedback(id);
		},
	};
}

// ---------------------------------------------------------------------------
// human take-over hint (no tmux dependency)
// ---------------------------------------------------------------------------

// The command a human can run in their OWN terminal/pane to take over a live
// process interactively (detach with Ctrl-\ Ctrl-\). `/babysit` shows this as a
// hint alongside an inline snapshot instead of spawning a tmux window itself.
function sessionCliCommand(id: string, command: "log" | "attach"): string {
	const meta = readMeta(id);
	if (meta?.host) return `${shq(BABYSIT_BIN)} --host ${shq(meta.host)} ${command} -s ${shq(meta.remoteId!)}`;
	return `BABYSIT_DIR=${shq(ROOT)} ${shq(BABYSIT_BIN)} ${command} -s ${shq(id)}`;
}

/**
 * Text copied by the widget icon: a local subagent's log file path (Pi's RPC
 * event stream, e.g. for `pi-tail -f`); everything else gets its log command.
 */
export function widgetCopyCommand(id: string): string {
	const meta = readMeta(id);
	if (meta?.kind === "subagent" && !meta.host) return logPath(id);
	return sessionCliCommand(id, "log");
}

function attachCmd(id: string): string {
	return sessionCliCommand(id, "attach");
}

// ---------------------------------------------------------------------------
// waiting
// ---------------------------------------------------------------------------

interface WaitOutcome {
	id: string;
	kind: "done" | "exited" | "timeout" | "interrupted";
	ok: boolean;
	text: string;
	status?: BsSession | null;
	progress?: Progress;
	runtime?: string;
}

export type ProcessLifecycle = "attached" | "detached";

export function resolveProcessLifecycle(
	requested: ProcessLifecycle | undefined,
	waitsInline: boolean,
): ProcessLifecycle {
	return requested ?? (waitsInline ? "attached" : "detached");
}

async function terminateAttachedProcessAfterInterrupt(id: string): Promise<WaitOutcome> {
	const killed = await bs(["kill", "-s", id, "--json"]);
	const backendError =
		killed.code === 0
			? validateKillResponse(killed.stdout)
			: killed.stderr.trim() || killed.stdout.trim() || `babysit kill exited ${killed.code}`;
	const status = await awaitConfirmedTermination(id);
	const confirmation = resolveKillConfirmation(id, backendError, status?.state);
	if (!confirmation.confirmed) {
		return {
			id,
			kind: "interrupted",
			ok: false,
			text:
				`Foreground process ${id} was interrupted, but attached lifecycle termination could not be verified: ${confirmation.error}\n` +
				`Log: ${logPath(id)}`,
			status,
		};
	}

	// The interrupted owning call reports the termination, so the background
	// poller must not emit a second completion notification.
	suppressNotify(id, "kill");
	return {
		id,
		kind: "interrupted",
		ok: false,
		text:
			`Foreground process ${id} was interrupted; attached lifecycle cleanup confirmed terminal state.` +
			(confirmation.warning ? ` Backend warning: ${confirmation.warning}` : "") +
			`\nLog: ${logPath(id)}`,
		status,
	};
}

async function waitForProcessWithLifecycle(
	id: string,
	signal: AbortSignal | undefined,
	lifecycle: ProcessLifecycle,
	outputSelection?: ProcessOutputSelection,
): Promise<WaitOutcome> {
	const outcome = await waitForExit(id, null, signal, undefined, outputSelection);
	if (lifecycle !== "attached" || !signal?.aborted || outcome.kind !== "interrupted") {
		return outcome;
	}
	return terminateAttachedProcessAfterInterrupt(id);
}

export interface NestedUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export function usageFromProgress(progress: Progress): NestedUsage | undefined {
	if (progress.modelCalls === 0) return undefined;
	return {
		input: progress.inputTokens,
		output: progress.outputTokens,
		cacheRead: progress.cacheReadTokens,
		cacheWrite: progress.cacheWriteTokens,
		totalTokens: progress.usageTokens,
		cost: {
			input: progress.inputCost,
			output: progress.outputCost,
			cacheRead: progress.cacheReadCost,
			cacheWrite: progress.cacheWriteCost,
			total: progress.cost,
		},
	};
}

/** Charge one completed task exactly once, even across concurrent wait callers. */
function claimOutcomeUsage(outcome: WaitOutcome): NestedUsage | undefined {
	if (!outcome.progress || (outcome.kind !== "done" && outcome.kind !== "exited")) return undefined;
	const usage = usageFromProgress(outcome.progress);
	if (!usage) return undefined;
	const meta = readMeta(outcome.id);
	if (meta?.kind !== "subagent") return undefined;
	const offset = meta.promptOffset ?? 0;
	if (meta.usageReportedOffset === offset) return undefined;

	// `open(..., "wx")` is the cross-process compare-and-set. A resumed Pi
	// session can briefly have overlapping extension processes; metadata alone
	// would let both read the old value and charge the same nested usage.
	const marker = path.join(metaDir(), `${outcome.id}.usage-${offset}.claimed`);
	if (!claimFileOnce(marker, JSON.stringify({ pid: process.pid, claimedAt: Date.now() }))) {
		return undefined;
	}
	meta.usageReportedOffset = offset;
	writeMeta(outcome.id, meta); // compatibility/display hint; marker is authoritative
	return usage;
}

function sumNestedUsage(values: Array<NestedUsage | undefined>): NestedUsage | undefined {
	const present = values.filter((value): value is NestedUsage => Boolean(value));
	if (present.length === 0) return undefined;
	return present.reduce<NestedUsage>(
		(total, value) => ({
			input: total.input + value.input,
			output: total.output + value.output,
			cacheRead: total.cacheRead + value.cacheRead,
			cacheWrite: total.cacheWrite + value.cacheWrite,
			totalTokens: total.totalTokens + value.totalTokens,
			cost: {
				input: total.cost.input + value.cost.input,
				output: total.cost.output + value.cost.output,
				cacheRead: total.cost.cacheRead + value.cost.cacheRead,
				cacheWrite: total.cost.cacheWrite + value.cost.cacheWrite,
				total: total.cost.total + value.cost.total,
			},
		}),
		{
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	);
}

// Wait for ONE subagent's current task. Completion = agent_settled without a
// parked babysit_run/process result (a parked run only means "waiting for
// process exit; pi will resume itself"). Parse appended bytes incrementally
// and re-check every SUBAGENT_WAIT_POLL_MS.
async function waitForTask(
	id: string,
	limitMs: number | null,
	signal?: AbortSignal,
): Promise<WaitOutcome> {
	const t0 = Date.now();

	for (;;) {
		let observed: { progress: Progress; offset: number };
		try {
			observed = taskProgressOf(id);
		} catch {
			observed = { progress: emptyProgress(), offset: readMeta(id)?.promptOffset ?? 0 };
		}
		const { progress: prog } = observed;
		const st = await statusOf(id);

		const stats =
			`turns=${prog.turns} calls=${prog.modelCalls} tools=${prog.toolCallCount}` +
			(prog.tokens != null ? ` ctx=${prog.tokens}` : "") +
			(prog.modelCalls > 0
				? ` usage=${prog.usageTokens} (in=${prog.inputTokens} out=${prog.outputTokens} cache=${prog.cacheReadTokens}) $${prog.cost.toFixed(4)}`
				: "");

		if (prog.done) {
			const completed = buildSubagentDoneResult(prog);
			return {
				id,
				kind: "done",
				ok: completed.ok,
				text:
					`Subagent ${id} finished its task (${stats}).\n` +
					`${subagentReuseHint(readMeta(id)?.reapAfter)} Follow-up: babysit_send { description: "Assign a follow-up task", id: "${id}" }, ` +
					`or babysit_kill when done.\n\n${completed.body}`,
				status: st,
				progress: prog,
			};
		}

		if (!st || st.state !== "running") {
			// Never inject a raw RPC JSON tail into model context. Structured errors
			// are parsed above; the complete stream remains available at the log path.
			const diagnostic = buildSubagentExitDiagnostic(prog, logPath(id));
			return {
				id,
				kind: "exited",
				ok: false,
				text:
					`Subagent ${id} EXITED before completing the task ` +
					`(state=${st?.state ?? "missing"}, exit_code=${st?.exit_code ?? "?"}, ${stats}).\n\n` +
					diagnostic,
				status: st,
				progress: prog,
			};
		}

		const timeoutOutcome = (): WaitOutcome => ({
			id,
			kind: "timeout",
			ok: false,
			text:
				`⏱ wait timed out; subagent ${id} still ` +
				`${prog.waitingOnProcess ? "waiting on a background process" : "working"} (${stats}).`,
			status: st,
			progress: prog,
		});

		// Still working — re-check until Pi declares the run fully settled
		// (`progress.done` comes from agent_settled, which unlike agent_end cannot
		// fire before an automatic retry/compaction retry) or the worker stops.
		// Both checks are incremental file reads, so poll in-process instead of
		// paying a `babysit expect` spawn per wait.
		let delay = SUBAGENT_WAIT_POLL_MS;
		if (limitMs != null) {
			const remaining = limitMs - (Date.now() - t0);
			if (remaining <= 0) return timeoutOutcome();
			delay = Math.min(delay, remaining);
		}
		if (await sleepUnlessAborted(delay, signal)) {
			return {
				id,
				kind: "interrupted",
				ok: false,
				text: `wait for ${id} was interrupted.`,
				status: st,
				progress: prog,
			};
		}
	}
}

// Mark a session as already reported so completion pollers do not send a
// duplicate message for something the agent just observed.
function suppressNotify(id: string, reason: "observed" | "kill" = "observed"): void {
	const meta = readMeta(id);
	if (!meta) return;
	if (meta.kind === "process") {
		meta.notified = true;
		if (reason === "kill") meta.killNotificationSuppressed = true;
		delete meta.notificationPaused;
	} else {
		meta.subagentCollectedOffset = meta.promptOffset ?? 0;
	}
	writeMeta(id, meta);
}

function collectSubagentOutcome(outcome: WaitOutcome): void {
	if (outcome.kind !== "done" && outcome.kind !== "exited") return;
	const meta = readMeta(outcome.id);
	if (!meta || meta.kind !== "subagent") return;
	meta.subagentCollectedOffset = meta.promptOffset ?? 0;
	writeMeta(outcome.id, meta);
}

export interface WaitReservationState {
	notified?: boolean;
	killNotificationSuppressed?: boolean;
	waitReservations?: number;
	waitCompletionClaimed?: boolean;
}

export function canRestoreNotificationAfterWait(meta: WaitReservationState): boolean {
	return (
		meta.notified === true &&
		meta.killNotificationSuppressed !== true &&
		meta.waitCompletionClaimed !== true &&
		(meta.waitReservations ?? 0) === 0
	);
}

export function transitionWaitReservation(
	state: WaitReservationState,
	action: "reserve" | "abandon" | "claim",
): WaitReservationState {
	const next = { ...state };
	if (action === "reserve") {
		next.waitReservations = (next.waitReservations ?? 0) + 1;
		next.notified = true;
		return next;
	}

	next.waitReservations = Math.max(0, (next.waitReservations ?? 0) - 1);
	if (action === "claim") next.waitCompletionClaimed = true;
	if (action === "claim" || next.waitCompletionClaimed) {
		next.notified = true;
	} else if (canRestoreNotificationAfterWait(next)) {
		next.notified = false;
	}
	return next;
}

function updateWaitReservation(id: string, action: "reserve" | "abandon" | "claim"): void {
	const meta = readMeta(id);
	if (!meta || meta.kind !== "process") return;
	writeMeta(id, { ...meta, ...transitionWaitReservation(meta, action) });
}

function pauseNotify(id: string): void {
	const meta = readMeta(id);
	if (meta && meta.kind === "process" && !meta.notificationPaused) {
		meta.notificationPaused = true;
		writeMeta(id, meta);
	}
}

function resumeNotify(id: string): void {
	const meta = readMeta(id);
	if (meta && meta.kind === "process" && meta.notificationPaused) {
		delete meta.notificationPaused;
		writeMeta(id, meta);
	}
}

/** Resolve after `ms`, or early (true) when the signal aborts. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(true);
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(false);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Tracks whether a steering message is queued for the current Pi session.
 *
 * Pi delivers steering only after the running tool batch finishes, so a
 * `babysit_wait` blocked for hours would hold back the steering for hours.
 * Extensions can see `ctx.hasPendingMessages()`, but that also counts
 * follow-up messages, which are intentionally delivered only once the agent
 * stops. Interrupting a wait for a follow-up would make every later wait return
 * immediately until the run ends. The `input` event reports the delivery mode,
 * so count steering inputs, release one per delivered user message, and only
 * report steering while Pi still has a pending queued message. A steering
 * input that another extension handled, or a queue cleared by abort/RPC
 * `clear_queue`, therefore leaves no pending message and cannot interrupt.
 */
export function createSteeringTracker() {
	let queued = 0;
	return {
		onInput(event: { streamingBehavior?: string }): void {
			if (event.streamingBehavior === "steer") queued++;
		},
		onMessageStart(event: { message?: { role?: string } }): void {
			// Queued steering and follow-up messages enter the transcript as user
			// messages. Follow-ups are delivered only after every steering message,
			// so releasing the oldest count per user message stays conservative.
			if (event.message?.role === "user" && queued > 0) queued--;
		},
		onSettled(): void {
			// A settled run has drained or cleared its queues.
			queued = 0;
		},
		pending(ctx?: { hasPendingMessages?: () => boolean }): boolean {
			return queued > 0 && ctx?.hasPendingMessages?.() === true;
		},
	};
}

export const STEERING_POLL_MS = 200;

export interface SteeringInterruption {
	/** Aborts when the caller's signal aborts or steering becomes pending. */
	signal: AbortSignal;
	/** True when steering (not the caller's signal) caused the abort. */
	steered(): boolean;
	dispose(): void;
}

/**
 * Derive a wait signal that also fires while a steering message is pending, so
 * the blocked tool call returns and Pi delivers the steering before the next
 * model call. Only the derived waiter is cancelled; the waited-on sessions keep
 * running.
 */
export function interruptOnSteering(
	signal: AbortSignal | undefined,
	steeringPending: () => boolean,
	pollMs = STEERING_POLL_MS,
): SteeringInterruption {
	const controller = new AbortController();
	let steered = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	const onAbort = () => {
		if (timer) clearInterval(timer);
		timer = undefined;
		controller.abort();
	};
	const check = () => {
		if (controller.signal.aborted || signal?.aborted || !steeringPending()) return;
		steered = true;
		onAbort();
	};
	if (signal?.aborted) controller.abort();
	else {
		signal?.addEventListener("abort", onAbort, { once: true });
		check();
		if (!controller.signal.aborted) timer = setInterval(check, pollMs);
	}
	return {
		signal: controller.signal,
		steered: () => steered,
		dispose() {
			if (timer) clearInterval(timer);
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
		},
	};
}

export function steeringInterruptedWaitText(ids: string[]): string {
	const subject = ids.length === 1 ? `${ids[0]} is` : `${ids.join(", ")} are`;
	return (
		"Wait interrupted: a steering message is pending and will be delivered before your next model call. " +
		"Read and follow it before waiting again. " +
		`${subject} still running and unaffected; ` +
		"call babysit_wait again only if the steering still needs the result (completion is otherwise reported automatically)."
	);
}

const LOCAL_WAIT_POLL_MS = 50;
const SUBAGENT_WAIT_POLL_MS = 100;
const LOCAL_OUTPUT_SETTLE_MAX_MS = 1_000;

/** Current local status (including pending launches); null when unknown. */
function localStatusOf(id: string): BsSession | null {
	return readLocalRegistry(ROOT, { ids: [id] }, pendingLocalStarts).sessions[0] ?? null;
}

/**
 * Block until a session is no longer running. Local sessions are watched
 * in-process through their status file; remote ones use `babysit wait`.
 * "timeout" from a remote wait is ambiguous (the child may exit 124), so
 * callers confirm it with a status lookup.
 */
async function waitForStop(
	id: string,
	limitMs: number | null,
	signal?: AbortSignal,
): Promise<"stopped" | "timeout" | "interrupted"> {
	if (!readMeta(id)?.host) {
		const deadline = limitMs == null ? Number.POSITIVE_INFINITY : Date.now() + limitMs;
		for (;;) {
			if (signal?.aborted) return "interrupted";
			const status = localStatusOf(id);
			if (!status || status.state !== "running") return "stopped";
			const remaining = deadline - Date.now();
			if (remaining <= 0) return "timeout";
			if (await sleepUnlessAborted(Math.min(LOCAL_WAIT_POLL_MS, remaining), signal)) return "interrupted";
		}
	}

	const t = limitMs != null ? `${Math.ceil(limitMs / 1000)}s` : "0";
	let w: Awaited<ReturnType<typeof bs>>;
	let attempt = 0;
	for (;;) {
		w = await bs(["wait", "-s", id, "--timeout", t], { signal });
		if (signal?.aborted) return "interrupted";
		if (w.code === 0 || w.code === 124 || w.code === 130) break;

		// A freshly spawned session can be visible in `list` before the backend's
		// wait endpoint is ready. Retry that transient startup race instead of
		// reporting the still-running child as "exited with code ?".
		const retryStatus = await statusOf(id);
		if (retryStatus?.state !== "running" || attempt++ >= 3) break;
		await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
	}
	if (w.code === 130 && (await statusOf(id))?.state === "running") return "interrupted";
	return w.code === 124 ? "timeout" : "stopped";
}

/**
 * babysit records a local exit before draining the PTY's final bytes into
 * output.log, then the supervisor exits. Wait (bounded) for that supervisor so
 * output read right after an exit is complete.
 */
async function awaitLocalOutputSettled(id: string, signal?: AbortSignal): Promise<void> {
	if (readMeta(id)?.host) return;
	const deadline = Date.now() + LOCAL_OUTPUT_SETTLE_MAX_MS;
	while (Date.now() < deadline) {
		const status = localStatusOf(id);
		if (!status?.supervisorAlive) return;
		if (await sleepUnlessAborted(20, signal)) return;
	}
}

// Wait for a PROCESS session: either until a regex appears in its output
// (`expect` — e.g. "server listening") or until the process exits.
async function waitForExit(
	id: string,
	limitMs: number | null,
	signal?: AbortSignal,
	expectPattern?: string,
	outputSelection?: ProcessOutputSelection,
): Promise<WaitOutcome> {
	const t = limitMs != null ? `${Math.ceil(limitMs / 1000)}s` : "0";

	if (expectPattern) {
		const e = await bs(["expect", "-s", id, "--timeout", t, expectPattern], { signal });
		if (signal?.aborted) {
			return { id, kind: "interrupted", ok: false, text: `wait for ${id} was interrupted.` };
		}
		if (e.code === 130) {
			const interruptedStatus = await statusOf(id);
			if (interruptedStatus?.state === "running") {
				return { id, kind: "interrupted", ok: false, text: `wait for ${id} was interrupted.` };
			}
		}
		if (e.code === 0) {
			return {
				id,
				kind: "done",
				ok: true,
				text: `Pattern /${expectPattern}/ matched in ${id} output (process still running).\nLog: ${logPath(id)}`,
			};
		}
		const st0 = await statusOf(id);
		if (e.code === 124 && st0?.state === "running") {
			return {
				id,
				kind: "timeout",
				ok: false,
				text: `⏱ wait timed out; /${expectPattern}/ not seen in ${id} output yet (still running).`,
				status: st0,
			};
		}
		// fall through: session exited before the pattern appeared
	} else {
		// An explicit wait owns completion delivery. Reference-count the claim so
		// one concurrent wait timing out cannot re-enable notifications underneath
		// another wait that is still pending.
		updateWaitReservation(id, "reserve");
		const waited = await waitForStop(id, limitMs, signal);
		if (waited === "interrupted") {
			updateWaitReservation(id, "abandon");
			return { id, kind: "interrupted", ok: false, text: `wait for ${id} was interrupted.` };
		}
		if (waited === "timeout") {
			// A remote 124 is ambiguous (timeout vs child exiting 124) — disambiguate.
			const st0 = await statusOf(id);
			if (st0?.state === "running") {
				updateWaitReservation(id, "abandon");
				return {
					id,
					kind: "timeout",
					ok: false,
					text: `⏱ wait timed out; process ${id} is still running.`,
					status: st0,
				};
			}
		}
	}

	const statusLookup = await lookupStatus(id);
	if (statusLookup.error) {
		// The registry could not be read, so do not convert a transient backend
		// failure into a missing session or permanently claim its notification.
		if (!expectPattern) updateWaitReservation(id, "abandon");
		return {
			id,
			kind: "interrupted",
			ok: false,
			text: `Could not verify ${id} after waiting: ${statusLookup.error}`,
		};
	}
	const st = statusLookup.session;
	if (!st) {
		if (!expectPattern) updateWaitReservation(id, "claim");
		return { id, kind: "exited", ok: false, text: `No such session: ${id}` };
	}
	if (st.state === "running") {
		if (!expectPattern) updateWaitReservation(id, "abandon");
		return {
			id,
			kind: "interrupted",
			ok: false,
			text:
				`The wait backend returned before process ${id} exited; the process is still running. ` +
				`Use babysit_wait to continue waiting.\nLog: ${logPath(id)}`,
			status: st,
		};
	}
	if (expectPattern) suppressNotify(id);
	else updateWaitReservation(id, "claim"); // the agent sees the exit here; don't notify again
	const meta = readMeta(id);
	const workerDead = st.state === "dead" && st.exit_code == null;
	const ok = st.exit_code === 0;
	await awaitLocalOutputSettled(id, signal);
	const output = await selectedProcessOutput(id, st, outputSelection, signal);
	const runtime = processRuntime(st);
	return {
		runtime,
		id,
		kind: "exited",
		ok,
		text:
			`Process ${id}${sessionPreview(meta) ? ` (${summarizeNotificationCommand(sessionPreview(meta))})` : ""} ` +
			(workerDead
				? "worker-dead: the babysit supervisor disappeared without an exit status"
				: ok ? "completed successfully" : `exited with code ${st.exit_code ?? "?"}`) +
			`${runtime ? ` after ${runtime}` : ""}${expectPattern ? ` before /${expectPattern}/ appeared` : ""}.` +
			(workerDead
				? " The supervisor disappeared without recording an exit; possible causes include host process cleanup, endpoint security, or a supervisor crash. The command may have started, so retry only if it is safe and idempotent."
				: "") +
			`\nLog: ${logPath(id)}` + output,
		status: st,
	};
}

const waitFor = (
	id: string,
	limitMs: number | null,
	signal?: AbortSignal,
	expectPattern?: string,
): Promise<WaitOutcome> =>
	kindOf(id) === "subagent"
		? waitForTask(id, limitMs, signal)
		: waitForExit(id, limitMs, signal, expectPattern);

/**
 * A wait cancelled because steering is pending may have raced a session that
 * already finished (a process wait checks its signal before the status). Probe
 * without blocking so a finished session is reported instead of being called
 * "still running". Returns the original outcome when the session is still
 * running or its state is unknown. Readiness (`expect`) waits are not probed:
 * the next wait re-checks the pattern.
 */
async function probeAfterSteering(
	outcome: WaitOutcome,
	signal?: AbortSignal,
	expectPattern?: string,
): Promise<WaitOutcome> {
	if (kindOf(outcome.id) === "subagent") {
		const probed = await waitForTask(outcome.id, 0, signal);
		return probed.kind === "timeout" || probed.kind === "interrupted" ? outcome : probed;
	}
	if (expectPattern) return outcome;
	const status = await statusOf(outcome.id);
	if (!status || status.state === "running") return outcome;
	const probed = await waitForExit(outcome.id, null, signal);
	return probed.kind === "interrupted" ? outcome : probed;
}

// ---------------------------------------------------------------------------
// direct bash policy
// ---------------------------------------------------------------------------

// Heuristic (no shell AST): catch `... &` backgrounding (not `&&`), nohup,
// setsid, and disown — those should go through babysit_run instead.
function backgroundsItself(command: string): boolean {
	const stripped = command.replace(/#[^\n]*/g, "").trimEnd();
	if (/(^|[^&])&\s*$/.test(stripped)) return true;
	if (/(^|[;&|]\s*)(nohup|setsid)\s/.test(stripped)) return true;
	if (/\bdisown\b/.test(stripped)) return true;
	return false;
}

/** Emergency escape hatch only. All ordinary shell commands go through babysit_run. */
export function isAllowedDirectBash(_command: string): boolean {
	return process.env.PI_BABYSIT_ALLOW_BASH === "1";
}

export function activeToolsWithoutDirectBash(activeTools: string[], allowDirectBash: boolean): string[] {
	return allowDirectBash ? activeTools : activeTools.filter((name) => name !== "bash");
}

export function automaticNotificationGroup(entry: unknown): string | undefined {
	const candidate = entry as {
		id?: unknown;
		type?: unknown;
		message?: { role?: unknown; content?: unknown };
	};
	if (
		candidate?.type !== "message" ||
		candidate.message?.role !== "assistant" ||
		typeof candidate.id !== "string" ||
		!Array.isArray(candidate.message.content)
	) {
		return undefined;
	}
	const group = `turn-${candidate.id}`;
	const runs = candidate.message.content.filter((part) => {
		if (!part || typeof part !== "object") return false;
		const call = part as {
			type?: unknown;
			name?: unknown;
			arguments?: Record<string, unknown>;
		};
		if (call.type !== "toolCall" || call.name !== "babysit_run") return false;
		const args = call.arguments ?? {};
		const existing = typeof args.notificationGroup === "string"
			? args.notificationGroup.trim()
			: "";
		return (
			typeof args.command === "string" &&
			args.command.length > 0 &&
			args.profile !== "subagent" &&
			args.foreground !== true &&
			(existing === "" || existing === group)
		);
	});
	return runs.length >= 2 ? group : undefined;
}

export function prepareBabysitRunArguments(args: unknown): unknown {
	if (!args || typeof args !== "object") return args;
	const input = args as Record<string, unknown>;
	if (
		input.profile === "subagent" &&
		input.continueAfterStart === true &&
		input.foreground !== true
	) {
		const prepared = { ...input };
		delete prepared.continueAfterStart;
		return prepared;
	}
	return args;
}

export function resolveSubagentSendMode(
	requested: "auto" | "steer" | "task",
	streaming?: boolean,
	currentTaskDone?: boolean,
): { mode: "steer" | "task" } | { error: "busy" | "unknown" | "unsettled" } {
	if (requested === "steer") return { mode: "steer" };
	if (requested === "auto") {
		return { mode: streaming === false && currentTaskDone === true ? "task" : "steer" };
	}
	if (streaming === true) return { error: "busy" };
	if (streaming === undefined || currentTaskDone === undefined) return { error: "unknown" };
	if (!currentTaskDone) return { error: "unsettled" };
	return { mode: "task" };
}

// ---------------------------------------------------------------------------
// extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let pollNeeded = true;
	// Earliest time the poller should run again when every pending session is a
	// remote one whose host is in backoff (0 = poll every tick).
	let pollDeferredUntilMs = 0;
	// Bumped by every re-arm so a tick that started before a new session was
	// created cannot switch polling off based on its stale snapshot.
	let pollGeneration = 0;
	const armPolling = () => {
		pollNeeded = true;
		pollDeferredUntilMs = 0;
		pollGeneration++;
	};
	let automaticGcRan = false;
	let rootLeasePath: string | undefined;
	const declaredToolErrors = new Set<string>();
	const sessionRpcTails = new Map<string, Promise<void>>();
	const steering = createSteeringTracker();
	pi.on("input", (event) => {
		steering.onInput(event);
	});
	pi.on("message_start", (event) => {
		steering.onMessageStart(event);
	});

	async function withSessionRpcLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
		const previous = sessionRpcTails.get(id) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => gate);
		sessionRpcTails.set(id, tail);
		await previous;
		try {
			return await operation();
		} finally {
			release();
			if (sessionRpcTails.get(id) === tail) sessionRpcTails.delete(id);
		}
	}

	// Pi only persists custom-tool failures when they are thrown or patched by a
	// tool_result hook; an `isError` property returned from execute() is ignored.
	// Keep the structured result (status, log path, diagnostics) while promoting
	// its declared error bit at the supported hook boundary.
	const registerTool = <TParams extends TSchema>(
		tool: ToolDefinition<TParams, unknown, unknown>,
	): void => {
		const execute = tool.execute;
		pi.registerTool({
			...tool,
			description: tool.description + " Always provide a short human-readable `description` explaining the purpose of this operation.",
			promptGuidelines: [
				"Every babysit tool call requires a short description explaining its purpose for the user. Operation descriptions for check/send/wait/kill do not change the session's original description.",
				...(tool.promptGuidelines ?? []),
			],
			renderCall: tool.renderCall ?? ((args, theme) => renderOperationCall(tool.name, args as Record<string, unknown>, theme)),
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				requireDescription((params as { description?: unknown }).description);
				const result = await execute(toolCallId, params, signal, onUpdate, ctx);
				if ((result as typeof result & { isError?: boolean }).isError === true) {
					declaredToolErrors.add(toolCallId);
				}
				return result;
			},
		});
	};

	pi.on("tool_result", (event) => {
		if (declaredToolErrors.delete(event.toolCallId)) return { isError: true };
	});

	async function enforceSubagentBudgets(sessions: BsSession[]): Promise<void> {
		// Independent workers must not serialize 3-second RPC probes and delay
		// unrelated completion notifications. Per-session RPC locks still preserve
		// ordering within each worker.
		await Promise.all(
			sessions
				.filter((session) => session.state === "running")
				.map((session) =>
					withSessionRpcLock(session.id, async () => {
						const meta = readMeta(session.id);
						if (meta?.kind !== "subagent" || !meta.budget || meta.budgetKilled) return;

						let progress: Progress;
						try {
							progress = taskProgressOf(session.id).progress;
						} catch {
							return;
						}
						if (progress.done) return;
						const now = Date.now();
						const hardReason = subagentBudgetViolation(progress, meta.budget);
						const softReason = subagentBudgetSoftViolation(progress, meta.budget);

						if (hardReason) {
							if (meta.budgetExceededAt == null) {
								// The hard grace begins when the violation is observed, even if a
								// wedged worker never accepts steering. This makes the cap enforceable.
								meta.budgetExceededAt = now;
								meta.budgetReason = hardReason;
								writeMeta(session.id, meta);
								const latestStatus = await statusOf(session.id);
								if (latestStatus?.state !== "running") return;
								const sent = await sendRpc(session.id, {
									type: "steer",
									message: `Hard budget reached (${hardReason}). Stop calling tools and return your best answer now.`,
								});
								if (!("error" in sent)) await rpcResponse(session.id, sent.offset, "steer", "3s");
								return;
							}
							if (now - meta.budgetExceededAt < SUBAGENT_BUDGET_GRACE_MS) return;
							const latestStatus = await statusOf(session.id);
							if (latestStatus?.state !== "running") return;
							const killed = await bs(["kill", "-s", session.id, "--json"]);
							if (killed.code !== 0) return;
							const terminal = await awaitConfirmedTermination(session.id);
							const current = readMeta(session.id);
							if (
								terminal &&
								isConfirmedTerminalState(terminal.state) &&
								current?.kind === "subagent" &&
								current.promptOffset === meta.promptOffset &&
								current.budgetExceededAt === meta.budgetExceededAt
							) {
								current.budgetKilled = true;
								current.budgetReason = current.budgetReason ?? hardReason;
								writeMeta(session.id, current);
							}
							return;
						}

						if (!softReason || meta.budgetWarnedAt != null) return;
						const latestStatus = await statusOf(session.id);
						if (latestStatus?.state !== "running") return;
						const sent = await sendRpc(session.id, {
							type: "steer",
							message: `Budget is approaching its limit (${softReason}). Wrap up now and preserve your best findings.`,
						});
						if ("error" in sent) return;
						const accepted = await rpcResponse(session.id, sent.offset, "steer", "3s");
						if (!accepted.ok) return;
						const current = readMeta(session.id);
						if (
							current?.kind === "subagent" &&
							current.promptOffset === meta.promptOffset &&
							current.budgetWarnedAt == null
						) {
							current.budgetWarnedAt = now;
							current.budgetWarningReason = softReason;
							writeMeta(session.id, current);
						}
					}),
				),
		);
	}

	// Exit notifications for kind=process sessions: the poller detects
	// running→exited transitions and injects ONE message (triggerTurn) for all
	// processes that became deliverable in the same poll. This resumes an agent
	// that ended its turn after babysit_run without spending one turn per exit.
	// Kills via babysit_kill and exits already reported by babysit_wait are
	// suppressed via meta.notified.
	async function notifyEndedProcesses(
		ctx: ExtensionContext,
		snapshot?: BsSession[],
	): Promise<void> {
		// Never steer a completion into an active agent turn. In particular, this
		// lets an immediately-following babysit_wait reserve the completion first,
		// instead of racing the poller and receiving both wait + auto notification.
		if (shouldDeferCompletionNotification(ctx.isIdle())) return;
		const sessions = snapshot ?? (await listSessions()).sessions;
		const ready: Array<{ session: BsSession; meta: Meta }> = [];
		for (const session of sessions) {
			if (session.state === "running") continue;
			const meta = readMeta(session.id);
			if (!shouldDeliverProcessCompletion(meta)) continue;
			// A notification group is delivered only after all currently known
			// members have stopped, even when their exit times span many polls.
			if (!isNotificationGroupReady(meta, sessions, readMeta)) continue;
			// No extra debounce: an agent that calls babysit_wait right after
			// babysit_run does so inside an active run, where delivery is already
			// deferred above, and the wait's reservation suppresses this message.
			ready.push({ session, meta });
		}

		const prepared: ProcessCompletionNotice[] = [];
		for (const { session, meta } of ready) {
			const ok = session.exit_code === 0;
			const status: CompletionStatus = ok
				? "success"
				: session.state === "dead" || session.exit_code == null
					? "terminated"
					: "failed";
			await awaitLocalOutputSettled(session.id);
			const output = await inlineOutput(session.id, session, NOTIFY_OUTPUT_MAX_BYTES);
			const runtime = processRuntime(session);
			const timing = runtime ? ` after ${runtime}` : "";
			const summary = ok
				? `Process "${session.id}" completed successfully${timing}.`
				: session.state === "dead" || session.exit_code == null
					? `Process "${session.id}" was terminated${timing}${session.host && session.state === "dead" && session.note ? `: ${session.note}` : ""}.`
					: `Process "${session.id}" exited with code ${session.exit_code}${timing}.`;
			prepared.push({
				id: session.id,
				exitCode: session.exit_code,
				success: ok,
				status,
				runtime,
				summary,
				command: meta.command,
				description: meta.description,
				logPath: logPath(session.id),
				output,
			});
		}

		if (prepared.length === 0) return;

		// Output loading above is asynchronous. Refresh sessions and metadata
		// immediately before the single send so concurrent wait/kill calls and newly
		// started notification-group members are honored.
		const refreshed = await listSessions();
		if (refreshed.error) return;
		const finalSessions = refreshed.sessions;
		const metadataById = new Map<string, Meta>();
		const notices = prepared.flatMap((notice) => {
			const current = readMeta(notice.id);
			if (!shouldDeliverProcessCompletion(current)) return [];
			const latest = finalSessions.find((session) => session.id === notice.id);
			if (!latest || latest.transportError || latest.state === "running") return [];
			if (!isNotificationGroupReady(current, finalSessions, readMeta)) return [];
			metadataById.set(notice.id, current);
			return [{ ...notice, command: current.command, description: current.description }];
		});
		// Output collection above yields to the event loop. Re-check idleness so a
		// newly-started agent turn cannot receive a duplicate completion mid-turn.
		if (shouldDeferCompletionNotification(ctx.isIdle())) return;
		deliverProcessCompletionMessage(
			notices,
			(message, options) => pi.sendMessage(message, options),
			(notice) => {
				const meta = metadataById.get(notice.id);
				if (!meta) return;
				meta.notified = true;
				delete meta.notificationPaused;
				writeMeta(notice.id, meta);
			},
		);
	}

	async function notifySettledSubagents(
		ctx: ExtensionContext,
		snapshot?: BsSession[],
	): Promise<void> {
		if (shouldDeferCompletionNotification(ctx.isIdle())) return;
		const sessions = snapshot ?? (await listSessions()).sessions;
		const ready: Array<{ id: string; offset: number; state: string; summary: string; description?: string }> = [];
		for (const session of sessions) {
			const meta = readMeta(session.id);
			if (!shouldDeliverSubagentCompletion(meta)) continue;
			let progress: Progress;
			try {
				progress = taskProgressOf(session.id).progress;
			} catch {
				progress = emptyProgress();
			}
			if (session.state === "running" && !progress.done) continue;

			const offset = meta.promptOffset ?? 0;
			const summary = progress.done
				? `task settled; ${progress.turns} turns, ${progress.toolCallCount} tools, $${progress.cost.toFixed(4)}`
				: `worker ${session.state} with exit code ${session.exit_code ?? "?"}; partial usage $${progress.cost.toFixed(4)}`;
			ready.push({ id: session.id, offset, state: session.state, summary, description: meta.description });
		}
		if (ready.length === 0 || shouldDeferCompletionNotification(ctx.isIdle())) return;

		const deliverable = ready.filter(({ id, offset }) => {
			const meta = readMeta(id);
			return shouldDeliverSubagentCompletion(meta) && (meta.promptOffset ?? 0) === offset;
		});
		if (deliverable.length === 0) return;
		pi.sendMessage(
			{
				customType: "pi-babysit-subagent-ready",
				content:
					`${deliverable.length === 1 ? "A background subagent is" : `${deliverable.length} background subagents are`} ready to collect:\n` +
					deliverable.map(({ id, summary, description }) => `- ${id}${description ? ` (${summarizeNotificationCommand(description)})` : ""}: ${summary}`).join("\n") +
					"\nCall babysit_wait now to retrieve the answer and charge nested usage before finishing the parent task.",
				display: true,
				details: { subagents: deliverable.map(({ id, state, description }) => ({ id, state, description })) },
			},
			{ triggerTurn: true, deliverAs: "steer" },
		);
		for (const { id, offset } of deliverable) {
			const meta = readMeta(id);
			if (!meta || meta.kind !== "subagent" || (meta.promptOffset ?? 0) !== offset) continue;
			meta.subagentNotifiedOffset = offset;
			writeMeta(id, meta);
		}
	}

	let sessionWidget: ReturnType<typeof createWidgetComponent> | undefined;
	const refreshWidget = async (ctx: ExtensionContext, snapshot?: BsSession[]) => {
		// RPC hasUI is also true, but every setWidget call becomes a log record.
		// Keep the age/status ticker local to the TUI, not headless worker logs.
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const all = snapshot ?? (await listSessions()).sessions;
		const { active } = widgetSessionGroups(all, (id) => readMeta(id)?.startedAt ?? 0);
		const subs = active.filter((session) => kindOf(session.id) === "subagent");
		const procs = active.length - subs.length;
		const progressById = new Map<string, Progress>();
		for (const subagent of subs) {
			try {
				progressById.set(subagent.id, taskProgressOf(subagent.id).progress);
			} catch {
				progressById.set(subagent.id, emptyProgress());
			}
		}
		const idle = subs.filter((session) => progressById.get(session.id)?.done).length;

		const theme = ctx.ui.theme;
		const summaryLines = renderWidgetLines(procs, subs.length - idle, idle, theme);
		const displays = active.map((session): WidgetSessionDisplay => {
			const id = session.id;
			const meta = readMeta(id);
			const isSubagent = meta?.kind === "subagent";
			const state: WidgetSessionState = isSubagent && progressById.get(id)?.done ? "idle" : "running";
			const description = meta?.description?.trim() || (isSubagent ? meta?.task : meta?.command);
			const host = session.host ?? meta?.host;
			return {
				id,
				header: renderWidgetSessionHeader(id, isSubagent ? "agent" : "process", state, elapsedOf(id), theme)
					+ (host ? ` · host: ${host}` : "")
					+ (session.transportError ? " · status unknown" : ""),
				description: description ? theme.fg("warning", theme.bold(escapeCommandForDisplay(description))) : undefined,
			};
		});
		if (!sessionWidget) {
			ctx.ui.setWidget("pi-babysit", (tui) => {
				sessionWidget = createWidgetComponent(summaryLines, displays,
					(id) => copyToClipboard(widgetCopyCommand(id)),
					() => tui.requestRender());
				return sessionWidget;
			}, { placement: "belowEditor" });
		} else {
			sessionWidget.update(summaryLines, displays);
		}
	};

	type DisplayStatus = "started" | "running" | "idle" | "success" | "failed" | "terminated";
	const renderStatus = (status: DisplayStatus, theme: Theme, prefix?: string): string => {
		const labels: Record<
			DisplayStatus,
			{ icon: string; text: string; color: "accent" | "warning" | "success" | "error" }
		> = {
			started: { icon: "", text: "STARTED", color: "accent" },
			running: { icon: "", text: "RUNNING", color: "accent" },
			idle: { icon: "", text: "IDLE", color: "warning" },
			success: { icon: "", text: "SUCCESS", color: "success" },
			failed: { icon: "", text: "FAILED", color: "error" },
			terminated: { icon: "", text: "TERMINATED", color: "error" },
		};
		const label = labels[status];
		const text = prefix ? `${prefix} ${label.text}` : label.text;
		const decorated = label.icon ? `${label.icon} ${text}` : text;
		return theme.fg(label.color, theme.bold(decorated));
	};
	const renderTimedStatus = (status: DisplayStatus, runtime: string | undefined, theme: Theme) =>
		renderStatus(status, theme) + (runtime && runtime !== "?" ? theme.fg("muted", ` · ${runtime}`) : "");
	const outcomeStatus = (outcome: WaitOutcome): DisplayStatus =>
		outcome.ok
			? "success"
			: outcome.status &&
					(outcome.status.state === "dead" || outcome.status.exit_code == null)
				? "terminated"
				: "failed";

	const timedWaitCompletions = (outcomes: WaitOutcome[]) => outcomes.flatMap((outcome) =>
		outcome.runtime ? [{ id: outcome.id, status: outcomeStatus(outcome), runtime: outcome.runtime }] : [],
	);

	// Render snapshots and subagent answers INLINE in the transcript as formatted
	// markdown, with a semantic status label that remains readable on any theme.
	pi.registerMessageRenderer("pi-babysit-result", (message, { expanded }, theme) => {
		const d = (message.details ?? {}) as {
			title?: string;
			body?: string;
			status?: DisplayStatus;
		};
		const body =
			d.body ?? (typeof message.content === "string" ? message.content : "");
		const box = new Box(1, 0, (t) => theme.bg("toolSuccessBg", t));
		if (d.status) box.addChild(new Text(renderStatus(d.status, theme), 0, 0));
		if (d.title) box.addChild(new Text(theme.fg("accent", d.title), 0, 0));
		if (expanded && body) box.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
		return box;
	});

	// Process-end notification rendering with a colored lifecycle label. Keep the
	// box background subtle: coloring a potentially large log excerpt is noisy.
	pi.registerMessageRenderer(
		"pi-babysit-process-end",
		(message, { expanded }, theme) => {
			const content = typeof message.content === "string" ? message.content : "";
			const d = (message.details ?? {}) as {
				status?: DisplayStatus;
				success?: boolean;
				exitCode?: number | null;
				command?: string;
				description?: string;
				count?: number;
				runtime?: string;
				processes?: ProcessCompletionMessage["details"]["processes"];
			};
			const status =
				d.status ??
				(d.success ? "success" : d.exitCode == null ? "terminated" : "failed");
			const payload = d.description?.trim()
				? theme.fg("warning", theme.bold(summarizeNotificationCommand(d.description)))
				: d.command
					? theme.fg("muted", summarizeNotificationCommand(d.command))
					: d.count && d.count > 1
						? theme.fg("muted", `×${d.count}`)
						: "";
			const header = theme.fg("muted", theme.bold("babysit_run PROCESS")) + (payload ? `  ${payload}` : "");
			const box = new Box(1, 1, (t) => theme.bg("toolSuccessBg", t));
			box.addChild(new Text(header, 0, 0));
			box.addChild(new Text(renderTimedStatus(status, d.runtime, theme), 0, 0));
			if (!d.runtime && d.processes) {
				for (const process of d.processes.filter((p) => p.runtime)) {
					box.addChild(new Text(`${process.id}  ${renderTimedStatus(process.status, process.runtime, theme)}`, 0, 0));
				}
			}
			if (expanded && content) {
				box.addChild(new Text(content.split("\n").map((line) =>
					theme.fg(line.startsWith("Command: ") ? "muted" : "toolOutput", line),
				).join("\n"), 0, 0));
			}
			return box;
		},
	);

	let polling = false;
	pi.on("session_start", async (_event, ctx) => {
		// Do not expose the built-in bash tool only to reject it after the model has
		// already paid for a failed tool turn. The tool_call hook remains a fallback
		// if another extension/preset re-enables bash later in the session.
		const activeTools = pi.getActiveTools();
		const supervisedTools = activeToolsWithoutDirectBash(
			activeTools,
			isAllowedDirectBash(""),
		);
		if (supervisedTools.length !== activeTools.length) pi.setActiveTools(supervisedTools);

		// Session-local registry: scope the babysit root to this pi session so
		// other sessions' processes/subagents are invisible here. Resuming a
		// session keeps the same id, so its sessions come back with it.
		releaseRootLease(rootLeasePath);
		try {
			ROOT = path.join(ROOT_BASE, ctx.sessionManager.getSessionId());
		} catch {
			ROOT = ROOT_BASE;
		}
		rootLeasePath = acquireRootLease(ROOT) ?? undefined;
		if (!rootLeasePath) {
			const desiredRoot = ROOT;
			ROOT = `${desiredRoot}-active-${process.pid}-${Date.now()}`;
			rootLeasePath = acquireRootLease(ROOT) ?? undefined;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Babysit GC was busy for ${desiredRoot}; using an isolated root for this run.`,
					"warning",
				);
			}
		}
		taskProgressCache.clear();
		searchLogCache.clear();
		settledSessionIds.clear();
		remoteHostBackoff.clear();
		remotePollCache.clear();
		pendingLocalStarts.clear();
		pendingRemoteStarts.clear();
		armPolling();
		const retentionDays = Number(process.env.PI_BABYSIT_RETENTION_DAYS ?? "3");
		if (
			!automaticGcRan &&
			Number.isFinite(retentionDays) &&
			retentionDays > 0 &&
			automaticGcDue()
		) {
			automaticGcRan = true;
			markAutomaticGc();
			// Fire and forget: the collector runs in a child process so session
			// start never waits for a full ~/.pi-babysit walk.
			void runGcWorker({
				rootBase: ROOT_BASE,
				currentRoot: ROOT,
				olderThanMs: retentionDays * 86_400_000,
				dryRun: false,
			})
				.then((gc) => {
					if (gc.deleted.length > 0 && ctx.hasUI) {
						ctx.ui.notify(
							`pi-babysit GC removed ${gc.deleted.length} roots (${gc.bytes} bytes).`,
							"info",
						);
					}
				})
				.catch(() => {
					/* best-effort; the next automatic window retries */
				});
		}
		// Warn early if the binary is missing so the user isn't surprised only when
		// a tool later fails. Tools/commands still enforce it via requireBabysit.
		if (ctx.hasUI && !(await babysitAvailable())) {
			ctx.ui.notify(babysitPreflightError ?? INSTALL_HINT, "warning");
		}
		pollCtx = ctx;
		if (pollTimer) clearInterval(pollTimer);
		pollTimer = setInterval(() => runPollTick(), LOCAL_POLL_MS);
	});

	// Deliver anything that became ready while the agent was busy as soon as it
	// goes idle, instead of waiting for the next tick.
	pi.on("agent_settled", () => {
		steering.onSettled();
		runPollTick();
	});

	let pollCtx: ExtensionContext | undefined;
	let pollAgain = false;
	function runPollTick(): void {
		const ctx = pollCtx;
		if (!ctx) return;
		if (polling) {
			pollAgain = true;
			return;
		}
		// Once a namespace has no live workers or pending notifications, stop
		// scanning while the UI is idle. A successful babysit_run re-arms polling.
		if (!pollNeeded || Date.now() < pollDeferredUntilMs) return;
		polling = true;
		pollAgain = false;
		const generation = pollGeneration;
		void (async () => {
			const listed = await listSessions({ poll: true });
			if (listed.error) {
				if (generation === pollGeneration) pollNeeded = shouldKeepPollingAfterList(listed, readMeta);
				throw new Error(listed.error);
			}
			// Finished sessions with nothing left to deliver never need another look.
			const snapshot = listed.sessions.filter(
				(session) =>
					session.state === "running" || session.transportError || !settledSessionIds.has(session.id),
			);
			await enforceSubagentBudgets(snapshot);
			await Promise.all([
				notifyEndedProcesses(ctx, snapshot),
				notifySettledSubagents(ctx, snapshot),
				refreshWidget(ctx, snapshot),
			]);
			const pendingTerminal = new Set<string>();
			for (const session of snapshot) {
				if (session.state === "running" || session.transportError) continue;
				if (isSettledSession(readMeta(session.id))) settledSessionIds.add(session.id);
				else pendingTerminal.add(session.id);
			}
			// Keep parsed progress for finished subagents whose result is still
			// pending; otherwise each tick would re-parse their whole log.
			pruneTerminalSessionCache(taskProgressCache, snapshot, pendingTerminal);
			if (generation !== pollGeneration) return;
			pollNeeded = shouldKeepPolling(snapshot, readMeta);
			pollDeferredUntilMs = pollNeeded ? pollDeferredUntil(snapshot, readMeta, remoteBackoffUntil) : 0;
		})()
			.catch(() => {
				// Keep polling armed after a transient CLI/filesystem error.
				armPolling();
			})
			.finally(() => {
				polling = false;
				if (pollAgain && pollCtx === ctx) runPollTick();
			});
	}

	pi.on("session_shutdown", async (event) => {
		sessionWidget?.dispose();
		sessionWidget = undefined;
		if (pollTimer) clearInterval(pollTimer);
		pollTimer = undefined;
		pollCtx = undefined;
		// Pi also emits session_shutdown while hot-reloading and switching sessions.
		// Preserve detached work for those lifecycle transitions; only a real Pi
		// quit owns and terminates every worker in the current session namespace.
		if (shouldTerminateSessionsOnShutdown(event?.reason)) {
			await terminateRunningSessions();
		}
		releaseRootLease(rootLeasePath);
		rootLeasePath = undefined;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "babysit_run") {
			const input = event.input as {
				command?: unknown;
				profile?: unknown;
				foreground?: unknown;
				notificationGroup?: unknown;
			};
			if (
				typeof input.command === "string" &&
				input.profile !== "subagent" &&
				input.foreground !== true &&
				(typeof input.notificationGroup !== "string" || input.notificationGroup.trim() === "")
			) {
				const group = automaticNotificationGroup(ctx.sessionManager.getLeafEntry());
				if (group) input.notificationGroup = group;
			}
			return;
		}
		if (event.toolName !== "bash") return;
		const command = String((event.input as { command?: unknown }).command ?? "");
		if (backgroundsItself(command)) {
			return {
				block: true,
				reason:
					`This bash command tries to run in the background. Use babysit_run instead, e.g. ` +
					`babysit_run({ description: "Describe this background process's purpose", name: "background-process", command: ${JSON.stringify(command.replace(/\s*&\s*$/, ""))} })`,
			};
		}
		if (isAllowedDirectBash(command)) return;
		return {
			block: true,
			reason:
				"Use babysit_run for shell commands so output is supervised and captured outside model context. " +
				"Inspect an existing session log with babysit_check { description, id, lines, pattern? }. " +
				`Retry with a short purpose description as babysit_run({ description: "Explain the purpose of this command", command: ${JSON.stringify(command)} }).`,
		};
	});

	// ----- babysit_run --------------------------------------------------------
	registerTool({
		name: "babysit_run",
		label: "Babysit: run",
		description:
			"Run a supervised shell command, or start a reusable pi subagent with `profile: \"subagent\"`. " +
			"Use `foreground` for results needed now; otherwise long commands notify on exit. Full logs stay on disk. " +
			"`returnPattern`/`returnLines` bound foreground output. Sessions support check, wait, send, and kill.",
		promptSnippet: "Run supervised commands or bounded pi subagents with context-safe logs",
		promptGuidelines: [
			"Use babysit_run for shell commands and give meaningful sessions a stable name; bundle tiny related read-only observations into one command.",
			"babysit_run commands default to a 60s execution timeout (subagents: 15m). Set a longer timeout for long-running work; timeout: none is allowed only for explicit background runs, never foreground or non-interactive runs.",
			"Use babysit_run foreground mode for one process or subagent whose result is needed now; never issue sibling foreground runs in parallel. For parallel process checks, start background runs with continueAfterStart and collect them with one multi-session babysit_wait.",
			"Use returnPattern/returnLines for noisy commands. During edit/fix loops run targeted checks first and one full validation suite at the end instead of repeating every full gate.",
			"After a background process starts, stop the turn for its automatic notification; never poll or sleep. Use continueAfterStart only for specific non-polling process work.",
			"Inspect large logs with a narrow babysit_check pattern and maxBytes rather than broad tails.",
			"Use retryOnWorkerDeath only once and only for idempotent commands; retries may duplicate side effects.",
			"When you start a subagent, prefer foreground for one result needed now; every background subagent must be collected with babysit_wait before the parent task finishes. Size budgets above the worker's initial context and expected tool count; maxUsageTokens counts cumulative input/cache tokens and can overshoot by one in-flight model call.",
			"Omit babysit_run.agent unless you know a named agent definition exists in the selected agentScope.",
			"Subagent recursion defaults to depth 1; only a top-level caller may explicitly raise maxDepth.",
		],
		prepareArguments(args) {
			return prepareBabysitRunArguments(args) as never;
		},
		parameters: Type.Object({
			description: descriptionSchema,
			host: Type.Optional(Type.String({ description: `Process SSH destination/config alias (default local). This machine is \`${LOCAL_HOSTNAME}\`: omit host to run here. Remote subagents are unsupported.` })),
			cwd: Type.Optional(Type.String({ description: "Process working directory. Remote default is login home; never inferred from local cwd." })),
			command: Type.Optional(
				Type.String({
					description: "Shell command to run (process mode). Mutually exclusive with profile/task.",
				}),
			),
			name: Type.Optional(
				Type.String({
					description: "Friendly stable name for a process or subagent (becomes the session id), e.g. 'cargo-build' or 'review-api'.",
				}),
			),
			profile: Type.Optional(
				StringEnum(["subagent"] as const, {
					description: "Session profile. 'subagent' spawns a pi worker; requires `task`.",
				}),
			),
			task: Type.Optional(
				Type.String({ description: "The task for the subagent to perform (subagent profile)." }),
			),
			agent: Type.Optional(
				Type.String({ description: "Named agent definition (see ~/.pi/agent/agents). Subagent profile only." }),
			),
			model: Type.Optional(Type.String({ description: "Model override for the subagent, e.g. 'sonnet'." })),
			tools: Type.Optional(
				Type.Array(Type.String(), { description: "Tool allowlist for the subagent." }),
			),
			maxDepth: Type.Optional(
				Type.Integer({
					minimum: 1,
					description:
						"Maximum subagent nesting depth. Top-level subagent mode only; default 1 prevents workers from spawning workers. Nested workers inherit this limit and cannot override it.",
				}),
			),
			maxCost: Type.Optional(
				Type.Number({
					exclusiveMinimum: 0,
					description: "Subagent only: steer it to wrap up at this cumulative reported cost, then kill after the budget grace period.",
				}),
			),
			maxTurns: Type.Optional(
				Type.Integer({
					minimum: 1,
					description:
						"Subagent only: observed turn threshold for steering it to wrap up. In-flight work can overshoot before the poller intervenes.",
				}),
			),
			maxToolCalls: Type.Optional(
				Type.Integer({
					minimum: 1,
					description:
						"Subagent only: observed tool-call threshold for steering it to wrap up. A parallel in-flight tool batch can overshoot.",
				}),
			),
			maxUsageTokens: Type.Optional(
				Type.Integer({
					minimum: 1,
					description:
						"Subagent only: observed cumulative reported totalTokens threshold for steering it to wrap up.",
				}),
			),
			agentScope: Type.Optional(
				StringEnum(["user", "project", "both"] as const, {
					description: "Where to discover named agents. Default 'user'.",
				}),
			),
			timeout: Type.Optional(
				Type.String({
					description:
						"Absolute auto-kill after a positive duration (e.g. 60s, 10m). Default: 60s for processes, 15m for subagents. Explicit 'none' disables only for background runs; forbidden with foreground or in non-interactive mode. Zero/empty/off/never are invalid.",
				}),
			),
			reapAfter: Type.Optional(
				Type.String({
					description: "Subagent only: stop the worker after this long in task-complete IDLE (e.g. 30s, 5m). Defaults to PI_BABYSIT_REAP_AFTER, then PI_SUBAGENT_REAP_AFTER, then 120s. none/off/0 disables; absolute timeout still applies. Follow-up tasks cancel the idle timer.",
				}),
			),
			idleTimeout: Type.Optional(
				Type.String({
					description:
						"Auto-kill after NO output for this long (e.g. 90s). Off by default — silence is often legitimate (a busy subagent, a quiet server). Set it only for commands that stream steadily.",
				}),
			),
			pty: Type.Optional(
				Type.Boolean({
					description:
						"Process mode: run in a PTY (default true; enables interactive input/screen). false = plain pipes for cleaner line-oriented logs.",
				}),
			),
			foreground: Type.Optional(
				Type.Boolean({
					description: "Process or subagent: wait for completion and return the result in this tool call.",
				}),
			),
			lifecycle: Type.Optional(
				StringEnum(["attached", "detached"] as const, {
					description:
						"Process mode only. attached terminates the process tree if the owning inline babysit_run wait is interrupted; detached leaves it running. Defaults to attached for foreground/non-interactive waits and detached for background starts.",
				}),
			),
			returnPattern: Type.Optional(
				Type.String({ description: "Foreground/quick process: return only latest regex matches." }),
			),
			returnLines: Type.Optional(
				Type.Integer({ minimum: 1, maximum: 200, description: "Lines retained by returnPattern/tail (default 30)." }),
			),
			maxBytes: Type.Optional(
				Type.Integer({ minimum: 1_000, maximum: ANSWER_MAX_BYTES, description: "Returned process-output cap (default 8 KB)." }),
			),
			notificationGroup: Type.Optional(
				Type.String({
					description:
						"Process mode: defer automatic completion until every running process with this group has stopped, then send one batched notification. Sibling background runs are auto-grouped when omitted.",
				}),
			),
			continueAfterStart: Type.Optional(
				Type.Boolean({
					description:
						"Process mode. Default false: starting a process ENDS the current turn (you are resumed by the exit notification). Set true only for immediate, specific, non-polling process work. In subagent mode true is accepted as a compatibility alias for the default background behavior.",
				}),
			),
			retryOnWorkerDeath: Type.Optional(
				Type.Boolean({
					description:
						"Process mode only. Retry once if the babysit worker is killed externally during startup. Use only for safe, idempotent commands because the first attempt may have produced side effects.",
				}),
			),

		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const description = params.description.trim();
			const isSubagent = params.profile === "subagent";
			const waitsInline = !ctx.hasUI || params.foreground === true;
			const timeout = resolveRunTimeout(params.timeout, isSubagent, waitsInline);
			await requireBabysit();
			validateProcessHost(params.host);
			// A host that resolves to this machine runs locally: SSH to oneself may not
			// even authenticate, and a failed self-launch would be tracked as unknown.
			const requestedHost = params.host && params.host !== "local" ? params.host : undefined;
			const selfHost = requestedHost !== undefined && (await isSelfHost(requestedHost));
			const host = selfHost ? undefined : requestedHost;
			const selfHostNote = selfHost
				? `Host "${requestedHost}" is this machine, so the command ran locally (default cwd: login home). Omit host for this machine.\n`
				: "";
			if (isSubagent && (params.cwd !== undefined || host)) throw new Error("host/cwd are process-only options; remote subagents are not supported.");
			if (host && params.retryOnWorkerDeath) throw new Error("Remote automatic launch retries are unsupported; reconcile the tracked session explicitly.");
			if (isSubagent && !params.task) {
				return {
					content: [{ type: "text", text: "profile 'subagent' requires `task`." }],
					isError: true,
					details: {},
				};
			}
			if (!isSubagent && !params.command) {
				return {
					content: [{ type: "text", text: "Provide `command` (process) or profile 'subagent' + `task`." }],
					isError: true,
					details: {},
				};
			}
			if (params.command && isSubagent) {
				return {
					content: [{ type: "text", text: "`command` and profile 'subagent' are mutually exclusive." }],
					isError: true,
					details: {},
				};
			}
			const hasBudget =
				params.maxCost != null ||
				params.maxTurns != null ||
				params.maxToolCalls != null ||
				params.maxUsageTokens != null;
			if (!isSubagent && hasBudget) {
				return {
					content: [{ type: "text", text: "Subagent budget parameters require profile 'subagent'." }],
					isError: true,
					details: {},
				};
			}
			if (isSubagent && params.notificationGroup) {
				return {
					content: [{ type: "text", text: "`notificationGroup` is available only in process mode." }],
					isError: true,
					details: {},
				};
			}
			if (isSubagent && params.lifecycle) {
				return {
					content: [{ type: "text", text: "`lifecycle` is available only in process mode." }],
					isError: true,
					details: {},
				};
			}
			if (!isSubagent && params.lifecycle === "attached" && ctx.hasUI && !params.foreground) {
				return {
					content: [{ type: "text", text: "`lifecycle: attached` requires `foreground: true` in interactive process mode." }],
					isError: true,
					details: {},
				};
			}
			if (isSubagent && (params.returnPattern || params.returnLines != null || params.maxBytes != null)) {
				return {
					content: [{ type: "text", text: "`returnPattern`, `returnLines`, and `maxBytes` are process-output options." }],
					isError: true,
					details: {},
				};
			}
			if (params.foreground && params.continueAfterStart) {
				return {
					content: [{ type: "text", text: "`foreground` and `continueAfterStart` are mutually exclusive." }],
					isError: true,
					details: {},
				};
			}

			// Compute nesting only for subagent mode. Ordinary command processes remain
			// available even when the hosting agent is at its subagent depth limit.
			const nesting = isSubagent
				? planSubagentSpawn(params.maxDepth)
				: undefined;
			if (nesting && !nesting.allowed) {
				return {
					content: [{ type: "text", text: nesting.error }],
					isError: true,
					details: {},
				};
			}

			// --- process mode ---
			if (!isSubagent) {
				const lifecycle = resolveProcessLifecycle(params.lifecycle, waitsInline);
				if (params.returnPattern) {
					try {
						new RegExp(params.returnPattern);
					} catch (error) {
						return {
							content: [{ type: "text", text: `Invalid returnPattern: ${String(error)}` }],
							isError: true,
							details: {},
						};
					}
				}
				const outputSelection: ProcessOutputSelection | undefined =
					params.returnPattern || params.returnLines != null || params.maxBytes != null
						? { pattern: params.returnPattern, lines: params.returnLines, maxBytes: params.maxBytes }
						: undefined;
				const spawnOpts: ProcOpts = {
					description,
					name: params.name,
					command: params.command as string,
					host,
					// Keep the remote contract (login home) when the host turned out to be local.
					cwd: params.cwd ?? (host ? undefined : selfHost ? os.homedir() : ctx.cwd),
					timeout,
					idleTimeout: params.idleTimeout,
					pty: params.pty ?? true,
					env: processSessionEnvironment(ctx, pi.getThinkingLevel()),
					notificationGroup: params.notificationGroup?.trim() || undefined,
				};
				let res = await spawnProcess(spawnOpts);
				if ("error" in res) {
					return {
						content: [{ type: "text", text: `${selfHostNote}Failed to start process: ${res.error}` }],
						isError: true,
						details: {},
					};
				}
				armPolling();
				await refreshWidget(ctx);

				// One-shot / non-interactive mode has no event loop that can deliver an
				// exit notification. `foreground: true` provides the same single-tool-call
				// result in interactive mode, avoiding a separate babysit_wait model turn.
				// The command remains supervised, logged, killable, and subject to its
				// babysit timeout in either case.
				if (waitsInline) {
					// The babysit supervisor owns the absolute command timeout. Waiting with
					// the same deadline here races its terminal-state write and can return a
					// false "still running" result at the boundary, so wait for the
					// supervisor's definitive exit instead.
					let outcome = await waitForProcessWithLifecycle(res.id, _signal, lifecycle, outputSelection);
					let retried = false;
					if (params.retryOnWorkerDeath && outcome.status?.state === "dead" && outcome.status.exit_code == null) {
						const retry = await spawnProcess(spawnOpts);
						if (!("error" in retry)) {
							res = retry;
							retried = true;
							outcome = await waitForProcessWithLifecycle(res.id, _signal, lifecycle, outputSelection);
						}
					}
					if (ctx.hasUI) await refreshWidget(ctx);
					return {
						content: [{ type: "text", text: `${selfHostNote}${retried ? "Retried once after external worker death.\n" : ""}${outcome.text}` }],
						isError: !outcome.ok,
						details: {
							id: res.id,
							kind: "process",
							command: params.command,
							logPath: logPath(res.id),
							description,
							retried,
							runtime: outcome.runtime,
							status: outcomeStatus(outcome),
						},
					};
				}

				// Keep ordinary quick commands ergonomic. Give the process a short grace
				// period; if it exits, return lifecycle metadata + log path immediately.
				// A process still running after the grace follows the parked-turn /
				// automatic-notification contract below.
				await waitForStop(res.id, QUICK_COMMAND_GRACE_MS, _signal);
				let quickStatus = await statusOf(res.id);
				let retried = false;
				if (params.retryOnWorkerDeath && quickStatus?.state === "dead" && quickStatus.exit_code == null) {
					// This attempt is already represented by the retrying tool result; do
					// not let the exit poller emit a second, stale completion message.
					suppressNotify(res.id);
					const retry = await spawnProcess(spawnOpts);
					if (!("error" in retry)) {
						res = retry;
						retried = true;
						await waitForStop(res.id, QUICK_COMMAND_GRACE_MS, _signal);
						quickStatus = await statusOf(res.id);
					}
				}
				if (quickStatus && quickStatus.state !== "running") {
					const outcome = await waitForExit(res.id, null, _signal, undefined, outputSelection);
					await refreshWidget(ctx);
					return {
						content: [{ type: "text", text: `${selfHostNote}${retried ? "Retried once after external worker death.\n" : ""}${outcome.text}` }],
						isError: !outcome.ok,
						details: {
							id: res.id,
							kind: "process",
							command: params.command,
							logPath: logPath(res.id),
							description,
							retried,
							runtime: outcome.runtime,
							status: outcomeStatus(outcome),
						},
					};
				}

				const continueAfter = params.continueAfterStart === true;
				const nextStep = continueAfter
					? "Continue with specific non-polling work now; the exit notification will arrive on its own."
					: "This turn will stop now so you can wait for the automatic process-end notification. Do not call babysit_check just to see whether it is still running.";
				return {
					content: [
						{
							type: "text",
							text:
								`${selfHostNote}${retried ? "Retried once after external worker death.\n" : ""}` +
								`Process started (id: ${res.id}). ${NOTIFY_MARKER}\nDescription: ${escapeCommandForDisplay(description)}\nLog: ${logPath(res.id)}\n${nextStep}\n` +
								`Inspect: babysit_check { description: "Inspect session output", id: "${res.id}" } (screen: true for TUIs) · ` +
								`Wait: babysit_wait { description: "Wait for completion", id: "${res.id}" } · Kill: babysit_kill { description: "Stop this session", id: "${res.id}" }\n` +
								`Human can watch/take over: /babysit`,
						},
					],
					details: {
						id: res.id,
						kind: "process",
						command: params.command,
						description,
						logPath: logPath(res.id),
						retried,
						status: "started" satisfies DisplayStatus,
					},
					// Do not return `terminate: true` here. In RPC/subagent hosts that hint
					// can shut down the hosting pi worker, whose process-tree cleanup then
					// kills the otherwise detached babysit supervisor and closes its PTY
					// (observed as an immediate `^D`). The prompt contract tells the model
					// to stop after this result instead; the NOTIFY_MARKER still identifies
					// a parked turn to the parent/self-reaper logic.
					terminate: false,
				};
			}

			// --- subagent mode ---
			let agent: AgentConfig | undefined;
			if (params.agent) {
				const scope = (params.agentScope ?? "user") as AgentScope;
				const { agents } = discoverAgents(ctx.cwd, scope);
				agent = agents.find((a) => a.name === params.agent);
				if (!agent) {
					const avail = agents.map((a) => a.name).join(", ") || "none";
					return {
						content: [
							{ type: "text", text: `Unknown agent "${params.agent}". Available: ${avail}. Omit \`agent\` to use the default subagent configuration.` },
						],
						isError: true,
						details: {},
					};
				}
			}

			// The branch above guarantees a successful plan in subagent mode.
			const subagentNesting = nesting as Extract<SubagentSpawnPlan, { allowed: true }>;
			const res = await spawnSubagent({
				description,
				name: params.name,
				agent,
				task: params.task as string,
				model: params.model,
				tools: params.tools,
				cwd: ctx.cwd,
				depth: subagentNesting.childDepth,
				maxDepth: subagentNesting.maxDepth,
				budget:
					hasBudget
						? {
							maxCost: params.maxCost,
							maxTurns: params.maxTurns,
							maxToolCalls: params.maxToolCalls,
							maxUsageTokens: params.maxUsageTokens,
						}
						: undefined,
				reapAfter: params.reapAfter,
				timeout,
				idleTimeout: params.idleTimeout,
			});

			if ("error" in res) {
				return {
					content: [{ type: "text", text: `Failed to spawn subagent: ${res.error}` }],
					isError: true,
					details: {},
				};
			}

			armPolling();
			await refreshWidget(ctx);
			if (params.foreground || !ctx.hasUI) {
				const outcome = await waitForTask(res.id, null, _signal);
				collectSubagentOutcome(outcome);
				const usage = claimOutcomeUsage(outcome);
				if (ctx.hasUI) await refreshWidget(ctx);
				return {
					content: [{ type: "text", text: outcome.text }],
					isError: !outcome.ok,
					usage,
					details: {
						id: res.id,
						kind: "subagent",
						name: params.name ?? res.id,
						agent: agent?.name,
						model: res.model,
						task: params.task,
						description,
						depth: subagentNesting.childDepth,
						maxDepth: subagentNesting.maxDepth,
						status: outcomeStatus(outcome),
					},
				};
			}
			return {
				content: [
					{
						type: "text",
						text:
							`Subagent started (id: ${res.id})${agent ? ` [agent: ${agent.name}]` : ""}${res.model ? ` [model: ${res.model}]` : ""} [depth: ${subagentNesting.childDepth}/${subagentNesting.maxDepth}].\n` +
							`Description: ${escapeCommandForDisplay(description)}\nTask accepted — running in the background. You MUST collect it with babysit_wait before finishing the parent task; use foreground: true next time when no independent work is available.\n` +
							`Progress: babysit_check { description: "Inspect agent progress", id: "${res.id}" } (only when inspection is needed)\n` +
							`Collect:  babysit_wait  { description: "Collect the agent result", id: "${res.id}" }\n` +
							`Human can watch/steer: /babysit (pick ${res.id})`,
					},
				],
				details: {
					id: res.id,
					kind: "subagent",
					name: params.name ?? res.id,
					agent: agent?.name,
					model: res.model,
					task: params.task,
					description,
					depth: subagentNesting.childDepth,
					maxDepth: subagentNesting.maxDepth,
					status: "started" satisfies DisplayStatus,
				},
			};
		},
		// The human-readable purpose is primary; the executable payload is secondary.
		// Legacy calls without descriptions still render their original payload safely.
		renderCall(args, theme) {
			const isSubagent = args.profile === "subagent";
			const kind = isSubagent ? "AGENT" : "PROCESS";
			const payload = isSubagent ? args.task : args.command;
			const agent = isSubagent && args.agent ? ` [${escapeCommandForDisplay(args.agent)}]` : "";
			const title = theme.fg("muted", `${theme.bold(`babysit_run ${kind}`)}${agent}`);
			const description = typeof args.description === "string" ? args.description.trim() : "";
			const raw = typeof payload === "string" ? escapeCommandForDisplay(payload) : "";
			const heading = description
				? `${title}  ${theme.fg("warning", theme.bold(escapeCommandForDisplay(description)))}`
				: `${title}${raw ? theme.fg("muted", `  ${raw}`) : ""}`;
			const detail = description && raw
				? `\n${theme.fg("muted", raw)}`
				: "";
			return new Text(heading + detail, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const details = (result.details ?? {}) as {
				kind?: "process" | "subagent";
				status?: DisplayStatus;
				runtime?: string;
			};
			const content = result.content
				.filter((item): item is { type: "text"; text: string } => item.type === "text")
				.map((item) => item.text)
				.join("\n");
			// A vanished supervisor must never be presented as success, even if an
			// older/stale result omitted status details or the host did not preserve
			// the custom isError field. The textual diagnosis is part of our stable
			// tool contract, so give it precedence over all fallback classification.
			const workerDead =
				content.includes("worker-dead") ||
				content.includes("babysit supervisor disappeared");
			const status: DisplayStatus = isPartial
				? "running"
				: workerDead
					? "terminated"
					: details.status ??
						(context.isError
							? "failed"
							: details.kind === "subagent" || content.includes(NOTIFY_MARKER)
								? "started"
								: "success");
			const label = renderTimedStatus(status, isPartial ? undefined : details.runtime, theme);
			return new Text(
				expanded && content ? `${label}\n${theme.fg("toolOutput", content)}` : label,
				0,
				0,
			);
		},
	});

	// ----- babysit_check ------------------------------------------------------
	registerTool({
		name: "babysit_check",
		label: "Babysit: check",
		description:
			"Inspect babysit session(s). Without an id: lists running sessions by default; use `state: \"all\"` " +
			"for history, or filter by terminal state/kind. With an id: a process shows state + recent " +
			"output, searches its log with `pattern`, " +
			"or captures the rendered screen with `screen: true`; a subagent shows live progress " +
			"(or raw log matches with `pattern`). Results are bounded by `lines` and clipped. " +
			"Do NOT poll this while merely waiting for a process to end — the exit notification is automatic.",
		promptSnippet: "Check status/progress of babysit sessions (processes and subagents)",
		parameters: Type.Object({
			description: descriptionSchema,
			id: Type.Optional(Type.String({ description: "Session id. Omit to list sessions." })),
			state: Type.Optional(
				StringEnum(["running", "terminal", "all"] as const, {
					description: "List mode only: state filter. Defaults to running; terminal means any non-running state.",
				}),
			),
			kind: Type.Optional(
				StringEnum(["process", "subagent", "all"] as const, {
					description: "List mode only: session kind filter. Defaults to all.",
				}),
			),
			tools: Type.Optional(
				Type.Number({ description: "Subagent: how many recent tool calls to show (default 8, max 50)." }),
			),
			lines: Type.Optional(
				Type.Number({ description: "How many tail lines or latest matches to show (default 30, max 200)." }),
			),
			maxBytes: Type.Optional(
				Type.Integer({
					minimum: 1_000,
					maximum: ANSWER_MAX_BYTES,
					description: "Maximum returned bytes for this check (default 4 KB).",
				}),
			),
			pattern: Type.Optional(
				Type.String({
					description:
						"Search this session's raw log with a regular expression; returns the latest bounded matches.",
				}),
			),
			screen: Type.Optional(
				Type.Boolean({
					description:
						"Process: capture the rendered terminal screen instead of the log stream (for full-screen TUIs).",
				}),
			),
		}),
		async execute(_id, params, signal) {
			await requireBabysit();
			if (!params.id) {
				const { sessions, error } = await listSessions();
				if (error) {
					return {
						content: [{ type: "text", text: `Could not list sessions: ${error}` }],
						isError: true,
						details: {},
					};
				}
				if (sessions.length === 0) {
					return { content: [{ type: "text", text: "No babysit sessions." }], details: { sessions: [] } };
				}
				const stateFilter = params.state ?? "running";
				const kindFilter = params.kind ?? "all";
				const stateMatches = (session: BsSession) => stateFilter === "all"
					? true
					: stateFilter === "running"
						? session.state === "running"
						: session.state !== "running";
				const kindOfSession = (session: BsSession) => readMeta(session.id)?.kind ?? "process";
				const selected = sessions.filter((session) =>
					stateMatches(session) && (kindFilter === "all" || kindOfSession(session) === kindFilter),
				);
				const reveal: string[] = [];
				if (stateFilter !== "all" && sessions.some((session) => !stateMatches(session))) {
					reveal.push('state: "all"');
				}
				if (kindFilter !== "all" && sessions.some((session) => kindOfSession(session) !== kindFilter)) {
					reveal.push('kind: "all"');
				}
				const revealHint = reveal.length > 0 ? `; use ${reveal.join(" and ")} to widen the list` : "";
				if (selected.length === 0) {
					const hidden = sessions.length;
					return {
						content: [{
							type: "text",
							text: `No ${stateFilter}${kindFilter === "all" ? "" : ` ${kindFilter}`} babysit sessions.${hidden > 0 ? ` ${hidden} session(s) hidden${revealHint}.` : ""}`,
						}],
						details: { sessions: [], total: sessions.length, hidden, state: stateFilter, kind: kindFilter },
					};
				}
				const lines = selected.map((s) => {
					const meta = readMeta(s.id);
					const kind = meta?.kind ?? "process";
					const flag = s.note ? ` ⚑ ${s.note}` : "";
					const ec = s.exit_code != null ? ` exit=${s.exit_code}` : "";
					const depth =
						kind === "subagent" && meta?.depth != null
							? ` depth=${meta.depth}/${meta.maxDepth ?? "?"}`
							: "";
					const what = escapeCommandForDisplay(sessionPreview(meta));
					const preview = what.length > 60 ? `${what.slice(0, 57)}…` : what;
					return `${s.id}  [${kind}${s.host ? ` host=${s.host}` : ""}] ${s.transportError ? "unknown" : s.state}${ec}${depth}${flag}${preview ? `  — ${preview}` : ""}`;
				});
				const hidden = sessions.length - selected.length;
				const suffix = hidden > 0 ? `\n… ${hidden} session(s) hidden${revealHint}.` : "";
				return {
					content: [{ type: "text", text: clip(lines.join("\n") + suffix) }],
					details: { sessions: selected, total: sessions.length, hidden, state: stateFilter, kind: kindFilter },
				};
			}

			const lookup = await lookupStatus(params.id);
			if (lookup.error) throw new Error(`Status unknown for ${params.id}: ${lookup.error}`);
			const st = lookup.session;
			if (!st) {
				return {
					content: [{ type: "text", text: `No such session: ${params.id}` }],
					isError: true,
					details: {},
				};
			}
			const meta = readMeta(params.id);
			const nLines = Math.min(Math.max(1, Math.floor(params.lines ?? 30)), 200);
			const checkMaxBytes = params.maxBytes ?? TAIL_MAX_BYTES;
			if (params.pattern !== undefined) {
				if (params.screen) {
					return {
						content: [{ type: "text", text: "`pattern` and `screen` are mutually exclusive." }],
						isError: true,
						details: {},
					};
				}
				if (params.pattern.length === 0) {
					return {
						content: [{ type: "text", text: "`pattern` must not be empty." }],
						isError: true,
						details: {},
					};
				}
				const result = await searchLog(params.id, params.pattern, nLines, signal, checkMaxBytes);
				if (result.error) {
					return {
						content: [{ type: "text", text: result.error }],
						isError: true,
						details: {},
					};
				}
				const kind = meta?.kind ?? "process";
				const header = `[${kind}${meta?.host ? ` host=${meta.host}` : ""}] state=${st.state}\nlog: ${logPath(params.id)}`;
				const body = result.text
					? `--- latest matches /${params.pattern}/ ---\n${result.text}`
					: `(no output matching /${params.pattern}/)`;
				return {
					content: [{ type: "text", text: clip(`${header}\n${body}`, checkMaxBytes) }],
					details: { status: st, kind, logPath: logPath(params.id), pattern: params.pattern },
				};
			}

			// --- process ---
			if (meta?.kind !== "subagent") {
				const parts: string[] = [];
				let header = `[process${meta?.host ? ` host=${meta.host}` : ""}] state=${st.state}`;
				if (st.state === "running") {
					const el = elapsedOf(params.id);
					if (el) header += ` elapsed=${el}`;
				}
				if (st.exit_code != null) header += ` exit_code=${st.exit_code}`;
				if (meta?.description) header += `\ndescription: ${escapeCommandForDisplay(meta.description)}`;
				if (meta?.command) header += `\ncommand: ${summarizeNotificationCommand(meta.command)}`;
				header += `\nlog: ${logPath(params.id)}`;
				if (st.note) header += ` ⚑ ${st.note}`;
				parts.push(header);
				if (params.screen) {
					const sc = await bs(["screenshot", "-s", params.id, "--trim"]);
					if (sc.code !== 0) throw new Error(sc.stderr || sc.stdout || "Screenshot unavailable");
					parts.push(`--- screen ---\n${clip(sc.stdout.trimEnd(), checkMaxBytes) || "(blank screen)"}`);
				} else {
					const result = await readSessionLog(params.id, nLines);
					if (result.code !== 0) throw new Error(result.stderr || result.stdout || "Log unavailable");
					const tail = clip(
						result.stdout.trimEnd(),
						checkMaxBytes,
					);
					parts.push(tail ? `--- recent output ---\n${tail}` : "(no output yet)");
				}
				return {
					content: [{ type: "text", text: clip(parts.join("\n"), checkMaxBytes) }],
					details: { status: st, kind: "process", logPath: logPath(params.id) },
				};
			}

			// --- subagent: analyze only bytes appended for the current task ---
			const prog = taskProgressOf(params.id).progress;
			const nTools = Math.min(Math.max(1, params.tools ?? 8), 50);
			const recent = prog.toolCalls.slice(-nTools);

			const parts: string[] = [];
			let header = `[subagent] state=${st.state}`;
			if (meta.depth != null) header += ` depth=${meta.depth}/${meta.maxDepth ?? "?"}`;
			if (st.state === "running") {
				const el = elapsedOf(params.id);
				if (el) header += ` elapsed=${el}`;
				header += prog.done
					? " · task-complete (idle — follow-up via babysit_send, or babysit_kill)"
					: prog.waitingOnProcess
						? " · waiting-on-background-process"
						: " · working";
			}
			if (st.exit_code != null) header += ` exit_code=${st.exit_code}`;
			header += ` turns=${prog.turns} calls=${prog.modelCalls} tools=${prog.toolCallCount}`;
			if (prog.tokens != null) header += ` ctx=${prog.tokens}`;
			if (prog.modelCalls > 0) header += ` usage=${prog.usageTokens} $${prog.cost.toFixed(4)}`;
			if (st.note) header += ` ⚑ ${st.note}`;
			if (meta.description) header += `\ndescription: ${escapeCommandForDisplay(meta.description)}`;
			parts.push(header);

			if (prog.errorMsg) parts.push(`⚠ error: ${clip(prog.errorMsg, ANSWER_MAX_BYTES)}`);

			if (recent.length > 0) {
				const skipped = Math.max(0, prog.toolCallCount - recent.length);
				parts.push(
					`--- recent tool calls${skipped > 0 ? ` (+${skipped} earlier)` : ""} ---\n` +
						recent.map((t) => `  ${t.summary}`).join("\n"),
				);
			}

			if (prog.finalText.trim()) {
				parts.push(`--- answer so far ---\n${clip(prog.finalText.trim(), ANSWER_MAX_BYTES)}`);
			} else if (prog.toolCallCount === 0 && st.state !== "running") {
				parts.push(buildSubagentExitDiagnostic(prog, logPath(params.id)));
			} else if (prog.toolCallCount === 0) {
				parts.push("(starting up… no events yet)");
			} else {
				parts.push("(working… no answer text yet)");
			}

			return {
				content: [{ type: "text", text: clip(parts.join("\n"), checkMaxBytes) }],
				details: { status: st, progress: prog, kind: "subagent" },
			};
		},
	});

	// ----- babysit_send -------------------------------------------------------
	registerTool({
		name: "babysit_send",
		label: "Babysit: send",
		description:
			"Send input to a babysit session. Process: `text` types a line into its stdin (PTY), " +
			"`keys` presses named keys (Enter, Tab, Esc, Up/Down/Left/Right, C-c, F1…) — use with " +
			"babysit_check { description, screen: true } to drive interactive programs. Subagent: `text` is " +
			"STEERING while it works, or a NEW TASK after the current task settles (mode: auto/steer/task) — this " +
			"is how you resume a finished subagent with full context.",
		promptSnippet: "Send text/keys to a process, or steering/follow-up tasks to a subagent",
		parameters: Type.Object({
			description: descriptionSchema,
			id: Type.String({ description: "Session id." }),
			text: Type.Optional(
				Type.String({ description: "Text to send (a line for processes; a message for subagents)." }),
			),
			keys: Type.Optional(
				Type.Array(Type.String(), {
					description: "Process only: named keys pressed in order (e.g. ['Down','Down','Enter'], ['C-c']).",
				}),
			),
			mode: Type.Optional(
				StringEnum(["auto", "steer", "task"] as const, {
					description:
						"Subagent only. auto (default): steer unless the current task is settled. task requires confirmed settlement; steer always sends guidance.",
				}),
			),
			noNewline: Type.Optional(
				Type.Boolean({ description: "Process only: don't append a trailing newline to `text`." }),
			),
		}),
		async execute(_id, params) {
			await requireBabysit();
			const lookup = await lookupStatus(params.id);
			if (lookup.error) throw new Error(`Status unknown for ${params.id}: ${lookup.error}`);
			const st = lookup.session;
			if (!st || st.state !== "running") {
				return {
					content: [
						{ type: "text", text: `Session ${params.id} is not running (${st?.state ?? "missing"}).` },
					],
					isError: true,
					details: {},
				};
			}
			const meta = readMeta(params.id);

			// --- process: raw text/keys into the PTY ---
			if (meta?.kind !== "subagent") {
				if (!params.text && !params.keys?.length) {
					return {
						content: [{ type: "text", text: "Provide `text` or `keys`." }],
						isError: true,
						details: {},
					};
				}
				if (params.keys?.length) {
					const r = await bs(["key", "-s", params.id, ...params.keys]);
					if (r.code !== 0) {
						return {
							content: [{ type: "text", text: r.stderr || "key send failed" }],
							isError: true,
							details: {},
						};
					}
				}
				if (params.text != null) {
					const args = ["send", "-s", params.id];
					if (params.noNewline) args.push("--no-newline");
					args.push(params.text);
					const r = await bs(args);
					if (r.code !== 0) {
						return {
							content: [{ type: "text", text: r.stderr || "send failed" }],
							isError: true,
							details: {},
						};
					}
				}
				return {
					content: [
						{
							type: "text",
							text: `Sent to ${params.id}. Read the reaction with babysit_check { description: "Inspect the response to input", id: "${params.id}"${params.keys?.length ? ", screen: true" : ""} } — don't expect the echo of your own input.`,
						},
					],
					details: { kind: "process" },
				};
			}

			// --- subagent: steer / follow-up task over RPC ---
			return withSessionRpcLock(params.id, async () => {
				const lockedStatus = await statusOf(params.id);
				const meta = readMeta(params.id);
				if (lockedStatus?.state !== "running" || meta?.kind !== "subagent") {
					return {
						content: [
							{
								type: "text" as const,
								text: `Session ${params.id} is not a running subagent (${lockedStatus?.state ?? "missing"}).`,
							},
						],
						isError: true,
						details: {},
					};
				}
			if (!params.text) {
				return {
					content: [{ type: "text", text: "Provide `text` (steering or follow-up task)." }],
					isError: true,
					details: {},
				};
			}
			if (messageNeedsReadTool(params.text) && meta.tools?.length && !meta.tools.includes("read")) {
				return {
					content: [
						{
							type: "text",
							text: "This message is too large for PTY-safe inline delivery, but the subagent cannot read the required temporary file. Add `read` to its tool allowlist or shorten the message.",
						},
					],
					isError: true,
					details: {},
				};
			}
			let mode = params.mode ?? "auto";
			if (mode === "auto" || mode === "task") {
				// A prompt sent while the current run is streaming can queue behind that
				// run while immediately replacing our per-task offsets and budget state.
				// Establish idleness before every new task; auto safely falls back to
				// steering when state is unknown, while an explicit task fails closed.
				const gs = await sendRpc(params.id, { type: "get_state" });
				let streaming: boolean | undefined;
				if (!("error" in gs)) {
					const r = await rpcResponse(params.id, gs.offset, "get_state", "10s");
					if (r.ok) streaming = Boolean((r.data as { isStreaming?: boolean })?.isStreaming);
				}
				let currentTaskDone: boolean | undefined;
				try {
					currentTaskDone = taskProgressOf(params.id).progress.done;
				} catch {
					/* fail closed below rather than replacing unknown task state */
				}
				const resolved = resolveSubagentSendMode(mode, streaming, currentTaskDone);
				if ("error" in resolved) {
					return {
						content: [{
							type: "text",
							text: resolved.error === "busy"
								? `Subagent ${params.id} is still streaming; use mode \"steer\" or wait for the current task to settle before starting another task.`
								: resolved.error === "unsettled"
									? `Subagent ${params.id} has not settled its current task (it may be parked on a background process); wait for completion before starting another task.`
									: `Could not verify that subagent ${params.id} is idle and settled; retry with mode \"task\" after checking its state.`,
						}],
						isError: true,
						details: { mode: "task" },
					};
				}
				mode = resolved.mode;
			}
			const deliveryCleanupAfter =
				mode === "steer"
					? (() => {
							try {
								return taskProgressOf(params.id).progress.agentEnds + 1;
							} catch {
								return 1;
							}
						})()
					: 1;
			const delivery = deliverableMessage(
				mode === "steer" ? "steering message" : "task",
				params.text,
			);
			const cmd =
				mode === "steer"
					? { type: "steer", message: delivery.message }
					: { type: "prompt", message: delivery.message };
			const sent = await sendRpc(params.id, cmd);
			if ("error" in sent) {
				discardDelivery(delivery);
				return {
					content: [{ type: "text", text: sent.error }],
					isError: true,
					details: {},
				};
			}
			const resp = await rpcResponse(params.id, sent.offset, cmd.type, "15s");
			if (!resp.ok) {
				discardDelivery(delivery);
				return {
					content: [{ type: "text", text: `${cmd.type} was not accepted: ${resp.error}` }],
					isError: true,
					details: { mode },
				};
			}
			if (mode === "task") {
				// New task → new bookkeeping window, so check/wait track THIS task.
				writeMeta(params.id, {
					kind: "subagent",
					name: meta?.name,
					description: meta?.description,
					launchCommand: meta?.launchCommand,
					reapAfter: meta?.reapAfter,
					startedAt: meta?.startedAt,
					cwd: meta?.cwd,
					task: params.text,
					// Start after the prompt-acceptance response. This excludes a
					// preceding run that settled between `send` and RPC acceptance.
					promptOffset: resp.offset,
					model: meta?.model,
					tools: meta?.tools,
					messageTempDirs: delivery.tempDir
						? [{ dir: delivery.tempDir, afterAgentEnd: deliveryCleanupAfter }]
						: undefined,
					depth: meta?.depth,
					maxDepth: meta?.maxDepth,
					budget: meta?.budget,
					// Each follow-up task receives fresh budget and usage-accounting windows.
					budgetWarnedAt: undefined,
					budgetWarningReason: undefined,
					budgetExceededAt: undefined,
					budgetReason: undefined,
					budgetKilled: undefined,
					usageReportedOffset: undefined,
				});
			} else if (delivery.tempDir && meta) {
				writeMeta(params.id, {
					...meta,
					messageTempDirs: [
						...(meta.messageTempDirs ?? []),
						{ dir: delivery.tempDir, afterAgentEnd: deliveryCleanupAfter },
					],
				});
			}
			return {
				content: [
					{
						type: "text",
						text:
							mode === "steer"
								? `Steering queued for ${params.id} (delivered between turns; a babysit_wait it is blocked in returns early).`
								: `New task started on ${params.id} — wait for it with babysit_wait.`,
					},
				],
				details: { mode, kind: "subagent" },
			};
			});
		},
	});

	// ----- babysit_wait -------------------------------------------------------
	registerTool({
		name: "babysit_wait",
		label: "Babysit: wait",
		description:
			"Block until babysit session(s) finish, then return the result. A process finishes " +
			"when it EXITS (or, with `expect`, as soon as a regex appears in its output — e.g. wait " +
			"for 'listening on' before hitting a dev server). A subagent finishes when its current " +
			"TASK completes (the worker remains reusable only during its configured idle grace). Pass `id` for one session, or " +
			"`ids` + `mode`: 'all' (default) waits for every one, 'any' returns on the FIRST finisher. " +
			"Multi-session results are capped at the inline-output limit (8 KB by default); use `maxBytes` " +
			"to opt into a larger result up to 24 KB. " +
			"If a steering message is queued for you while waiting, the wait returns early so the steering " +
			"is delivered; the waited-on sessions keep running. " +
			"Prefer ending your turn over babysit_wait when a process result is not needed this turn — " +
			"the exit notification will resume you.",
		promptSnippet: "Block until session(s) finish — process exit / output pattern / subagent task done",
		parameters: Type.Object({
			description: descriptionSchema,
			id: Type.Optional(Type.String({ description: "Session id (single wait)." })),
			ids: Type.Optional(
				Type.Array(Type.String(), {
					maxItems: MAX_MULTI_WAIT_SESSIONS,
					description: `Session ids for a multi-wait (use with mode; maximum ${MAX_MULTI_WAIT_SESSIONS}, no duplicates).`,
				}),
			),
			mode: Type.Optional(
				StringEnum(["all", "any"] as const, {
					description: "Multi-wait mode: 'all' (default) or 'any' (first to finish wins).",
				}),
			),
			timeout: Type.Optional(
				Type.String({ description: "Give up after this long (e.g. 5m). Default: wait indefinitely." }),
			),
			expect: Type.Optional(
				Type.String({
					description:
						"Process only: return as soon as this regex appears in the output (readiness marker) instead of waiting for exit.",
				}),
			),
			maxBytes: Type.Optional(
				Type.Integer({
					minimum: 1_000,
					maximum: ANSWER_MAX_BYTES,
					description:
						"Multi-session result cap in bytes. Defaults to PI_BABYSIT_INLINE_OUTPUT_MAX_BYTES (8 KB).",
				}),
			),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			await requireBabysit();
			const ids = params.ids?.length ? params.ids : params.id ? [params.id] : [];
			if (ids.length === 0) {
				return {
					content: [{ type: "text", text: "Provide `id` or a non-empty `ids` array." }],
					isError: true,
					details: {},
				};
			}
			if (ids.length > MAX_MULTI_WAIT_SESSIONS) {
				return {
					content: [{ type: "text", text: `Multi-wait supports at most ${MAX_MULTI_WAIT_SESSIONS} sessions.` }],
					isError: true,
					details: {},
				};
			}
			if (new Set(ids).size !== ids.length) {
				return {
					content: [{ type: "text", text: "Multi-wait session ids must be unique." }],
					isError: true,
					details: {},
				};
			}
			const limitMs = parseDurMs(params.timeout);
			const multiResultMaxBytes = params.maxBytes ?? INLINE_OUTPUT_MAX_BYTES;
			if (params.timeout !== undefined && limitMs === null) {
				throw new Error(
					`Invalid timeout ${JSON.stringify(params.timeout)}; use an integer with ms, s, m, or h (for example "90s" or "5m").`,
				);
			}

			// Steering is delivered only after this tool call returns. Cancel only our
			// waiters when steering is queued; the waited-on sessions keep running and
			// process notifications are re-armed by the abandoned wait reservation.
			const interruption = interruptOnSteering(signal, () => steering.pending(ctx));
			try {
				const waitSignal = interruption.signal;
				const steeringInterrupted = (outcome: WaitOutcome) =>
					outcome.kind === "interrupted" && interruption.steered() && !signal?.aborted;
				const settleSteered = async (outcome: WaitOutcome) =>
					steeringInterrupted(outcome) ? probeAfterSteering(outcome, signal, params.expect) : outcome;

				if (ids.length === 1) {
					const r = await settleSteered(await waitFor(ids[0], limitMs, waitSignal, params.expect));
					if (steeringInterrupted(r)) {
						return {
							content: [{ type: "text" as const, text: steeringInterruptedWaitText([r.id]) }],
							isError: false,
							details: {
								status: r.status,
								progress: r.progress,
								timedOut: false,
								interrupted: true,
								steeringPending: true,
								completions: [],
							},
						};
					}
					collectSubagentOutcome(r);
					const usage = claimOutcomeUsage(r);
					return {
						content: [{ type: "text", text: r.text }],
						isError: !r.ok,
						usage,
						details: {
							status: r.status,
							progress: r.progress,
							timedOut: r.kind === "timeout",
							interrupted: r.kind === "interrupted",
							completions: timedWaitCompletions([r]),
						},
					};
				}

				if ((params.mode ?? "all") === "all") {
					// Parallel waits; report every result in input order.
					const results = await Promise.all(
						ids.map(async (i) => settleSteered(await waitFor(i, limitMs, waitSignal, params.expect))),
					);
					// Sessions that finished before the steering arrived are still reported
					// and collected; only the unfinished ones are left to keep running.
					const stillRunning = results.filter(steeringInterrupted).map((r) => r.id);
					const ok = results.every((r) => r.ok || steeringInterrupted(r));
					results.forEach(collectSubagentOutcome);
					const usage = sumNestedUsage(results.map(claimOutcomeUsage));
					const body = results
						.map((result) =>
							steeringInterrupted(result)
								? `── ${result.id} [still running] ──\nNot waited further: a steering message is pending.`
								: `── ${result.id} [${result.kind}] ──\n${result.text}`,
						)
						.join("\n\n");
					return {
						content: [
							{
								type: "text" as const,
								text: clipMultiWaitResult(
									(stillRunning.length ? `${steeringInterruptedWaitText(stillRunning)}\n\n` : "") + body,
									multiResultMaxBytes,
								),
							},
						],
						isError: !ok,
						usage,
						details: {
							results: results.map((r) => ({ id: r.id, kind: r.kind, ok: r.ok })),
							...(stillRunning.length ? { steeringPending: true } : {}),
							completions: timedWaitCompletions(results),
						},
					};
				}

				// mode "any": race the waits, then cancel the losers (their sessions keep
				// running — only OUR blocked `expect`/`wait` children are cancelled).
				const ctrl = new AbortController();
				const onOuterAbort = () => ctrl.abort();
				if (waitSignal.aborted) ctrl.abort();
				else waitSignal.addEventListener("abort", onOuterAbort, { once: true });
				try {
					const waits = ids.map((i) => waitFor(i, limitMs, ctrl.signal, params.expect));
					let first = await Promise.race(waits);
					if (steeringInterrupted(first)) {
						// Every waiter was cancelled together. Report the first session that
						// had already finished; probe sequentially so no other completion
						// is claimed without being reported.
						for (const wait of waits) {
							const settled = await settleSteered(await wait);
							if (!steeringInterrupted(settled)) {
								first = settled;
								break;
							}
						}
					}
					if (steeringInterrupted(first)) {
						return {
							content: [{ type: "text" as const, text: steeringInterruptedWaitText(ids) }],
							isError: false,
							details: { remaining: ids, steeringPending: true, completions: [] },
						};
					}
					const others = ids.filter((i) => i !== first.id);
					collectSubagentOutcome(first);
					const usage = claimOutcomeUsage(first);
					return {
						content: [
							{
								type: "text",
								text: clipMultiWaitResult(
									`First to finish: ${first.id} [${first.kind}]` +
										(others.length ? ` — still waiting-able: ${others.join(", ")}` : "") +
										`\n\n${first.text}`,
									multiResultMaxBytes,
								),
							},
						],
						isError: !first.ok,
						usage,
						details: {
							first: { id: first.id, kind: first.kind, ok: first.ok },
							remaining: others,
							completions: timedWaitCompletions([first]),
						},
					};
				} finally {
					ctrl.abort();
					waitSignal.removeEventListener("abort", onOuterAbort);
				}
			} finally {
				interruption.dispose();
			}
		},
		renderResult(result, { expanded }, theme) {
			const { completions = [] } = (result.details ?? {}) as { completions?: ReturnType<typeof timedWaitCompletions> };
			const content = result.content.map((item) => item.type === "text" ? item.text : "").join("\n");
			const labels = completions.map(({ id, status, runtime }) => `${id}  ${renderTimedStatus(status, runtime, theme)}`).join("\n");
			if (!expanded && labels) return new Text(labels, 0, 0);
			const lines = content.split("\n");
			const preview = expanded || lines.length <= 5 ? content : `${lines.slice(0, 5).join("\n")}\n… (${lines.length - 5} more lines)`;
			return new Text([labels, preview && theme.fg("toolOutput", preview)].filter(Boolean).join("\n"), 0, 0);
		},
	});

	// ----- babysit_kill -------------------------------------------------------
	registerTool({
		name: "babysit_kill",
		label: "Babysit: kill",
		description: "Terminate a babysit session (process or subagent).",
		promptSnippet: "Terminate a babysit session",
		parameters: Type.Object({
			description: descriptionSchema,
			id: Type.String({ description: "Session id." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			await requireBabysit();
			// Prevent the exit poller racing a requested kill, but restore delivery
			// on every failure. Permanent suppression happens only after terminal
			// state is independently confirmed.
			pauseNotify(params.id);
			const fail = async (message: string, status?: BsSession | null) => {
				resumeNotify(params.id);
				await refreshWidget(ctx);
				return {
					content: [{ type: "text" as const, text: message }],
					isError: true,
					details: { id: params.id, status: status?.state, logPath: logPath(params.id) },
				};
			};

			const r = await bs(["kill", "-s", params.id, "--json"]);
			const backendError = r.code !== 0
				? (r.stderr || r.stdout || "kill failed").trim()
				: validateKillResponse(r.stdout);
			// A backend can report an escalation error after the child has already
			// reached a persisted terminal state. Reconcile against authoritative
			// state before deciding whether to restore completion notifications.
			const status = await awaitConfirmedTermination(params.id);
			const confirmation = resolveKillConfirmation(params.id, backendError, status?.state);
			if (!confirmation.confirmed) return fail(confirmation.error, status);
			if (!status) return fail(`Kill could not be verified: session ${params.id} disappeared.`);

			suppressNotify(params.id, "kill");
			await refreshWidget(ctx);
			const text = status.state === "dead"
				? `${params.id} has no live babysit worker (dead${status.host && status.note ? `: ${status.note}` : ""}); nothing left to kill. ` +
					"It is no longer tracked as running and will not send a completion notification. " +
					"If its command could have outlived the worker, check the host's process list."
				: `Killed ${params.id} (confirmed ${status.state}).` +
					(confirmation.warning ? ` Backend warning after termination: ${confirmation.warning}` : "");
			return {
				content: [{ type: "text", text }],
				details: {
					id: params.id,
					status: status.state,
					exitCode: status.exit_code,
					logPath: logPath(params.id),
					backendWarning: confirmation.warning,
				},
			};
		},
	});

	const pickSession = async (ctx: ExtensionContext): Promise<BsSession | undefined> => {
		if (!(await babysitAvailable())) {
			ctx.ui.notify(babysitPreflightError ?? INSTALL_HINT, "error");
			return;
		}
		const sessions = (await listSessions()).sessions.sort((a, b) =>
			a.state === b.state ? 0 : a.state === "running" ? -1 : 1,
		);
		if (sessions.length === 0) {
			ctx.ui.notify("No babysit sessions.", "info");
			return;
		}
		const labels = sessions.map((s) => {
			const meta = readMeta(s.id);
			const kind = kindOf(s.id);
			const icon = s.state === "running" ? "⏳" : s.exit_code === 0 ? "✓" : "✗";
			const ec = s.exit_code != null ? ` exit=${s.exit_code}` : "";
			const flag = s.note ? " ⚑" : "";
			const what = escapeCommandForDisplay(sessionPreview(meta).replace(/\s+/g, " ").trim());
			const preview = what.length > 60 ? `${what.slice(0, 57)}…` : what;
			return `${icon} ${s.id}${flag} [${kind}] ${s.state}${ec}${preview ? `  — ${preview}` : ""}`;
		});
		const choice = await ctx.ui.select("Babysit sessions:", labels);
		if (!choice) return;
		return sessions[labels.indexOf(choice)];
	};

	// Human escape hatch for a tracked remote session whose host can no longer
	// answer (renamed alias, decommissioned machine). kill cannot verify such a
	// session, so it would otherwise stay "running · status unknown" forever.
	// Only local tracking is dropped; the remote worker, if any, is untouched.
	const forgetRemoteSession = async (id: string, ctx: ExtensionContext): Promise<void> => {
		if (!id || /[\\/]/.test(id) || id === "." || id === "..") {
			ctx.ui.notify("Usage: /babysit forget <id>", "error");
			return;
		}
		const meta = readMeta(id);
		if (!meta?.host || !meta.remoteId) {
			ctx.ui.notify(
				`${id} is not a tracked remote session. Use babysit_kill for local sessions.`,
				"error",
			);
			return;
		}
		const lookup = await lookupStatus(id);
		if (!lookup.error && lookup.session?.state === "running") {
			ctx.ui.notify(`${id} is running on ${meta.host}; kill it with babysit_kill instead.`, "error");
			return;
		}
		const status = lookup.error ? `unknown (${lookup.error})` : (lookup.session?.state ?? "not found");
		const remoteKill = `${shq(BABYSIT_BIN)} --host ${shq(meta.host)} kill -s ${shq(meta.remoteId)}`;
		const confirmed = await ctx.ui.confirm(
			"Forget remote babysit session?",
			`${id} on ${meta.host} (remote worker ${meta.remoteId})\nStatus: ${status}\n` +
				"Only local tracking is removed; a remote worker that still exists is NOT killed.",
		);
		if (!confirmed) return;
		try {
			removeMeta(id);
		} catch (error) {
			ctx.ui.notify(`Could not forget ${id}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		settledSessionIds.delete(id);
		pendingRemoteStarts.delete(id);
		await refreshWidget(ctx);
		ctx.ui.notify(`Forgot ${id}. If the remote worker may still exist, run: ${remoteKill}`, "info");
	};

	// ----- /babysit -----------------------------------------------------------
	// Arrow up/down picker over all sessions (like /stash). Renders an INLINE
	// snapshot (no tmux): running process → current rendered screen + recent
	// output + a copy-paste `babysit attach` take-over hint; running subagent →
	// read-only progress; finished → summary. Re-run to refresh.
	pi.registerCommand("babysit", {
		description: "Pick a session to inspect; /babysit gc [days] removes old terminal roots; /babysit forget <id> drops an unreachable remote session",
		handler: async (args, ctx) => {
			const command = args.trim();
			if (command === "gc" || command.startsWith("gc ")) {
				const daysText = command.slice(2).trim();
				const days = daysText ? Number(daysText) : 14;
				if (!Number.isFinite(days) || days <= 0) {
					ctx.ui.notify("Usage: /babysit gc [positive retention days]", "error");
					return;
				}
				const options = {
					rootBase: ROOT_BASE,
					currentRoot: ROOT,
					olderThanMs: days * 86_400_000,
				};
				const preview = await runGcWorker({ ...options, dryRun: true });
				if (preview.candidates.length === 0) {
					ctx.ui.notify(
						`No terminal pi-babysit roots older than ${days} days are safe to remove.`,
						"info",
					);
					return;
				}
				const confirmed = await ctx.ui.confirm(
					"Remove old pi-babysit roots?",
					`${preview.candidates.length} roots · ${preview.bytes} bytes · older than ${days} days\n` +
						"Running supervisors and the current Pi session are excluded.",
				);
				if (!confirmed) return;
				const removed = await runGcWorker({ ...options, dryRun: false });
				ctx.ui.notify(
					`Removed ${removed.deleted.length} pi-babysit roots (${removed.bytes} bytes).`,
					"info",
				);
				return;
			}
			if (command === "forget" || command.startsWith("forget ")) {
				await forgetRemoteSession(command.slice("forget".length).trim(), ctx);
				return;
			}
			if (command) {
				ctx.ui.notify("Usage: /babysit, /babysit gc [days], or /babysit forget <id>", "error");
				return;
			}
			const picked = await pickSession(ctx);
			if (!picked) return;
			const kind = kindOf(picked.id);
			const elapsed = picked.state === "running" ? elapsedOf(picked.id) : null;
			const elapsedSuffix = elapsed ? ` ${elapsed}` : "";

			// Inline snapshot (running) or summary (finished) — no tmux window.
			if (kind === "subagent") {
				// Parse the RPC event stream and show the final answer, not raw JSONL.
				const prog = taskProgressOf(picked.id).progress;
				const stats =
					`turns=${prog.turns} calls=${prog.modelCalls} tools=${prog.toolCallCount}` +
					(prog.tokens != null ? ` ctx=${prog.tokens}` : "") +
					(prog.modelCalls > 0 ? ` usage=${prog.usageTokens} $${prog.cost.toFixed(4)}` : "");
				const body =
					(prog.finalText.trim() ||
						prog.errorMsg ||
						`(no structured output; full log: ${logPath(picked.id)})`) +
					(picked.state === "running"
						? "\n\n_Live subagent (read-only). Re-run `/babysit` to refresh this snapshot._"
						: "") +
					`\n\n**Log command**\n\`\`\`sh\n${sessionCliCommand(picked.id, "log")}\n\`\`\``;
				const title =
					`${picked.id} ${picked.state}${elapsedSuffix}` +
					(picked.exit_code != null ? ` (exit=${picked.exit_code})` : "") +
					`  ${stats}`;
				const status: DisplayStatus = prog.errorMsg
					? "failed"
					: prog.running || prog.waitingOnProcess
						? "running"
						: prog.done
							? "idle"
							: picked.exit_code === 0
								? "success"
								: "terminated";
				if (ctx.hasUI) {
					pi.sendMessage({
						customType: "pi-babysit-result",
						content: title,
						display: true,
						details: { title, body, status },
					});
				} else {
					ctx.ui.notify(`${title}\n\n${body}`, "info");
				}
			} else {
				const meta = readMeta(picked.id);
				const running = picked.state === "running";
				// For a LIVE process show the CURRENT rendered screen (TUIs redraw in
				// place, so the raw stream isn't representative); for a finished one
				// the recorded tail is enough.
				const screenResult = running ? await bs(["screenshot", "-s", picked.id, "--trim"]) : undefined;
				const screen = screenResult ? screenResult.code === 0 ? screenResult.stdout.trimEnd() : `Screen unavailable: ${screenResult.stderr || screenResult.stdout}` : "";
				const tailResult = await readSessionLog(picked.id, 30);
				const tail = tailResult.code === 0 ? tailResult.stdout.trimEnd() : `Output unavailable: ${tailResult.stderr || tailResult.stdout}`;
				const title =
					`${picked.id}${meta?.host ? ` @${meta.host}` : ""} ${picked.transportError ? "unknown" : picked.state}${elapsedSuffix}` +
					(picked.exit_code != null ? ` (exit=${picked.exit_code})` : "");
				const body =
					(meta?.command ? `\`${meta.command}\`\n\n` : "") +
					(screen ? `**screen**\n\`\`\`\n${screen}\n\`\`\`\n\n` : "") +
					(tail
						? `**recent output**\n\`\`\`\n${tail}\n\`\`\``
						: screen
							? ""
							: "(no output)") +
					(running
						? `\n\n_Take over in your own terminal:_ \`${attachCmd(picked.id)}\` _(detach: Ctrl-\\ Ctrl-\\)._ Re-run \`/babysit\` to refresh this snapshot.`
						: "") +
					`\n\n**Log command**\n\`\`\`sh\n${sessionCliCommand(picked.id, "log")}\n\`\`\``;
				const status: DisplayStatus = running
					? "running"
					: picked.exit_code === 0
						? "success"
						: picked.state === "dead" || picked.exit_code == null
							? "terminated"
							: "failed";
				if (ctx.hasUI) {
					pi.sendMessage({
						customType: "pi-babysit-result",
						content: title,
						display: true,
						details: { title, body, status },
					});
				} else {
					ctx.ui.notify(`${title}\n\n${body}`, "info");
				}
			}
		},
	});
}

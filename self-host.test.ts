import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import {
	REMOTE_TIMEOUT_GRACE_MS,
	remoteTimeoutElapsed,
	sshConfigTargetsLocalMachine,
	sshFailedBeforeSession,
	type LocalIdentity,
} from "./index.ts";

const local: LocalIdentity = { user: "me", hostnames: ["box.example.internal", "box", "localhost"], addresses: ["10.0.0.5", "127.0.0.1", "::1"] };
const config = (lines: Record<string, string>) => Object.entries(lines).map(([key, value]) => `${key} ${value}`).join("\n");

test("ssh -G output identifies this machine conservatively", () => {
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "box", port: "22" }), local)).toBe(true);
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "BOX.example.internal", port: "22" }), local)).toBe(true);
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "10.0.0.5", port: "22", proxyjump: "none" }), local)).toBe(true);
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "[::1]", port: "22" }), local)).toBe(true);
	// Another machine, another account, a tunnel port, or a proxy hop is never self.
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "other", port: "22" }), local)).toBe(false);
	expect(sshConfigTargetsLocalMachine(config({ user: "root", hostname: "box", port: "22" }), local)).toBe(false);
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "localhost", port: "2222" }), local)).toBe(false);
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "box", port: "22", proxyjump: "bastion" }), local)).toBe(false);
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "box", port: "22", proxycommand: "nc %h %p" }), local)).toBe(false);
	// A shared short name on another domain is not this machine.
	expect(sshConfigTargetsLocalMachine(config({ user: "me", hostname: "box.other.example", port: "22" }), local)).toBe(false);
	expect(sshConfigTargetsLocalMachine("", local)).toBe(false);
});

test("only pre-session SSH failures prove a launch never started", () => {
	const unknown = "Error: remote run outcome is unknown for session `pi-x`; check with `babysit --host t4 status -s pi-x`\n";
	expect(sshFailedBeforeSession(`${unknown}yusuke@yusuke-t4: Permission denied (publickey).`)).toBe(true);
	expect(sshFailedBeforeSession(`${unknown}ssh: Could not resolve hostname nope: Name or service not known`)).toBe(true);
	expect(sshFailedBeforeSession(`${unknown}ssh: connect to host 10.0.0.9 port 22: Connection refused`)).toBe(true);
	expect(sshFailedBeforeSession(`${unknown}Host key verification failed.`)).toBe(true);
	// A dropped connection or remote error may have happened after the command was sent.
	expect(sshFailedBeforeSession(`${unknown}Connection to t4 closed by remote host.`)).toBe(false);
	expect(sshFailedBeforeSession(`${unknown}client_loop: send disconnect: Broken pipe`)).toBe(false);
	expect(sshFailedBeforeSession("lost launch reply")).toBe(false);
});

test("a remote timeout bounds how long an unreachable worker can run", () => {
	const startedAt = 1_000_000;
	expect(remoteTimeoutElapsed({ startedAt, timeoutMs: 60_000 }, startedAt + 60_000 + REMOTE_TIMEOUT_GRACE_MS)).toBe(false);
	expect(remoteTimeoutElapsed({ startedAt, timeoutMs: 60_000 }, startedAt + 60_001 + REMOTE_TIMEOUT_GRACE_MS)).toBe(true);
	// Unbounded (`timeout: none`) and legacy metadata never resolve this way.
	expect(remoteTimeoutElapsed({ startedAt }, Number.MAX_SAFE_INTEGER)).toBe(false);
	expect(remoteTimeoutElapsed({ timeoutMs: 1 }, Number.MAX_SAFE_INTEGER)).toBe(false);
});

// Fake `ssh -G`: `selfalias` resolves to this machine as the current user;
// everything else resolves to itself (another machine).
function writeFakeSsh(dir: string): string {
	const fake = path.join(dir, "ssh");
	writeFileSync(
		fake,
		`#!/bin/sh
[ "$1" = "-G" ] || { echo "fake ssh only supports -G" >&2; exit 2; }
host="$3"
if [ "$host" = "selfalias" ]; then printf 'user %s\\nhostname %s\\nport 22\\nproxyjump none\\n' ${JSON.stringify(os.userInfo().username)} ${JSON.stringify(os.hostname())}
else printf 'user %s\\nhostname %s\\nport 22\\n' ${JSON.stringify(os.userInfo().username)} "$host"; fi
`,
		{ mode: 0o755 },
	);
	return fake;
}

function runScenario(prefix: string, fakeBabysit: string, metas: Record<string, object>, body: string): void {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	const calls = path.join(dir, "calls.jsonl");
	const fake = path.join(dir, "babysit");
	writeFileSync(
		fake,
		`#!/usr/bin/env bun
import fs from 'node:fs';
const args = process.argv.slice(2);
let host = 'local'; if (args[0] === '--host') { host = args[1]; args.splice(0, 2); }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ host, args, cwd: process.cwd(), dir: process.env.BABYSIT_DIR ?? null }) + '\\n');
if (args[0] === '--version') { console.log('babysit 0.14.8'); process.exit(0); }
${fakeBabysit}
`,
		{ mode: 0o755 },
	);
	const root = path.join(dir, "root");
	const meta = path.join(root, "fake", "meta");
	mkdirSync(meta, { recursive: true });
	for (const [id, value] of Object.entries(metas)) writeFileSync(path.join(meta, `${id}.json`), JSON.stringify(value));
	const script = path.join(dir, "scenario.ts");
	writeFileSync(
		script,
		`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import extension from ${JSON.stringify(path.join(import.meta.dir, "index.ts"))};
const tools = new Map(); const hooks = new Map(); const messages = [];
extension({registerTool:t=>tools.set(t.name,t),on:(n,h)=>hooks.set(n,h),registerCommand(){},registerMessageRenderer(){},getActiveTools:()=>[],setActiveTools(){},getThinkingLevel:()=>'low',sendMessage:m=>messages.push(m)});
let widget;
const ctx={hasUI:true,mode:'tui',ui:{notify(){},setWidget(_name,factory){widget=typeof factory==='function'?factory({requestRender(){}}):undefined;},theme:{fg:(_,s)=>s,bg:(_,s)=>s,bold:s=>s}},cwd:'/local/does-not-exist',isIdle:()=>true,sessionManager:{getSessionId:()=>'fake',getSessionFile:()=>'/tmp/s.jsonl'},model:{provider:'t',id:'t'}};
const call=async(name,args)=>{try {return await tools.get('babysit_'+name).execute('call',{description:'Verify self host '+name,...args},undefined,undefined,ctx);} catch(e){return {isError:true,content:[{text:e.message}],details:{}};}};
const callLog=()=>fs.readFileSync(${JSON.stringify(calls)},'utf8').trim().split('\\n').map(l=>JSON.parse(l));
const metaPath=id=>${JSON.stringify(meta)}+'/'+id+'.json';
const readMeta=id=>JSON.parse(fs.readFileSync(metaPath(id),'utf8'));
await hooks.get('session_start')({}, ctx);
${body}
await hooks.get('session_shutdown')({ reason: 'reload' });
console.log('self host scenario passed');
`,
	);
	try {
		const result = spawnSync(process.execPath, [script], {
			cwd: import.meta.dir,
			env: { ...process.env, PI_BABYSIT_CLI: fake, PI_BABYSIT_DIR: root, PI_BABYSIT_RETENTION_DAYS: "0", BABYSIT_SSH: writeFakeSsh(dir), BABYSIT_DIR: "/must/not/leak" },
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("self host scenario passed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("launches route self hosts locally and never track a launch SSH refused", () => {
	runScenario(
		"pi-self-launch-",
		`
if (args[0] === 'run' && host === 'local') { console.error('fake local launch refused'); process.exit(1); }
if (args[0] === 'run' && host === 'denied') { console.error('Error: remote run outcome is unknown for session x\\n' + 'me@denied: Permission denied (publickey).'); process.exit(1); }
if (args[0] === 'run' && host === 'lost') { console.error('Error: remote run outcome is unknown for session x\\nConnection to lost closed by remote host.'); process.exit(1); }
if (args[0] === 'list') { console.log('[]'); process.exit(0); }
console.error('unexpected ' + args.join(' ')); process.exit(1);
`,
		{},
		`
// The model is told which host is local.
assert(tools.get('babysit_run').parameters.properties.host.description.includes('\`' + os.hostname().split('.')[0] + '\`'));
const self = await call('run', { host: 'selfalias', name: 'self-run', command: 'pwd', continueAfterStart: true });
assert(self.isError, JSON.stringify(self));
assert(self.content[0].text.includes('"selfalias" is this machine'), JSON.stringify(self));
const launch = callLog().find(c => c.args[0] === 'run');
assert.equal(launch.host, 'local', JSON.stringify(launch));
assert.equal(fs.realpathSync(launch.cwd), fs.realpathSync(os.homedir()), 'self host keeps the login-home cwd contract');
assert(launch.dir.startsWith(process.env.PI_BABYSIT_DIR), 'self launch belongs to the Pi namespace: ' + launch.dir);
assert(!fs.existsSync(metaPath('self-run')), 'a self launch is not tracked as remote');
// SSH refused before a session existed: nothing ran, nothing stays tracked.
const denied = await call('run', { host: 'denied', name: 'denied', command: 'true', continueAfterStart: true });
assert(denied.isError && denied.content[0].text.includes('nothing was started or tracked'), JSON.stringify(denied));
assert(!fs.existsSync(metaPath('denied')));
// An ambiguous transport failure stays tracked, now with its timeout bound.
const lost = await call('run', { host: 'lost', name: 'lost', command: 'true', continueAfterStart: true });
assert(lost.isError && lost.content[0].text.includes('unverified'), JSON.stringify(lost));
assert.equal(readMeta('lost').timeoutMs, 60_000);
assert.equal(readMeta('lost').host, 'lost');
`,
	);
}, 40_000);

test("poller resolves self-host and timed-out unreachable sessions", () => {
	const now = Date.now();
	runScenario(
		"pi-self-poll-",
		`
if (host === 'beta') { console.error('ssh: connect to host beta port 22: Connection refused'); process.exit(255); }
if (args[0] === 'list') { console.log('[]'); process.exit(0); }
console.error('error: session not found'); process.exit(1);
`,
		{
			// Written by an older version that SSHed to its own machine.
			"self-legacy": { kind: "process", host: "selfalias", remoteId: "remote-self", notified: false, startedAt: now - 60_000 },
			"timed-out": { kind: "process", host: "beta", remoteId: "remote-timed-out", notified: false, startedAt: now - 300_000, timeoutMs: 60_000 },
			"still-bounded": { kind: "process", host: "beta", remoteId: "remote-bounded", notified: false, startedAt: now, timeoutMs: 3_600_000 },
			unbounded: { kind: "process", host: "beta", remoteId: "remote-unbounded", notified: false, startedAt: now - 300_000 },
		},
		`
await new Promise(r => setTimeout(r, 4_000));
const widgetText = widget ? widget.render(200).join('\\n') : '';
const log = callLog();
// The self host is queried through the local CLI against the default registry.
assert(log.some(c => c.host === 'local' && c.args[0] === 'list' && c.dir === null), JSON.stringify(log));
assert(!log.some(c => c.host === 'selfalias'), JSON.stringify(log));
assert.equal(readMeta('self-legacy').remoteTerminalState, 'dead');
assert.equal(readMeta('timed-out').remoteTerminalState, 'dead');
assert(readMeta('timed-out').remoteTerminalNote.includes('timeout has elapsed'), readMeta('timed-out').remoteTerminalNote);
assert.equal(readMeta('still-bounded').remoteTerminalState, undefined);
assert.equal(readMeta('unbounded').remoteTerminalState, undefined);
const text = JSON.stringify(messages);
assert(text.includes('self-legacy') && text.includes('timed-out'), text);
assert(!text.includes('still-bounded') && !text.includes('unbounded'), text);
assert(!widgetText.includes('self-legacy') && !widgetText.includes('timed-out'), widgetText);
assert(widgetText.includes('still-bounded') && widgetText.includes('unbounded') && widgetText.includes('status unknown'), widgetText);
`,
	);
}, 40_000);

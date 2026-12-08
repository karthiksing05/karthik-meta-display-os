import { spawn, spawnSync, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Approval, SessionInfo, TranscriptItem } from '../../shared/protocol.ts';
import { config } from './config.ts';
import { hub, state } from './hub.ts';

/**
 * Antigravity sessions (Google's agent, run from its VS Code extension) next to the Claude ones.
 *
 * Each VS Code window runs an `agy --hub` process that serves a Connect (HTTP + JSON) API on
 * 127.0.0.1, and writes its port and CSRF token to ~/.gemini/antigravity/daemon/hub_<port>.json. All hubs
 * on one machine share one conversation store, so any live hub sees every conversation. We use:
 *  - product.v1.ConversationService (documented by Antigravity itself): list, get, create.
 *  - exa.language_server_pb.LanguageServerService (internal, may change between versions): the steps
 *    of a conversation, sending a message, cancelling, and answering a step that waits for approval.
 *
 * Sources: this Mac, plus every host in AGY_SSH_HOSTS. A VS Code window connected over Remote-SSH runs
 * the extension (and so the hub) on that host: the relay reads the hub file there over SSH and tunnels
 * to its port (`ssh -N -L`). That needs SSH that logs in without a prompt (a key, or a shared
 * ControlMaster connection): see docs/SERVER.md.
 *
 * With no VS Code window open on a source, its sessions show as stopped and actions say to open one.
 */
const HOME = path.join(process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini'));
const DAEMON = path.join(HOME, 'antigravity', 'daemon');
const PROJECTS = path.join(HOME, 'config', 'projects');
const PREFIX = 'ag:';
const WINDOW = 24 * 3600_000; // conversations touched in the last day
const FIRST_STEPS = 40; // steps loaded when a conversation is first seen
const MAX_TRANSCRIPT = 60;
const LOCAL = 'local';

export const isAg = (id: string) => id.startsWith(PREFIX);
const raw = (id: string) => id.slice(PREFIX.length);

// ---------- hubs: this Mac and SSH hosts ----------

/** tunnel: the `ssh -N -L` process; with a shared ControlMaster connection it exits at once and the
 * forward lives on in the master, so `forward` + `host` let us cancel it there when we drop the hub. */
type Hub = { port: number; csrf: string; tunnel?: ChildProcess; host?: string; forward?: string };
const hubs = new Map<string, Hub>(); // source ('local' or an SSH host) → its hub
const lastLook = new Map<string, number>(); // source → when we last looked for a hub there (remote: at most every 30 s)
const sources = () => [LOCAL, ...config.agyHosts];

type HubFile = { pid?: number; httpPort?: number; csrfToken?: string };

/** The newest hub on this Mac whose process is still alive. */
function localHub(): Hub | null {
  try {
    const files = fs
      .readdirSync(DAEMON)
      .filter((f) => /^hub_\d+\.json$/.test(f))
      .map((f) => path.join(DAEMON, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const f of files) {
      const d = JSON.parse(fs.readFileSync(f, 'utf8')) as HubFile;
      if (!d.pid || !d.httpPort || !d.csrfToken) continue;
      try {
        process.kill(d.pid, 0);
      } catch {
        continue; // that window is closed
      }
      return { port: d.httpPort, csrf: d.csrfToken };
    }
  } catch {
    /* no Antigravity on this Mac */
  }
  return null;
}

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'];
/**
 * Hubs on the host, one JSON per line: from their hub files (newest first, process alive), and from your
 * own running `agy --hub` processes (Linux hosts where this version writes no hub file: the port is in
 * its arguments, the CSRF token in its environment, which only its owner can read).
 */
const REMOTE_HUBS = String.raw`for f in $(ls -t ~/.gemini/antigravity/daemon/hub_*.json 2>/dev/null); do pid=$(sed -n 's/.*"pid": *\([0-9]*\).*/\1/p' "$f"); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && { tr -d '\n' < "$f"; echo; }; done
for pid in $(pgrep -u "$(id -u)" -f 'agy --hub' 2>/dev/null); do [ -r /proc/$pid/environ ] || continue; port=$(tr '\0' '\n' < /proc/$pid/cmdline | sed -n 's/^--hub-port=//p' | head -1); tok=$(tr '\0' '\n' < /proc/$pid/environ | sed -n 's/^ANTIGRAVITY_SERVER_CSRF_TOKEN=//p' | head -1); [ -n "$port" ] && [ -n "$tok" ] && echo "{\"pid\":$pid,\"httpPort\":$port,\"csrfToken\":\"$tok\"}"; done`;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });

/** Find the hub on an SSH host and tunnel a local port to it. */
async function remoteHub(host: string): Promise<Hub | null> {
  const out = await new Promise<string>((resolve) =>
    execFile('ssh', [...SSH_OPTS, host, REMOTE_HUBS], { timeout: 20_000 }, (err, stdout, stderr) => {
      if (err) console.warn(`[antigravity] ${host}: ${(stderr || err.message).trim().split('\n').pop()}`);
      resolve(err ? '' : stdout);
    }),
  );
  const d = out
    .split('\n')
    .map((l) => {
      try {
        return JSON.parse(l) as HubFile;
      } catch {
        return null;
      }
    })
    .find((x) => x?.httpPort && x.csrfToken);
  if (!d) return null;
  const port = await freePort();
  const forward = `127.0.0.1:${port}:127.0.0.1:${d.httpPort}`;
  const tunnel = spawn('ssh', [...SSH_OPTS, '-o', 'ExitOnForwardFailure=yes', '-N', '-L', forward, host], { stdio: 'ignore' });
  tunnel.on('exit', (code) => {
    // Exit 0 = handed to a shared master connection, which now holds the forward: still fine.
    if (code !== 0 && hubs.get(host)?.tunnel === tunnel) hubs.delete(host);
  });
  // Wait for the forward to accept connections.
  for (let i = 0; i < 25; i++) {
    if (tunnel.exitCode != null && tunnel.exitCode !== 0) return null;
    const ok = await new Promise<boolean>((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => (c.destroy(), resolve(true)));
      c.on('error', () => resolve(false));
    });
    if (ok) return { port, csrf: d.csrfToken!, tunnel, host, forward };
    await new Promise((r) => setTimeout(r, 200));
  }
  tunnel.kill();
  return null;
}
/** Close a tunnel: kill its ssh, or cancel the forward on the shared master connection that holds it. */
function closeTunnel(h: Hub, sync = false) {
  if (!h.tunnel) return;
  if (h.tunnel.exitCode == null) return void h.tunnel.kill();
  if (!h.host || !h.forward) return;
  const args = [...SSH_OPTS, '-O', 'cancel', '-L', h.forward, h.host];
  if (sync) spawnSync('ssh', args, { stdio: 'ignore', timeout: 3000 });
  else execFile('ssh', args, () => {});
}
process.on('exit', () => {
  for (const h of hubs.values()) closeTunnel(h, true);
});

async function hubFor(src: string): Promise<Hub | null> {
  const known = hubs.get(src);
  if (known) return known;
  if (src !== LOCAL && Date.now() - (lastLook.get(src) ?? 0) < 30_000) return null;
  lastLook.set(src, Date.now());
  const h = src === LOCAL ? localHub() : await remoteHub(src);
  if (h) hubs.set(src, h);
  return h;
}
function dropHub(src: string) {
  const h = hubs.get(src);
  if (h) closeTunnel(h);
  hubs.delete(src);
}

const SERVICES = { conv: 'product.v1.ConversationService', ls: 'exa.language_server_pb.LanguageServerService' };

async function rpc<T = any>(src: string, svc: keyof typeof SERVICES, method: string, body: object): Promise<T> {
  const h = await hubFor(src);
  if (!h) throw new Error(`Antigravity isn't running${src === LOCAL ? '' : ` on ${src}`}: open a VS Code window with the Antigravity extension.`);
  let r: Response;
  try {
    r = await fetch(`http://127.0.0.1:${h.port}/${SERVICES[svc]}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': h.csrf },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    dropHub(src); // that hub (or tunnel) went away: look again next time
    throw new Error(`Antigravity${src === LOCAL ? '' : ` on ${src}`} didn't answer (${(e as Error).message})`);
  }
  const j = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) {
    if (r.status === 401 || r.status === 403) dropHub(src);
    throw new Error(String(j?.message ?? `HTTP ${r.status}`).replace(/\s*\(error ID: [^)]*\)/, ''));
  }
  return j as T;
}

// ---------- conversations → sessions ----------

interface Conv {
  id: string;
  annotations?: { title?: string; archived?: boolean };
  state?: { summary?: string; runState?: string; updateTime?: string };
}
interface Step {
  type?: string;
  status?: string;
  metadata?: { createdAt?: string };
  [k: string]: any;
}
interface Ag {
  src: string; // where it runs: 'local' or the SSH host
  info: SessionInfo;
  updated: number; // state.updateTime when we last read its steps
  loaded: boolean;
  from: number; // first step index not yet final (we re-read from here)
  items: Map<number, TranscriptItem>;
  waiting: Map<number, Step>; // steps waiting for the user
}
const ags = new Map<string, Ag>();
let onChange: () => void = () => {};
export const onAntigravityChange = (fn: () => void) => (onChange = fn);
export const antigravityList = () => [...ags.values()].map((a) => a.info);

const firstLine = (s: string, n = 48) => s.trim().split('\n')[0].slice(0, n);
const short = (p: string) => p.replace(/^file:\/\//, '').split('/').slice(-2).join('/');
const FINAL = new Set(['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_CANCELED', 'CORTEX_STEP_STATUS_CLEARED', 'CORTEX_STEP_STATUS_HALTED', 'CORTEX_STEP_STATUS_INTERRUPTED', 'CORTEX_STEP_STATUS_INVALID']);
const QUIET = /GENERIC|CHECKPOINT|CONFIG|MEMORY|HISTORY|EPHEMERAL|KNOWLEDGE|LINT|TASK_BOUNDARY|FINISH|CLIPBOARD|BUILD_CLEANER/;

/** `CORTEX_STEP_TYPE_RUN_COMMAND` → `runCommand` (the step's own field). */
const fieldOf = (type: string) => type.replace('CORTEX_STEP_TYPE_', '').toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());

/** One step as a line on the lens, or null for bookkeeping steps. */
function itemFor(s: Step): TranscriptItem | null {
  const type = s.type ?? '';
  const at = Date.parse(s.metadata?.createdAt ?? '') || Date.now();
  if (type.endsWith('USER_INPUT')) {
    const text = (s.userInput?.items ?? []).map((i: any) => i?.text ?? '').join('\n').trim();
    return text ? { at, role: 'you', text: text.slice(0, 2000) } : null;
  }
  if (type.endsWith('PLANNER_RESPONSE')) {
    const text = String(s.plannerResponse?.response || s.plannerResponse?.modifiedResponse || '').trim();
    return text ? { at, role: 'claude', text: text.slice(0, 2000) } : null;
  }
  if (type.endsWith('ERROR_MESSAGE')) return { at, role: 'system', text: 'error' };
  if (!type || QUIET.test(type)) return null;
  return { at, role: 'tool', text: stepTitle(s) };
}

/** "run: npm test", "view_file: src/app.ts", … */
function stepTitle(s: Step): string {
  const f = s[fieldOf(s.type ?? '')] ?? {};
  const verb = (s.type ?? '').replace('CORTEX_STEP_TYPE_', '').toLowerCase();
  if (verb === 'run_command') return `run: ${String(f.commandLine || f.proposedCommandLine || '').slice(0, 120)}`;
  const target = ['absolutePathUri', 'absoluteUri', 'filePath', 'path', 'uri', 'targetFile', 'url', 'query', 'searchQuery', 'directoryPath'].map((k) => f[k]).find((v) => typeof v === 'string' && v);
  return target ? `${verb}: ${short(String(target))}`.slice(0, 120) : verb;
}

function upsert(src: string, c: Conv): Ag {
  const id = PREFIX + c.id;
  let a = ags.get(id);
  if (!a) {
    a = {
      src, updated: 0, loaded: false, from: 0, items: new Map(), waiting: new Map(),
      info: {
        id, name: 'antigravity', repo: 'antigravity', branch: '', status: 'idle', source: 'antigravity', kind: 'code',
        startedAt: Date.now(), lastActivity: 0, activity: '', progress: null, todos: [],
        diffStat: { files: 0, added: 0, removed: 0 }, transcript: [], context: null,
        ...(src === LOCAL ? {} : { host: src }),
      },
    };
    ags.set(id, a);
  }
  a.info.name = firstLine(c.annotations?.title || c.state?.summary || a.info.name);
  return a;
}

/** Read the steps that are new or still changing, and turn them into the transcript and approvals. */
async function readSteps(a: Ag) {
  const cid = raw(a.info.id);
  if (!a.loaded) {
    const m = await rpc(a.src, 'ls', 'GetConversationMetadata', { cascadeId: cid, conversationId: cid });
    const ws: string | undefined = m.metadata?.workspaceUris?.[0];
    if (ws) {
      a.info.cwd = ws.replace(/^file:\/\//, '');
      a.info.repo = path.basename(a.info.cwd);
    }
    a.info.startedAt = Date.parse(m.metadata?.createdAt ?? '') || a.info.startedAt;
    a.from = Math.max(0, Number(m.numSteps ?? 0) - FIRST_STEPS);
    a.loaded = true;
  }
  const r = await rpc<{ steps?: Step[] }>(a.src, 'ls', 'GetCascadeTrajectorySteps', { cascadeId: cid, stepOffset: a.from });
  const steps = r.steps ?? [];
  let next = a.from;
  let settled = true;
  steps.forEach((s, k) => {
    const idx = a.from + k;
    const item = itemFor(s);
    if (item) a.items.set(idx, item);
    else a.items.delete(idx);
    if (s.status === 'CORTEX_STEP_STATUS_WAITING') a.waiting.set(idx, s);
    else a.waiting.delete(idx);
    if (settled && FINAL.has(s.status ?? '')) next = idx + 1;
    else settled = false;
  });
  a.from = next;
  const keys = [...a.items.keys()].sort((x, y) => x - y).slice(-MAX_TRANSCRIPT);
  for (const k of a.items.keys()) if (!keys.includes(k)) a.items.delete(k);
  a.info.transcript = keys.map((k) => a.items.get(k)!);
}

/** Approval cards for steps waiting on the user; drop the ones that aren't waiting any more. */
function syncApprovals(a: Ag) {
  const mine = (x: Approval) => x.sessionId === a.info.id;
  const want = new Map([...a.waiting].map(([idx, s]) => [`${a.info.id}:${idx}`, s]));
  const before = state.approvals.length;
  state.approvals = state.approvals.filter((x) => !mine(x) || want.has(x.id));
  let added = false;
  for (const [id, s] of want) {
    if (state.approvals.some((x) => x.id === id)) continue;
    const f = s[fieldOf(s.type ?? '')] ?? {};
    state.approvals.push({
      id, sessionId: a.info.id, sessionName: a.info.name, tool: (s.type ?? 'step').replace('CORTEX_STEP_TYPE_', '').toLowerCase(),
      title: stepTitle(s), detail: String(f.proposedCommandLine || f.commandLine || '').slice(0, 600), alwaysLabel: '', at: Date.now(),
    });
    added = true;
    hub.broadcast({ t: 'notify', text: `${a.info.name} needs approval`, level: 'warn', sessionId: a.info.id });
  }
  return added || state.approvals.length !== before;
}

/** One source: list its conversations and refresh the ones that changed. Returns whether anything did. */
async function pollSource(src: string): Promise<boolean> {
  let changed = false;
  const out = await rpc<{ conversations?: Conv[] }>(src, 'conv', 'ListConversations', { pageSize: 30 });
  for (const c of out.conversations ?? []) {
    const updated = Date.parse(c.state?.updateTime ?? '') || 0;
    if (Date.now() - updated > WINDOW && !ags.has(PREFIX + c.id)) continue;
    const a = upsert(src, c);
    const run = c.state?.runState ?? '';
    const running = run === 'RUN_STATE_RUNNING' || run === 'RUN_STATE_CANCELLING';
    if (running || updated !== a.updated || a.waiting.size || a.info.status === 'stopped') {
      await readSteps(a).catch((e) => console.warn(`[antigravity] steps of ${a.info.name}:`, (e as Error).message));
      a.updated = updated;
      changed = true;
    }
    const status = a.waiting.size ? 'waiting' : running ? 'running' : 'idle';
    const last = a.info.transcript[a.info.transcript.length - 1];
    const activity = a.waiting.size
      ? `needs you: ${stepTitle([...a.waiting.values()][0])}`
      : running
        ? last?.role === 'tool' ? last.text : 'working…'
        : 'your turn';
    if (status !== a.info.status || activity !== a.info.activity || updated > a.info.lastActivity) changed = true;
    a.info.status = status;
    a.info.activity = activity;
    a.info.lastActivity = Math.max(a.info.lastActivity, updated);
    if (syncApprovals(a)) changed = true;
  }
  return changed;
}

const up = new Set<string>(); // sources with a hub answering right now
let polling = false;
let busySoon = 0; // poll quickly for a while after we act
async function poll() {
  if (polling) return;
  polling = true;
  let changed = false;
  try {
    for (const src of sources()) {
      try {
        if (await pollSource(src)) changed = true;
        up.add(src);
      } catch (e) {
        if (!up.delete(src)) continue; // was already down: nothing to update
        for (const a of ags.values()) if (a.src === src) (a.info.status = 'stopped'), (a.info.activity = `Antigravity is closed${src === LOCAL ? '' : ` on ${src}`} · open VS Code`);
        const gone = new Set([...ags.values()].filter((a) => a.src === src).map((a) => a.info.id));
        state.approvals = state.approvals.filter((x) => !gone.has(x.sessionId));
        changed = true;
        console.warn('[antigravity]', (e as Error).message);
      }
    }
    if (state.integrations.antigravity !== up.size > 0) (state.integrations.antigravity = up.size > 0), (changed = true);
  } finally {
    polling = false;
  }
  if (changed) onChange();
}

/** Poll every 3 s while something runs (or we just acted), else every 8 s. */
export function startAntigravity() {
  if (config.demo) return;
  const tick = async () => {
    await poll();
    const busy = [...ags.values()].some((a) => a.info.status === 'running' || a.info.status === 'waiting') || Date.now() < busySoon;
    setTimeout(tick, busy ? 3000 : 8000);
  };
  void tick();
}
const kick = () => {
  busySoon = Date.now() + 30_000;
  setTimeout(() => void poll(), 800);
};

// ---------- actions from the lens ----------

const srcOf = (id: string) => ags.get(id)?.src ?? LOCAL;

export async function antigravitySend(id: string, text: string) {
  const a = ags.get(id);
  await rpc(srcOf(id), 'ls', 'SendUserCascadeMessage', { cascadeId: raw(id), items: [{ text }] });
  if (a) (a.info.status = 'running'), (a.info.activity = 'working…'), onChange();
  kick();
}

export async function antigravityStop(id: string) {
  await rpc(srcOf(id), 'ls', 'CancelCascadeInvocation', { cascadeId: raw(id) });
  kick();
}

/** An Antigravity project whose folder is this one, if there is one (so the conversation runs there). */
function projectFor(dir: string): string | undefined {
  try {
    for (const f of fs.readdirSync(PROJECTS)) {
      const p = JSON.parse(fs.readFileSync(path.join(PROJECTS, f), 'utf8'));
      const folders: string[] = (p?.projectResources?.resources ?? []).map((r: any) => String(r?.folderUri ?? '').replace(/^file:\/\//, '').replace(/\/$/, ''));
      if (folders.includes(dir.replace(/\/$/, ''))) return p.id;
    }
  } catch {
    /* no projects */
  }
  return undefined;
}

/** A new Antigravity conversation on this Mac; in `repo` (relative to REPOS_DIR) when given. Returns its session id. */
export async function antigravityStart(repo: string, prompt: string): Promise<string> {
  const dir = repo ? path.join(config.reposDir, repo) : '';
  const projectId = dir ? projectFor(dir) : undefined;
  // Without a matching Antigravity project the conversation has no folder of its own: tell it which.
  const text = dir && !projectId ? `Work in the folder ${dir}.\n\n${prompt}` : prompt;
  const out = await rpc<{ conversation?: Conv }>(LOCAL, 'conv', 'CreateConversation', { prompt: [{ text }], ...(projectId ? { projectId } : {}) });
  const c = out.conversation;
  if (!c?.id) throw new Error("Antigravity didn't create the conversation");
  const a = upsert(LOCAL, c);
  a.info.status = 'running';
  a.info.activity = 'starting';
  a.info.lastActivity = Date.now();
  if (dir) (a.info.cwd = dir), (a.info.repo = path.basename(dir));
  onChange();
  kick();
  return a.info.id;
}

/**
 * Answer a step waiting for approval. Run-command steps use the shape Antigravity's own panel sends;
 * for anything else (or if this version of Antigravity refuses it) the lens says to answer in VS Code.
 */
export async function antigravityDecide(approvalId: string, decision: 'allow' | 'deny' | 'always') {
  const cut = approvalId.lastIndexOf(':');
  const id = approvalId.slice(0, cut);
  const idx = Number(approvalId.slice(cut + 1));
  const a = ags.get(id);
  const s = a?.waiting.get(idx);
  if (!a || !s) return;
  const cid = raw(id);
  const confirm = decision !== 'deny';
  try {
    if (!s.type?.endsWith('RUN_COMMAND')) throw new Error('not a command');
    const m = await rpc(a.src, 'ls', 'GetConversationMetadata', { cascadeId: cid, conversationId: cid });
    const cmd = String(s.runCommand?.proposedCommandLine || s.runCommand?.commandLine || '');
    await rpc(a.src, 'ls', 'HandleCascadeUserInteraction', {
      cascadeId: cid,
      interaction: { trajectoryId: m.trajectoryId, stepIndex: idx, runCommand: { confirm, proposedCommandLine: cmd, submittedCommandLine: cmd } },
    });
  } catch (e) {
    throw new Error(`Answer this one in VS Code (${(e as Error).message})`);
  }
  a.waiting.delete(idx);
  syncApprovals(a);
  onChange();
  kick();
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Approval, SessionInfo, TranscriptItem } from '../../shared/protocol.ts';
import { config } from './config.ts';
import { hub, state } from './hub.ts';

/**
 * Antigravity sessions (Google's agent, run from its VS Code extension) next to the Claude ones.
 *
 * Each VS Code window runs an `agy --hub` process that serves a local Connect (HTTP + JSON) API, and
 * writes its port and CSRF token to ~/.gemini/antigravity/daemon/hub_<port>.json. All hubs share one
 * conversation store, so any live hub sees every conversation. We use:
 *  - product.v1.ConversationService (documented by Antigravity itself): list, get, create.
 *  - exa.language_server_pb.LanguageServerService (internal, may change between versions): the steps
 *    of a conversation, sending a message, cancelling, and answering a step that waits for approval.
 *
 * Nothing here works while no VS Code window with Antigravity is open: the list keeps the last known
 * sessions (as stopped) and actions say to open VS Code.
 */
const HOME = path.join(process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini'));
const DAEMON = path.join(HOME, 'antigravity', 'daemon');
const PROJECTS = path.join(HOME, 'config', 'projects');
const PREFIX = 'ag:';
const WINDOW = 24 * 3600_000; // conversations touched in the last day
const FIRST_STEPS = 40; // steps loaded when a conversation is first seen
const MAX_TRANSCRIPT = 60;

export const isAg = (id: string) => id.startsWith(PREFIX);
const raw = (id: string) => id.slice(PREFIX.length);

// ---------- talking to a hub ----------

type Hub = { port: number; csrf: string };
let current: Hub | null = null;

/** The newest hub whose process is still alive. */
function findHub(): Hub | null {
  try {
    const files = fs
      .readdirSync(DAEMON)
      .filter((f) => /^hub_\d+\.json$/.test(f))
      .map((f) => path.join(DAEMON, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const f of files) {
      const d = JSON.parse(fs.readFileSync(f, 'utf8')) as { pid?: number; httpPort?: number; csrfToken?: string };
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

const SERVICES = { conv: 'product.v1.ConversationService', ls: 'exa.language_server_pb.LanguageServerService' };

async function rpc<T = any>(svc: keyof typeof SERVICES, method: string, body: object): Promise<T> {
  current ??= findHub();
  if (!current) throw new Error("Antigravity isn't running: open a VS Code window with the Antigravity extension.");
  let r: Response;
  try {
    r = await fetch(`http://127.0.0.1:${current.port}/${SERVICES[svc]}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': current.csrf },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    current = null; // that hub went away: look again next time
    throw new Error(`Antigravity didn't answer (${(e as Error).message})`);
  }
  const j = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) {
    if (r.status === 401 || r.status === 403) current = null;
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

function upsert(c: Conv): Ag {
  const id = PREFIX + c.id;
  let a = ags.get(id);
  if (!a) {
    a = {
      updated: 0, loaded: false, from: 0, items: new Map(), waiting: new Map(),
      info: {
        id, name: 'antigravity', repo: 'antigravity', branch: '', status: 'idle', source: 'antigravity', kind: 'code',
        startedAt: Date.now(), lastActivity: 0, activity: '', progress: null, todos: [],
        diffStat: { files: 0, added: 0, removed: 0 }, transcript: [], context: null,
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
    const m = await rpc('ls', 'GetConversationMetadata', { cascadeId: cid, conversationId: cid });
    const ws: string | undefined = m.metadata?.workspaceUris?.[0];
    if (ws) {
      a.info.cwd = ws.replace(/^file:\/\//, '');
      a.info.repo = path.basename(a.info.cwd);
    }
    a.info.startedAt = Date.parse(m.metadata?.createdAt ?? '') || a.info.startedAt;
    a.from = Math.max(0, Number(m.numSteps ?? 0) - FIRST_STEPS);
    a.loaded = true;
  }
  const r = await rpc<{ steps?: Step[] }>('ls', 'GetCascadeTrajectorySteps', { cascadeId: cid, stepOffset: a.from });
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
  for (const [id, s] of want) {
    if (state.approvals.some((x) => x.id === id)) continue;
    const f = s[fieldOf(s.type ?? '')] ?? {};
    state.approvals.push({
      id, sessionId: a.info.id, sessionName: a.info.name, tool: (s.type ?? 'step').replace('CORTEX_STEP_TYPE_', '').toLowerCase(),
      title: stepTitle(s), detail: String(f.proposedCommandLine || f.commandLine || '').slice(0, 600), alwaysLabel: '', at: Date.now(),
    });
    hub.broadcast({ t: 'notify', text: `${a.info.name} needs approval`, level: 'warn', sessionId: a.info.id });
  }
  return state.approvals.length !== before || want.size > 0;
}

let polling = false;
let busySoon = 0; // poll quickly for a while after we act
async function poll() {
  if (polling) return;
  polling = true;
  let changed = false;
  try {
    const out = await rpc<{ conversations?: Conv[] }>('conv', 'ListConversations', { pageSize: 30 });
    if (!state.integrations.antigravity) (state.integrations.antigravity = true), (changed = true);
    for (const c of out.conversations ?? []) {
      const updated = Date.parse(c.state?.updateTime ?? '') || 0;
      if (Date.now() - updated > WINDOW && !ags.has(PREFIX + c.id)) continue;
      const a = upsert(c);
      const run = c.state?.runState ?? '';
      const running = run === 'RUN_STATE_RUNNING' || run === 'RUN_STATE_CANCELLING';
      if (running || updated !== a.updated || a.waiting.size) {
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
  } catch (e) {
    if (state.integrations.antigravity) {
      state.integrations.antigravity = false;
      for (const a of ags.values()) (a.info.status = 'stopped'), (a.info.activity = 'Antigravity is closed · open VS Code');
      state.approvals = state.approvals.filter((x) => !isAg(x.sessionId));
      changed = true;
      console.warn('[antigravity]', (e as Error).message);
    }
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

export async function antigravitySend(id: string, text: string) {
  const a = ags.get(id);
  await rpc('ls', 'SendUserCascadeMessage', { cascadeId: raw(id), items: [{ text }] });
  if (a) (a.info.status = 'running'), (a.info.activity = 'working…'), onChange();
  kick();
}

export async function antigravityStop(id: string) {
  await rpc('ls', 'CancelCascadeInvocation', { cascadeId: raw(id) });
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

/** A new Antigravity conversation; in `repo` (relative to REPOS_DIR) when given. Returns its session id. */
export async function antigravityStart(repo: string, prompt: string): Promise<string> {
  const dir = repo ? path.join(config.reposDir, repo) : '';
  const projectId = dir ? projectFor(dir) : undefined;
  // Without a matching Antigravity project the conversation has no folder of its own: tell it which.
  const text = dir && !projectId ? `Work in the folder ${dir}.\n\n${prompt}` : prompt;
  const out = await rpc<{ conversation?: Conv }>('conv', 'CreateConversation', { prompt: [{ text }], ...(projectId ? { projectId } : {}) });
  const c = out.conversation;
  if (!c?.id) throw new Error("Antigravity didn't create the conversation");
  const a = upsert(c);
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
    const m = await rpc('ls', 'GetConversationMetadata', { cascadeId: cid, conversationId: cid });
    const cmd = String(s.runCommand?.proposedCommandLine || s.runCommand?.commandLine || '');
    await rpc('ls', 'HandleCascadeUserInteraction', {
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

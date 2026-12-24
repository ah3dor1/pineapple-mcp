import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface PlanStep {
  text: string;
  done: boolean;
  note?: string;
}

export interface BuildPlan {
  task: string;
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string;
  steps: PlanStep[];
}

type StepInput = string | { text?: unknown; done?: unknown; note?: unknown };

export interface PlanActionOutcome {
  plan?: BuildPlan;
  text: string;
}

/**
 * One plan per workspace, stored outside the project so it survives restarts and
 * context compaction without dirtying the user's repo.
 */
export function planPath(): string {
  const dir =
    (process.env.PINEAPPLE_MCP_STATE_DIR?.trim() || process.env.BETTER_MCP_STATE_DIR?.trim()) ||
    join(homedir(), '.pineapple-mcp');
  const workspace = createHash('sha1').update(process.cwd()).digest('hex').slice(0, 10);
  return join(dir, `plan-${workspace}.json`);
}

export function normalizeSteps(input: unknown): PlanStep[] {
  if (typeof input === 'string') {
    return input
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
      .filter(Boolean)
      .map((text) => ({ text, done: false }));
  }
  if (!Array.isArray(input)) return [];
  const steps: PlanStep[] = [];
  for (const item of input as StepInput[]) {
    if (typeof item === 'string') {
      if (item.trim()) steps.push({ text: item.trim(), done: false });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    const step: PlanStep = { text, done: item.done === true };
    if (typeof item.note === 'string' && item.note.trim()) step.note = item.note.trim();
    steps.push(step);
  }
  return steps;
}

function normalizePlan(raw: unknown): BuildPlan | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const steps = normalizeSteps(record.steps);
  if (!Array.isArray(record.steps)) return undefined;
  return {
    task: typeof record.task === 'string' ? record.task : '',
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString(),
    verifiedAt: typeof record.verifiedAt === 'string' ? record.verifiedAt : undefined,
    steps,
  };
}

export async function loadPlan(): Promise<BuildPlan | undefined> {
  try {
    const raw = await readFile(planPath(), 'utf8');
    return normalizePlan(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export async function savePlan(plan: BuildPlan): Promise<void> {
  plan.updatedAt = new Date().toISOString();
  const file = planPath();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(plan, null, 2), 'utf8');
}

export async function clearPlan(): Promise<void> {
  await rm(planPath(), { force: true });
}

interface BuildPassEntry {
  path: string;
  passes: number;
  at: string;
}

/**
 * How many times each feature path has been built. One call is a blockout by
 * construction, so "built once and left at rung 4" has to be a fact the check can read
 * back instead of something the model is trusted to remember.
 */
export function buildPassPath(): string {
  const dir =
    (process.env.PINEAPPLE_MCP_STATE_DIR?.trim() || process.env.BETTER_MCP_STATE_DIR?.trim()) ||
    join(homedir(), '.pineapple-mcp');
  const workspace = createHash('sha1').update(process.cwd()).digest('hex').slice(0, 10);
  return join(dir, `builds-${workspace}.json`);
}

function passKey(path: string): string {
  return path.replace(/^game\./i, '').toLowerCase();
}

export async function loadBuildPasses(): Promise<Record<string, BuildPassEntry>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(buildPassPath(), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, BuildPassEntry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const record = value as Record<string, unknown>;
      out[key] = {
        path: typeof record.path === 'string' ? record.path : key,
        passes: typeof record.passes === 'number' && record.passes > 0 ? record.passes : 1,
        at: typeof record.at === 'string' ? record.at : new Date().toISOString(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function recordBuildPass(path: string): Promise<number> {
  const key = passKey(path);
  const all = await loadBuildPasses();
  const passes = (all[key]?.passes ?? 0) + 1;
  all[key] = { path, passes, at: new Date().toISOString() };
  const file = buildPassPath();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(all, null, 2), 'utf8');
  return passes;
}

export async function clearBuildPasses(): Promise<void> {
  await rm(buildPassPath(), { force: true });
}

export function planProgress(plan: BuildPlan): { total: number; done: number } {
  return { total: plan.steps.length, done: plan.steps.filter((step) => step.done).length };
}

export function renderPlan(plan: BuildPlan): string {
  const { total, done } = planProgress(plan);
  const lines = [`# Build plan — ${done}/${total} steps done`, '', `Task: ${plan.task || '(untitled)'}`];
  if (plan.verifiedAt) lines.push(`Verification: checked at ${plan.verifiedAt}`);
  else lines.push('Verification: not confirmed. Call bridge_roblox_check with the expected paths before reporting done.');
  if (total > 0) {
    lines.push('');
    plan.steps.forEach((step, index) => {
      lines.push(`${step.done ? '[x]' : '[ ]'} ${index + 1}. ${step.text}`);
      if (step.note) lines.push(`        note: ${step.note}`);
    });
  } else {
    lines.push('', 'No steps yet. Add them with action "add".');
  }

  const next = plan.steps.findIndex((step) => !step.done);
  if (next >= 0) lines.push('', `Next: ${plan.steps[next]!.text}`);
  else if (total > 0) lines.push('', 'All steps are marked done. Run bridge_roblox_check, then report.');
  return lines.join('\n');
}

/** Compact one-screen plan for the session brief. */
export function renderPlanBrief(plan: BuildPlan): string {
  const { total, done } = planProgress(plan);
  const lines = [`${done}/${total} steps done · task: ${plan.task || '(untitled)'}`];
  const open = plan.steps.filter((step) => !step.done);
  for (const step of open.slice(0, 8)) lines.push(`[ ] ${step.text}${step.note ? ` (${step.note})` : ''}`);
  if (open.length > 8) lines.push(`… ${open.length - 8} more open steps`);
  if (open.length === 0 && total > 0) lines.push('All steps marked done; verify with bridge_roblox_check.');
  return lines.join('\n');
}

function findStepIndex(plan: BuildPlan, ref: unknown): number {
  if (typeof ref === 'number' && Number.isFinite(ref)) return ref >= 1 ? ref - 1 : ref;
  const text = typeof ref === 'string' ? ref.trim() : '';
  if (!text) return -1;
  if (/^\d+$/.test(text)) return Number(text) - 1;
  const needle = text.toLowerCase();
  const exact = plan.steps.findIndex((step) => step.text.toLowerCase() === needle);
  if (exact >= 0) return exact;
  return plan.steps.findIndex((step) => step.text.toLowerCase().includes(needle));
}

function refsFrom(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

function stepArg(args: Record<string, unknown>): unknown {
  return args.step ?? args.steps_ref ?? args.index ?? args.step_ref;
}

export function applyPlanAction(
  current: BuildPlan | undefined,
  args: Record<string, unknown>,
): PlanActionOutcome {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'status';

  if (action === 'clear') {
    return { text: 'Build plan cleared.' };
  }

  if (action === 'set') {
    const steps = normalizeSteps(args.steps);
    if (steps.length === 0) {
      return {
        plan: current,
        text: 'bridge_roblox_plan action "set" needs steps: an array of short, atomic steps.',
      };
    }
    const task =
      typeof args.task === 'string' && args.task.trim()
        ? args.task.trim()
        : (current?.task ?? '');
    const now = new Date().toISOString();
    const plan: BuildPlan = {
      task,
      createdAt: now,
      updatedAt: now,
      steps,
    };
    return { plan, text: renderPlan(plan) };
  }

  if (action === 'add') {
    const steps = normalizeSteps(args.steps);
    if (steps.length === 0) {
      return { plan: current, text: 'bridge_roblox_plan action "add" needs steps.' };
    }
    const plan: BuildPlan = current ?? {
      task: typeof args.task === 'string' ? args.task.trim() : '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      steps: [],
    };
    plan.steps.push(...steps);
    plan.verifiedAt = undefined;
    return { plan, text: renderPlan(plan) };
  }

  if (!current) {
    return {
      text:
        'No build plan yet. Create one with bridge_roblox_plan { action: "set", task, steps: [...] }.',
    };
  }

  if (action === 'status') {
    return { plan: current, text: renderPlan(current) };
  }

  if (action === 'done' || action === 'reopen' || action === 'note') {
    const refs = refsFrom(stepArg(args) ?? args.steps);
    if (refs.length === 0) {
      return { plan: current, text: `bridge_roblox_plan action "${action}" needs step (index or text).` };
    }
    const note = typeof args.note === 'string' ? args.note.trim() : '';
    const found: string[] = [];
    const missing: string[] = [];
    for (const ref of refs) {
      const index = findStepIndex(current, ref);
      const step = index >= 0 ? current.steps[index] : undefined;
      if (!step) {
        missing.push(String(ref));
        continue;
      }
      if (action === 'done') step.done = true;
      if (action === 'reopen') step.done = false;
      if (note) step.note = note;
      found.push(step.text);
    }
    if (found.length === 0) {
      return { plan: current, text: `No step matched ${missing.join(', ')}.\n\n${renderPlan(current)}` };
    }
    if (action !== 'note') current.verifiedAt = undefined;
    const summary = `${action === 'done' ? 'Marked done' : action === 'reopen' ? 'Reopened' : 'Noted'}: ${found.join('; ')}`;
    const suffix = missing.length ? `\nNo step matched: ${missing.join(', ')}` : '';
    return { plan: current, text: `${summary}${suffix}\n\n${renderPlan(current)}` };
  }

  return {
    plan: current,
    text: `Unknown action "${action}". Use set, add, done, reopen, note, status or clear.`,
  };
}



import { dirname } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { backendEnv, TARGETS, VERSION, type PineappleConfig, type TargetName } from './config.js';
import { errorMessage, log } from './log.js';
import { emitActivity, summarizeArgs } from './activity.js';

export type TargetState = 'disabled' | 'idle' | 'starting' | 'connected' | 'error';

export interface StudioInstance {
  id: string;
  name?: string;
  placeId?: number | string | null;
  universeId?: number | string | null;
  mode?: string;
  [key: string]: unknown;
}

export interface ExposedTool {
  target: TargetName;
  name: string;
  title?: string;
  description?: string;
  inputSchema: Tool['inputSchema'];
  annotations?: Tool['annotations'];
}

export interface TargetStatus {
  target: TargetName;
  enabled: boolean;
  state: TargetState;
  note?: string;
  command?: string;
  args?: string[];
  origin?: string;
  toolCount: number;
  startedAt?: string;
  lastError?: string;
  calls: number;
  failures: number;
  avgLatencyMs?: number;
}

export interface BridgeStatus {
  version: string;
  uptimeMs: number;
  configPath: string | null;
  totalTools: number;
  targets: TargetStatus[];
}

export interface CallOutcome {
  result: CallToolResult;
  ms: number;
  autoStudioId: boolean;
}

export type BridgeEvent =
  | { type: 'state'; target: TargetName; status: TargetStatus }
  | { type: 'tools'; target: TargetName; count: number }
  | { type: 'call'; target: TargetName; tool: string; ms: number; ok: boolean; autoStudioId: boolean };

interface Upstream {
  target: TargetName;
  state: TargetState;
  client?: Client;
  transport?: StdioClientTransport;
  tools: Tool[];
  lastError?: string;
  startedAt?: number;
  calls: number;
  failures: number;
  totalMs: number;
}

interface StudioCache {
  at: number;
  studios: StudioInstance[];
}

const SINGLE_STUDIO_CACHE_MS = 30_000;
const EMPTY_STUDIO_CACHE_MS = 1_500;

function looksLikeStudioError(text: string): boolean {
  return /studio[_ ]?id|studio instance|no studio|not connected|no proxy/i.test(text);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractText(result: CallToolResult): string {
  return (result.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => (item as { text: string }).text)
    .join('\n');
}

const TOOL_HINTS: Record<string, string> = {
  list_roblox_skills:
    'Call this before any Roblox task or API answer; Roblox changes faster than model memory.',
  get_roblox_skill: 'Load the matching skill before writing code, and follow it over memory.',
  execute_luau:
    'Safety: use only bounded, non-yielding snippets wrapped in pcall; prefer multi_edit for script source.',
  multi_edit: 'Preferred script editor; read the surrounding source first and keep edits focused.',
  save_place: 'Saves the place but never publishes; ask the user to publish when players must see it.',
  script_read: 'Read the complete function or file before editing, then re-read the changed region.',
  script_search: 'Results are capped at 10; make the name query specific.',
  script_grep: 'Results are capped at 50; narrow the pattern if the output is noisy.',
  screen_capture: 'Use this as the default visual verification; prefer screenshots over video.',
};

export function resultText(result: CallToolResult): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === 'text') {
      parts.push(item.text);
    } else if (item.type === 'image') {
      parts.push(`[image ${item.mimeType ?? 'unknown'}, ${item.data?.length ?? 0} base64 chars]`);
    } else if (item.type === 'audio') {
      parts.push(`[audio ${item.mimeType ?? 'unknown'}]`);
    } else if (item.type === 'resource') {
      parts.push(`[resource ${item.resource?.uri ?? 'unknown'}]`);
    }
  }
  if (result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  return parts.join('\n');
}

function requiresStudioId(tool: Tool): boolean {
  const required = (tool.inputSchema as { required?: unknown }).required;
  return Array.isArray(required) && required.includes('studio_id');
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function normalizeStudios(parsed: unknown): StudioInstance[] {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { studios?: unknown }).studios)
      ? ((parsed as { studios: unknown[] }).studios as unknown[])
      : [];

  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      ...item,
      id: String(item.id ?? item.studioId ?? item.studio_id ?? ''),
      name: typeof item.name === 'string' ? item.name : undefined,
    }))
    .filter((studio) => studio.id.length > 0);
}

export class Bridge {
  readonly config: PineappleConfig;
  private readonly upstreams = new Map<TargetName, Upstream>();
  private readonly listeners = new Set<(event: BridgeEvent) => void>();
  private readonly startedAt = Date.now();
  private studioCache?: StudioCache;

  constructor(config: PineappleConfig) {
    this.config = config;
    for (const target of TARGETS) {
      this.upstreams.set(target, {
        target,
        state: config.targets[target].enabled ? 'idle' : 'disabled',
        tools: [],
        calls: 0,
        failures: 0,
        totalMs: 0,
      });
    }
  }

  onEvent(listener: (event: BridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: BridgeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let a UI listener break bridging.
      }
    }
  }

  private get(target: TargetName): Upstream {
    const upstream = this.upstreams.get(target);
    if (!upstream) throw new Error(`Unknown target: ${target}`);
    return upstream;
  }

  private statusOf(target: TargetName): TargetStatus {
    const upstream = this.get(target);
    const targetConfig = this.config.targets[target];
    const backend = targetConfig.backend;
    return {
      target,
      enabled: targetConfig.enabled,
      state: upstream.state,
      note: targetConfig.note,
      command: backend?.command,
      args: backend?.args,
      origin: backend?.origin,
      toolCount: upstream.tools.length,
      startedAt: upstream.startedAt ? new Date(upstream.startedAt).toISOString() : undefined,
      lastError: upstream.lastError,
      calls: upstream.calls,
      failures: upstream.failures,
      avgLatencyMs:
        upstream.calls > 0 ? Math.round(upstream.totalMs / upstream.calls) : undefined,
    };
  }

  status(): BridgeStatus {
    const targets = TARGETS.map((target) => this.statusOf(target));
    return {
      version: VERSION,
      uptimeMs: Date.now() - this.startedAt,
      configPath: this.config.configPath ?? null,
      totalTools: this.exposedTools().length,
      targets,
    };
  }

  exposedTools(): ExposedTool[] {
    const tools: ExposedTool[] = [];
    for (const target of TARGETS) {
      const upstream = this.get(target);
      for (const tool of upstream.tools) {
        tools.push({
          target,
          name: `${target}__${tool.name}`,
          title: tool.title ? `${target}: ${tool.title}` : undefined,
          description: tool.description
            ? `[${target}] ${tool.description}${TOOL_HINTS[tool.name] ? ` ${TOOL_HINTS[tool.name]}` : ''}`
            : `[${target}] ${tool.name}${TOOL_HINTS[tool.name] ? ` ${TOOL_HINTS[tool.name]}` : ''}`,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        });
      }
    }
    return tools;
  }

  toolDefs(): Tool[] {
    return this.exposedTools().map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }));
  }

  async startAll(): Promise<void> {
    await Promise.all(
      TARGETS.filter((target) => this.config.targets[target].enabled).map((target) =>
        this.start(target),
      ),
    );
  }

  async start(target: TargetName): Promise<void> {
    const upstream = this.get(target);
    const targetConfig = this.config.targets[target];
    this.studioCache = undefined;

    if (!targetConfig.enabled) {
      upstream.state = 'disabled';
      this.emit({ type: 'state', target, status: this.statusOf(target) });
      return;
    }
    if (upstream.state === 'starting' || upstream.state === 'connected') return;

    if (!targetConfig.backend) {
      upstream.state = 'error';
      upstream.lastError = targetConfig.note ?? 'No launch command configured.';
      log.error(upstream.lastError, target);
      this.emit({ type: 'state', target, status: this.statusOf(target) });
      return;
    }

    const backend = targetConfig.backend;
    upstream.state = 'starting';
    upstream.lastError = undefined;
    this.emit({ type: 'state', target, status: this.statusOf(target) });
    log.info(`starting backend: ${backend.command} ${backend.args.join(' ')}`.trim(), target);

    // Windows cannot spawn a .bat/.cmd file directly: run it through cmd.exe and start it from
    // its own folder, which is what launchers like Roblox's mcp.bat expect.
    let launchCommand = backend.command;
    let launchArgs = backend.args;
    let launchCwd = backend.cwd;
    if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(backend.command)) {
      launchCwd ??= dirname(backend.command);
      launchCommand = process.env.ComSpec || 'cmd.exe';
      launchArgs = ['/d', '/c', backend.command, ...backend.args];
    }

    const began = Date.now();
    try {
      const transport = new StdioClientTransport({
        command: launchCommand,
        args: launchArgs,
        cwd: launchCwd,
        env: backendEnv(backend),
        stderr: 'pipe',
      });

      const stderr = (transport as unknown as { stderr?: NodeJS.ReadableStream | null }).stderr;
      stderr?.on('data', (chunk: Buffer | string) => {
        for (const line of chunk.toString().split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) log.debug(trimmed, target);
        }
      });

      const client = new Client({ name: 'pineapple-mcp', version: VERSION }, { capabilities: {} });
      await client.connect(transport, { timeout: 60000 });

      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try {
          await this.refreshTools(target);
        } catch (error) {
          log.warn(`tool refresh failed: ${errorMessage(error)}`, target);
        }
      });

      upstream.client = client;
      upstream.transport = transport;
      upstream.tools = await this.fetchTools(client);
      upstream.state = 'connected';
      upstream.startedAt = Date.now();
      log.info(`connected — ${upstream.tools.length} tools in ${upstream.startedAt - began}ms`, target);
      this.emit({ type: 'state', target, status: this.statusOf(target) });
      this.emit({ type: 'tools', target, count: upstream.tools.length });
    } catch (error) {
      upstream.state = 'error';
      upstream.lastError = errorMessage(error);
      upstream.tools = [];
      log.error(`failed to start: ${upstream.lastError}`, target);
      try {
        await upstream.transport?.close();
      } catch {
        // Ignore shutdown errors on a failed start.
      }
      upstream.client = undefined;
      upstream.transport = undefined;
      this.emit({ type: 'state', target, status: this.statusOf(target) });
    }
  }

  async stop(target: TargetName): Promise<void> {
    const upstream = this.get(target);
    try {
      await upstream.client?.close();
    } catch {
      // The client may already be gone.
    }
    try {
      await upstream.transport?.close();
    } catch {
      // The transport may already be gone.
    }
    upstream.client = undefined;
    upstream.transport = undefined;
    upstream.tools = [];
    upstream.startedAt = undefined;
    upstream.state = this.config.targets[target].enabled ? 'idle' : 'disabled';
    if (target === 'roblox') this.studioCache = undefined;
    log.info('backend stopped', target);
    this.emit({ type: 'state', target, status: this.statusOf(target) });
  }

  async stopAll(): Promise<void> {
    for (const target of TARGETS) {
      const upstream = this.get(target);
      if (upstream.client || upstream.transport) await this.stop(target);
    }
  }

  private async fetchTools(client: Client): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: 30000 });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  async refreshTools(target: TargetName): Promise<void> {
    const upstream = this.get(target);
    if (!upstream.client) return;
    upstream.tools = await this.fetchTools(upstream.client);
    this.emit({ type: 'tools', target, count: upstream.tools.length });
    log.info(`tools refreshed (${upstream.tools.length})`, target);
  }

  async call(
    target: TargetName,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<CallOutcome> {
    const upstream = this.get(target);
    if (upstream.state !== 'connected' || !upstream.client) {
      throw new Error(
        `${target} is ${upstream.state}${upstream.lastError ? `: ${upstream.lastError}` : ''}`,
      );
    }

    const argsOut: Record<string, unknown> = { ...args };
    const definition = upstream.tools.find((candidate) => candidate.name === tool);
    let autoStudioId = false;

    // Studio MCP wants an explicit studio_id on most calls. When exactly one Studio
    // is connected there is no ambiguity, so the bridge fills it in. The id is cached
    // briefly: without this every proxied call pays for an extra Studio round trip.
    if (target === 'roblox' && definition && requiresStudioId(definition) && argsOut.studio_id === undefined) {
      try {
        const studios = await this.cachedStudios();
        if (studios.length === 1) {
          argsOut.studio_id = studios[0].id;
          autoStudioId = true;
        }
      } catch {
        // Let the upstream tool produce the real error (e.g. no Studio connected).
      }
    }

    const invoke = () =>
      (upstream.client as Client).callTool(
        { name: tool, arguments: argsOut },
        undefined,
        { timeout: this.config.callTimeoutMs },
      ) as Promise<CallToolResult>;

    const began = performance.now();
    emitActivity({ kind: 'call-start', target, tool, args: summarizeArgs(argsOut) });
    try {
      let result = await invoke();

      // Studio restarted and got a new id, or the cached id went stale. Refresh the
      // cache and retry once instead of surfacing a confusing studio_id error.
      if (result.isError && autoStudioId && looksLikeStudioError(extractText(result))) {
        this.studioCache = undefined;
        delete argsOut.studio_id;
        const studios = await this.cachedStudios().catch(() => [] as StudioInstance[]);
        if (studios.length === 1) {
          argsOut.studio_id = studios[0].id;
          result = await invoke();
        }
      }

      const ms = Math.round(performance.now() - began);
      upstream.calls += 1;
      upstream.totalMs += ms;
      if (result.isError) upstream.failures += 1;
      emitActivity({
        kind: 'call-end',
        target,
        tool,
        ms,
        ok: !result.isError,
        note: autoStudioId ? 'auto studio_id' : undefined,
        error: result.isError
          ? extractText(result).replace(/\s+/g, ' ').trim().slice(0, 200)
          : undefined,
      });
      this.emit({ type: 'call', target, tool, ms, ok: !result.isError, autoStudioId });
      return { result, ms, autoStudioId };
    } catch (error) {
      const ms = Math.round(performance.now() - began);
      upstream.calls += 1;
      upstream.failures += 1;
      upstream.totalMs += ms;
      emitActivity({
        kind: 'call-end',
        target,
        tool,
        ms,
        ok: false,
        error: errorMessage(error).replace(/\s+/g, ' ').trim().slice(0, 200),
      });
      this.emit({ type: 'call', target, tool, ms, ok: false, autoStudioId });
      throw error;
    }
  }

  private async cachedStudios(): Promise<StudioInstance[]> {
    if (this.studioCache) {
      const ttl = this.studioCache.studios.length ? SINGLE_STUDIO_CACHE_MS : EMPTY_STUDIO_CACHE_MS;
      if (Date.now() - this.studioCache.at < ttl) return this.studioCache.studios;
    }
    return this.listStudios();
  }

  /** Cached Studio list for read-only orientation calls; refreshes when stale. */
  async currentStudios(): Promise<StudioInstance[]> {
    return this.cachedStudios();
  }

  /** The one connected Studio id, using the short-lived cache when possible. */
  async autoStudioId(): Promise<string | undefined> {
    const studios = await this.cachedStudios();
    return studios.length === 1 ? studios[0].id : undefined;
  }

  async listStudios(timeoutMs = 20000): Promise<StudioInstance[]> {
    const studios = await this.fetchStudios(timeoutMs);
    this.studioCache = { at: Date.now(), studios };
    return studios;
  }

  private async fetchStudios(timeoutMs = 20000): Promise<StudioInstance[]> {
    const upstream = this.get('roblox');
    if (upstream.state !== 'connected' || !upstream.client) {
      throw new Error(
        `roblox is ${upstream.state}${upstream.lastError ? `: ${upstream.lastError}` : ''}`,
      );
    }

    const result = (await upstream.client.callTool(
      { name: 'list_roblox_studios', arguments: {} },
      undefined,
      { timeout: timeoutMs },
    )) as CallToolResult;

    const text = extractText(result);
    if (result.isError) throw new Error(text || 'list_roblox_studios failed');

    const parsed = tryJson(text) ?? result.structuredContent;
    return normalizeStudios(parsed);
  }

  async waitForStudio(timeoutMs = this.config.waitForStudioMs): Promise<StudioInstance[]> {
    const deadline = Date.now() + timeoutMs;
    let lastError = 'no Studio instance connected yet';
    for (;;) {
      try {
        const studios = await this.listStudios(Math.min(10000, timeoutMs));
        if (studios.length > 0) return studios;
      } catch (error) {
        lastError = errorMessage(error);
      }
      if (Date.now() >= deadline) break;
      await sleep(1500);
    }
    log.warn(`no Roblox Studio connected after ${timeoutMs}ms (${lastError})`, 'roblox');
    return [];
  }

}

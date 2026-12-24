#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Bridge, resultText, type StudioInstance, type TargetState, type TargetStatus } from './bridge.js';
import {
  DEFAULT_ROBLOX_MCP_PORT,
  TARGETS,
  VERSION,
  backendProblem,
  enabledTargets,
  envValue,
  isTargetName,
  loadConfig,
  resolveCommand,
  type PineappleConfig,
  type LogLevel,
  type TargetName,
} from './config.js';
import { formatLog, log, type LogEntry } from './log.js';
import { onActivity, setActivityCaller, type ActivityEvent } from './activity.js';
import { serveStdio, startHttpServer } from './server.js';
import { Dashboard } from './dashboard.js';
import { AGENTS, findAgent, parseAgents, type AgentSpec } from './agents.js';
import { GUIDE_MARKER, PLAYBOOK } from './playbook.js';
import { runBench } from './bench.js';

const colorEnabled = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string, text: string): string =>
  colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text;
const bold = (text: string): string => paint('1', text);
const dim = (text: string): string => paint('90', text);
const green = (text: string): string => paint('32', text);
const red = (text: string): string => paint('31', text);
const yellow = (text: string): string => paint('33', text);
const cyan = (text: string): string => paint('36', text);

interface Options {
  args: string[];
  target?: string;
  json: boolean;
  port?: number;
  host?: string;
  config?: string;
  transport?: 'stdio' | 'http';
  logLevel?: LogLevel;
  dir?: string;
  agents?: string[];
  allAgents: boolean;
  listAgents: boolean;
  global: boolean;
  force: boolean;
  check: boolean;
  help: boolean;
  version: boolean;
}

function defaultLogWriter(entry: LogEntry): void {
  process.stderr.write(`${formatLog(entry, Boolean(process.stderr.isTTY))}\n`);
}

let writeLog: (entry: LogEntry) => void = defaultLogWriter;

function parseArgs(argv: string[]): Options {
  const options: Options = {
    args: [],
    json: false,
    allAgents: false,
    listAgents: false,
    global: false,
    force: false,
    check: true,
    help: false,
    version: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? '';
    const equals = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const key = equals > 0 ? raw.slice(0, equals) : raw;
    const inline = equals > 0 ? raw.slice(equals + 1) : undefined;
    const take = (): string => {
      if (inline !== undefined) return inline;
      index += 1;
      return argv[index] ?? '';
    };

    switch (key) {
      case '--target':
      case '--targets':
        options.target = take();
        break;
      case '--json':
        options.json = true;
        break;
      case '--port': {
        const value = Number(take());
        if (!Number.isFinite(value) || value <= 0) throw new Error('--port needs a positive number.');
        options.port = value;
        break;
      }
      case '--host':
        options.host = take();
        break;
      case '--config':
        options.config = take();
        break;
      case '--dir':
        options.dir = take();
        break;
      case '--agent':
      case '--agents': {
        const value = take();
        if (!value) throw new Error('--agent needs at least one agent.');
        options.agents = [...(options.agents ?? []), value];
        break;
      }
      case '--all':
      case '--all-agents':
        options.allAgents = true;
        break;
      case '--list-agents':
        options.listAgents = true;
        break;
      case '--global':
        options.global = true;
        break;
      case '--force':
        options.force = true;
        break;
      case '--no-check':
        options.check = false;
        break;
      case '--transport': {
        const value = take();
        if (value !== 'stdio' && value !== 'http') {
          throw new Error('--transport must be "stdio" or "http".');
        }
        options.transport = value;
        break;
      }
      case '--stdio':
        options.transport = 'stdio';
        break;
      case '--http':
        options.transport = 'http';
        break;
      case '--verbose':
        options.logLevel = 'debug';
        break;
      case '--quiet':
        options.logLevel = 'warn';
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      default:
        if (raw.startsWith('-')) throw new Error(`Unknown option: ${raw}`);
        options.args.push(raw);
    }
  }

  return options;
}

function parseTargetList(value: string): TargetName[] {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'both' || normalized === 'all') return [...TARGETS];
  const targets: TargetName[] = [];
  for (const piece of normalized.split(',')) {
    const name = piece.trim();
    if (!name) continue;
    if (!isTargetName(name)) {
      throw new Error(`Unknown target "${name}". Valid targets: ${TARGETS.join(', ')}, both.`);
    }
    if (!targets.includes(name)) targets.push(name);
  }
  if (targets.length === 0) throw new Error('--target needs at least one target.');
  return targets;
}

function printUsage(): void {
  const text = `
${bold('PineappleMCP')} ${VERSION} — MCP bridge between AI agents and Roblox Studio

${bold('Usage')}
  pineapple-mcp                              interactive bridge dashboard
  pineapple-mcp serve --stdio                expose the bridge as an MCP server (agent spawns it)
  pineapple-mcp serve --http [--port 8787]   expose the bridge over Streamable HTTP
  pineapple-mcp status [--json]              bridge and target health
  pineapple-mcp tools [target] [--json]      list bridged tools
  pineapple-mcp studios [--json]             list connected Roblox Studio instances
  pineapple-mcp call <target> <tool> [json]  call one bridged tool
  pineapple-mcp setup [--dir <path>]         pick a project + agent(s) and plant MCP config
  pineapple-mcp setup --list-agents          show supported agents and their config files
  pineapple-mcp doctor                       check the local setup
  pineapple-mcp bench [--json]               raw Studio MCP vs this bridge: calls, bytes, ms
  pineapple-mcp help | --version

${bold('Options')}
  --target roblox|blender|both   choose which backend(s) to enable
  --config <path>                pineapple-mcp.config.json location (better-mcp.config.json still read)
  --port <n>  --host <addr>      HTTP bind address (default 127.0.0.1:8787)
  --transport stdio|http         transport for "serve" (default stdio)
  --dir <path>                   skip the folder prompt and configure this project
  --agent <ids>                  setup targets: freebuff, claude, opencode, cursor, vscode, gemini, all
  --all                          setup every supported agent
  --list-agents                  list supported agents and where each config lives
  --global                       write ~/.agents/mcp.json instead of the project file
  --force                        replace an existing "pineapple-mcp" entry
  --no-check                     skip the live Studio check after "setup"
  --json                         machine-readable output
  --verbose | --quiet            debug / warnings-only logging

${bold('Targets')}
  roblox   Roblox Studio via its built-in MCP server (ready)
  blender  Blender via blender-mcp, with the MCP addon running in Blender

${bold('Live activity')}
  Every tool call prints on this terminal as it runs: who called it, the tool and its
  arguments, and the result. Nothing is written to disk. In the dashboard the same
  lines go to the activity feed, and the header shows the last call.

${bold('Agent configuration')}
  stdio:  { "mcpServers": { "pineapple-mcp": { "command": "pineapple-mcp", "args": ["serve", "--stdio"] } } }
  http:   point the agent at http://127.0.0.1:8787/mcp
`;
  process.stdout.write(text.replace(/\n$/, '\n'));
}

function stateLabel(state: TargetState): string {
  switch (state) {
    case 'connected':
      return green('connected');
    case 'starting':
      return yellow('starting');
    case 'error':
      return red('error');
    case 'disabled':
      return dim('disabled');
    default:
      return dim('idle');
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function truncate(text: string, length: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > length ? `${single.slice(0, length - 1)}…` : single;
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  return [headers, ...rows]
    .map((row) => row.map((cell, column) => (cell ?? '').padEnd(widths[column] ?? 0)).join('  ').trimEnd())
    .join('\n');
}

function statusBlock(status: TargetStatus, config: PineappleConfig, studios: StudioInstance[]): string[] {
  const lines: string[] = [];
  const latency = status.avgLatencyMs !== undefined ? `  avg ${status.avgLatencyMs}ms` : '';
  lines.push(
    `  ${status.target.padEnd(7)} ${stateLabel(status.state).padEnd(10)} ${String(status.toolCount).padStart(3)} tools  ` +
      `${status.calls} calls  ${status.failures} failed${latency}`,
  );
  if (status.origin) lines.push(`          ${dim(status.origin)}`);
  if (status.lastError) lines.push(`          ${red(status.lastError)}`);
  if (status.note && status.note !== status.lastError) lines.push(`          ${dim(status.note)}`);

  if (status.target === 'roblox' && status.state === 'connected') {
    if (studios.length === 0) {
      lines.push(`          ${yellow('no Studio instance connected yet')}`);
    } else {
      for (const studio of studios) {
        lines.push(
          `          → ${bold(String(studio.name ?? '(unnamed place)'))} ${dim(`[${studio.mode ?? '?'}] ${studio.id}`)}`,
        );
      }
    }
  }
  return lines;
}

async function printStatus(bridge: Bridge, config: PineappleConfig, json: boolean): Promise<void> {
  const robloxConnected = bridge.status().targets.some(
    (target) => target.target === 'roblox' && target.state === 'connected',
  );
  let studios: StudioInstance[] = [];
  if (robloxConnected) {
    // Studio dials the proxy a moment after it starts, so give it a few tries.
    for (let attempt = 0; attempt < 5 && studios.length === 0; attempt += 1) {
      studios = await bridge.listStudios(5000).catch(() => [] as StudioInstance[]);
      if (studios.length === 0) await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }

  const status = bridge.status();
  if (json) {
    process.stdout.write(`${JSON.stringify({ ...status, studios }, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `${bold(`PineappleMCP ${VERSION}`)}  ${dim(`uptime ${formatDuration(status.uptimeMs)}`)}  ` +
      `config: ${status.configPath ?? 'defaults'}\n`,
  );
  for (const target of status.targets) {
    process.stdout.write(`${statusBlock(target, config, studios).join('\n')}\n`);
  }
  process.stdout.write(`${dim(`${status.totalTools} bridged tools across ${status.targets.filter((t) => t.toolCount > 0).length} target(s)`)}\n`);
}

function printTools(bridge: Bridge, target?: TargetName): void {
  const tools = bridge.exposedTools().filter((tool) => !target || tool.target === target);
  if (tools.length === 0) {
    process.stdout.write('No tools available. Is the target enabled and connected?\n');
    return;
  }
  for (const name of TARGETS) {
    const group = tools.filter((tool) => tool.target === name);
    if (group.length === 0) continue;
    process.stdout.write(`\n${bold(name)} ${dim(`(${group.length} tools)`)}\n`);
    for (const tool of group) {
      process.stdout.write(`  ${cyan(tool.name)}  ${dim(truncate(tool.description ?? '', 110))}\n`);
    }
  }
}

function printStudios(studios: StudioInstance[]): void {
  if (studios.length === 0) {
    process.stdout.write('No Roblox Studio instances connected.\n');
    return;
  }
  const rows = studios.map((studio) => [
    studio.id,
    String(studio.name ?? ''),
    String(studio.mode ?? ''),
    studio.placeId !== undefined && studio.placeId !== null ? String(studio.placeId) : '-',
  ]);
  process.stdout.write(`${table(['studio_id', 'name', 'mode', 'placeId'], rows)}\n`);
}

async function runRepl(config: PineappleConfig): Promise<number> {
  const bridge = new Bridge(config);
  setActivityCaller('you');

  if (process.stdin.isTTY && process.stdout.isTTY && !envValue('PLAIN')) {
    const dashboard = new Dashboard(bridge, config);
    dashboard.setSetupHandler(async () => {
      dashboard.pause();
      try {
        await runSetup(config, {
          args: [],
          json: false,
          allAgents: false,
          listAgents: false,
          global: false,
          force: false,
          check: false,
          help: false,
          version: false,
        });
      } finally {
        closePrompts();
        dashboard.resume();
      }
    });
    writeLog = (entry) => dashboard.pushLog(entry);
    writeActivity = (event) => dashboard.pushActivity(event);
    try {
      return await dashboard.run();
    } finally {
      writeLog = defaultLogWriter;
      writeActivity = defaultActivityWriter;
    }
  }

  const interactive = Boolean(process.stdin.isTTY);
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'pineapple-mcp> ',
    historySize: 300,
    terminal: interactive,
  });

  let closed = false;
  let ready = false;
  let quitting = false;
  const pending: string[] = [];
  const out = (line = ''): void => {
    if (interactive) {
      process.stdout.write(`\r\x1b[2K${line}\n`);
      if (!closed) rl.prompt(true);
    } else {
      process.stdout.write(`${line}\n`);
    }
  };

  const closePromise = new Promise<void>((resolve) => {
    rl.once('close', () => {
      closed = true;
      resolve();
    });
  });

  rl.on('line', (line) => {
    // Input can arrive while backends are still starting; queue it.
    if (!ready) {
      pending.push(line);
      return;
    }
    void handle(line).finally(() => {
      if (!closed && interactive) rl.prompt(true);
    });
  });
  rl.on('SIGINT', () => rl.close());

  writeLog = (entry) => out(formatLog(entry, colorEnabled));
  writeActivity = (event) => out(formatActivity(event));

  out(`${bold(`PineappleMCP ${VERSION}`)} ${dim('agents ⇄ Roblox Studio')}`);
  out(`config: ${config.configPath ?? dim('defaults')}  targets: ${TARGETS.filter((t) => config.targets[t].enabled).join(', ') || 'none'}`);
  out('');

  await bridge.startAll();

  if (config.targets.roblox.enabled && bridge.status().targets.some((t) => t.target === 'roblox' && t.state === 'connected')) {
    const studios = await bridge.waitForStudio(config.waitForStudioMs);
    if (studios.length > 0) {
      out(`${green('Roblox Studio:')} ${studios.map((s) => s.name ?? s.id).join(', ')}`);
    } else {
      out(yellow('No Studio connected yet. Open a place, then enable Assistant > … > Manage MCP Servers > Enable Studio as MCP server.'));
    }
  }

  out(dim('Type "help" for commands, "status" for health, "quit" to exit.'));

  async function handle(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    const [command = '', ...rest] = trimmed.split(/\s+/);

    try {
      switch (command.toLowerCase()) {
        case 'help':
          out(
            [
              'commands:',
              '  status                     target health and tools',
              '  studios                    list connected Studio instances',
              '  tools [target]             list bridged tools',
              '  call <target> <tool> [json] run a tool',
              '  restart <target>           stop and start a backend',
              '  enable <target>            enable and start a backend',
              '  disable <target>           stop a backend',
              '  clear                      clear the screen',
              '  quit                       exit',
            ].join('\n'),
          );
          break;
        case 'status':
          await printStatus(bridge, config, false);
          break;
        case 'studios': {
          const studios = await bridge.listStudios();
          printStudios(studios);
          break;
        }
        case 'tools': {
          const target = rest[0];
          if (target && !isTargetName(target)) {
            out(`unknown target "${target}"`);
            break;
          }
          printTools(bridge, target as TargetName | undefined);
          break;
        }
        case 'call': {
          const [target, tool, ...jsonParts] = rest;
          if (!target || !tool) {
            out('usage: call <target> <tool> [json]');
            break;
          }
          if (!isTargetName(target)) {
            out(`unknown target "${target}"`);
            break;
          }
          const args = jsonParts.length > 0 ? (JSON.parse(jsonParts.join(' ')) as Record<string, unknown>) : {};
          const outcome = await bridge.call(target, tool, args);
          out(resultText(outcome.result));
          break;
        }
        case 'restart': {
          const target = rest[0];
          if (!target || !isTargetName(target)) {
            out('usage: restart <target>');
            break;
          }
          await bridge.stop(target);
          await bridge.start(target);
          break;
        }
        case 'enable':
        case 'disable': {
          const target = rest[0];
          if (!target || !isTargetName(target)) {
            out(`usage: ${command} <target>`);
            break;
          }
          const enabled = command.toLowerCase() === 'enable';
          config.targets[target].enabled = enabled;
          if (enabled) {
            await bridge.start(target);
          } else {
            await bridge.stop(target);
          }
          break;
        }
        case 'clear':
          process.stdout.write('\x1b[2J\x1b[H');
          if (!closed) rl.prompt();
          break;
        case 'quit':
        case 'exit':
          quitting = true;
          rl.close();
          break;
        default:
          out(`unknown command "${command}". Type "help".`);
      }
    } catch (error) {
      out(red(error instanceof Error ? error.message : String(error)));
    }
  }

  ready = true;
  if (!closed) rl.prompt();

  for (const line of pending.splice(0)) {
    if (quitting) break;
    await handle(line);
    if (!closed && interactive) rl.prompt(true);
  }

  await closePromise;
  closed = true;
  writeLog = defaultLogWriter;
  writeActivity = defaultActivityWriter;
  if (interactive) process.stdout.write('\n');
  await bridge.stopAll();
  return 0;
}

function formatActivity(event: ActivityEvent): string {
  const stamp = dim(event.time.toISOString().slice(11, 19));
  const who = dim(event.caller.padEnd(5));
  const where = event.target ? `${cyan(event.target)} ` : '';
  if (event.kind === 'call-start') {
    const args = event.args ? ` ${dim(event.args)}` : '';
    return `${stamp} ${who} ${cyan('→')} ${where}${bold(event.tool)}${args}`;
  }
  const verdict = event.ok ? green('ok') : red('failed');
  const timing = event.ms !== undefined ? dim(` ${event.ms}ms`) : '';
  const note = event.note ? dim(` (${event.note})`) : '';
  const error = event.error ? ` ${red(event.error)}` : '';
  return `${stamp} ${who} ${cyan('←')} ${where}${event.tool} ${verdict}${timing}${note}${error}`;
}

function defaultActivityWriter(event: ActivityEvent): void {
  process.stderr.write(`${formatActivity(event)}\n`);
}

let writeActivity: (event: ActivityEvent) => void = defaultActivityWriter;

async function runServe(
  config: PineappleConfig,
  transport: 'stdio' | 'http',
  options: Options,
): Promise<number> {
  const bridge = new Bridge(config);
  let shuttingDown = false;
  setActivityCaller('agent');

  const shutdown = async (code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await bridge.stopAll();
    } finally {
      process.exit(code);
    }
  };

  process.once('SIGINT', () => void shutdown(0));
  process.once('SIGTERM', () => void shutdown(0));

  await bridge.startAll();

  if (transport === 'http') {
    await startHttpServer(bridge, config, { port: options.port, host: options.host });
    log.info(`Point agents at http://${options.host ?? config.host}:${options.port ?? config.httpPort}/mcp`);
    return new Promise<number>(() => {
      // Stay alive; requests are handled by the HTTP server.
    });
  }

  await serveStdio(bridge, config);
  process.stdin.once('end', () => void shutdown(0));
  process.stdin.once('close', () => void shutdown(0));

  return new Promise<number>(() => {
    // Stay alive; the MCP client keeps the stdio transport open.
  });
}

async function withBridge(
  config: PineappleConfig,
  fn: (bridge: Bridge) => Promise<number>,
): Promise<number> {
  const bridge = new Bridge(config);
  try {
    await bridge.startAll();
    return await fn(bridge);
  } finally {
    await bridge.stopAll();
  }
}

function portOpen(port: number, host = '127.0.0.1', timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const finish = (open: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

interface AgentPlan {
  agent: AgentSpec;
  configPath: string;
  displayPath: string;
  file: Record<string, unknown>;
  servers: Record<string, unknown>;
  entry: Record<string, unknown>;
  existing?: unknown;
  status: 'created' | 'updated' | 'unchanged';
}

interface SetupCheck {
  targets: { target: TargetName; state: TargetState; toolCount: number; lastError?: string }[];
  studios: StudioInstance[];
  error?: string;
}

interface GuideWrite {
  path: string;
  displayPath: string;
  status: 'created' | 'updated' | 'unchanged' | 'kept';
}

function writeGuide(projectDir: string, global: boolean): GuideWrite {
  const guidePath = global
    ? join(homedir(), '.agents', 'pineapple-mcp.md')
    : join(projectDir, '.agents', 'pineapple-mcp.md');
  const body =
    `${GUIDE_MARKER} ${VERSION} — generated guide; edit your own copy or remove the marker to keep it. -->\n\n` +
    `${PLAYBOOK}\n`;

  let status: GuideWrite['status'] = 'created';
  if (existsSync(guidePath)) {
    const current = readFileSync(guidePath, 'utf8');
    if (!current.includes(GUIDE_MARKER)) status = 'kept';
    else if (current === body) status = 'unchanged';
    else status = 'updated';
  }

  if (status === 'created' || status === 'updated') {
    mkdirSync(dirname(guidePath), { recursive: true });
    writeFileSync(guidePath, body, 'utf8');
  }

  return {
    path: guidePath,
    displayPath: global ? guidePath : relative(projectDir, guidePath) || guidePath,
    status,
  };
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return value;
}

interface PromptState {
  rl: ReturnType<typeof createInterface>;
  queued: string[];
  waiters: ((value: string) => void)[];
}

let promptState: PromptState | undefined;

function closePrompts(): void {
  if (!promptState) return;
  const state = promptState;
  promptState = undefined;
  state.rl.close();
  while (state.waiters.length > 0) state.waiters.shift()?.('');
}

function promptStateFor(): PromptState {
  if (!promptState) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const state: PromptState = { rl, queued: [], waiters: [] };
    rl.on('line', (line) => {
      const waiter = state.waiters.shift();
      if (waiter) waiter(line);
      else state.queued.push(line);
    });
    rl.on('close', () => {
      while (state.waiters.length > 0) state.waiters.shift()?.('');
    });
    rl.on('SIGINT', () => {
      rl.close();
      process.exit(130);
    });
    promptState = state;
  }
  return promptState;
}

/** One readline for all setup questions; lines typed ahead are queued, not dropped. */
function ask(question: string): Promise<string> {
  const state = promptStateFor();
  const queued = state.queued.shift();
  if (queued !== undefined) {
    process.stdout.write(`${question}${queued}\n`);
    return Promise.resolve(queued);
  }
  return new Promise((resolve) => {
    state.waiters.push(resolve);
    state.rl.setPrompt(question);
    state.rl.prompt();
  });
}

async function confirm(question: string, defaultYes: boolean): Promise<boolean> {
  const answer = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

function candidateProjects(base: string): string[] {
  try {
    return readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => join(base, entry.name))
      .filter((dir) =>
        ['.git', 'package.json', '.agents', 'AGENTS.md', 'pyproject.toml'].some((marker) =>
          existsSync(join(dir, marker)),
        ),
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

async function chooseProjectDir(): Promise<string> {
  const base = process.cwd();
  const candidates = candidateProjects(base);
  process.stdout.write(`\n${bold('PineappleMCP setup')}\n`);
  if (candidates.length > 0) {
    process.stdout.write('Projects here:\n');
    candidates.forEach((dir, index) => process.stdout.write(`  ${index + 1}) ${dir}\n`));
    process.stdout.write(`  0) current folder\n`);
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const label = candidates.length > 0 ? 'Select a number, or type a path' : 'Project folder';
    const answer = (await ask(`${label} ${dim(`[${base}]`)}: `)).trim();
    if (!answer) return base;
    if (/^\d+$/.test(answer)) {
      const index = Number(answer);
      if (index === 0) return base;
      const picked = candidates[index - 1];
      if (picked) return picked;
      process.stdout.write(`${red(`No project number ${answer}.`)}\n`);
      continue;
    }
    const candidate = resolve(base, expandHome(answer));
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    process.stdout.write(`${red(`Not a folder: ${candidate}`)}\n`);
  }
  throw new Error('No project folder selected.');
}

async function chooseAgents(projectDir: string): Promise<AgentSpec[]> {
  process.stdout.write(`\n${bold('Agents')}\n`);
  AGENTS.forEach((agent, index) => {
    const detected = existsSync(join(projectDir, agent.configFile)) ? dim(' · config found') : '';
    process.stdout.write(`  ${index + 1}) ${agent.name.padEnd(12)} ${dim(agent.configFile)}${detected}\n`);
  });
  process.stdout.write(`  ${AGENTS.length + 1}) all of them\n`);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const answer = (await ask(`Select agents ${dim('[1]')}: `)).trim();
    if (!answer) return [AGENTS[0] as AgentSpec];
    if (answer === String(AGENTS.length + 1) || answer.toLowerCase() === 'all') return [...AGENTS];

    const picked: AgentSpec[] = [];
    let unknown: string | undefined;
    for (const piece of answer.split(/[,\s]+/)) {
      if (!piece) continue;
      if (/^\d+$/.test(piece) && Number(piece) === AGENTS.length + 1) return [...AGENTS];
      const agent = /^\d+$/.test(piece)
        ? AGENTS[Number(piece) - 1]
        : findAgent(piece);
      if (!agent) {
        unknown = piece;
        break;
      }
      if (!picked.includes(agent)) picked.push(agent);
    }
    if (!unknown && picked.length > 0) return picked;
    process.stdout.write(`${red(`Unknown selection${unknown ? ` "${unknown}"` : ''}.`)}\n`);
  }
  throw new Error('No agents selected.');
}

function printAgentList(): number {
  const lines = [`${bold('Supported agents')}`, ''];
  for (const agent of AGENTS) {
    const where = agent.supportsGlobal
      ? `${agent.configFile}  ${dim(`· global ${agent.globalConfigPath ?? ''}`)}`
      : agent.configFile;
    lines.push(`  ${agent.id.padEnd(9)} ${agent.name.padEnd(12)} ${where}`);
  }
  lines.push('');
  lines.push(dim('Use: pineapple-mcp setup --agent freebuff,claude or pineapple-mcp setup --all'));
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function bridgeEntry(targets: TargetName[]): { command: string; args: string[] } {
  const args = ['serve', '--stdio', '--target', targets.join(',') || 'roblox'];
  // Prefer the installed `pineapple-mcp` bin so the entry survives moving the checkout.
  // On Windows that bin is a .cmd shim, which MCP clients that spawn without a shell cannot run
  // directly, so Windows entries always use the node binary and the built entry point.
  if (process.platform !== 'win32' && resolveCommand('pineapple-mcp')) {
    return { command: 'pineapple-mcp', args };
  }
  const script = process.argv[1];
  if (!script) throw new Error('Could not locate the PineappleMCP entry point; run the built dist/cli.js.');
  return { command: process.execPath, args: [realpathSync(script), ...args] };
}

function readJsonObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  const text = readFileSync(configPath, 'utf8');
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${configPath} is not valid JSON (${error instanceof Error ? error.message : String(error)}). ` +
        'Fix or remove it, then re-run setup.',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function registrationStatus(
  configPath: string,
  container = 'mcpServers',
): 'missing' | 'invalid' | 'absent' | 'registered' {
  if (!existsSync(configPath)) return 'missing';
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';
    const servers = (parsed as Record<string, unknown>)[container];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return 'absent';
    return 'pineapple-mcp' in servers ? 'registered' : 'absent';
  } catch {
    return 'invalid';
  }
}

function registrationLabel(configPath: string, container = 'mcpServers'): string {
  switch (registrationStatus(configPath, container)) {
    case 'registered':
      return green('pineapple-mcp registered');
    case 'absent':
      return dim('no pineapple-mcp entry');
    case 'invalid':
      return red('invalid JSON');
    default:
      return dim('file not present');
  }
}

async function runSetup(config: PineappleConfig, options: Options): Promise<number> {
  const scope: 'project' | 'global' = options.global ? 'global' : 'project';
  const tty = Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
  const interactive = !options.global && tty;
  const projectDir = options.global
    ? resolve(options.dir ? expandHome(options.dir) : process.cwd())
    : options.dir
      ? resolve(expandHome(options.dir))
      : interactive
        ? await chooseProjectDir()
        : resolve(process.cwd());
  if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) {
    throw new Error(`Project directory not found: ${projectDir}`);
  }

  let agents: AgentSpec[];
  if (options.agents && options.agents.length > 0) agents = parseAgents(options.agents.join(','));
  else if (options.allAgents) agents = [...AGENTS];
  else if (options.global) agents = [AGENTS[0] as AgentSpec];
  else if (interactive) agents = await chooseAgents(projectDir);
  else agents = [AGENTS[0] as AgentSpec];

  if (scope === 'global') {
    const unsupported = agents.filter((agent) => !agent.supportsGlobal);
    if (unsupported.length > 0) {
      throw new Error(
        `Global setup is only supported for Freebuff right now; ${unsupported
          .map((agent) => agent.name)
          .join(', ')} must be configured inside a project.`,
      );
    }
  }

  const command = bridgeEntry(enabledTargets(config));
  const plans: AgentPlan[] = [];
  for (const agent of agents) {
    const configPath =
      scope === 'global'
        ? (agent.globalConfigPath as string)
        : join(projectDir, agent.configFile);

    if (
      !options.global &&
      agent.id === 'opencode' &&
      existsSync(join(projectDir, 'opencode.jsonc')) &&
      !existsSync(configPath)
    ) {
      throw new Error(
        `OpenCode already uses opencode.jsonc in ${projectDir}. PineappleMCP writes opencode.json; ` +
          'merge the pineapple-mcp entry manually or rename the JSONC config first.',
      );
    }

    const file = readJsonObject(configPath);
    const current = file[agent.container];
    if (current !== undefined && (current === null || typeof current !== 'object' || Array.isArray(current))) {
      throw new Error(`${configPath}: "${agent.container}" must be an object.`);
    }
    const servers = { ...((current as Record<string, unknown> | undefined) ?? {}) };
    const entry = agent.buildEntry(command);
    const existing = servers['pineapple-mcp'];
    const identical = existing !== undefined && JSON.stringify(existing) === JSON.stringify(entry);

    let status: AgentPlan['status'];
    if (existing === undefined) status = 'created';
    else if (identical) status = 'unchanged';
    else if (options.force) status = 'updated';
    else if (interactive) status = 'updated';
    else {
      throw new Error(
        `${configPath} already defines a different "pineapple-mcp" entry. Re-run with --force to replace it.`,
      );
    }

    plans.push({
      agent,
      configPath,
      displayPath: options.global ? configPath : relative(projectDir, configPath) || configPath,
      file,
      servers,
      entry,
      existing,
      status,
    });
  }

  const todo = plans.filter((plan) => plan.status !== 'unchanged');
  if (interactive && todo.length > 0 && !options.force) {
    const replacing = todo.filter((plan) => plan.existing !== undefined);
    process.stdout.write(`\n${bold('Install plan')}\n`);
    for (const plan of todo) {
      process.stdout.write(
        `  ${plan.agent.name.padEnd(12)} ${
          plan.status === 'created' ? green('created') : yellow('updated')
        }  ${plan.displayPath}\n`,
      );
    }
    const question =
      replacing.length > 0
        ? `Replace the existing pineapple-mcp entry in ${replacing
            .map((plan) => plan.displayPath)
            .join(', ')}?`
        : `Plant pineapple-mcp in ${projectDir} for ${todo.map((plan) => plan.agent.name).join(', ')}?`;
    if (!(await confirm(question, replacing.length === 0))) {
      closePrompts();
      process.stdout.write('Cancelled — nothing written.\n');
      return 1;
    }
  }
  if (interactive) closePrompts();

  for (const plan of plans) {
    if (plan.status === 'unchanged') continue;
    const file = { ...plan.file };
    if (Object.keys(file).length === 0 && plan.agent.defaults) Object.assign(file, plan.agent.defaults);
    file[plan.agent.container] = { ...plan.servers, 'pineapple-mcp': plan.entry };
    mkdirSync(dirname(plan.configPath), { recursive: true });
    writeFileSync(plan.configPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  }

  const guide = writeGuide(projectDir, options.global);

  let check: SetupCheck | undefined;
  if (options.check) {
    const bridge = new Bridge(config);
    check = { targets: [], studios: [] };
    try {
      await bridge.startAll();
      check.studios = await bridge.waitForStudio(5000).catch(() => [] as StudioInstance[]);
    } catch (error) {
      check.error = error instanceof Error ? error.message : String(error);
    } finally {
      check.targets = bridge.status().targets.map((target) => ({
        target: target.target,
        state: target.state,
        toolCount: target.toolCount,
        lastError: target.lastError,
      }));
      await bridge.stopAll();
    }
  }

  const first = plans[0] as AgentPlan;

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          scope,
          projectDir,
          agents: plans.map((plan) => ({
            id: plan.agent.id,
            name: plan.agent.name,
            configPath: plan.configPath,
            displayPath: plan.displayPath,
            status: plan.status,
            entry: plan.entry,
          })),
          configPath: first.configPath,
          serverName: 'pineapple-mcp',
          status: first.status,
          entry: first.entry,
          guide,
          check,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const lines: string[] = [];
  lines.push(`\n${bold(`PineappleMCP ${VERSION} setup`)}`);
  lines.push(
    `  scope:   ${
      scope === 'global'
        ? 'global — every project'
        : `project — ${plans.length} agent${plans.length === 1 ? '' : 's'}`
    }`,
  );
  lines.push(`  project: ${projectDir}`);
  lines.push(`  agents:`);
  for (const plan of plans) {
    const label =
      plan.status === 'created'
        ? green('created')
        : plan.status === 'updated'
          ? yellow('updated')
          : green('already configured');
    lines.push(`    ${plan.agent.name.padEnd(12)} ${label}  ${plan.displayPath}`);
  }
  const guideLabel =
    guide.status === 'created'
      ? green('created')
      : guide.status === 'updated'
        ? yellow('updated')
        : guide.status === 'kept'
          ? yellow('kept (custom content)')
          : dim('unchanged');
  lines.push(`  guide:   ${guideLabel}  ${guide.displayPath}`);
  lines.push(`  command: ${command.command} ${command.args.join(' ')}`);

  if (check) {
    lines.push('');
    if (check.error) {
      lines.push(`${red('Live check failed:')} ${check.error}`);
      if (await portOpen(DEFAULT_ROBLOX_MCP_PORT)) {
        lines.push(`  ${yellow(`port ${DEFAULT_ROBLOX_MCP_PORT} is in use — another bridge is already running.`)}`);
        lines.push(`  ${dim('The config is valid; stop that bridge before the agent starts its own.')}`);
      }
    } else {
      for (const target of check.targets) {
        if (target.state === 'disabled') continue;
        lines.push(
          `  ${target.target.padEnd(7)} ${stateLabel(target.state)}  ${String(target.toolCount).padStart(3)} tools` +
            (target.lastError ? `  ${red(target.lastError)}` : ''),
        );
        if (target.target === 'roblox' && target.state === 'connected') {
          if (check.studios.length === 0) {
            lines.push(`          ${yellow('no Studio instance connected yet')}`);
          } else {
            for (const studio of check.studios) {
              lines.push(
                `          → ${bold(String(studio.name ?? '(unnamed place)'))} ${dim(`[${studio.mode ?? '?'}] ${studio.id}`)}`,
              );
            }
          }
        }
      }
    }
  } else {
    lines.push('');
    lines.push(dim('Live check skipped (--no-check).'));
  }

  lines.push('');
  lines.push(bold('Next'));
  if (scope === 'global') {
    lines.push('  • Restart Freebuff. ~/.agents/mcp.json applies to every project and overrides a');
    lines.push('    project entry with the same name.');
  } else {
    lines.push(
      `  • Restart ${plans.map((plan) => plan.agent.name).join(', ')} in ${projectDir} — ` +
        'MCP config is read only at startup.',
    );
    lines.push('  • Approve any project MCP prompt your agent shows.');
  }
  if (plans.some((plan) => plan.agent.id === 'freebuff')) {
    lines.push('  • Freebuff: approve the config prompt or start it with --trust-agents.');
  }
  lines.push('  • Keep Studio open with Assistant → … → Manage MCP Servers → Enable Studio as MCP server.');
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function runDoctor(config: PineappleConfig): Promise<number> {
  const lines: string[] = [];
  lines.push(`${bold('PineappleMCP')} ${VERSION}`);
  lines.push(`node ${process.version} · ${process.platform} · ${process.arch}`);
  lines.push(`config: ${config.configPath ?? dim('(defaults)')}`);

  for (const target of TARGETS) {
    const targetConfig = config.targets[target];
    lines.push('');
    lines.push(`${bold(target)} — ${targetConfig.enabled ? green('enabled') : dim('disabled')}`);
    if (!targetConfig.enabled) {
      if (targetConfig.note) lines.push(`  ${dim(targetConfig.note)}`);
      continue;
    }
    if (!targetConfig.backend) {
      lines.push(`  ${red('✗ no launch command')}`);
      if (targetConfig.note) lines.push(`  ${dim(targetConfig.note)}`);
      continue;
    }

    lines.push(`  origin:  ${targetConfig.backend.origin}`);
    lines.push(`  command: ${targetConfig.backend.command} ${targetConfig.backend.args.join(' ')}`.trimEnd());
    const problem = backendProblem(targetConfig.backend);
    lines.push(problem ? `  ${red('✗')} ${problem}` : `  ${green('✓')} launch command present`);

    if (target === 'roblox') {
      const open = await portOpen(DEFAULT_ROBLOX_MCP_PORT);
      lines.push(
        open
          ? `  ${green('✓')} port ${DEFAULT_ROBLOX_MCP_PORT} is in use (a bridge is already running)`
          : `  ${dim('•')} port ${DEFAULT_ROBLOX_MCP_PORT} is free (normal when no bridge is running)`,
      );
      lines.push(
        `  ${dim('Studio side: open a place, then Assistant > … > Manage MCP Servers > Enable Studio as MCP server.')}`,
      );
    }
  }

  lines.push('');
  lines.push(bold('agent configs'));
  for (const agent of AGENTS) {
    const configPath = join(process.cwd(), agent.configFile);
    lines.push(
      `  ${agent.name.padEnd(15)} ${configPath}: ${registrationLabel(configPath, agent.container)}`,
    );
  }
  const homeMcp = join(homedir(), '.agents', 'mcp.json');
  lines.push(`  ${'Freebuff (home)'.padEnd(15)} ${homeMcp}: ${registrationLabel(homeMcp)}`);
  const anyRegistered = AGENTS.some(
    (agent) => registrationStatus(join(process.cwd(), agent.configFile), agent.container) === 'registered',
  );
  if (!anyRegistered && registrationStatus(homeMcp) !== 'registered') {
    lines.push(`  ${dim('run "pineapple-mcp setup" to register this bridge for an agent')}`);
  }

  lines.push('');
  lines.push(`${dim('Start the dashboard with "pineapple-mcp" or feed an agent with "pineapple-mcp serve --stdio".')}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${red(error instanceof Error ? error.message : String(error))}\n`);
    printUsage();
    return 2;
  }

  if (options.help) {
    printUsage();
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (options.listAgents) {
    return printAgentList();
  }

  let targets: TargetName[] | undefined;
  if (options.target) {
    try {
      targets = parseTargetList(options.target);
    } catch (error) {
      process.stderr.write(`${red(error instanceof Error ? error.message : String(error))}\n`);
      return 2;
    }
  }

  const config = loadConfig({
    targets,
    configPath: options.config,
    logLevel: options.logLevel,
  });
  log.setLevel(config.logLevel);
  writeLog = defaultLogWriter;
  log.subscribe((entry) => writeLog(entry));
  setActivityCaller('cli');
  onActivity((event) => writeActivity(event));

  const [command = 'repl', ...rest] = options.args;

  switch (command) {
    case 'repl':
    case 'ui':
    case 'dashboard':
      return runRepl(config);

    case 'serve':
      return runServe(config, options.transport ?? 'stdio', options);

    case 'status':
      return withBridge(config, async (bridge) => {
        await printStatus(bridge, config, options.json);
        return 0;
      });

    case 'tools':
      return withBridge(config, async (bridge) => {
        const rawTarget = rest[0];
        if (rawTarget && !isTargetName(rawTarget)) {
          process.stderr.write(`Unknown target "${rawTarget}". Valid: ${TARGETS.join(', ')}.\n`);
          return 2;
        }
        const target = rawTarget && isTargetName(rawTarget) ? rawTarget : undefined;
        if (options.json) {
          const tools = bridge
            .exposedTools()
            .filter((tool) => !target || tool.target === target);
          process.stdout.write(`${JSON.stringify(tools, null, 2)}\n`);
        } else {
          printTools(bridge, target);
        }
        return 0;
      });

    case 'studios':
      return withBridge(config, async (bridge) => {
        const studios = await bridge.waitForStudio(options.json ? 5000 : config.waitForStudioMs);
        if (options.json) {
          process.stdout.write(`${JSON.stringify(studios, null, 2)}\n`);
        } else {
          printStudios(studios);
        }
        return studios.length > 0 ? 0 : 1;
      });

    case 'call': {
      const [target, tool, ...jsonParts] = rest;
      if (!target || !tool) {
        process.stderr.write('usage: pineapple-mcp call <target> <tool> [json]\n');
        return 2;
      }
      if (!isTargetName(target)) {
        process.stderr.write(`Unknown target "${target}". Valid: ${TARGETS.join(', ')}.\n`);
        return 2;
      }
      let args: Record<string, unknown> = {};
      if (jsonParts.length > 0) {
        try {
          args = JSON.parse(jsonParts.join(' ')) as Record<string, unknown>;
        } catch {
          process.stderr.write('Arguments must be valid JSON.\n');
          return 2;
        }
      }
      return withBridge(config, async (bridge) => {
        const outcome = await bridge.call(target, tool, args);
        process.stdout.write(`${resultText(outcome.result)}\n`);
        return outcome.result.isError ? 1 : 0;
      });
    }

    case 'setup':
    case 'init':
      return runSetup(config, options);

    case 'doctor':
      return runDoctor(config);

    case 'bench':
      return runBench(config, options.json);

    case 'help':
      printUsage();
      return 0;

    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return 0;

    default:
      process.stderr.write(`Unknown command "${command}".\n\n`);
      printUsage();
      return 2;
  }
}

const invokedDirectly = ((): boolean => {
  const entrypoint = process.argv[1];
  if (!entrypoint) return false;
  try {
    return realpathSync(entrypoint) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  void main(process.argv.slice(2)).then(
    (code) => {
      closePrompts();
      if (code !== 0) process.exitCode = code;
    },
    (error) => {
      closePrompts();
      process.stderr.write(`${red(error instanceof Error ? error.message : String(error))}\n`);
      process.exitCode = 1;
    },
  );
}

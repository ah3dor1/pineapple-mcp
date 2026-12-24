import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type TargetName = 'roblox' | 'blender';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

// Keys live with the user, not in this repo: a project .env is loaded when present, without
// overriding anything already exported in the shell. Missing file and older Node are both fine.
//
// An MCP client launches this server from its own working directory, which is usually not the
// package directory, so the .env beside the package is loaded as well as the one in the cwd.
function loadLocalEnv(): void {
  if (typeof process.loadEnvFile !== 'function') return;
  // dist/config.js -> dist -> package root, and src/config.ts -> src -> package root.
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const candidate of [join(packageRoot, '.env'), join(process.cwd(), '.env')]) {
    if (!existsSync(candidate)) continue;
    try {
      process.loadEnvFile(candidate);
    } catch {
      // Unreadable or malformed .env: exported variables still work.
    }
  }
}

loadLocalEnv();

export const TARGETS: TargetName[] = ['roblox', 'blender'];
export const VERSION = '0.1.0';

/** Product name used for the config file and environment prefix. */
export const ENV_PREFIX = 'PINEAPPLE_MCP_';
/** Pre-rename prefix, still honored so existing setups keep working. */
export const LEGACY_ENV_PREFIX = 'BETTER_MCP_';
export const CONFIG_FILENAME = 'pineapple-mcp.config.json';
export const LEGACY_CONFIG_FILENAME = 'better-mcp.config.json';

/**
 * Reads an environment setting, preferring the current `PINEAPPLE_MCP_*` name and
 * falling back to the pre-rename `BETTER_MCP_*` one. An empty current value is
 * treated as unset so a blank variable cannot mask a working legacy one.
 */
export function envValue(name: string): string | undefined {
  const current = process.env[`${ENV_PREFIX}${name}`];
  if (current !== undefined && current !== '') return current;
  const legacy = process.env[`${LEGACY_ENV_PREFIX}${name}`];
  if (legacy !== undefined && legacy !== '') return legacy;
  return undefined;
}

/** Default local port the Studio MCP proxy listens on; Studio dials this port. */
export const DEFAULT_ROBLOX_MCP_PORT = 13469;

export interface BackendSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  /** Human readable description of how this backend was found. */
  origin: string;
}

export interface TargetConfig {
  enabled: boolean;
  note?: string;
  backend?: BackendSpec;
}

export interface PineappleConfig {
  targets: Record<TargetName, TargetConfig>;
  httpPort: number;
  host: string;
  logLevel: LogLevel;
  waitForStudioMs: number;
  callTimeoutMs: number;
  configPath?: string;
}

interface RawTargetConfig {
  enabled?: boolean;
}

interface RawBackendConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

interface RawConfig {
  targets?: Partial<Record<TargetName, RawTargetConfig>>;
  backends?: Partial<Record<TargetName, RawBackendConfig>>;
  httpPort?: number;
  host?: string;
  logLevel?: LogLevel;
  waitForStudioMs?: number;
  callTimeoutMs?: number;
}

export interface LoadConfigOptions {
  /** Explicit target selection (CLI `--target`). Unlisted targets are disabled. */
  targets?: TargetName[];
  configPath?: string;
  logLevel?: LogLevel;
}

export function isTargetName(value: string): value is TargetName {
  return (TARGETS as string[]).includes(value);
}

export function splitArgs(input: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    out.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return out;
}

function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function pathExtensions(): string[] {
  if (process.platform !== 'win32') return [''];
  return (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
}

function findOnPath(command: string): string | undefined {
  if (command.includes('/') || command.includes('\\') || isAbsolute(command)) {
    return existsSync(command) ? command : undefined;
  }
  // Windows resolves bare names through PATHEXT (node -> node.exe, pineapple-mcp -> .cmd),
  // and PATH entries may be wrapped in quotes when they contain spaces.
  const extensions = pathExtensions();
  for (const rawDir of (process.env.PATH ?? '').split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidates =
      process.platform === 'win32' && extname(command) === ''
        ? [...extensions.map((ext) => join(dir, `${command}${ext}`)), join(dir, command)]
        : [join(dir, command)];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function expandEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);
}

export function resolveCommand(command: string): string | undefined {
  return findOnPath(command);
}

/** Returns a human readable problem with a backend launch command, if any. */
export function backendProblem(backend: BackendSpec): string | undefined {
  if (!findOnPath(backend.command)) {
    return `launch command not found: ${backend.command}`;
  }
  for (const arg of backend.args) {
    // Skip switches such as -x or cmd.exe's /c. A Unix absolute path is longer than two chars.
    if (/^[-/][a-zA-Z]$/.test(arg)) continue;
    if (arg.includes('/') || arg.includes('\\') || isAbsolute(arg)) {
      if (!existsSync(expandEnvVars(arg))) return `server binary not found: ${arg}`;
    }
  }
  return undefined;
}

function newestStudioMcpExe(root: string): string | undefined {
  const versionsDir = join(root, 'versions');
  if (!existsSync(versionsDir)) return undefined;

  const candidates: { path: string; mtime: number }[] = [];
  for (const entry of readdirSync(versionsDir)) {
    const exe = join(versionsDir, entry, 'StudioMCP.exe');
    if (!existsSync(exe)) continue;
    try {
      candidates.push({ path: exe, mtime: statSync(exe).mtimeMs });
    } catch {
      // Ignore unreadable version folders.
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.path;
}

function detectVinegar(): { backend?: BackendSpec; note?: string } {
  const roots = [
    envValue('VINEGAR_ROOT'),
    join(homedir(), '.var/app/org.vinegarhq.Vinegar/data/vinegar'),
    join(homedir(), '.local/share/vinegar'),
    join(homedir(), '.vinegar'),
  ].filter((value): value is string => Boolean(value));

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const exe = newestStudioMcpExe(root);
    if (!exe) continue;

    const wine =
      [join(root, 'kombucha/bin/wine'), join(root, 'bin/wine')].find((candidate) => existsSync(candidate)) ??
      findOnPath('wine');
    if (!wine) continue;

    const prefixes = [join(root, 'prefixes/studio'), join(root, 'prefixes/robloxstudio'), join(root, 'prefix')];
    const prefix = prefixes.find((candidate) => existsSync(candidate));

    return {
      backend: {
        command: wine,
        args: [exe],
        env: {
          WINEPREFIX: prefix ?? join(root, 'prefixes/studio'),
          WINEDEBUG: process.env.WINEDEBUG ?? '-all',
        },
        origin: `Vinegar / Wine (${root})`,
      },
    };
  }
  return {};
}

function detectRobloxServer(): { backend?: BackendSpec; note?: string } {
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA ??
      (process.env.USERPROFILE ? join(process.env.USERPROFILE, 'AppData', 'Local') : undefined);
    if (localAppData) {
      const bat = join(localAppData, 'Roblox', 'mcp.bat');
      if (existsSync(bat)) {
        return {
          backend: {
            // mcp.bat is a batch file, so cmd.exe has to run it. Its folder is the working
            // directory because the launcher resolves files next to itself.
            command: 'cmd.exe',
            args: ['/d', '/c', bat],
            env: {},
            cwd: dirname(bat),
            origin: 'Roblox Studio (Windows mcp.bat)',
          },
        };
      }
    }
  }

  if (process.platform === 'darwin') {
    const binary = '/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP';
    if (existsSync(binary)) {
      return {
        backend: {
          command: binary,
          args: [],
          env: {},
          origin: 'Roblox Studio (macOS StudioMCP)',
        },
      };
    }
  }

  const vinegar = detectVinegar();
  if (vinegar.backend) return vinegar;

  return {
    note:
      'Could not find the Roblox Studio MCP server. Enable it in Studio (Assistant > ... > Manage MCP Servers > ' +
      'Enable Studio as MCP server), then set backends.roblox in pineapple-mcp.config.json or PINEAPPLE_MCP_ROBLOX_COMMAND.',
  };
}

/**
 * Blender is bridged through its own MCP server, which relays to the Blender addon on
 * localhost:9876. `uvx blender-mcp` is the usual install; a bare `blender-mcp` on PATH wins.
 */
function detectBlenderServer(): { backend?: BackendSpec; note?: string } {
  const direct = findOnPath('blender-mcp');
  if (direct) {
    return {
      backend: { command: direct, args: [], env: {}, origin: `Blender MCP (${direct})` },
    };
  }
  const uvx = findOnPath('uvx');
  if (uvx) {
    return {
      backend: { command: uvx, args: ['blender-mcp'], env: {}, origin: 'Blender MCP (uvx blender-mcp)' },
    };
  }
  return {
    note:
      'Blender MCP server not found. Install it with `uvx blender-mcp`, or set backends.blender in ' +
      'pineapple-mcp.config.json / PINEAPPLE_MCP_BLENDER_COMMAND. Inside Blender, start the MCP addon ' +
      '(it listens on localhost:9876).',
  };
}

function readRawConfig(configPath?: string): { raw: RawConfig; path?: string } {
  const explicit = configPath ?? envValue('CONFIG');
  const candidates = explicit
    ? [resolve(explicit)]
    : [
        resolve(process.cwd(), CONFIG_FILENAME),
        // Pre-rename file name: keep working until the user renames it.
        resolve(process.cwd(), LEGACY_CONFIG_FILENAME),
      ];
  const candidate = candidates.find((value) => existsSync(value));
  if (!candidate) return { raw: {} };
  try {
    const raw = JSON.parse(readFileSync(candidate, 'utf8')) as RawConfig;
    return { raw, path: candidate };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid config at ${candidate}: ${message}`);
  }
}

function applyRawBackend(raw: RawBackendConfig, baseDir: string, configFile: string): BackendSpec {
  const resolvePath = (value: string) =>
    value.startsWith('./') || value.startsWith('../') ? resolve(baseDir, value) : value;

  return {
    command: resolvePath(raw.command ?? ''),
    args: (raw.args ?? []).map((arg) =>
      arg.startsWith('./') || arg.startsWith('../') ? resolve(baseDir, arg) : arg,
    ),
    env: { ...(raw.env ?? {}) },
    cwd: raw.cwd ? (isAbsolute(raw.cwd) ? raw.cwd : resolve(baseDir, raw.cwd)) : undefined,
    origin: `${basename(configFile)} (${raw.command ?? 'no command'})`,
  };
}

function envLogLevel(): LogLevel | undefined {
  const value = envValue('LOG_LEVEL')?.toLowerCase();
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') return value;
  return undefined;
}

export function loadConfig(options: LoadConfigOptions = {}): PineappleConfig {
  const { raw, path } = readRawConfig(options.configPath);
  const detected = detectRobloxServer();
  const blender = detectBlenderServer();

  const targets: Record<TargetName, TargetConfig> = {
    roblox: {
      enabled: true,
      backend: detected.backend,
      note: detected.note,
    },
    blender: {
      // On by default when the server is installed: one bridge, both toolsets.
      enabled: Boolean(blender.backend),
      backend: blender.backend,
      note: blender.note,
    },
  };

  if (raw.targets?.roblox?.enabled !== undefined) targets.roblox.enabled = raw.targets.roblox.enabled;
  if (raw.targets?.blender?.enabled !== undefined) targets.blender.enabled = raw.targets.blender.enabled;

  const baseDir = path ? dirname(path) : process.cwd();
  if (raw.backends?.roblox?.command) {
    targets.roblox.backend = applyRawBackend(raw.backends.roblox, baseDir, path ?? CONFIG_FILENAME);
    targets.roblox.note = undefined;
  }
  if (raw.backends?.blender?.command) {
    targets.blender.backend = applyRawBackend(raw.backends.blender, baseDir, path ?? CONFIG_FILENAME);
    targets.blender.note = undefined;
    if (raw.targets?.blender?.enabled === undefined) targets.blender.enabled = true;
  }

  // Environment overrides for machines where auto-detection cannot see the install.
  const envCommand = envValue('ROBLOX_COMMAND');
  if (envCommand) {
    const wine = envValue('ROBLOX_WINE');
    const args = splitArgs(envValue('ROBLOX_ARGS') ?? '');
    const prefix = envValue('ROBLOX_WINEPREFIX');
    targets.roblox.backend = {
      command: wine ?? envCommand,
      args: wine ? [envCommand, ...args] : args,
      env: {
        ...(prefix ? { WINEPREFIX: prefix } : {}),
        ...(wine ? { WINEDEBUG: process.env.WINEDEBUG ?? '-all' } : {}),
      },
      origin: 'environment (ROBLOX_COMMAND)',
    };
    targets.roblox.note = undefined;
  } else {
    const prefix = envValue('ROBLOX_WINEPREFIX');
    if (prefix && targets.roblox.backend) targets.roblox.backend.env.WINEPREFIX = prefix;
  }

  const blenderCommand = envValue('BLENDER_COMMAND');
  if (blenderCommand) {
    targets.blender.backend = {
      command: blenderCommand,
      args: splitArgs(envValue('BLENDER_ARGS') ?? ''),
      env: {},
      origin: 'environment (BLENDER_COMMAND)',
    };
    targets.blender.note = undefined;
    if (raw.targets?.blender?.enabled === undefined) targets.blender.enabled = true;
  }

  const envTargets = envValue('TARGETS');
  if (envTargets) {
    const list = envTargets
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(isTargetName);
    for (const target of TARGETS) targets[target].enabled = list.includes(target);
  }

  if (options.targets) {
    for (const target of TARGETS) targets[target].enabled = options.targets.includes(target);
  }

  const httpPort =
    Number(envValue('HTTP_PORT')) || raw.httpPort || 8787;

  return {
    targets,
    httpPort,
    host: envValue('HOST') ?? raw.host ?? '127.0.0.1',
    logLevel: options.logLevel ?? envLogLevel() ?? raw.logLevel ?? 'info',
    waitForStudioMs: raw.waitForStudioMs ?? 15000,
    callTimeoutMs: raw.callTimeoutMs ?? 300000,
    configPath: path,
  };
}

export function enabledTargets(config: PineappleConfig): TargetName[] {
  return TARGETS.filter((target) => config.targets[target].enabled);
}

export function backendEnv(backend: BackendSpec): Record<string, string> {
  return { ...cleanEnv(process.env), ...backend.env };
}

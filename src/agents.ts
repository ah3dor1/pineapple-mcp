import { homedir } from 'node:os';
import { join } from 'node:path';

export type AgentId = 'freebuff' | 'claude' | 'opencode' | 'cursor' | 'vscode' | 'gemini';

export interface ServerCommand {
  command: string;
  args: string[];
}

export interface AgentSpec {
  id: AgentId;
  name: string;
  aliases: string[];
  /** Project-relative config file. */
  configFile: string;
  /** Top-level JSON key that holds MCP servers in this agent's config. */
  container: string;
  supportsGlobal: boolean;
  globalConfigPath?: string;
  buildEntry: (server: ServerCommand) => Record<string, unknown>;
  /** Keys added only when creating a brand-new config file. */
  defaults?: Record<string, unknown>;
}

const stdioEntry = (server: ServerCommand): Record<string, unknown> => ({
  command: server.command,
  args: server.args,
});

export const AGENTS: AgentSpec[] = [
  {
    id: 'freebuff',
    name: 'Freebuff',
    aliases: ['freebuff-cli', 'codebuff'],
    configFile: join('.agents', 'mcp.json'),
    container: 'mcpServers',
    supportsGlobal: true,
    globalConfigPath: join(homedir(), '.agents', 'mcp.json'),
    buildEntry: stdioEntry,
  },
  {
    id: 'claude',
    name: 'Claude Code',
    aliases: ['claude-code', 'claudecode'],
    configFile: '.mcp.json',
    container: 'mcpServers',
    supportsGlobal: false,
    buildEntry: stdioEntry,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    aliases: ['open-code', 'opencode-ai'],
    configFile: 'opencode.json',
    container: 'mcp',
    supportsGlobal: false,
    buildEntry: (server) => ({
      type: 'local',
      command: [server.command, ...server.args],
      enabled: true,
    }),
    defaults: { $schema: 'opencode.ai/config.json' },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    aliases: ['cursor-ide'],
    configFile: join('.cursor', 'mcp.json'),
    container: 'mcpServers',
    supportsGlobal: false,
    buildEntry: stdioEntry,
  },
  {
    id: 'vscode',
    name: 'VS Code',
    aliases: ['vs-code', 'vscode-copilot', 'copilot'],
    configFile: join('.vscode', 'mcp.json'),
    container: 'servers',
    supportsGlobal: false,
    buildEntry: (server) => ({
      type: 'stdio',
      command: server.command,
      args: server.args,
    }),
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    aliases: ['gemini-cli', 'gemini'],
    configFile: join('.gemini', 'settings.json'),
    container: 'mcpServers',
    supportsGlobal: false,
    buildEntry: stdioEntry,
  },
];

const normalize = (value: string): string => value.trim().toLowerCase().replace(/[\s_-]+/g, '');

export function findAgent(value: string): AgentSpec | undefined {
  const name = normalize(value);
  return AGENTS.find(
    (agent) =>
      normalize(agent.id) === name ||
      normalize(agent.name) === name ||
      agent.aliases.some((alias) => normalize(alias) === name),
  );
}

export function parseAgents(value: string): AgentSpec[] {
  const picked: AgentSpec[] = [];
  const add = (agent: AgentSpec): void => {
    if (!picked.includes(agent)) picked.push(agent);
  };

  const whole = findAgent(value);
  if (whole) return [whole];

  for (const group of value.split(',')) {
    const trimmed = group.trim();
    if (!trimmed) continue;
    if (trimmed === '*' || normalize(trimmed) === 'all') return [...AGENTS];

    const direct = findAgent(trimmed);
    if (direct) {
      add(direct);
      continue;
    }

    for (const piece of trimmed.split(/\s+/)) {
      const agent = findAgent(piece);
      if (!agent) {
        throw new Error(
          `Unknown agent "${piece}". Supported: ${AGENTS.map((entry) => entry.id).join(', ')}, all.`,
        );
      }
      add(agent);
    }
  }
  if (picked.length === 0) throw new Error('--agent needs at least one agent.');
  return picked;
}

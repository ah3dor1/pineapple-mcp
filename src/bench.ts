import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { createConnection } from 'node:net';
import { realpathSync } from 'node:fs';
import { DEFAULT_ROBLOX_MCP_PORT, VERSION, backendEnv, type PineappleConfig } from './config.js';

/**
 * An A/B of the two ways an agent can reach Roblox Studio: Roblox's own MCP
 * server ("native") and this bridge ("pineapple"). Both are spoken to over
 * stdio with the same client, and the same read-only work is requested from
 * each, so the numbers are comparable.
 *
 * What this measures is cost: tool schema context, tool calls, payload bytes
 * and latency. It cannot measure whether an agent builds a better scene —
 * that needs a model in the loop; see "Comparing it fairly" in the README.
 */

const STUDIO_WAIT_MS = 60_000;
const CALL_TIMEOUT_MS = 120_000;

const AUDIT_LUAU = `local parts, colors, mats = 0, {}, {}
for _, d in ipairs(workspace:GetDescendants()) do
  if d:IsA("BasePart") then
    parts += 1
    if d.Material ~= Enum.Material.Plastic then mats[d.Material.Name] = true end
    colors[string.format("%d,%d,%d", d.Color.R * 255, d.Color.G * 255, d.Color.B * 255)] = true
  end
end
local mc, cc = 0, 0
for _ in pairs(mats) do mc += 1 end
for _ in pairs(colors) do cc += 1 end
return string.format("workspace: %d parts, %d materials, %d colours", parts, mc, cc)`;

interface Step {
  tool: string;
  args: Record<string, unknown>;
  /** The raw Studio server needs an explicit studio_id; the bridge fills it in. */
  studio?: boolean;
}

interface Scenario {
  name: string;
  native: Step[];
  bridge: Step[];
}

const SCENARIOS: Scenario[] = [
  {
    name: 'orient',
    native: [
      { tool: 'get_studio_state', args: {}, studio: true },
      { tool: 'list_roblox_skills', args: {} },
      { tool: 'get_console_output', args: {}, studio: true },
    ],
    bridge: [{ tool: 'bridge_roblox_brief', args: {} }],
  },
  {
    name: 'skill',
    native: [
      { tool: 'list_roblox_skills', args: {} },
      { tool: 'get_roblox_skill', args: { skill_name: 'rbx-scene-analysis' }, studio: true },
    ],
    bridge: [{ tool: 'bridge_roblox_skill', args: { query: 'scene analysis' } }],
  },
  {
    name: 'inspect',
    native: [{ tool: 'inspect_instance', args: { path: 'Workspace' }, studio: true }],
    bridge: [{ tool: 'bridge_roblox_inspect', args: { path: 'Workspace', include_source: false } }],
  },
  {
    name: 'console',
    native: [{ tool: 'get_console_output', args: {}, studio: true }],
    bridge: [{ tool: 'bridge_roblox_console', args: { mode: 'errors' } }],
  },
  {
    name: 'find',
    native: [
      { tool: 'script_search', args: { keywords: 'player' }, studio: true },
      {
        tool: 'search_game_tree',
        args: { datamodel_type: 'Edit', max_depth: 2, head_limit: 20 },
        studio: true,
      },
    ],
    bridge: [{ tool: 'bridge_roblox_find', args: { query: 'player', scope: 'both' } }],
  },
  {
    name: 'verify',
    native: [
      { tool: 'execute_luau', args: { code: AUDIT_LUAU, datamodel_type: 'Edit' }, studio: true },
    ],
    bridge: [{ tool: 'bridge_roblox_check', args: { paths: ['Workspace'] } }],
  },
];

interface Session {
  label: string;
  client: Client;
  tools: Tool[];
  schemaBytes: number;
  studioId?: string;
  close: () => Promise<void>;
}

interface StepResult {
  tool: string;
  ok: boolean;
  ms: number;
  inBytes: number;
  outBytes: number;
  error?: string;
}

interface ScenarioResult {
  name: string;
  calls: number;
  ms: number;
  outBytes: number;
  failed: number;
  steps: StepResult[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function portOpen(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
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

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => (item as { text: string }).text)
    .join('\n');
}

function resultBytes(result: CallToolResult): number {
  let total = 0;
  for (const item of result.content ?? []) {
    if (item.type === 'text') total += Buffer.byteLength(item.text);
    else if (item.type === 'image' || item.type === 'audio') total += item.data?.length ?? 0;
  }
  if (result.structuredContent !== undefined) {
    total += Buffer.byteLength(JSON.stringify(result.structuredContent));
  }
  return total;
}

function parseStudios(text: string): { id: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { studios?: unknown }).studios)
      ? ((parsed as { studios: unknown[] }).studios as unknown[])
      : [];
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({ id: String(item.id ?? item.studioId ?? item.studio_id ?? '') }))
    .filter((studio) => studio.id.length > 0);
}

async function openSession(
  label: string,
  command: string,
  args: string[],
  env: Record<string, string>,
  studioTool: string,
): Promise<Session> {
  const transport = new StdioClientTransport({
    command,
    args,
    env,
    stderr: 'pipe',
    cwd: process.cwd(),
  });
  transport.stderr?.on('data', () => {
    // Backend noise is not part of the measurement.
  });

  const client = new Client({ name: `pineapple-bench-${label}`, version: VERSION }, { capabilities: {} });
  await client.connect(transport, { timeout: 60_000 });

  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: 30_000 });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);

  const session: Session = {
    label,
    client,
    tools,
    schemaBytes: Buffer.byteLength(JSON.stringify(tools)),
    close: async () => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };

  // Studio re-dials the proxy whenever it appears, so give it time to land.
  const deadline = Date.now() + STUDIO_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const result = (await client.callTool(
        { name: studioTool, arguments: {} },
        undefined,
        { timeout: 20_000 },
      )) as CallToolResult;
      const studios = result.isError ? [] : parseStudios(textOf(result));
      if (studios.length > 0) {
        session.studioId = studios[0].id;
        return session;
      }
    } catch {
      // Proxy may still be starting; retry until the deadline.
    }
    await sleep(1_500);
  }

  await session.close();
  throw new Error(`${label}: no Studio instance connected within ${STUDIO_WAIT_MS / 1000}s`);
}

async function runScenario(session: Session, name: string, steps: Step[]): Promise<ScenarioResult> {
  const results: StepResult[] = [];
  let outBytes = 0;
  let ms = 0;
  let failed = 0;

  for (const step of steps) {
    const args = { ...step.args };
    if (step.studio && session.studioId && args.studio_id === undefined) {
      args.studio_id = session.studioId;
    }
    const inBytes = Buffer.byteLength(JSON.stringify(args));
    const began = performance.now();
    try {
      const result = (await session.client.callTool(
        { name: step.tool, arguments: args },
        undefined,
        { timeout: CALL_TIMEOUT_MS },
      )) as CallToolResult;
      const elapsed = performance.now() - began;
      const size = resultBytes(result);
      ms += elapsed;
      outBytes += size;
      if (result.isError) failed += 1;
      results.push({
        tool: step.tool,
        ok: !result.isError,
        ms: Math.round(elapsed),
        inBytes,
        outBytes: size,
        error: result.isError ? textOf(result).slice(0, 200) : undefined,
      });
    } catch (error) {
      const elapsed = performance.now() - began;
      ms += elapsed;
      failed += 1;
      results.push({
        tool: step.tool,
        ok: false,
        ms: Math.round(elapsed),
        inBytes,
        outBytes: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { name, calls: steps.length, ms: Math.round(ms), outBytes, failed, steps: results };
}

function fmtBytes(value: number): string {
  return value >= 1024 ? `${(value / 1024).toFixed(1)}k` : `${value}`;
}

function percent(from: number, to: number): string {
  if (from === 0) return to === 0 ? '0%' : '+∞';
  const change = ((to - from) / from) * 100;
  const rounded = Math.round(change);
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

export async function runBench(config: PineappleConfig, json: boolean): Promise<number> {
  const write = (line = ''): void => {
    process.stdout.write(`${line}\n`);
  };

  if (await portOpen(DEFAULT_ROBLOX_MCP_PORT)) {
    write(
      `Port ${DEFAULT_ROBLOX_MCP_PORT} is already in use — a bridge is running.\n` +
        'Stop it first (Ctrl+C in the dashboard, or close the agent session that started it), then run bench again.\n' +
        'Native and bridged runs need the Studio proxy port one at a time.',
    );
    return 1;
  }

  const backend = config.targets.roblox.backend;
  if (!backend) {
    write(`No Roblox backend: ${config.targets.roblox.note ?? 'no launch command configured'}`);
    return 1;
  }

  const cli = process.argv[1];
  if (!cli) {
    write('Could not locate the PineappleMCP entry point; run the built dist/cli.js.');
    return 1;
  }

  if (!json) {
    write(`PineappleMCP ${VERSION} bench — raw Studio MCP vs this bridge`);
    write(`studio: ${backend.origin}`);
    write('');
    write(`native:    ${backend.command} ${backend.args.join(' ')}`);
  }

  let native: Session | undefined;
  let bridge: Session | undefined;
  try {
    native = await openSession(
      'native',
      backend.command,
      backend.args,
      backendEnv(backend),
      'list_roblox_studios',
    );
    const nativeInfo = { tools: native.tools.length, schemaBytes: native.schemaBytes };
    if (!json) write(`native:    ${nativeInfo.tools} tools, ${fmtBytes(nativeInfo.schemaBytes)} of schema`);
    const nativeRows = [];
    for (const scenario of SCENARIOS) {
      nativeRows.push(await runScenario(native, scenario.name, scenario.native));
    }

    await native.close();
    native = undefined;

    // The Studio proxy owns one port; wait for it to release before the bridge takes it.
    const released = Date.now() + 15_000;
    while (Date.now() < released && (await portOpen(DEFAULT_ROBLOX_MCP_PORT))) await sleep(300);

    bridge = await openSession(
      'bridge',
      process.execPath,
      [realpathSync(cli), 'serve', '--stdio', '--target', 'roblox'],
      { ...(process.env as Record<string, string>) },
      'roblox__list_roblox_studios',
    );
    const bridgeInfo = { tools: bridge.tools.length, schemaBytes: bridge.schemaBytes };
    if (!json) write(`pineapple: ${bridgeInfo.tools} tools, ${fmtBytes(bridgeInfo.schemaBytes)} of schema`);
    const bridgeRows = [];
    for (const scenario of SCENARIOS) {
      bridgeRows.push(await runScenario(bridge, scenario.name, scenario.bridge));
    }

    const sum = (rows: ScenarioResult[]) => ({
      calls: rows.reduce((total, row) => total + row.calls, 0),
      outBytes: rows.reduce((total, row) => total + row.outBytes, 0),
      ms: rows.reduce((total, row) => total + row.ms, 0),
      failed: rows.reduce((total, row) => total + row.failed, 0),
    });
    const nativeTotal = sum(nativeRows);
    const bridgeTotal = sum(bridgeRows);

    if (json) {
      write(
        JSON.stringify(
          {
            version: VERSION,
            studio: backend.origin,
            native: { ...nativeInfo, ...nativeTotal, scenarios: nativeRows },
            bridge: { ...bridgeInfo, ...bridgeTotal, scenarios: bridgeRows },
          },
          null,
          2,
        ),
      );
      return nativeTotal.failed + bridgeTotal.failed > 0 ? 1 : 0;
    }

    write('');
    write(
      `${'scenario'.padEnd(12)}${'native'.padStart(8)}${'calls'.padStart(7)}${'out'.padStart(8)}${'ms'.padStart(8)}` +
        `${'pineapple'.padStart(11)}${'calls'.padStart(7)}${'out'.padStart(8)}${'ms'.padStart(8)}`,
    );
    write(`${'─'.repeat(75)}`);
    for (let index = 0; index < SCENARIOS.length; index += 1) {
      const left = nativeRows[index] as ScenarioResult;
      const right = bridgeRows[index] as ScenarioResult;
      write(
        `${(SCENARIOS[index] as Scenario).name.padEnd(12)}${''.padStart(8)}` +
          `${String(left.calls).padStart(7)}${fmtBytes(left.outBytes).padStart(8)}${String(left.ms).padStart(8)}` +
          `${''.padStart(11)}` +
          `${String(right.calls).padStart(7)}${fmtBytes(right.outBytes).padStart(8)}${String(right.ms).padStart(8)}`,
      );
    }
    write(`${'─'.repeat(75)}`);
    write(
      `${'total'.padEnd(12)}${''.padStart(8)}${String(nativeTotal.calls).padStart(7)}` +
        `${fmtBytes(nativeTotal.outBytes).padStart(8)}${String(nativeTotal.ms).padStart(8)}` +
        `${''.padStart(11)}${String(bridgeTotal.calls).padStart(7)}` +
        `${fmtBytes(bridgeTotal.outBytes).padStart(8)}${String(bridgeTotal.ms).padStart(8)}`,
    );
    write('');
    write(`calls          ${nativeTotal.calls} → ${bridgeTotal.calls}   (${percent(nativeTotal.calls, bridgeTotal.calls)})`);
    write(`result bytes   ${fmtBytes(nativeTotal.outBytes)} → ${fmtBytes(bridgeTotal.outBytes)}   (${percent(nativeTotal.outBytes, bridgeTotal.outBytes)})`);
    write(`wall time      ${nativeTotal.ms}ms → ${bridgeTotal.ms}ms   (${percent(nativeTotal.ms, bridgeTotal.ms)})`);
    write(
      `tool schema    ${fmtBytes(nativeInfo.schemaBytes)} → ${fmtBytes(bridgeInfo.schemaBytes)}   ` +
        `(${percent(nativeInfo.schemaBytes, bridgeInfo.schemaBytes)}, paid once per session)`,
    );
    if (nativeTotal.failed + bridgeTotal.failed > 0) {
      write(`failures       native ${nativeTotal.failed}, pineapple ${bridgeTotal.failed}`);
      for (const row of [...nativeRows, ...bridgeRows]) {
        for (const step of row.steps) {
          if (!step.ok) write(`  ${row.name}/${step.tool}: ${step.error ?? 'failed'}`);
        }
      }
    }
    write('');
    write('Cost only. Whether an agent builds a better scene needs a model in the loop:');
    write('see "Comparing it fairly" in the README.');
    return nativeTotal.failed + bridgeTotal.failed > 0 ? 1 : 0;
  } catch (error) {
    write(`bench failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await native?.close();
    await bridge?.close();
  }
}

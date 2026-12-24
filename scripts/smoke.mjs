#!/usr/bin/env node
// End-to-end smoke test:
//   1. spawn `pineapple-mcp serve --stdio`, connect as an MCP client, list + call bridged tools
//   2. spawn `pineapple-mcp serve --http`, initialize and list tools over Streamable HTTP
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'dist', 'cli.js');
// Keep smoke-test plans out of the real workspace state.
const stateDir = await mkdtemp(join(tmpdir(), 'pineapple-mcp-smoke-'));
let failures = 0;

function fail(message) {
  failures += 1;
  console.error(`FAIL: ${message}`);
}

function ok(message) {
  console.log(`ok: ${message}`);
}

function textOf(result) {
  return (result.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
}

async function phaseStdio() {
  console.log('\n== stdio transport ==');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'serve', '--stdio', '--target', 'roblox'],
    cwd: root,
    env: { ...process.env, PINEAPPLE_MCP_STATE_DIR: stateDir },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk) => process.stderr.write(`[bridge] ${chunk}`));

  const client = new Client({ name: 'pineapple-mcp-smoke', version: '1.0.0' });
  try {
    await client.connect(transport, { timeout: 120000 });
    ok('connected to bridge over stdio');

    const { tools } = await client.listTools();
    console.log(`   bridged tools: ${tools.length}`);
    for (const required of [
      'bridge_status',
      'bridge_roblox_brief',
      'bridge_roblox_skill',
      'bridge_roblox_inspect',
      'bridge_roblox_console',
      'bridge_roblox_find',
      'bridge_roblox_plan',
      'bridge_roblox_check',
      'bridge_roblox_build',
      'bridge_roblox_frame',
      'roblox__list_roblox_studios',
      'roblox__get_studio_state',
    ]) {
      if (!tools.some((tool) => tool.name === required)) fail(`missing tool ${required}`);
    }
    if (failures === 0) ok('expected tools present');

    const status = await client.callTool({ name: 'bridge_status', arguments: {} });
    const statusText = textOf(status);
    console.log(`   bridge_status: ${statusText.replace(/\s+/g, ' ').slice(0, 220)}`);
    if (status.isError) fail('bridge_status returned an error');
    else ok('bridge_status answered');

    const planSet = await client.callTool({
      name: 'bridge_roblox_plan',
      arguments: { action: 'set', task: 'smoke test', steps: ['create part', 'verify part'] },
    });
    if (planSet.isError || !textOf(planSet).includes('0/2 steps done')) {
      fail('bridge_roblox_plan set did not create a plan');
    } else {
      ok('bridge_roblox_plan created a plan');
    }

    const planDone = await client.callTool({
      name: 'bridge_roblox_plan',
      arguments: { action: 'done', step: 1 },
    });
    if (planDone.isError || !textOf(planDone).includes('1/2 steps done')) {
      fail('bridge_roblox_plan done did not tick a step');
    } else {
      ok('bridge_roblox_plan ticked a step');
    }

    const planRead = await client.callTool({
      name: 'bridge_roblox_plan',
      arguments: { action: 'status' },
    });
    if (planRead.isError || !textOf(planRead).includes('create part')) {
      fail('bridge_roblox_plan status did not return the plan');
    } else {
      ok('bridge_roblox_plan status returned the plan');
    }

    await client.callTool({ name: 'bridge_roblox_plan', arguments: { action: 'clear' } });

    let studios = [];
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const result = await client.callTool({ name: 'roblox__list_roblox_studios', arguments: {} });
      if (!result.isError) {
        try {
          studios = JSON.parse(textOf(result)).studios ?? [];
        } catch {
          studios = [];
        }
        if (studios.length > 0) break;
      }
      await sleep(2000);
    }

    if (studios.length === 0) {
      fail('no Roblox Studio instance connected within 90s');
    } else {
      ok(`Studio connected: ${studios[0].name ?? studios[0].id}`);
      const state = await client.callTool({ name: 'roblox__get_studio_state', arguments: {} });
      const stateText = textOf(state).replace(/\s+/g, ' ');
      console.log(`   get_studio_state: ${stateText.slice(0, 240)}`);
      if (state.isError) fail('get_studio_state failed (studio_id auto-fill?)');
      else ok('get_studio_state answered with automatic studio_id');

      const search = await client.callTool({
        name: 'roblox__search_game_tree',
        arguments: { datamodel_type: 'Edit', max_depth: 2, head_limit: 10 },
      });
      if (search.isError) {
        console.log(`   search_game_tree: ${textOf(search).slice(0, 240)}`);
        fail('search_game_tree failed');
      } else {
        ok('search_game_tree answered');
      }

      const consoleResult = await client.callTool({
        name: 'bridge_roblox_console',
        arguments: { mode: 'summary' },
      });
      if (consoleResult.isError) fail('bridge_roblox_console failed');
      else ok('bridge_roblox_console answered');

      const skills = await client.callTool({
        name: 'bridge_roblox_skill',
        arguments: {},
      });
      if (skills.isError) fail('bridge_roblox_skill failed');
      else ok('bridge_roblox_skill listed skills');

      const inspect = await client.callTool({
        name: 'bridge_roblox_inspect',
        arguments: { path: 'Workspace', include_source: false },
      });
      if (inspect.isError) fail('bridge_roblox_inspect failed');
      else ok('bridge_roblox_inspect answered');

      const check = await client.callTool({
        name: 'bridge_roblox_check',
        arguments: { paths: ['Workspace', 'Workspace.DoesNotExistSmokeTest'] },
      });
      const checkText = textOf(check);
      if (check.isError) {
        fail('bridge_roblox_check failed');
      } else if (!checkText.includes('OK Workspace') || !checkText.includes('MISSING Workspace.DoesNotExistSmokeTest')) {
        console.log(`   bridge_roblox_check: ${checkText.replace(/\s+/g, ' ').slice(0, 300)}`);
        fail('bridge_roblox_check did not report instances correctly');
      } else {
        ok('bridge_roblox_check reported existing and missing paths');
      }
    }
  } finally {
    await client.close().catch(() => {});
  }
}

async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        const data = await response.json();
        if (data.targets?.some((target) => target.state === 'connected')) return data;
      }
    } catch {
      // server not up yet
    }
    await sleep(1000);
  }
  return undefined;
}

async function phaseHttp() {
  console.log('\n== http transport ==');
  const child = spawn(process.execPath, [cli, 'serve', '--http', '--port', '8799', '--target', 'roblox'], {
    cwd: root,
    env: { ...process.env, PINEAPPLE_MCP_STATE_DIR: stateDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[http] ${chunk}`));

  try {
    const health = await waitForHealth('http://127.0.0.1:8799/health', 120000);
    if (!health) {
      fail('HTTP bridge never became healthy');
      return;
    }
    ok('HTTP bridge healthy and target connected');

    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const init = await fetch('http://127.0.0.1:8799/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'smoke-http', version: '1.0.0' },
        },
      }),
    });
    if (!init.ok) {
      fail(`initialize returned HTTP ${init.status}`);
      return;
    }
    const initBody = await init.json();
    if (initBody.result?.serverInfo?.name !== 'pineapple-mcp') fail('unexpected initialize response');
    else ok('initialize over HTTP');

    const list = await fetch('http://127.0.0.1:8799/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listBody = await list.json();
    const toolCount = listBody.result?.tools?.length ?? 0;
    if (toolCount === 0) fail('HTTP tools/list returned no tools');
    else ok(`tools/list over HTTP (${toolCount} tools)`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
}

try {
  await phaseStdio();
  await phaseHttp();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

await rm(stateDir, { recursive: true, force: true }).catch(() => {});
console.log(failures === 0 ? '\nSMOKE PASS' : `\nSMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);

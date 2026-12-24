import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { basename, extname, resolve as resolvePath } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { Bridge, extractText, type StudioInstance } from './bridge.js';
import {
  buildAuditScript,
  buildFeatureScript,
  cameraForBounds,
  inspectBoundsScript,
  normalizeParts,
  PARTS_PER_CALL,
  parseBounds,
  resolvePlacements,
  type Bounds,
  type BuildPartSpec,
  type CameraView,
} from './build.js';
import {
  formatHit,
  resolveDownload,
  searchAssets,
  searchBlenderLibraries,
  uploadModel,
  type AssetHit,
  type AssetSource,
} from './assets.js';
import { TARGETS, VERSION, envValue, type PineappleConfig, type TargetName } from './config.js';
import { errorMessage, log } from './log.js';
import { emitActivity, summarizeArgs } from './activity.js';
import {
  applyPlanAction,
  clearBuildPasses,
  clearPlan,
  loadBuildPasses,
  loadPlan,
  planProgress,
  recordBuildPass,
  renderPlanBrief,
  savePlan,
} from './plan.js';
import { GUIDE_URI, PLAYBOOK, playbookText } from './playbook.js';
import {
  chooseSkill,
  compactSkills,
  isErrorLine,
  isScriptInspection,
  isWarningLine,
  stripInspectionSource,
  parseConsoleOutput,
  parseSkillCatalog,
  truncate,
} from './roblox.js';

const META_TOOLS: Tool[] = [
  {
    name: 'bridge_status',
    title: 'Bridge status',
    description:
      'Health of the PineappleMCP bridge: which targets are enabled, whether each is connected, tool counts, call/latency stats and setup notes. Call this first when something looks wrong.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_call',
    title: 'Call a bridged tool by target',
    description:
      'Generic router: run any tool on a specific target (for example target "roblox", tool "get_studio_state"). Prefer the namespaced <target>__<tool> tools when available.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: TARGETS, description: 'Backend to route the call to.' },
        tool: { type: 'string', description: 'Tool name exactly as the target exposes it.' },
        arguments: {
          type: 'object',
          additionalProperties: true,
          description: 'Arguments object for the target tool.',
        },
      },
      required: ['target', 'tool'],
    },
  },
  {
    name: 'bridge_list_studios',
    title: 'List Roblox Studio instances',
    description:
      'Convenience wrapper for the Roblox target: lists connected Studio instances with their studio_id, name, mode and state. Use the id as studio_id on subsequent Roblox calls.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_guide',
    title: 'PineappleMCP Roblox playbook',
    description:
      'The working guide for this bridge: direct-toolset rules, the fast compound path, Roblox skills, safe script editing, bounded Luau, playtests, asset generation, limits and workarounds. Use it when you need the full playbook, not on every task. Optionally pass section: start, fast, brief, discover, scripts, luau, playtest, assets, saving, limits, tools, troubleshooting, recipes.',
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          description: 'Optional section name or heading fragment.',
        },
      },
      required: [],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_brief',
    title: 'Roblox session brief',
    description:
      'One-call orientation for a Roblox task: connected Studios, play state and datamodel types, a compact skill list, recent console output, and the best skill content when you pass task. Call this first. Pass studio_id only when several Studios are connected.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description:
            'The user request. When set, the bridge auto-loads the closest Roblox skill in the same call.',
        },
        skill: {
          type: 'string',
          description: 'Optional exact skill name to load instead of auto-picking from task.',
        },
        studio_id: {
          type: 'string',
          description: 'Optional Studio id when more than one instance is connected.',
        },
      },
      required: [],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_skill',
    title: 'Load a Roblox skill',
    description:
      'Fast path to Roblox skills. Omit name/query to list skills, pass name to load one, or pass query to auto-pick the closest match. Replaces the separate list + get calls. Load a skill before writing code or answering API questions.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact skill name, e.g. rbx-debug.' },
        query: { type: 'string', description: 'Natural-language match when the name is unknown.' },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: [],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_inspect',
    title: 'Inspect an instance deeply',
    description:
      'Inspect an instance by dot path; when it is a Script, LocalScript or ModuleScript, include its source in the same call. Replaces inspect_instance + script_read.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Dot path, e.g. ServerScriptService.Main.' },
        include_source: {
          type: 'boolean',
          description: 'Include script source when the path is a script. Default true.',
        },
        max_source_lines: {
          type: 'number',
          description: 'Maximum source lines to include (default 160, max 1000).',
        },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: ['path'],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_console',
    title: 'Read filtered console output',
    description:
      'Read Studio console output with errors and warnings separated. Defaults to errors, so you do not have to scan noisy output. Use mode "all" or "summary" when needed.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['errors', 'warnings', 'all', 'summary'],
          description: 'Which lines to return. Default errors.',
        },
        max_lines: { type: 'number', description: 'Maximum lines to return (default 60).' },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: [],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_plan',
    title: 'Persistent build plan',
    description:
      'A checklist that survives context loss and restarts. Create it before multi-step Roblox work and mark steps done as you finish them; the session brief shows the open steps. Actions: set (task + steps), add, done, reopen, note, status, clear.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['set', 'add', 'done', 'reopen', 'note', 'status', 'clear'],
          description: 'Default status.',
        },
        task: { type: 'string', description: 'The user request, for action set.' },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Atomic, verifiable steps (create the plan with these). One outcome per step, including verification.',
        },
        step: {
          type: ['number', 'string', 'array'],
          description:
            'Which step to change: 1-based index, exact text, or part of the text. Also accepts an array.',
        },
        note: { type: 'string', description: 'Optional note stored on the step.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bridge_roblox_check',
    title: 'Verify a build',
    description:
      'End-of-build verification in one call: plan progress, existence, detail density (DETAIL), rung score (LADDER n/6), measured geometry defects and console errors. Run it before telling the user a build is finished. BARE, THIN, FLAT, STACK, SAME, FLUSH, POKE, FLOAT and DUP are defects with numbers attached: fix the geometry on that path and check again. A path still below rung 5 after a single build pass is unfinished too. The check is the verdict, not a status report.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Dot paths that must exist, e.g. ["Workspace.Plaza.Shop", "ServerScriptService.ShopService"].',
        },
        console: {
          type: 'boolean',
          description: 'Include console errors (default true).',
        },
        capture: {
          type: 'boolean',
          description:
                'Frame every checked path together and return one wide capture of the whole build (default false). Use it for the finishing check: the scene around the main object is visible in the same frame as the object.',
        },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: [],
    },
  },
  {
    name: 'bridge_roblox_build',
    title: 'Build one feature',
    description:
      "Build one feature from explicit numbers: a model or folder path plus parts with size and position. Creates or updates the parts in one bounded snippet and returns the measured bounds, per-part readback, placement warnings, a DETAIL line (parts, materials, colours, trim), and a framed close-up capture, so building and checking happen in one call. Use it once per feature, never for a whole build; a feature with mass only gets a second additive call on the same path for its trim, props and tones. Build the finished, detailed feature, not a blockout. Pass replace: true to wipe that feature's old geometry and rebuild it clean whenever the design is wrong or has changed.",
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Feature path, e.g. Workspace.Plaza.Shop. Created if missing.' },
        className: {
          type: 'string',
          enum: ['Model', 'Folder'],
          description: 'Container class created for the feature path. Default Model.',
        },
        parts: {
          type: 'array',
          description:
            'Parts for this one feature, as many as the feature needs. Give size, then either position (world studs, derived from size) or attach: the part is placed against the named part it belongs to, so joined pieces are flush without arithmetic.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              size: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              position: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
                description: 'World studs. Omit when attach is given.',
              },
              attach: {
                type: 'object',
                description:
                  'Place this part against another part instead of computing a position. The two faces meet exactly, which is how doors, windows, trim and roofs stay flush.',
                properties: {
                  to: {
                    type: 'string',
                    description:
                      'Exact name of the part to attach to, or the shorthand "Wall.top" (a name plus a side).',
                  },
                  side: {
                    type: 'string',
                    enum: ['top', 'bottom', 'left', 'right', 'front', 'back', 'center'],
                    description: 'Which face of the anchor this part sits on. Default top.',
                  },
                  align: {
                    type: 'string',
                    enum: ['start', 'center', 'end'],
                    description:
                      'Alignment across the other two axes. Default center, so a door sits centred on its wall; start/end line it up with an edge.',
                  },
                  gap: {
                    type: 'number',
                    description: 'Studs between the faces. Default 0, seated flush. Use 0.02 for trim that must not z-fight.',
                  },
                  offset: {
                    type: 'array',
                    items: { type: 'number' },
                    minItems: 3,
                    maxItems: 3,
                    description: 'Extra nudge in the anchor local axes, applied after the side and align.',
                  },
                },
                required: ['to'],
              },
              rotation: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
                description: 'Degrees around X, Y, Z.',
              },
              color: {
                type: ['string', 'array'],
                description: 'Hex "#rrggbb" or [r, g, b] 0-255.',
              },
              material: { type: 'string', description: 'Enum.Material name, e.g. Concrete, Wood, Neon.' },
              shape: { type: 'string', enum: ['Block', 'Cylinder', 'Ball', 'Wedge'] },
              transparency: { type: 'number' },
              reflectance: { type: 'number', description: '0-1. Use for metal, glass, polished surfaces.' },
              castShadow: { type: 'boolean' },
              canCollide: { type: 'boolean' },
            },
            required: ['name', 'size'],
          },
        },
        replace: {
          type: 'boolean',
          description:
            "Wipe the feature's existing geometry before building (default false). Use it whenever the feature is wrong or its design changed: rebuild it clean instead of patching around the mistake. Scripts inside the feature are left alone.",
        },
        view: {
          type: 'string',
          enum: ['close', 'front', 'above', 'wide'],
          description: 'Close-up angle for the returned capture. Default close.',
        },
        capture: {
          type: 'boolean',
          description: 'Take a framed close-up of the feature (default true).',
        },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: ['path', 'parts'],
    },
  },
  {
    name: 'bridge_roblox_frame',
    title: 'Look closely at one feature',
    description:
      'Frame one instance or model and capture it close-up, with its measured bounds, detail line, rung score and geometry defects. Pass parts: true to read the per-part table (shape, size, material, colour, position) for the feature and its joins. Frame a single part such as a door by passing its own path. Use it to look again after a fix, to check a join for clipping, or to inspect a feature before rebuilding it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Dot path of the feature, door or prop to frame. A single BasePart works too.'
        },
        parts: {
          type: 'boolean',
          description:
            'Include the per-part table: name, shape, size, material, colour and position (default false). Use it to inspect every detail, including joins, for flush faces, clips and floats.',
        },
        view: {
          type: 'string',
          enum: ['close', 'front', 'above', 'wide'],
          description: 'Camera angle. Default close.',
        },
        capture: { type: 'boolean', description: 'Return the screenshot (default true).' },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'bridge_roblox_find',
    title: 'Find scripts or instances',
    description:
      'Search script names and script contents in parallel, and optionally the game tree, in one call. Replaces script_search + script_grep (+ search_game_tree). Use scope "both" for code and instances.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name, content or instance keyword.' },
        scope: {
          type: 'string',
          enum: ['scripts', 'tree', 'both'],
          description: 'What to search. Default scripts.',
        },
        datamodel_type: {
          type: 'string',
          enum: ['Edit', 'Client', 'Server'],
          description: 'Target datamodel for tree search. Default Edit.',
        },
        path: { type: 'string', description: 'Optional tree search start path.' },
        instance_type: { type: 'string', description: 'Optional ClassName filter for tree search.' },
        max_depth: { type: 'number', description: 'Tree depth, default 3, max 10.' },
        head_limit: { type: 'number', description: 'Tree result limit, default 60, max 200.' },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_asset_search',
    title: 'Search model libraries',
    description:
      'Search the Roblox Creator Store and the Poly Haven / Poly Pizza / Sketchfab libraries in one call for a model a build needs (barrel, crate, tree, statue, vehicle). Roblox results return ids that bridge_roblox_asset_import inserts directly. Library sources are searched through the Blender addon when it is connected, which already holds the user\'s Sketchfab token and Poly Pizza key; those hits carry a blender: id that is loaded with blender__import_asset, exported as .glb, then placed with bridge_roblox_asset_import { file }.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What the model is, e.g. "wooden barrel".' },
        sources: {
          type: 'array',
          items: { type: 'string', enum: ['polyhaven', 'polypizza', 'sketchfab', 'roblox'] },
          description: 'Limit the search. Default: all four.',
        },
        limit: { type: 'number', description: 'Results per source, 1-20 (default 6).' },
        studio_id: { type: 'string', description: 'Optional Studio id for the Creator Store search.' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  },
  {
    name: 'bridge_asset_status',
    title: 'Which model sources are available',
    description:
      'What can actually be searched or generated right now: the Blender addon\'s asset libraries (Poly Haven, Sketchfab, Poly Pizza) and 3D generators (Tripo, Hunyuan 3D, Hyper3D Rodin, Meshy, World Labs), each on or off, plus which bridge-side credentials are set. Keys for generators belong to the user and are entered in the Blender addon panel by them; this reports availability, it never sets keys. Call it before promising a generated model or a library search.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bridge_roblox_asset_import',
    title: 'Bring a model into Roblox',
    description:
      'Insert a model into the place from either a bridge_roblox_asset_search id or a local model file. Roblox ids insert directly; .glb/.gltf/.fbx files (for example a model generated in Blender) are uploaded as a Roblox Model and then inserted under parent, which is created when it is new. Uploading needs an Open Cloud key with asset:write. Returns what was inserted and where, so the build can continue around it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Id from bridge_roblox_asset_search, e.g. roblox:123456, polypizza:abc123.',
        },
        file: {
          type: 'string',
          description:
            'Absolute path to a .glb, .gltf or .fbx on this machine, e.g. a model exported from Blender after generate_3d or import_asset. Use instead of id.',
        },
        name: { type: 'string', description: 'Display name for an uploaded model.' },
        parent: {
          type: 'string',
          description:
            'Where to insert it, default Workspace. Use the feature path so it belongs to the build, e.g. Workspace.Plaza.Market.',
        },
        studio_id: { type: 'string', description: 'Optional Studio id.' },
      },
      required: [],
    },
  },
];

function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function clipText(text: string, max: number): string {
  if (!text) return '(empty)';
  return text.length <= max ? text : `${text.slice(0, max)}\n… (truncated ${text.length - max} chars)`;
}

function tailText(text: string, max: number): string {
  if (!text) return '(empty)';
  return text.length <= max ? text : `… (truncated)\n${text.slice(-max)}`;
}

async function robloxBrief(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  let studios: StudioInstance[];
  try {
    studios = await bridge.currentStudios();
  } catch (error) {
    return errorResult(
      `Could not list Studio instances: ${errorMessage(error)}. ` +
        'Open Studio and enable Assistant > … > Manage MCP Servers > Enable Studio as MCP server.',
    );
  }
  if (studios.length === 0) {
    return errorResult(
      'No Studio instance is connected. Open a place and enable Studio as an MCP server, then retry.',
    );
  }

  const requested = typeof args.studio_id === 'string' ? args.studio_id.trim() : '';
  const studioId = requested || (studios.length === 1 ? studios[0]?.id : undefined);
  const plan = await loadPlan();
  const lines = [
    '# Roblox brief',
    '',
    'These tools are your Roblox toolset. Use them directly; do not tell the user you lack access or narrate the bridge.',
    '',
    '## Studios',
  ];
  for (const studio of studios) {
    lines.push(
      `- ${studio.name ?? '(unnamed)'} [${studio.mode ?? '?'}] · place ${studio.placeId ?? '?'} · id ${studio.id}`,
    );
  }

  if (plan && plan.steps.length > 0) {
    lines.push('', '## Build plan (persistent)', renderPlanBrief(plan));
  } else {
    lines.push(
      '',
      '## Build plan',
      'None yet. If this task has more than two parts, create one with bridge_roblox_plan { action: "set", task, steps } before editing, and finish with bridge_roblox_check.',
    );
  }

  lines.push(
    '',
    'Build loop: one feature per bridge_roblox_build call, look at the close-up it returns, then tick that plan step. Never build the whole scene in one call. Build the full, detailed version, and use replace: true to rebuild a wrong feature instead of patching it. The ground, approach and surroundings are features too: a detailed centre with a plain scene around it is not finished.',
  );

  if (studioId) {
    lines.push('', `Using studio_id: ${studioId}`);
    const read = async (tool: string): Promise<string> => {
      try {
        const outcome = await bridge.call('roblox', tool, { studio_id: studioId });
        return extractText(outcome.result).trim();
      } catch (error) {
        return `error: ${errorMessage(error)}`;
      }
    };

    const [state, skills, consoleOutput] = await Promise.all([
      read('get_studio_state'),
      read('list_roblox_skills'),
      read('get_console_output'),
    ]);
    const catalog = parseSkillCatalog(skills);
    lines.push('', '## State', clipText(state, 2000));
    lines.push(
      '',
      '## Skills',
      catalog.length > 0 ? compactSkills(catalog) : clipText(skills, 3000),
    );
    lines.push('', '## Console tail', tailText(consoleOutput, 2000));

    const task = stringArg(args.task);
    const requestedSkill = stringArg(args.skill);
    const skillName = requestedSkill ?? (task ? chooseSkill(catalog, task) : undefined);
    let loadedSkill: string | undefined;
    if (skillName) {
      const loaded = await bridge.call('roblox', 'get_roblox_skill', {
        studio_id: studioId,
        skill_name: skillName,
      });
      const skillBody = extractText(loaded.result).trim();
      if (loaded.result.isError) {
        lines.push('', `## Skill: ${skillName}`, `Could not load: ${clipText(skillBody, 500)}`);
      } else {
        loadedSkill = skillName;
        lines.push('', `## Loaded skill: ${skillName}`, clipText(skillBody, 16000));
      }
    }

    lines.push(
      '',
      '## Next',
      loadedSkill
        ? `Use ${loadedSkill}. Discover with bridge_roblox_find or bridge_roblox_inspect before editing.`
        : 'Load the best skill with bridge_roblox_skill, then discover with bridge_roblox_find or bridge_roblox_inspect. Do not list the skills again.',
    );
  } else {
    lines.push(
      '',
      'Several Studio instances are connected. Pass studio_id to bridge_roblox_brief or the Roblox tools to target one.',
    );
  }

  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

function instructions(config: PineappleConfig, bridge: Bridge): string {
  const enabled = TARGETS.filter((target) => config.targets[target].enabled);
  const lines = [
    'PineappleMCP is the agent-facing connection to Roblox Studio and Blender.',
    `Enabled targets: ${enabled.join(', ') || 'none'}.`,
    `Tools: ${enabled.map((target) => `${target}__*`).join(', ')} plus the bridge_* compound tools.`,
    '',
    `IMPORTANT: these MCP tools ARE your ${enabled.join(' and ')} toolset. Treat ${enabled.map((target) => `${target}__*`).join(', ')} and bridge_* as native tools.`,
    'Do not tell the user you lack direct Roblox access. Do not describe the tools as a bridge or proxy, and do not narrate which layer a call goes through. Call the next tool, then report the result. Keep commentary between tool calls to one short line or none.',
    '',
    'Roblox workflow — keep it short:',
    '1. Call bridge_roblox_brief once with task set to the user request. It returns state, datamodel types, a compact skill list, console output, and the closest skill content.',
    '2. If the brief did not load a skill, call bridge_roblox_skill with the best name or a query BEFORE writing code or answering API questions. Skills are more current than model memory.',
    '3. Discover with bridge_roblox_find and bridge_roblox_inspect. Use them instead of separate search/inspect/read calls.',
    '4. Edit with multi_edit. Use execute_luau only for bounded, non-yielding snippets wrapped in pcall; long scripts freeze Studio and can drop the connection.',
    '5. Verify with bridge_roblox_console and screen_capture; playtest with start_stop_play and the input tools.',
    'Build discipline — this is how you stop missing pieces:',
    '- Any task with more than two parts (a build, a system, a multi-step feature) starts with bridge_roblox_plan { action: "set", task, steps }. One outcome per step, and make the last steps verification.',
    '- Mark a step done with bridge_roblox_plan { action: "done", step } as soon as it is true, not at the end.',
    '- The session brief always shows the open plan steps, so re-read it instead of trusting memory after a long build.',
    '- Before saying a build is finished, call bridge_roblox_check with the paths you created. If it reports missing instances or console errors, fix them and check again; do not report success over a failed check.',
    'Build loop — one feature at a time, never the whole build at once:',
    '- A feature is one thing a player can point at: a counter, a staircase, a sign, one room, one scripted system. Give it its own Model or Folder path.',
    '- Step 1. Put the next feature in the plan as one step with numbers in it: "counter 8 x 1.2 x 3 at (0, 0.6, -4), lit sign above it". A feature is one thing a player can point at, usually 10 to 40 parts, and a bigger feature is built whole rather than thinned. The plan covers the whole scene, not just the main object: ground and terrain, approach, boundaries, rails, props, vegetation, light sources and backdrop are features too.',
    '- Step 2. Call bridge_roblox_build once for that feature: path plus parts with size and position or attach. It returns the measured bounds, the per-part readback, placement warnings, and a framed close-up capture. The result IS the check, so nothing can be skipped.',
    '- Place joined parts with attach instead of arithmetic: { name, size, attach: { to: "Wall", side: "front", align: "center", gap: 0 } } seats a door flush on its wall, and a part can attach to a part that is itself attached. Use explicit positions only for the parts that stand on their own.',
    '- Step 3. Look at the capture it returned. If the feature is not what you described, change the numbers and call bridge_roblox_build again for the same feature, or bridge_roblox_frame to look again after a fix. If it warns TINY, OFFGRID, DUP, STACK, SAME, FLUSH, POKE or FLOAT, fix that feature before touching anything else.',
    '- Step 4. Tick that plan step only when the close-up is right, then start the next feature.',
    '- Never build two features in one call, and never use execute_luau to build a whole scene. There is no single screenshot that verifies a build: each feature earns its own close-up or it is unchecked. Do not hunt rendering edge cases nobody reported; the wide finishing pass and the check over every path are still required.',
    '- Place by number. Grid of 0.05 for detail, 0.25, 1 for architecture. Derive positions from Size: a 0.5 stud wall centered at 0 spans -0.25 to 0.25, so the next one starts at 0.25. Thickness 0.1 or more for trim and decoration, 0.5 to 1 for structure. Keep floors on fixed Y and walls on fixed X or Z.',
    '- Anchor structure, weld or align decoration, and move whole models with PivotTo rather than part by part.',
    'Build quality — full, not minimal:',
    '- The default is the finished, detailed version of what was asked. A blockout, a placeholder, or "simple for now" is only correct when the user asks for minimal. Never quietly shrink a request to what is quickest to type.',
    '- A feature is not a box with a colour. Include its main mass, trim and edges, correct materials and 2 or 3 tones, and the props that make it read: handles, glass, signs, lamps, cables, crates, plants, wear.',
    '- Spend the parts. A feature worth building is usually 10 to 40 parts, and a feature that needs 150 is still one call: place as many as the design needs, in as many parts as it takes. Never thin a design to fit a number. If the close-up looks empty, it is empty.',
    '- Props come from the libraries before they come from your imagination: bridge_roblox_asset_search { query } searches the Creator Store plus Poly Haven, Poly Pizza and Sketchfab, and bridge_roblox_asset_import { id } puts the chosen model into the place under the feature path. Search, import, then build around it.',
    'Assets and 3D generation:',
    '- Call bridge_asset_status before promising any model. Library sources (Poly Haven, Sketchfab, Poly Pizza) need no key; the 3D generators (Tripo, Hunyuan 3D, Hyper3D Rodin, Meshy) and World Labs run on the user\'s own key, which they enter in the Blender addon panel. Never ask the user to paste a key into chat, never claim a generator that reports off, and never supply a key of your own.',
    '- With Blender connected, discover and load library models with blender__search_assets then blender__import_asset. They arrive in Blender, so to use one in Roblox export a .glb and call bridge_roblox_asset_import { file, parent } to upload and place it.',
    '- Generated models follow the same path: blender__generate_3d, then export the result to .glb, then bridge_roblox_asset_import { file }. Check bridge_asset_status first; say plainly when the provider the user asked for is not connected.',
    '- The rest of the build is part of the build. A detailed centre with plain surroundings is still a plain build. Once the main object stands, plan and build the scene around it at the same density: base and ground, path or approach, railings, secondary structures, vegetation, props, lighting, backdrop. Never stop at the hero object and call the scene done.',
    '- Detail ladder for every feature: mass and proportion, then openings and recesses, then trim and edges, then material and tone variation, then props, then wear and context. Land the mass first, then make a second additive bridge_roblox_build call on the same path for the rest of the ladder. One pass is not a finished feature; bridge_roblox_build and bridge_roblox_check both score it as LADDER n/6 and name the next rung.',
    '- Form is designed, not repeated. If a feature can be described by copying one primitive more than twice, its silhouette is a stack, not a design: change the profile as it rises (taper, step back, band, overhang, bevel) and mix volumes. Never repeat one shape to fake height or mass.',
    '- Every join is a place a texture clips. Two surfaces on the same plane flicker; a part that enters another by a hundredth leaves a seam; trim sitting flush on a wall clips. Offset overlapping faces by 0.02 studs, seat every joining part at least 0.1 deep, and never leave a prop hovering a centimetre off its surface.',
    '- Use the whole toolset, not just Parts: Enum.Material, Reflectance, Transparency, Neon, rotation, Cylinder/Ball/Wedge, and generate_mesh, generate_procedural_model, generate_texture or generate_material for what parts cannot carry. Lighting and atmosphere are part of a scene.',
    '- Make the design decisions yourself. Take the style, palette and proportions from the request and commit to them; do not ask which style to use and do not leave a piece unfinished waiting for direction.',
    'Own the build — replace, never stack:',
    '- You are allowed to delete your own work. When a feature is wrong or the design changed, call bridge_roblox_build with replace: true and build it again from clean numbers. Never patch a wrong feature, bolt a correction on top of it, or leave the old attempt in place.',
    '- A patch on top of a mistake leaves the mistake in the place. Starting over is one call and it is cheaper than defending a bad shape.',
    '- Never ask whether you may rebuild, and never call a rebuild out of scope. Delete your own dead ends, test rigs and drafts without being asked; that caution protects the user\'s existing content, not your drafts.',
    'Judge your own work until it is right:',
    '- After each build, review the close-up as a senior Roblox developer: does it match the step, would it look right next to a player, is anything floating, intersecting or repeated at the wrong spacing, is any surface still bare, does it read as a finished asset?',
    '- Name the weakest thing you can see in one sentence, fix it, and look again. Do not tick the step until you cannot name a real weakness.',
    '- Look at the joins, not just the silhouette. Every door, window, sign, threshold and railing is a place to check for a clipping texture, a flush trim or a floating prop. Frame each one on its own path with bridge_roblox_frame parts: true, read the per-part table, then call it done.',
    '- The build result measures the geometry for you: STACK, SAME, FLUSH, POKE, FLOAT and DUP are defects with numbers attached. Rebuild the numbers; never argue with the result or describe it away. LADDER n/6 names the rung you still owe that feature.',
    '- "Good enough", "simple", "basic", "a placeholder", "close to the reference" and "the user can adjust it" are not finished states. If you are about to write one, the feature is not done: build the part you were about to excuse.',
    '- Perfect means right for the request and convincing to a player. It does not mean hunting invisible rendering edge cases, and it does not mean re-auditing a feature that already passed its close-up.',
    'Finishing pass — the whole scene, not one hero:',
    '- When every feature is ticked, call bridge_roblox_check with every feature path and capture: true. It reports DETAIL and LADDER n/6 per path, lists measured defects (BARE, THIN, FLAT, STACK, SAME, FLUSH, POKE, FLOAT, DUP), flags paths left at a single build pass, and returns one wide capture of the whole built area.',
    '- Read that wide capture as the player arriving would: which area is a bare plane, a plain box, or obviously emptier than the rest? That is the next feature. Add its detail pass until the whole frame is detailed, not just the centre of it. Close-ups of single features can never show this.',
    '- A warned path is not finished: add its detail pass and check again. Never report a build done over a thin, stacked or clipping result, and never describe the empty part of the frame as something the user can add later.',
    '6. When every feature is ticked, bridge_roblox_check every feature path with capture: true, fix the emptiest area the wide capture shows, and re-check until it is clean. Then report. save_place saves but never publishes; ask the user to publish if players must see it.',
    '',
    'Prefer one compound call over several small ones: bridge_roblox_brief, bridge_roblox_skill, bridge_roblox_build, bridge_roblox_frame, bridge_roblox_inspect, bridge_roblox_console, bridge_roblox_find, bridge_roblox_plan, bridge_roblox_check. The raw tools remain available for everything else.',
    'Do not call bridge_guide on every task; the workflow above is enough. Use it only when you need the full playbook.',
    'Every backend tool is also exposed as <target>__<tool>, e.g. roblox__script_read. bridge_call routes any tool dynamically.',
    'studio_id is auto-filled when exactly one Studio is connected; otherwise call roblox__list_roblox_studios and pass the id explicitly.',
    'The playbook is also the MCP resource pineapple-mcp://guide, the roblox_task prompt and the generated .agents/pineapple-mcp.md file.',
    '',
    'Use bridge_status for health and bridge_list_studios to list instances.',
  ];

  const roblox = bridge.status().targets.find((target) => target.target === 'roblox');
  if (roblox && roblox.state !== 'connected') {
    lines.push('', `Roblox target state: ${roblox.state}${roblox.lastError ? ` (${roblox.lastError})` : ''}.`);
  }
  return lines.join('\n');
}

function stringArg(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberArg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

async function resolveStudioId(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<string> {
  const requested = stringArg(args.studio_id);
  if (requested) return requested;

  const cached = await bridge.autoStudioId().catch(() => undefined);
  if (cached) return cached;

  const studios = await bridge.listStudios();
  if (studios.length === 1) return studios[0]!.id;
  if (studios.length === 0) {
    throw new Error(
      'No Studio instance is connected. Open a place and enable Studio as an MCP server, then retry.',
    );
  }
  throw new Error(
    `Several Studio instances are connected (${studios
      .map((studio) => studio.name ?? studio.id)
      .join(', ')}). Pass studio_id to choose one.`,
  );
}

async function robloxSkill(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const studioId = await resolveStudioId(bridge, args);
  const catalog = await bridge.call('roblox', 'list_roblox_skills', { studio_id: studioId });
  const catalogText = extractText(catalog.result).trim();
  if (catalog.result.isError) return errorResult(catalogText || 'list_roblox_skills failed');

  const skills = parseSkillCatalog(catalogText);
  const query = stringArg(args.query);
  const name = stringArg(args.name) ?? (query ? chooseSkill(skills, query) : undefined);

  if (!name) {
    const intro = query
      ? `No skill matched "${query}". Available skills:`
      : 'Available Roblox skills:';
    const list = skills.length > 0 ? compactSkills(skills) : clipText(catalogText, 5000);
    return textResult(
      `# Roblox skills\n\n${intro}\n\n${list}\n\nLoad one with bridge_roblox_skill { name: "<skill>" }.`,
    );
  }

  const loaded = await bridge.call('roblox', 'get_roblox_skill', {
    studio_id: studioId,
    skill_name: name,
  });
  const body = extractText(loaded.result).trim();
  if (loaded.result.isError) {
    return errorResult(`Could not load skill "${name}".\n\n${clipText(body, 5000)}`);
  }
  return textResult(`# Skill: ${name}\n\n${clipText(body, 20000)}`);
}

async function robloxInspect(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const path = stringArg(args.path);
  if (!path) return errorResult('bridge_roblox_inspect requires "path".');
  const studioId = await resolveStudioId(bridge, args);

  const inspected = await bridge.call('roblox', 'inspect_instance', {
    studio_id: studioId,
    path,
  });
  const inspection = extractText(inspected.result).trim();
  if (inspected.result.isError) return errorResult(inspection || `inspect_instance failed for ${path}`);

  const includeSource = args.include_source !== false;
  const maxSourceLines = clamp(Math.round(numberArg(args.max_source_lines) ?? 160), 20, 1000);
  const stripped = stripInspectionSource(inspection);
  const hasInlineSource = stripped.hadSource || /"Source"\s*:|^\s*Source\s*:/mi.test(inspection);
  let source = '';

  if (includeSource && isScriptInspection(inspection) && (!hasInlineSource || stripped.hadSource)) {
    const read = await bridge.call('roblox', 'script_read', {
      studio_id: studioId,
      target_file: path,
      should_read_entire_file: false,
      start_line_one_indexed: 1,
      end_line_one_indexed_inclusive: maxSourceLines,
    });
    const sourceText = extractText(read.result).trim();
    source = read.result.isError
      ? `Source unavailable: ${truncate(sourceText || 'script_read failed', 400)}`
      : sourceText;
  }

  return textResult(
    `# Inspect: ${path}\n\n${clipText(stripped.text, 7000)}` +
      (source ? `\n\n## Source (first ${maxSourceLines} lines)\n${clipText(source, 12000)}` : ''),
  );
}

function formatConsole(lines: ReturnType<typeof parseConsoleOutput>, maxLines: number): string {
  return lines
    .slice(-maxLines)
    .map((line) => `[${line.level}] ${truncate(line.text, 1200)}`)
    .join('\n');
}

async function robloxConsole(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const studioId = await resolveStudioId(bridge, args);
  const result = await bridge.call('roblox', 'get_console_output', { studio_id: studioId });
  const raw = extractText(result.result).trim();
  if (result.result.isError) return errorResult(raw || 'get_console_output failed');

  const lines = parseConsoleOutput(raw);
  const errors = lines.filter(isErrorLine);
  const warnings = lines.filter(isWarningLine);
  const requestedMode = stringArg(args.mode) ?? 'errors';
  const mode = ['errors', 'warnings', 'all', 'summary'].includes(requestedMode)
    ? requestedMode
    : 'errors';
  const maxLines = clamp(Math.round(numberArg(args.max_lines) ?? 60), 1, 300);

  let body: string;
  if (mode === 'summary') {
    body = `${errors.length} errors, ${warnings.length} warnings, ${lines.length} total lines.`;
    if (errors.length > 0) body += `\n\nRecent errors:\n${formatConsole(errors, 10)}`;
  } else if (mode === 'all') {
    body = formatConsole(lines, maxLines) || '(console is empty)';
  } else {
    const selected = mode === 'warnings' ? warnings : errors;
    body = formatConsole(selected, maxLines);
    if (!body) {
      body =
        mode === 'warnings'
          ? 'No warnings found.\n\nRecent output:\n'
          : 'No errors or exceptions found.\n\nRecent output:\n';
      body += formatConsole(lines.slice(-Math.min(8, maxLines)), maxLines) || '(console is empty)';
    }
  }

  return textResult(
    `# Console — ${errors.length} errors, ${warnings.length} warnings, ${lines.length} lines\n\n${body}`,
  );
}

async function robloxFind(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const query = stringArg(args.query);
  if (!query) return errorResult('bridge_roblox_find requires "query".');
  const studioId = await resolveStudioId(bridge, args);

  const requestedScope = stringArg(args.scope) ?? 'scripts';
  const scope = ['scripts', 'tree', 'both'].includes(requestedScope) ? requestedScope : 'scripts';
  const requestedDatamodel = stringArg(args.datamodel_type) ?? 'Edit';
  const datamodel = ['Edit', 'Client', 'Server'].includes(requestedDatamodel)
    ? requestedDatamodel
    : 'Edit';

  const searches: Promise<{ label: string; text: string }>[] = [];
  const run = async (
    label: string,
    tool: string,
    extra: Record<string, unknown>,
  ): Promise<{ label: string; text: string }> => {
    try {
      const outcome = await bridge.call('roblox', tool, { studio_id: studioId, ...extra });
      const text = extractText(outcome.result).trim();
      return { label, text: outcome.result.isError ? `error: ${text}` : text };
    } catch (error) {
      return { label, text: `error: ${errorMessage(error)}` };
    }
  };

  if (scope === 'scripts' || scope === 'both') {
    searches.push(run('Script names', 'script_search', { keywords: query }));
    searches.push(run('Script contents', 'script_grep', { query }));
  }
  if (scope === 'tree' || scope === 'both') {
    const treeArgs: Record<string, unknown> = {
      datamodel_type: datamodel,
      keywords: query,
      max_depth: clamp(Math.round(numberArg(args.max_depth) ?? 3), 1, 10),
      head_limit: clamp(Math.round(numberArg(args.head_limit) ?? 60), 1, 200),
    };
    const path = stringArg(args.path);
    const instanceType = stringArg(args.instance_type);
    if (path) treeArgs.path = path;
    if (instanceType) treeArgs.instance_type = instanceType;
    searches.push(run('Game tree', 'search_game_tree', treeArgs));
  }

  const results = await Promise.all(searches);
  return textResult(
    `# Find "${query}"\n\n` +
      results.map((entry) => `## ${entry.label}\n${clipText(entry.text, 6000)}`).join('\n\n'),
  );
}

function pathList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

async function robloxPlan(args: Record<string, unknown>): Promise<CallToolResult> {
  const action = stringArg(args.action) ?? 'status';
  if (action === 'clear') {
    await clearPlan();
    await clearBuildPasses().catch(() => undefined);
    return textResult('Build plan cleared.');
  }

  const outcome = applyPlanAction(await loadPlan(), args);
  let warning = '';
  if (outcome.plan) {
    try {
      await savePlan(outcome.plan);
    } catch (error) {
      warning = `\n\nCould not persist the plan: ${errorMessage(error)}`;
    }
  }
  return textResult(`${outcome.text}${warning}`);
}

async function robloxCheck(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const studioId = await resolveStudioId(bridge, args);
  const paths = pathList(args.paths);
  const plan = await loadPlan();
  const includeConsole = args.console !== false;

  const existenceTask = paths.length
    ? bridge
        .call('roblox', 'execute_luau', {
          studio_id: studioId,
          datamodel_type: 'Edit',
          code: buildAuditScript(paths),
        })
        .then((outcome) => extractText(outcome.result).trim())
        .catch((error) => `ERROR check failed: ${errorMessage(error)}`)
    : Promise.resolve('');

  const consoleTask = includeConsole
    ? bridge
        .call('roblox', 'get_console_output', { studio_id: studioId })
        .then((outcome) => extractText(outcome.result).trim())
        .catch((error) => `ERROR ${errorMessage(error)}`)
    : Promise.resolve('');

  const [existence, consoleText] = await Promise.all([existenceTask, consoleTask]);

  const lines = ['# Build check'];
  if (plan) {
    const { total, done } = planProgress(plan);
    lines.push('', `Plan: ${done}/${total} steps done · ${plan.task || '(untitled)'}`);
    const open = plan.steps.filter((step) => !step.done);
    for (const step of open.slice(0, 10)) lines.push(`[ ] ${step.text}`);
    if (open.length > 10) lines.push(`… ${open.length - 10} more open steps`);
  } else {
    lines.push('', 'No build plan found. Next time start with bridge_roblox_plan { action: "set" }.');
  }

  const missing = existence
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('MISSING') || line.startsWith('ERROR'));

  if (paths.length && existence && !/^OK /m.test(existence) && !existence.startsWith('MISSING')) {
    const firstLine = existence.split('\n').find((line) => line.trim()) ?? 'no output';
    missing.push(`CHECK FAILED ${firstLine.trim()}`);
  }

  const defects = existence
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^WARN (BARE|THIN|FLAT|STACK|SAME|FLUSH|POKE|FLOAT|DUP)\b/.test(line));

  const audit = parseAuditPaths(existence);
  const passes = await loadBuildPasses();
  const onePass = [...audit.entries()].filter(([path, state]) => {
    const entry = passes[path.replace(/^game\./i, '').toLowerCase()];
    return entry !== undefined && entry.passes <= 1 && (state.ladder ?? 6) < 5;
  });
  const ladderRows = [...audit.entries()]
    .filter(([, state]) => state.ladder !== undefined && state.ladder < 6)
    .slice(0, 14);

  if (paths.length) {
    const summary = existence
      .split('\n')
      .filter((line) => !/^(WARN|LADDER|PART) /.test(line.trim()))
      .join('\n')
      .trim();
    lines.push('', `## Instances (${paths.length} checked)`, summary || existence || '(no result)');
  }

  const consoleLines = includeConsole ? parseConsoleOutput(consoleText) : [];
  const errors = consoleLines.filter(isErrorLine);
  const warnings = consoleLines.filter(isWarningLine);
  if (includeConsole) {
    lines.push('', `## Console — ${errors.length} errors, ${warnings.length} warnings`);
    lines.push(
      errors.length > 0 ? formatConsole(errors, 8) : 'No errors found.',
    );
  }

  const verified =
    paths.length > 0 &&
    missing.length === 0 &&
    defects.length === 0 &&
    onePass.length === 0 &&
    Boolean(existence);
  if (plan && verified) {
    plan.verifiedAt = new Date().toISOString();
    await savePlan(plan).catch(() => undefined);
  }

  if (ladderRows.length > 0) {
    lines.push('', '## Detail ladder');
    for (const [path, state] of ladderRows) {
      lines.push(`- ${path}: rung ${state.ladder}/6, next ${state.next ?? 'unknown'}`);
    }
  }

  lines.push('', '## Result');
  if (!paths.length) {
    lines.push('No paths checked. Pass the paths you created, e.g. ["Workspace.Shop", "ServerScriptService.ShopService"].');
  } else if (missing.length > 0) {
    lines.push(`${missing.length} problem(s) found. Fix these before reporting done:`);
    for (const line of missing.slice(0, 12)) lines.push(`- ${line}`);
  } else {
    lines.push('All checked paths exist.');
  }
  if (defects.length > 0) {
    lines.push(
      '',
      `${defects.length} measured defect(s). Every one is geometry with numbers attached, so fix that path and check again — a rebuild, not a note:`,
    );
    for (const line of defects.slice(0, 14)) lines.push(`- ${line.replace(/^WARN /, '')}`);
  }
  if (onePass.length > 0) {
    lines.push(
      '',
      `${onePass.length} path(s) were built in a single call and left below rung 5. One pass is a blockout: make the second additive bridge_roblox_build call on the same path for the missing rungs, then check again:`,
    );
    for (const [path, state] of onePass.slice(0, 10)) lines.push(`- ${path} at rung ${state.ladder ?? '?'}/6`);
  }
  if (errors.length > 0) {
    lines.push(`${errors.length} console error(s) are present; clear them or explain them before reporting done.`);
  }
  if (plan) {
    const open = plan.steps.filter((step) => !step.done).length;
    if (open > 0) lines.push(`${open} plan step(s) are still open.`);
    else if (verified && errors.length === 0) lines.push('Plan complete and verified: no missing paths, no measured defects, no single-pass features.');
  }

  const content: CallToolResult['content'] = [{ type: 'text', text: lines.join('\n') }];
  if (args.capture === true) {
    const bounds = parseBounds(auditBounds(existence));
    if (bounds) {
      lines.push(
        '',
        'Wide view of the whole build. Look at the rest of the frame, not just the centre: an area that is still a bare plane or a plain box is the next feature to build. Narrow views of each feature cannot show this.',
      );
      content[0] = { type: 'text', text: lines.join('\n') };
      content.push(...(await captureFeature(bridge, studioId, bounds, 'wide')));
    }
  }

  return { content };
}

/** The check script prints one union bounds line; parseBounds needs it in BOUNDS form. */
function auditBounds(audit: string): string {
  return audit.replace('TOTALBOUNDS ', 'BOUNDS ');
}

interface AuditPathState {
  ladder?: number;
  next?: string;
}

/** Pull the per-path rung score out of one audit result. */
function parseAuditPaths(audit: string): Map<string, AuditPathState> {
  const out = new Map<string, AuditPathState>();
  let current: string | undefined;
  for (const raw of audit.split('\n')) {
    const line = raw.trim();
    const okLine = /^OK (.+?) \((.+), (\d+) parts\)$/.exec(line);
    if (okLine) {
      current = okLine[1];
      out.set(current, {});
      continue;
    }
    const ladder = /^LADDER (\d)\/6(?: next=(\w+))?/.exec(line);
    if (ladder && current) {
      out.set(current, { ladder: Number(ladder[1]), next: ladder[2] });
    }
  }
  return out;
}

function parseView(value: unknown): CameraView {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'front' || raw === 'above' || raw === 'wide') return raw;
  return 'close';
}

function viewNote(view: CameraView): string {
  return view === 'close'
    ? 'Close-up view, framed from the measured bounds.'
    : `${view} view, framed from the measured bounds.`;
}

let captureSeq = 0;

async function captureFeature(
  bridge: Bridge,
  studioId: string,
  bounds: Bounds,
  view: CameraView,
): Promise<CallToolResult['content']> {
  try {
    const camera = cameraForBounds(bounds, view);
    captureSeq += 1;
    const outcome = await bridge.call('roblox', 'screen_capture', {
      studio_id: studioId,
      capture_id: `pineapple-mcp-${captureSeq}`,
      camera_position: camera.camera_position,
      look_at_position: camera.look_at_position,
    });
    const content = outcome.result.content ?? [];
    if (!content.some((item) => item.type === 'image')) {
      const reason = extractText(outcome.result).trim() || 'no image returned';
      return [
        {
          type: 'text' as const,
          text: `Capture failed (${reason}). The geometry above is still correct; call bridge_roblox_frame to try again.`,
        },
      ];
    }
    return content;
  } catch (error) {
    return [
      {
        type: 'text' as const,
        text: `Capture failed (${errorMessage(error)}). The geometry above is still correct; call bridge_roblox_frame to try again.`,
      },
    ];
  }
}

/**
 * One build may span several Luau snippets. Keep the parts created in each pass and the
 * final pass's DETAIL/LADDER/BOUNDS/warnings, which are measured over the whole feature.
 */
function mergeChunkTexts(chunkTexts: string[]): string {
  if (chunkTexts.length <= 1) return chunkTexts[0] ?? '';
  const last = chunkTexts[chunkTexts.length - 1] ?? '';
  const early = chunkTexts
    .slice(0, -1)
    .flatMap((text) => text.split('\n'))
    .filter((line) => /^(CREATED|UPDATED) |^WARN (TINY|OFFGRID) /.test(line));
  return [...early, last].filter(Boolean).join('\n');
}

async function robloxBuild(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const studioId = await resolveStudioId(bridge, args);
  const path = (stringArg(args.path) ?? '').trim();
  if (!path) {
    return errorResult('bridge_roblox_build needs path, e.g. "Workspace.Plaza.Shop".');
  }
  const normalized = normalizeParts(args.parts);
  const { parts, problems } = resolvePlacements(normalized.parts);
  const { dropped, duplicates } = normalized;
  if (parts.length === 0) {
    return errorResult(
      'bridge_roblox_build needs parts: [{ name, size: [x, y, z], position: [x, y, z] }] ' +
        'or [{ name, size, attach: { to, side } }].',
    );
  }

  const className = stringArg(args.className) ?? 'Model';
  const replace = args.replace === true;

  // Large features are placed in several bounded snippets inside this one call. The
  // caller sees one build, one readback and one capture; nothing is truncated.
  const chunks: BuildPartSpec[][] = [];
  for (let index = 0; index < parts.length; index += PARTS_PER_CALL) {
    chunks.push(parts.slice(index, index + PARTS_PER_CALL));
  }
  const chunkTexts: string[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const outcome = await bridge.call('roblox', 'execute_luau', {
      studio_id: studioId,
      datamodel_type: 'Edit',
      code: buildFeatureScript(path, className, chunk, { replace: replace && index === 0 }),
    });
    const chunkText = extractText(outcome.result).trim();
    chunkTexts.push(chunkText);
    if (/^ERROR/.test(chunkText)) {
      return errorResult(`# Feature ${path}\n\n${chunkText}`);
    }
  }
  const text = mergeChunkTexts(chunkTexts);
  const lines = [`# Feature ${path}`, '', clipText(text || '(no output)', 6000)];

  if (problems.length > 0) {
    lines.push('', 'Fix the placement problems before ticking this step:', ...problems.map((item) => `- ${item}`));
  }

  if (duplicates > 0) {
    lines.push(
      '',
      `${duplicates} part(s) had a duplicate name and were skipped; a name is the identity of a part, so give each one a different name.`,
    );
  }
  if (dropped > 0) {
    lines.push(
      '',
      `${dropped} part(s) were dropped: every part needs name and size, plus either position or attach.`,
    );
  }

  const warnings = text.split('\n').filter((line) => line.startsWith('WARN '));
  if (warnings.length > 0) {
    lines.push('', 'Fix these in this feature before starting the next one. They are measured, not opinions.');
  }
  if (/^ERROR/.test(text)) return errorResult(lines.join('\n'));

  const pass = await recordBuildPass(path).catch(() => 0);
  const rung = Number(/LADDER (\d)\/6/.exec(text)?.[1] ?? 0);
  lines.push('', `Build pass ${pass} for ${path}, measured at rung ${rung || '?'}/6.`);
  const structural = warnings.some((line) =>
    /^WARN (BARE|THIN|FLAT|STACK|SAME|FLUSH|POKE|FLOAT|DUP)\b/.test(line),
  );
  if (pass === 1 && (rung < 6 || structural)) {
    lines.push(
      'One pass is a blockout until the ladder says otherwise. The LADDER line above names the rung you still owe this feature: make the second additive bridge_roblox_build call on this path before ticking its step.',
    );
  }
  if (warnings.some((line) => /^WARN (STACK|SAME)\b/.test(line))) {
    lines.push(
      'The form is the problem, not the finish: repeating one shape to make height is a stack. Rebuild the profile with replace: true and let the silhouette change as it rises.',
    );
  }
  if (warnings.some((line) => /^WARN (FLUSH|POKE)\b/.test(line))) {
    lines.push(
      'These are the clipping cases: coincident faces flicker, slivers read as seams. Move the offending part 0.02 studs out or seat it 0.1 deep, then build the same path again.',
    );
  }

  const bounds = parseBounds(text);
  const view = parseView(args.view);
  if (args.capture === false) {
    lines.push(
      '',
      'Capture skipped. Run bridge_roblox_frame on this path before ticking its plan step.',
    );
    return textResult(lines.join('\n'));
  }
  if (!bounds) {
    lines.push('', 'No geometry to frame yet, so no capture was taken.');
    return textResult(lines.join('\n'));
  }

  lines.push(
    '',
    `${viewNote(view)} Compare the capture with the numbers above and the step you wrote.`,
    '',
    'Judge it before ticking the step: proportion right for a player standing next to it; trim, material and colour read as the real object; nothing missing, floating, intersecting or bare. Name the weakest thing you can see, fix it in this feature, and look again. If you cannot name a real weakness, it is done.',
    '',
    'This is one feature in a larger build. The scene around it — ground, approach, boundaries, props, lighting — needs the same detail before the build is finished.',
  );
  const content = await captureFeature(bridge, studioId, bounds, view);
  return { content: [{ type: 'text', text: lines.join('\n') }, ...content] };
}

/** Search results this session can import from, keyed by their stable id. */
const assetCache = new Map<string, AssetHit>();

function rememberHits(hits: AssetHit[]): void {
  for (const hit of hits) assetCache.set(hit.id, hit);
  while (assetCache.size > 200) {
    const oldest = assetCache.keys().next().value;
    if (!oldest) break;
    assetCache.delete(oldest);
  }
}

function assetSource(value: string): AssetSource | undefined {
  const source = value.split(':')[0]?.toLowerCase() as AssetSource | undefined;
  return source && ['polyhaven', 'polypizza', 'sketchfab', 'roblox'].includes(source) ? source : undefined;
}

async function robloxAssetSearch(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const query = (stringArg(args.query) ?? '').trim();
  if (!query) return errorResult('bridge_roblox_asset_search needs query, e.g. "wooden barrel".');
  const requested = Array.isArray(args.sources)
    ? args.sources
        .map((item) => String(item).toLowerCase())
        .filter((item): item is AssetSource =>
          ['polyhaven', 'polypizza', 'sketchfab', 'roblox'].includes(item),
        )
    : [];
  const limit = Number(args.limit);
  const studioId = await resolveStudioId(bridge, args).catch(() => undefined);
  const allSources: AssetSource[] = ['polyhaven', 'polypizza', 'sketchfab', 'roblox'];
  const wanted = requested.length > 0 ? requested : allSources;
  const perSource = Number.isFinite(limit) ? Math.min(20, Math.max(1, limit)) : 6;

  // The Blender addon already holds the user's Sketchfab token and Poly Pizza key, so
  // library search goes through it whenever it is connected: one set of keys, the user's.
  const blender = bridge.status().targets.find((target) => target.target === 'blender');
  const blenderReady = blender?.state === 'connected';
  const librarySources: AssetSource[] = wanted.filter((source) => source !== 'roblox');
  const robloxSources: AssetSource[] = wanted.filter((source) => source === 'roblox');

  const [blenderHits, localReport] = await Promise.all([
    blenderReady && librarySources.length > 0
      ? searchBlenderLibraries(
          async (tool, toolArgs) => {
            const outcome = await bridge.call('blender', tool, toolArgs);
            return extractText(outcome.result);
          },
          librarySources,
          query,
          perSource,
        ).catch(() => [] as AssetHit[])
      : Promise.resolve([] as AssetHit[]),
    searchAssets(
      {
        query,
        // Without Blender, the bridge's own clients handle whatever keys are exported here.
        sources: blenderReady ? robloxSources : wanted,
        limit: Number.isFinite(limit) ? limit : undefined,
      },
      async (tool, toolArgs) => {
        const outcome = await bridge.call(
          'roblox',
          tool,
          studioId ? { studio_id: studioId, ...toolArgs } : toolArgs,
        );
        return extractText(outcome.result);
      },
    ),
  ]);
  const report = {
    hits: [...blenderHits, ...localReport.hits],
    errors: localReport.errors.filter(
      (failure) => !(blenderReady && librarySources.includes(failure.source)),
    ),
  };
  rememberHits(report.hits);

  const lines = [`# Models for "${query}"`, ''];
  if (report.hits.length === 0) {
    lines.push('No results. Try a simpler noun ("barrel", not "old mossy pirate barrel").');
  }
  const bySource = new Map<AssetSource, AssetHit[]>();
  for (const hit of report.hits) {
    const list = bySource.get(hit.source) ?? [];
    list.push(hit);
    bySource.set(hit.source, list);
  }
  for (const [source, hits] of bySource) {
    lines.push(`## ${source} (${hits.length})`, '');
    for (const hit of hits) lines.push(formatHit(hit), '');
  }
  for (const failure of report.errors) {
    lines.push(`- ${failure.source}: ${failure.message}`);
  }
  lines.push(
    '',
    'Import a roblox: id with bridge_roblox_asset_import { id } right after this search; ids are resolved from it. ', 'A blender: id is a library model that is loaded into the scene with blender__import_asset, exported as .glb, then placed with bridge_roblox_asset_import { file }. Library search through the addon uses the keys the user already set in Blender; the bridge-side keys only matter when Blender is not connected.',
  );
  return textResult(lines.join('\n'));
}

/** Make sure an insert target exists, so the asset does not fall back to Workspace. */
async function ensureParentPath(
  bridge: Bridge,
  studioId: string | undefined,
  parent: string,
): Promise<string | undefined> {
  if (!parent || parent === 'Workspace') return undefined;
  const code = `local ok, result = pcall(function()
  local current = game
  local cleaned = string.gsub(${JSON.stringify(parent)}, "^game%.", "")
  for segment in string.gmatch(cleaned, "[^%.]+") do
    local child = current:FindFirstChild(segment)
    if not child then
      child = Instance.new("Folder")
      child.Name = segment
      child.Parent = current
    end
    current = child
  end
  return current:GetFullName()
end)
if not ok then return "ERROR " .. tostring(result) end
return result`;
  try {
    const outcome = await bridge.call('roblox', 'execute_luau', {
      ...(studioId ? { studio_id: studioId } : {}),
      datamodel_type: 'Edit',
      code,
    });
    const text = extractText(outcome.result).trim();
    return /^ERROR/.test(text) ? text : undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/** Insert an asset id that already exists on Roblox, under a parent path that exists. */
async function insertModel(
  bridge: Bridge,
  studioId: string | undefined,
  assetId: string,
  displayName: string,
  parent: string,
  prefix: string,
): Promise<CallToolResult> {
  const outcome = await bridge.call('roblox', 'insert_asset', {
    ...(studioId ? { studio_id: studioId } : {}),
    assetId,
    assetName: displayName,
    assetType: 'Model',
    parentPath: parent,
  });
  const text = extractText(outcome.result).trim();
  if (outcome.result.isError) return errorResult(text);
  return textResult(
    `${prefix} under ${parent}.\n\n${text}\n\n` +
      'Frame it with bridge_roblox_frame, then move or scale it to fit the build.',
  );
}

const MODEL_CONTENT_TYPES: Record<string, string> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.fbx': 'model/fbx',
};

async function robloxAssetImport(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const id = (stringArg(args.id) ?? '').trim();
  const file = (stringArg(args.file) ?? '').trim();
  if (!id && !file) {
    return errorResult(
      'bridge_roblox_asset_import needs id (from bridge_roblox_asset_search) or file (a .glb/.gltf/.fbx path).',
    );
  }
  const parent = (stringArg(args.parent) ?? 'Workspace').trim() || 'Workspace';
  const studioId = await resolveStudioId(bridge, args).catch(() => undefined);
  const parentProblem = await ensureParentPath(bridge, studioId, parent);
  if (parentProblem) {
    return errorResult(`Could not create ${parent}: ${parentProblem}`);
  }

  // A model exported from Blender: upload it as a Roblox Model, then insert it.
  if (file) {
    const path = resolvePath(file);
    if (!existsSync(path)) return errorResult(`No model file at ${path}.`);
    const ext = extname(path).toLowerCase();
    const contentType = MODEL_CONTENT_TYPES[ext];
    if (!contentType) {
      return errorResult(
        `Roblox accepts .glb, .gltf or .fbx models; "${ext || basename(path)}" is not one of them.`,
      );
    }
    try {
      const displayName = (stringArg(args.name) ?? basename(path, ext)).trim() || 'Imported model';
      const assetId = await uploadModel(path, contentType, displayName);
      return await insertModel(
        bridge,
        studioId,
        assetId,
        displayName,
        parent,
        `Uploaded ${basename(path)} (rbxassetid://${assetId})`,
      );
    } catch (error) {
      return errorResult(errorMessage(error));
    }
  }

  // Library results found through Blender carry its own source and id.
  if (id.startsWith('blender:')) {
    const [, library = '', key = ''] = id.split(':');
    return errorResult(
      `${id} is a Blender library asset. Load it there with ` +
        `blender__import_asset { source: "${library}", id: "${key}" }, export the object as .glb, ` +
        'then call bridge_roblox_asset_import { file, parent } to upload and place it.',
    );
  }

  const source = assetSource(id);
  if (!source) {
    return errorResult(
      `"${id}" is not a model id. Use the id printed by bridge_roblox_asset_search, e.g. roblox:123456.`,
    );
  }
  const key = id.slice(id.indexOf(':') + 1);
  const hit = assetCache.get(id) ?? {
    id,
    source,
    name: stringArg(args.name) ?? key,
    importable: source === 'roblox',
  };

  if (source === 'roblox') {
    return insertModel(bridge, studioId, key, hit.name, parent, `Inserted ${hit.name} (roblox:${key})`);
  }

  if (!hit.importable && source !== 'polyhaven') {
    return errorResult(
      `${hit.note ?? 'This result cannot be imported directly.'} ` +
        'Search again after setting the credential, or pick a Roblox result.',
    );
  }
  try {
    const download = await resolveDownload(hit);
    const displayName = (stringArg(args.name) ?? hit.name).trim() || hit.name;
    const assetId = await uploadModel(download.path, download.contentType, displayName);
    return await insertModel(
      bridge,
      studioId,
      assetId,
      displayName,
      parent,
      `Uploaded ${displayName} (rbxassetid://${assetId}); source ${hit.source}` +
        `${hit.author ? ` by ${hit.author}` : ''}${hit.license ? `, ${hit.license}` : ''}`,
    );
  } catch (error) {
    return errorResult(errorMessage(error));
  }
}

interface AddonStatus {
  blender_version?: string;
  addon_version?: number[];
  libraries?: Record<string, string>;
  generators?: Record<string, string>;
  worlds?: Record<string, string>;
  media?: Record<string, string>;
}

/**
 * What is actually usable right now. Generator keys belong to the user and live in the
 * Blender addon; this reports their state so the agent never promises a provider that is
 * not configured, and never asks for a key to be pasted into the chat.
 */
async function assetStatus(bridge: Bridge): Promise<CallToolResult> {
  const blender = bridge.status().targets.find((target) => target.target === 'blender');
  const lines = ['# Asset sources', ''];
  let addon: AddonStatus | undefined;

  if (blender?.enabled && blender.state === 'connected') {
    try {
      const outcome = await bridge.call('blender', 'get_addon_status', {});
      const text = extractText(outcome.result).trim();
      if (!outcome.result.isError && text.startsWith('{')) addon = JSON.parse(text) as AddonStatus;
    } catch {
      // Older addons have no status tool; fall through to the generic note.
    }
  }

  if (addon) {
    const version = [addon.blender_version, addon.addon_version?.join('.')].filter(Boolean).join(' · addon ');
    if (version) lines.push(`Blender ${version}`, '');
    lines.push('## Libraries — no key needed');
    for (const [name, state] of Object.entries(addon.libraries ?? {})) lines.push(`- ${name}: ${state}`);
    lines.push('', "## 3D generators — the user's own key, set in the Blender addon");
    for (const [name, state] of Object.entries(addon.generators ?? {})) lines.push(`- ${name}: ${state}`);
    for (const [name, state] of Object.entries(addon.worlds ?? {})) lines.push(`- ${name}: ${state}`);
    const media = Object.entries(addon.media ?? {});
    if (media.length > 0) {
      lines.push('', '## Media generation');
      for (const [name, state] of media) lines.push(`- ${name}: ${state}`);
    }
  } else if (blender?.enabled) {
    lines.push(
      `Blender is ${blender.state}${blender.lastError ? `: ${blender.lastError}` : ''}, so its library and generator tools cannot report their state.`,
    );
  } else {
    lines.push('Blender is disabled, so its asset libraries and 3D generators are unavailable.');
  }

  const credentials: [string, string | undefined][] = [
    ['Roblox Open Cloud key (uploads to Roblox)', envValue('ROBLOX_API_KEY')],
    ['Roblox asset owner', envValue('ROBLOX_CREATOR')],
    ['Poly Pizza key (bridge fallback, only without Blender)', envValue('POLY_PIZZA_KEY')],
    ['Sketchfab token (bridge fallback, only without Blender)', envValue('SKETCHFAB_TOKEN')],
  ];
  lines.push('', '## Bridge-side credentials', '');
  for (const [label, value] of credentials) lines.push(`- ${label}: ${value ? 'set' : 'not set'}`);
  if (addon) {
    lines.push(
      '',
      'Library keys live in the addon: search_assets uses the Sketchfab token and Poly Pizza key the user entered in Blender. The bridge-side library entries above are only fallbacks for when Blender is not connected.',
    );
  }

  lines.push(
    '',
    'Reading this:',
    '- A library showing on means search_assets and import_asset work with no key at all.',
    '- A generator showing off means the user has not connected that provider. Say so plainly and offer the library route; if they want the generator, they add their own key in Blender (sidebar → Blender MCP), not in this chat. Never ask for their key pasted here, and never present a key of your own.',
    '- Library and generated models arrive inside Blender. To put one in Roblox: export it as .glb from Blender, then bridge_roblox_asset_import { file, parent } — that uploads it as a Model and inserts it.',
    '- Roblox Creator Store assets need none of these; bridge_roblox_asset_search with sources ["roblox"] plus bridge_roblox_asset_import inserts them directly.',
  );
  return textResult(lines.join('\n'));
}

async function robloxFrame(
  bridge: Bridge,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const studioId = await resolveStudioId(bridge, args);
  const path = (stringArg(args.path) ?? '').trim();
  if (!path) return errorResult('bridge_roblox_frame needs path, e.g. "Workspace.Plaza.Shop".');

  const showParts = args.parts === true;
  const outcome = await bridge.call('roblox', 'execute_luau', {
    studio_id: studioId,
    datamodel_type: 'Edit',
    code: inspectBoundsScript(path, { parts: showParts }),
  });
  const text = extractText(outcome.result).trim();
  if (/^MISSING/.test(text)) {
    return errorResult(`Nothing at ${path}. ${text}`);
  }

  const lines = [`# Frame ${path}`, '', clipText(text || '(no output)', 2000)];
  const bounds = parseBounds(text);
  const view = parseView(args.view);
  if (args.capture === false || !bounds) {
    lines.push('', args.capture === false ? 'Capture skipped.' : 'No parts to frame.');
    return textResult(lines.join('\n'));
  }

  if (showParts) {
    lines.push(
      '',
      'Every part is listed above with shape, size, material, colour and position. Read the joins, not just the row count: a part sharing a face with another (FLUSH), entering one by a hundredth (POKE), or hovering off its surface (FLOAT) is the clipping you are looking for. Fix the numbers and rebuild the path with replace: true.',
    );
  }
  lines.push('', viewNote(view));
  const content = await captureFeature(bridge, studioId, bounds, view);
  return { content: [{ type: 'text', text: lines.join('\n') }, ...content] };
}

export function createMcpServer(bridge: Bridge, config: PineappleConfig): Server {
  const server = new Server(
    { name: 'pineapple-mcp', version: VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: instructions(config, bridge),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...META_TOOLS, ...bridge.toolDefs()],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: GUIDE_URI,
        name: 'PineappleMCP Roblox playbook',
        description:
          'Call order, Roblox skills, safe editing, bounded Luau, playtests, generation, limits and workarounds.',
        mimeType: 'text/markdown',
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== GUIDE_URI) {
      throw new Error(`Unknown resource "${request.params.uri}". Available: ${GUIDE_URI}`);
    }
    return {
      contents: [{ uri: GUIDE_URI, mimeType: 'text/markdown', text: PLAYBOOK }],
    };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'roblox_task',
        description:
          'Load the PineappleMCP Roblox playbook and start a task with the recommended first steps.',
        arguments: [
          { name: 'task', description: 'What to do in Roblox Studio.', required: true },
        ],
      },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (request.params.name !== 'roblox_task') {
      throw new Error(`Unknown prompt "${request.params.name}". Available: roblox_task`);
    }
    const task = String(request.params.arguments?.task ?? '').trim();
    return {
      description: 'Roblox task with the PineappleMCP playbook',
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text:
              `${PLAYBOOK}\n\n---\n\nTask: ${task || '(no task provided)'}\n\n` +
              'Start by calling bridge_roblox_brief with task set to this request; it loads the closest skill. Then discover with bridge_roblox_find or bridge_roblox_inspect.',
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name } = request.params;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    // Show the call chain in the terminal: the agent's request first, then the
    // upstream tool calls the bridge makes for it.
    const began = performance.now();
    const announce = !name.includes('__');
    if (announce) emitActivity({ kind: 'call-start', tool: name, args: summarizeArgs(args) });
    try {
      const result = await handleToolCall(bridge, name, args);
      if (announce) {
        emitActivity({
          kind: 'call-end',
          tool: name,
          ms: Math.round(performance.now() - began),
          ok: !result.isError,
          error: result.isError ? extractText(result).slice(0, 200) : undefined,
        });
      }
      return result;
    } catch (error) {
      if (announce) {
        emitActivity({
          kind: 'call-end',
          tool: name,
          ms: Math.round(performance.now() - began),
          ok: false,
          error: errorMessage(error).slice(0, 200),
        });
      }
      return errorResult(errorMessage(error));
    }
  });

  async function handleToolCall(
    bridge: Bridge,
    name: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
      if (name === 'bridge_status') {
        const status = bridge.status();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ...status,
                  bridgeTools: META_TOOLS.length,
                  mcpTools: status.totalTools + META_TOOLS.length,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      if (name === 'bridge_list_studios') {
        const studios = await bridge.listStudios();
        return { content: [{ type: 'text', text: JSON.stringify(studios, null, 2) }] };
      }

      if (name === 'bridge_guide') {
        return {
          content: [{ type: 'text', text: playbookText(String(args.section ?? '')) }],
        };
      }

      if (name === 'bridge_roblox_brief') {
        return await robloxBrief(bridge, args);
      }

      if (name === 'bridge_roblox_skill') {
        return await robloxSkill(bridge, args);
      }

      if (name === 'bridge_roblox_inspect') {
        return await robloxInspect(bridge, args);
      }

      if (name === 'bridge_roblox_console') {
        return await robloxConsole(bridge, args);
      }

      if (name === 'bridge_roblox_find') {
        return await robloxFind(bridge, args);
      }

      if (name === 'bridge_roblox_plan') {
        return await robloxPlan(args);
      }

      if (name === 'bridge_roblox_check') {
        return await robloxCheck(bridge, args);
      }

      if (name === 'bridge_roblox_build') {
        return await robloxBuild(bridge, args);
      }

      if (name === 'bridge_roblox_frame') {
        return await robloxFrame(bridge, args);
      }

      if (name === 'bridge_asset_status') {
        return await assetStatus(bridge);
      }

      if (name === 'bridge_roblox_asset_search') {
        return await robloxAssetSearch(bridge, args);
      }

      if (name === 'bridge_roblox_asset_import') {
        return await robloxAssetImport(bridge, args);
      }

      if (name === 'bridge_call') {
        const target = String(args.target ?? '');
        const tool = String(args.tool ?? '');
        if (!(TARGETS as string[]).includes(target)) {
          return errorResult(`Unknown target "${target}". Valid targets: ${TARGETS.join(', ')}.`);
        }
        if (!tool) return errorResult('bridge_call requires "tool".');
        const toolArgs =
          args.arguments && typeof args.arguments === 'object'
            ? (args.arguments as Record<string, unknown>)
            : {};
        const outcome = await bridge.call(target as TargetName, tool, toolArgs);
        return outcome.result;
      }

      const separator = name.indexOf('__');
      if (separator > 0) {
        const target = name.slice(0, separator) as TargetName;
        const tool = name.slice(separator + 2);
        if ((TARGETS as string[]).includes(target)) {
          const outcome = await bridge.call(target, tool, args);
          return outcome.result;
        }
      }

      return errorResult(
        `Unknown tool "${name}". Use bridge_status to see enabled targets, or call bridge_call with { target, tool, arguments }.`,
      );
  }

  return server;
}

export async function serveStdio(bridge: Bridge, config: PineappleConfig): Promise<void> {
  const server = createMcpServer(bridge, config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info('MCP server ready on stdio');
}

export function startHttpServer(
  bridge: Bridge,
  config: PineappleConfig,
  options: { port?: number; host?: string } = {},
): Promise<import('node:http').Server> {
  const port = options.port ?? config.httpPort;
  const host = options.host ?? config.host;

  const httpServer = createHttpServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      log.error(`HTTP request failed: ${errorMessage(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: errorMessage(error) }));
      }
    });
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'content-type, mcp-session-id, mcp-protocol-version, authorization',
    );
    res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ...bridge.status() }, null, 2));
      return;
    }

    if (url.pathname !== '/' && url.pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found. The MCP endpoint is /mcp.');
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' });
      res.end('Use POST /mcp (MCP Streamable HTTP).');
      return;
    }

    const body = await readJsonBody(req);
    const server = createMcpServer(bridge, config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  return new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      log.info(`MCP endpoint ready at http://${host}:${port}/mcp`);
      log.info(`health check: http://${host}:${port}/health`);
      resolve(httpServer);
    });
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const limit = 10 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('Request body too large (limit 10 MB).');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Request body is not valid JSON.');
  }
}

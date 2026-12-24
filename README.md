# PineappleMCP

A local MCP bridge between AI agents and desktop creation tools:

```
any agent (Claude, Codex, Freebuff, ...)  ──MCP──▶  PineappleMCP  ──MCP──▶  Roblox Studio
                                                        │
                                                        └─ (Blender: planned, not implemented)
```

PineappleMCP speaks MCP to the agent on one side and speaks MCP to each enabled backend on the other.
It aggregates every backend tool into one server, namespaced per target, and adds a few bridge tools.
The CLI gives you a live view of what is connected and lets you call tools yourself.

This build is **Roblox-only**. Blender is present as a target name for the future, but it is disabled
and does nothing.

## Requirements

- **Node.js 20.12 or newer.** Check with `node --version`.
- **Git.**
- **Roblox Studio** on the same machine, with a place open. PineappleMCP starts Studio's own MCP
  server (`StudioMCP`), so Studio is the only Roblox piece to install.
- Blender is optional and stays off unless its MCP server (`uvx blender-mcp`) is installed.

## Windows quick start

Run these steps in **PowerShell** (or Windows Terminal).

1. Install Node.js 20.12+ and Git if they are missing, then close and reopen the terminal:

   ```powershell
   winget install OpenJS.NodeJS.LTS
   winget install Git.Git
   ```

   Check them with `node --version` and `git --version`.

2. Clone the repository. It is **private**: ask the owner to add your GitHub account under the
   repository's **Settings → Collaborators**, then sign in to GitHub when Git asks.

   ```powershell
   cd $HOME\Documents
   git clone https://github.com/ah3dor1/pineapple-mcp.git
   cd pineapple-mcp
   ```

3. Install dependencies and build:

   ```powershell
   npm install
   npm run build
   ```

4. Optional: put the `pineapple-mcp` command on your PATH:

   ```powershell
   npm link
   ```

   This creates `pineapple-mcp.cmd` in `%APPDATA%\npm`. If Windows does not find the command,
   open a new terminal, or run `npm config get prefix` and make sure that folder is on your PATH.
   Without `npm link`, use `node dist\cli.js` wherever this page says `pineapple-mcp`.

5. Turn on the Studio MCP server: in Roblox Studio open a place, then
   **Assistant → … → Manage MCP Servers → Enable Studio as MCP server**. Studio installs its
   launcher at `%LOCALAPPDATA%\Roblox\mcp.bat`; PineappleMCP finds it and starts it automatically.
   Studio dials `127.0.0.1:13469`, so run **one** bridge process per PC at a time. To share one
   bridge between several agents, use HTTP mode.

6. Register the bridge with your agent. Open the project folder you want the agent to work in and
   run:

   ```powershell
   pineapple-mcp setup
   ```

   The picker asks for the project folder and the agent. To skip the prompts:

   ```powershell
   pineapple-mcp setup --dir C:\Users\<You>\projects\my-game --agent claude
   ```

   On Windows, `setup` writes `node.exe` and the absolute `dist\cli.js` path into the agent config,
   so the client does not need `pineapple-mcp` on its own PATH. Restart the agent after setup;
   MCP config is read only at startup.

7. Test it (with Studio open on a place):

   ```powershell
   pineapple-mcp doctor
   pineapple-mcp status
   pineapple-mcp call roblox get_studio_state
   ```

   `doctor` should show `Roblox Studio (Windows mcp.bat)` and `launch command present`. `status`
   should show `roblox` connected with a tool count. `get_studio_state` should return the current
   place state. For the full end-to-end check run `npm run smoke`.

For Blender, install `uvx blender-mcp`, open Blender, start the MCP addon (it listens on
`localhost:9876`), and use `--target roblox,blender` in the agent entry.

## macOS / Linux quick start

```bash
npm install
npm run build
npm link                     # optional: puts the `pineapple-mcp` bin on PATH

pineapple-mcp doctor         # check the local setup
pineapple-mcp                # interactive dashboard (starts Roblox backend)
```

Without the link, `node dist/cli.js` takes the same arguments as `pineapple-mcp`. Turn on
**Assistant → … → Manage MCP Servers → Enable Studio as MCP server** in Studio with a place open.

## Where the MCP config goes on Windows

`pineapple-mcp setup` writes the project file for the agent(s) you pick. Paths use backslashes on
Windows; the table shows where each file lives.

| Agent | Project config (written by setup) | Global config |
| --- | --- | --- |
| Freebuff | `.agents\mcp.json` | `C:\Users\<You>\.agents\mcp.json` (Freebuff Desktop; `setup --global`) |
| Claude Code | `.mcp.json` | — |
| OpenCode | `opencode.json` | — |
| Cursor | `.cursor\mcp.json` | `C:\Users\<You>\.cursor\mcp.json` |
| VS Code | `.vscode\mcp.json` | — |
| Gemini CLI | `.gemini\settings.json` | — |
| Claude Desktop | — | `%APPDATA%\Claude\claude_desktop_config.json` |

`setup` does not write Claude Desktop's global file. To connect Claude Desktop, add the entry below
under `mcpServers` in `%APPDATA%\Claude\claude_desktop_config.json`, keep any other servers that
are already there, then fully quit Claude from the tray and open it again.

Manual entry for any MCP client on Windows (use the output of `(Get-Command node).Source` and your
checkout path). `"command": "node"` also works when `node` is on the system PATH:

```json
{
  "mcpServers": {
    "pineapple-mcp": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\Users\\<You>\\Documents\\pineapple-mcp\\dist\\cli.js",
        "serve",
        "--stdio",
        "--target",
        "roblox"
      ]
    }
  }
}
```

Do not put `"command": "pineapple-mcp"` in a Windows config: the npm bin is a `.cmd` shim, and
clients that start servers without a shell cannot run it. Use `node.exe` + `dist\cli.js` as above;
`pineapple-mcp setup` does this for you.

Add `--target roblox,blender` instead of `--target roblox` when Blender is set up. The other agents'
config keys are listed in [Automatic setup](#automatic-setup).

Secrets are optional for basic use. Put them in a `.env` file in the repository root (it is
ignored by Git) or set them in PowerShell before starting the bridge, for example
`$env:PINEAPPLE_MCP_ROBLOX_API_KEY = "..."` and `$env:PINEAPPLE_MCP_ROBLOX_CREATOR = "<user id>"`.
See [Configuration](#configuration) for every variable.

## CLI

```
pineapple-mcp                              full-screen live dashboard
pineapple-mcp serve --stdio                MCP server over stdio (agent spawns it)
pineapple-mcp serve --http [--port 8787]   MCP server over Streamable HTTP
pineapple-mcp status [--json]              bridge + target health
pineapple-mcp tools [target] [--json]      list bridged tools
pineapple-mcp studios [--json]             list connected Studio instances
pineapple-mcp call <target> <tool> [json]  call one tool
pineapple-mcp setup [--dir <path>]         pick a project + agent and plant the bridge config
pineapple-mcp setup --list-agents          show supported agents and their config files
pineapple-mcp doctor                       environment checks
```

Global options: `--target roblox|blender|both`, `--config <path>`, `--verbose`, `--quiet`, `--json`.

## Dashboard

Run `pineapple-mcp` with no arguments in a terminal to open the live dashboard. It takes over the
screen and shows:

- an animated rainbow `pineapple-mcp` wordmark inside a welcome card, with version and session details,
- each target's state, tool count and call/failure counters,
- the connected Studio place and instance id,
- a quiet scrolling activity feed (bridge logs and command output),
- a rounded command composer with history and a status hint footer.

Keys: **Enter** runs a command, **↑/↓** walks history, **Ctrl+L** clears the feed, **Ctrl+C** exits.
`q` + Enter also quits. Commands: `setup`, `status`, `studios`, `tools [target]`,
`call <target> <tool> [json]`, `enable <target>`, `disable <target>`, `restart <target>`, `clear`, `quit`.

`setup` inside the dashboard temporarily drops out of the full-screen UI, opens the project + agent
picker in your normal terminal, plants the configs, then restores the dashboard.

Piping input or setting `PINEAPPLE_MCP_PLAIN=1` falls back to the plain line-based REPL, which is also
what non-TTY sessions get.

Examples:

```bash
pineapple-mcp call roblox get_studio_state
pineapple-mcp call roblox script_read '{"target_file":"game.ServerScriptService.Main"}'
pineapple-mcp tools roblox | head -20
```

Most Roblox tools require a `studio_id`. If exactly one Studio is connected, PineappleMCP fills it in
automatically; with several open, pass it explicitly (use `pineapple-mcp studios` to find it).

## Automatic setup

`pineapple-mcp setup` writes the agent config for you. Run it with no arguments and it asks which
project folder and which agent(s) to configure:

```
$ pineapple-mcp setup

PineappleMCP setup
Projects here:
  1) /home/me/code/TEST-MCP
  0) current folder
Select a number, or type a path [/home/me/code]: TEST-MCP

Agents
  1) Freebuff     .agents/mcp.json
  2) Claude Code  .mcp.json
  3) OpenCode     opencode.json
  4) Cursor       .cursor/mcp.json
  5) VS Code      .vscode/mcp.json
  6) Gemini CLI   .gemini/settings.json
  7) all of them
Select agents [1]: 1,2

  Freebuff     created  .agents/mcp.json
  Claude Code  created  .mcp.json
Plant pineapple-mcp in /home/me/code/TEST-MCP for Freebuff, Claude Code? [Y/n]
```

Pick one or several numbers/names, or `all`. Other servers in each file are kept, and the bridge
starts once to confirm Studio is reachable. Cancel at the confirmation and nothing is written.

| Agent | Project file | Servers key |
| --- | --- | --- |
| Freebuff | `.agents/mcp.json` | `mcpServers` |
| Claude Code | `.mcp.json` | `mcpServers` |
| OpenCode | `opencode.json` | `mcp` (`type: "local"`, command array) |
| Cursor | `.cursor/mcp.json` | `mcpServers` |
| VS Code | `.vscode/mcp.json` | `servers` (`type: "stdio"`) |
| Gemini CLI | `.gemini/settings.json` | `mcpServers` |

Non-interactive variants (skip the prompts):

```bash
pineapple-mcp setup --dir ~/code/TEST-MCP --agent claude,opencode
pineapple-mcp setup --dir ~/code/TEST-MCP --all
pineapple-mcp setup --list-agents                # show paths and ids
pineapple-mcp setup --global                     # ~/.agents/mcp.json, Freebuff only
pineapple-mcp setup --force --dir <path>         # replace a different existing entry
```

Setup also writes a hidden agent-readable guide, `.agents/pineapple-mcp.md` (or
`~/.agents/pineapple-mcp.md` with `--global`). It covers the direct-toolset rule, the fast
compound-tool path, Roblox skills, safe script editing, bounded Luau, playtests, async
generation, limits and workarounds. Re-running setup
refreshes it; if you replace it with your own content and remove the generated marker, setup
leaves it untouched.

On macOS and Linux the generated entry runs the `pineapple-mcp` command when it is on PATH:

```json
{ "mcpServers": { "pineapple-mcp": { "command": "pineapple-mcp", "args": ["serve", "--stdio", "--target", "roblox"] } } }
```

If the bin is not installed, setup falls back to the absolute path of the built CLI and the node
binary running setup, so `{ "command": "/usr/bin/node", "args": ["<repo>/dist/cli.js", "serve", "--stdio", "--target", "roblox"] }`.
Run `npm link` (or `npm install -g .`) first if you want the `pineapple-mcp` form.

On Windows, setup always writes the absolute form with `process.execPath` (for example
`C:\\Program Files\\nodejs\\node.exe`) and `<repo>\\dist\\cli.js`, because the npm bin there is a
`.cmd` shim that MCP clients cannot start without a shell. `npm link` is still useful for running
`pineapple-mcp` yourself in PowerShell.

- Re-running it is safe: an identical entry reports `already configured`.
- A different existing `pineapple-mcp` entry is left untouched unless you pass `--force` (interactively
  it asks before replacing).
- `--no-check` skips the live Studio probe; `--json` prints the result as JSON, including every
  configured agent.
- Invalid JSON in a target file is never overwritten; setup exits with an error instead.
- OpenCode's `opencode.jsonc` is not rewritten: if only that file exists, setup asks you to merge
  manually rather than creating a competing `opencode.json`.
- Global setup currently supports Freebuff only; the other agents are configured per project.
- **Freebuff Desktop does not read the project `.agents/mcp.json`.** Run `pineapple-mcp setup --global`
  once (writes `~/.agents/mcp.json`), then fully quit and reopen Desktop so it reloads MCP servers.

Run it from the project you want to configure (`pineapple-mcp setup`, or
`node /absolute/path/to/PineappleMCP/dist/cli.js setup` from anywhere). Restart the agent afterwards —
MCP config is read only at startup.

## Connect an agent

### stdio (one agent per bridge process)

```json
{
  "mcpServers": {
    "pineapple-mcp": {
      "command": "pineapple-mcp",
      "args": ["serve", "--stdio", "--target", "roblox"]
    }
  }
}
```

### Freebuff (this repository)

`.agents/mcp.json` (written by `pineapple-mcp setup`) registers the bridge for the Freebuff CLI at this
project root:

```json
{
  "mcpServers": {
    "pineapple-mcp": {
      "command": "pineapple-mcp",
      "args": ["serve", "--stdio", "--target", "roblox"]
    }
  }
}
```

Freebuff loads it on startup and asks to trust the project's `mcp.json`; `--trust-agents` skips the
prompt (for CI). Restart the session after editing it. Freebuff Desktop reads `~/.agents/mcp.json`
instead and needs its own approval step.

### HTTP (several agents share one bridge)

```bash
pineapple-mcp serve --http --port 8787
```

Point any Streamable-HTTP MCP client at `http://127.0.0.1:8787/mcp`.
`http://127.0.0.1:8787/health` returns the bridge status as plain JSON.

### What the agent sees

- Every backend tool as `<target>__<tool>`, e.g. `roblox__script_read`, `roblox__execute_luau`,
  `roblox__list_roblox_studios`.
- `bridge_status` — targets, connection state, tool counts, call/latency stats, setup notes.
- `bridge_list_studios` — Studio instances with `studio_id`, name, mode, placeId.
- `bridge_roblox_brief` — one-call orientation: studios, play state, valid datamodel types,
  a compact skill list, recent console output, and the best skill content when you pass `task`.
- `bridge_roblox_skill` — list skills, load one by name, or auto-pick the closest one from a query.
- `bridge_roblox_inspect` — instance properties plus script source in one call.
- `bridge_roblox_console` — errors or warnings only, with counts, instead of noisy raw output.
- `bridge_roblox_find` — script names, script contents and game tree searched in parallel.
- `bridge_roblox_plan` — a persistent build checklist: `set`, `add`, `done`, `reopen`, `note`,
  `status`, `clear`. It is stored on disk, so long builds keep their steps even when context is
  compacted, and the session brief shows the open steps at the top.
- `bridge_roblox_build` — build **one feature** from explicit numbers: a model or folder path
  plus parts with size and position. It creates or updates the parts in one bounded snippet and
  returns the measured bounds, a per-part readback, a `DETAIL` line (parts, materials, colours,
  trim), a `LADDER n/6` score naming the next rung, measured geometry defects, the build pass
  number, and a close-up capture framed from those bounds. Build and check are the same call.
  The geometry audit is real: `STACK` (one shape copied up a footprint), `SAME` (a feature made
  of one primitive), `FLUSH` (coplanar faces that clip), `POKE` (a sub-hundredth intersection
  that reads as a seam), `FLOAT` (a part touching nothing) and `DUP` are reported with the part
  names and the number to fix. Build the mass first, then make a second additive call on the
  same path for the remaining rungs. `replace: true` wipes that feature's old geometry first, so
  a wrong or redesigned feature is rebuilt clean instead of patched.
- `bridge_roblox_frame` — frame one instance or model and capture it close-up, with its measured
  bounds, part count, detail line and defects. The camera comes from the bounding box, so the
  feature fills the frame. Frame a single part (a door, a handle) and pass `parts: true` to get
  that join's per-part table back: shape, size, material, colour and position for every piece.
- `bridge_roblox_check` — end-of-build verification: plan progress, whether the instances you
  expected exist, how detailed each one actually is (one bounded Luau check), and the current
  console errors. Each path returns `DETAIL` and `LADDER n/6`, and any measured defect keeps the
  build from being marked verified: `BARE`, `THIN`, `FLAT`, `STACK`, `SAME`, `FLUSH`, `POKE`,
  `FLOAT`, `DUP`, plus any path that was built once and left below rung 5. Pass `capture: true`
  on the finishing check to get one wide capture of the whole built area, so the scene around the
  main object is judged in the same frame as the object itself.
- `bridge_roblox_asset_search` — one search across Poly Haven, Poly Pizza, Sketchfab and the
  Roblox Creator Store, returning stable ids (`roblox:123`, `polypizza:abc`, `sketchfab:uid`,
  `polyhaven:slug`), licence, author, polycount and whether it can be imported straight away.
- `bridge_roblox_asset_import` — puts a searched model into the place under a feature path,
  creating that path if it is new. Roblox ids insert directly; Poly Pizza and Sketchfab results
  download a `.glb`, upload it as a Roblox Model through the Open Cloud Assets API, then insert
  it. Poly Haven results are glTF with separate texture files, so they go through Blender first.
- `bridge_guide` — the full Roblox playbook, optionally filtered by section.
- `bridge_call` — generic router: `{ target, tool, arguments }`.

Convenience tools such as `list_roblox_studios` remain available namespaced as
`roblox__list_roblox_studios`.

PineappleMCP also sends startup instructions that push the model to load a current Roblox skill
before writing code, discover before editing, plan multi-part builds with `bridge_roblox_plan`
and tick steps off as they land, verify with `bridge_roblox_check` before reporting a build
finished, keep `execute_luau` bounded, verify in play mode, and never publish silently. The
instructions also run builds as a feature loop: one feature at a time through
`bridge_roblox_build`, which returns its own close-up and measured numbers, so a build cannot be
"verified" by one wide screenshot. Placement is numeric or relational — grid and derived positions for free-standing parts,
`attach` for anything that belongs to another part (a door on its wall, a handle on its door),
real thickness, anchored decoration.

The same instructions set the quality bar deliberately high. Minimal or placeholder work is only
allowed when the user asks for it; every feature is built at full detail with trim, materials and
props, and the model makes its own design decisions instead of asking which style to use. Detail
has a ladder — mass, form, openings, trim, tone, props — scored as `LADDER n/6` by the tools
themselves, and a feature is not finished at the first rung. Form is part of the bar: repeating
one primitive more than twice is a stack, not a silhouette, so height and mass have to come from
a profile that changes. Joins are part of it too, and measured: coplanar faces that clip, slivers
that read as seams, props that float and leftover duplicates are named with numbers, so the
closing pass is a worklist rather than an opinion. The scene is part of the build too: ground, approach, railings, secondary structures,
vegetation, props, lighting and backdrop are features in their own right, so a detailed hero
object with plain surroundings is explicitly not finished. A wide finishing pass at the end finds
the emptiest area, and `bridge_roblox_check` measures parts, materials, colours and trim per path
so a thin feature is caught mechanically rather than by feel. It owns
its drafts: a wrong feature is rebuilt with `replace: true` rather than patched, and dead ends are
deleted without asking permission — destructive caution protects the user's content, not the
model's own attempts. After each build it reviews the returned close-up against match, proportion,
construction, finish and detail density, names the weakest thing, fixes it, and does not tick the
step until it cannot name a real weakness. "Good enough", "simple" and "a placeholder" are
called out as unfinished states. The instructions explicitly say these are the agent's Roblox
toolset: the model should not claim it lacks direct access, call the tools a proxy, or narrate
routing between calls. The same playbook is exposed three ways: the `pineapple-mcp://guide` MCP
resource, the `roblox_task` prompt, and the generated `.agents/pineapple-mcp.md` file. Clients
that support none of those can always call `bridge_guide`.

The playbook's **Build one feature at a time** section is the core loop: one feature per call,
its close-up looked at, its step ticked, then the next. **Build it fully** sets the detail bar and
its ladder, **The rest of the build (scenes and surroundings)** makes the world around the hero
object a required part of the plan, **Every join (the close inspection pass)** turns clipping,
flicker and floating props into a part-by-part worklist with the defect codes explained, **Own
the build** gives the model authority to delete and rebuild its own work, and **Judge your own
work** is the five-question critique plus the wide finishing pass and the `LADDER`/defect gate in
`bridge_roblox_check`. **Flickering surfaces** is a short
reference that is only opened when a user reports flicker, a texture bleeding through a part, or
something clipping at an edge. That reference is deliberately kept out of the normal build loop:
nothing in a build needs checking for it, so an agent should not go hunting for it. Ask
`bridge_guide` for `section: "build"` or `"clipping"`.

### Fast path

Studio ids are cached briefly, so the normal auto-`studio_id` path costs one Studio call, not
an extra lookup on every tool. The brief fetches state, skills and console in parallel, and
the compound tools replace common multi-call chains:

| Instead of | Call |
| --- | --- |
| `list_roblox_skills` + `get_roblox_skill` | `bridge_roblox_skill { name }` or `{ query }` |
| `inspect_instance` + `script_read` | `bridge_roblox_inspect { path }` |
| `get_console_output` + manual filtering | `bridge_roblox_console { mode: "errors" }` |
| `script_search` + `script_grep` (+ `search_game_tree`) | `bridge_roblox_find { query, scope: "both" }` |
| brief + separate skill load | `bridge_roblox_brief { task }` |
| inspect + read + manual existence checks after a build | `bridge_roblox_check { paths }` |
| a build script + a screenshot to see if it worked | `bridge_roblox_build { path, parts }` |
| computing where a door, window or trim sits on a wall | `bridge_roblox_build { parts: [{ name: "Door", size, attach: { to: "Wall", side: "front" } }] }` |
| a feature that needs more than a few dozen parts | one `bridge_roblox_build` call with the whole list; large lists are placed in several bounded passes internally |
| hunting Poly Haven / Sketchfab / the store, then uploading and inserting a prop | `bridge_roblox_asset_search { query }` then `bridge_roblox_asset_import { id, parent }` |
| deleting and rebuilding a feature that came out wrong | `bridge_roblox_build { path, parts, replace: true }` |
| checking whether the whole scene is detailed enough | `bridge_roblox_check { paths, capture: true }` |
| computing a camera position for one model | `bridge_roblox_frame { path }` |
| inspecting every part of a door, sign or railing for clipping | `bridge_roblox_frame { path, parts: true }` |
| finding out why a finished build still flickers at its seams | `bridge_roblox_check { paths }` and read the `FLUSH`/`POKE` lines |

## Configuration

Optional `pineapple-mcp.config.json` in the working directory (or `--config`). Everything has defaults.
A pre-rename `better-mcp.config.json` in the working directory is still read when no
`pineapple-mcp.config.json` is present, so an existing project keeps working as-is.

A project `.env` is loaded at startup, so keys can live there instead of your shell. The repo's
`.gitignore` covers `.env`, `.env.*` and both local config filenames, so none of them get
committed; anything already exported in the environment wins over the file.

```json
{
  "targets": {
    "roblox": { "enabled": true },
    "blender": { "enabled": true }
  },
  "backends": {
    "roblox": {
      "command": "wine",
      "args": ["/path/to/StudioMCP.exe"],
      "env": { "WINEPREFIX": "/path/to/prefix", "WINEDEBUG": "-all" }
    },
    "blender": { "command": "uvx", "args": ["blender-mcp"] }
  },
  "httpPort": 8787,
  "host": "127.0.0.1",
  "logLevel": "info",
  "waitForStudioMs": 15000,
  "callTimeoutMs": 300000
}
```

Environment overrides:

| Variable | Purpose |
| --- | --- |
| `PINEAPPLE_MCP_TARGETS` | comma list, e.g. `roblox` |
| `PINEAPPLE_MCP_CONFIG` | config file path |
| `PINEAPPLE_MCP_ROBLOX_COMMAND` | StudioMCP binary (or a wrapper command) |
| `PINEAPPLE_MCP_ROBLOX_ARGS` | extra args for the command |
| `PINEAPPLE_MCP_ROBLOX_WINE` | run the command through this Wine binary |
| `PINEAPPLE_MCP_ROBLOX_WINEPREFIX` | Wine prefix for the proxy |
| `PINEAPPLE_MCP_VINEGAR_ROOT` | Vinegar data root to search first |
| `PINEAPPLE_MCP_BLENDER_COMMAND` / `_ARGS` | Blender MCP server command (default: `uvx blender-mcp`) |
| `PINEAPPLE_MCP_POLY_PIZZA_KEY` | Poly Pizza search key |
| `PINEAPPLE_MCP_SKETCHFAB_TOKEN` | Sketchfab token, needed to download a model |
| `PINEAPPLE_MCP_ROBLOX_API_KEY` | Open Cloud key with `asset:write`, needed to upload a downloaded model |
| `PINEAPPLE_MCP_ROBLOX_CREATOR` | owner of uploaded models: a user id or `group:<id>` |
| `PINEAPPLE_MCP_ASSET_DIR` | where downloads are kept (default `~/.pineapple-mcp/assets`) |
| `PINEAPPLE_MCP_ROBLOX_API_BASE` | Open Cloud host override, for testing against a mock |
| `PINEAPPLE_MCP_HTTP_PORT` / `PINEAPPLE_MCP_HOST` | HTTP transport bind |
| `PINEAPPLE_MCP_LOG_LEVEL` | `debug`, `info`, `warn`, `error` |
| `PINEAPPLE_MCP_STATE_DIR` | where build plans are stored (default `~/.pineapple-mcp`) |
| `PINEAPPLE_MCP_PLAIN` | `1` to disable the dashboard and use the plain REPL |

Every `PINEAPPLE_MCP_*` variable falls back to its pre-rename `BETTER_MCP_*` name, so old
exports keep working (`BETTER_MCP_ROBLOX_COMMAND`, `BETTER_MCP_STATE_DIR`, and so on). The
`PINEAPPLE_MCP_*` value wins when both are set.

Auto-detection order for the Roblox backend:

1. `pineapple-mcp.config.json` (or a legacy `better-mcp.config.json`) → `backends.roblox`
2. `PINEAPPLE_MCP_ROBLOX_COMMAND` (or legacy `BETTER_MCP_ROBLOX_COMMAND`)
3. Built-in Studio paths: Windows `%LOCALAPPDATA%\Roblox\mcp.bat`, macOS
   `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`
4. Linux Wine/Vinegar: newest `versions/*/StudioMCP.exe` plus `kombucha/bin/wine` and
   `prefixes/studio` under the Vinegar data dir

## Targets

| Target | State |
| --- | --- |
| `roblox` | Ready: scripts, data model, Luau execution, playtesting, asset generation, screenshots |
| `blender` | Ready: Blender's own MCP server (`uvx blender-mcp`) plus the MCP addon running in Blender |

`--target roblox` / `--target blender` / `--target both` choose what is enabled for that run.
`enable`/`disable` change it at runtime inside the dashboard.

### Asset libraries and generation keys

The Blender addon carries the asset libraries and 3D generators; this bridge does not bundle keys
for any of them. `bridge_asset_status` reports what is connected right now:

- Libraries — Poly Haven (models, HDRIs, PBR textures, CC0), Sketchfab, Poly Pizza. These need no
  key at all: `blender__search_assets` then `blender__import_asset` bring a model into the scene.
- Generators — Tripo, Hunyuan 3D, Hyper3D Rodin, Meshy, plus World Labs worlds and image/video
  generation. Each runs on **the user's own key**, entered by them in Blender's sidebar under the
  Blender MCP tab. Nothing here ships a key, and the agent must never ask for one in chat.

`bridge_roblox_asset_search` uses those same addon keys when Blender is connected: library hits
come back as `blender:<source>:<id>` with the addon's own id. The bridge-side
`PINEAPPLE_MCP_POLY_PIZZA_KEY` / `PINEAPPLE_MCP_SKETCHFAB_TOKEN` are only a fallback for when
Blender is not running.

To put a library or generated model into Roblox, export it as `.glb` from Blender and call
`bridge_roblox_asset_import { file, parent }`: it uploads the model through the Open Cloud Assets
API and inserts it under the feature path. Roblox Creator Store assets skip that step entirely —
search with `sources: ["roblox"]` and import the id.

Blender is auto-detected: a `blender-mcp` executable on `PATH`, or `uvx blender-mcp`, is used as
the target's backend and enabled by default. Its tools arrive namespaced as `blender__*` (scene
inspection, object creation, materials, render), next to `roblox__*`. Blender must be open with
the MCP addon started — the addon listens on `localhost:9876` — otherwise the target connects to
the server but its calls report that Blender is unreachable. Set `backends.blender` or
`PINEAPPLE_MCP_BLENDER_COMMAND` to use another server build.

## Comparing it fairly

`pineapple-mcp bench` runs the same read-only work through Roblox's own MCP server and through
this bridge, one after the other (both need the Studio proxy port, so they cannot run at once),
and reports what each cost:

```
scenario      native calls     out    ms   pineapple calls     out    ms
orient                     3   12.4k   410              1    6.1k   180
skill                      2    9.8k   260              1    7.2k   150
...
```

Per scenario it counts the tool calls the model has to make, the bytes those results return, and
the wall time. It also reports each server's tool schema in bytes, which is the context every
session pays before the first call. `--json` prints the same numbers per call.

Read it in both directions. The bridge wins where it replaces a chain with one call — orientation,
skill lookup, inspect plus source, console errors, find, and build verification — with fewer calls,
fewer result bytes and less latency. It loses on schema size: Studio's tools are the same tools,
namespaced, and the bridge adds its own, so the session pays a few extra KB once. Neither number
says the bridge is better; they say where its cost is.

What bench cannot measure is whether an agent builds a better scene. That needs a model in the
loop:

1. Use a scratch place and two fresh agent sessions with the same model and the same one-sentence
   request: one configured with the bridge, one with only `roblox__*` tools and no bridge tools.
   No follow-ups in either.
2. Score both results with the same numbers. On the bridge side that is
   `bridge_roblox_check { paths, capture: true }`; on the native side export the build (or run the
   bridge once afterwards on the finished place) so both are judged by identical measurements.
3. Compare `DETAIL`, `LADDER n/6`, defect counts and part counts, then look at the two captures
   blind. Repeat each side twice — one run per arm is noise.

The bridge's instructions and playbook are half of what it changes, so an A/B of tools alone
understates it. Compare the product as configured, not the tool list in isolation.

## Verify

```bash
npm run smoke
```

Spawns the built bridge, attaches an MCP client over stdio, lists tools, waits for a Studio
instance, calls `get_studio_state` and `search_game_tree` (read-only), then repeats an
initialize + tools/list over HTTP. Requires Studio open with MCP enabled.

## Troubleshooting

- **`roblox is connected` but `no Studio instance connected yet`** — Studio is not dialing the
  proxy. Check the toggle above and that a place is open; restarting Studio re-dials immediately.
- **`failed to start` / port already in use** — another PineappleMCP (or the Studio proxy) owns
  `127.0.0.1:13469`. Stop it, or use `serve --http` and share that bridge.
- **Tools fail with "No proxy found"** — Studio reconnected to a different/late proxy; retry.
- **Wine noise in `--verbose`** — the Studio proxy logs every connection warning to stderr; it is
  surfaced as debug output only.
- **Windows: `pineapple-mcp` is not recognized** — `%APPDATA%\npm` is not on PATH. Run `npm link`
  again, open a new terminal, or use `node dist\cli.js` instead. In PowerShell you can also check
  `npm config get prefix` and add that folder to PATH.
- **Windows: PowerShell blocks `npm` with a script execution policy error** — use `npm.cmd` instead
  (`npm.cmd install`, `npm.cmd run build`, `npm.cmd link`).
- **Windows: `mcp.bat` not found** — update Roblox Studio, open a place, turn on
  **Enable Studio as MCP server**, and confirm `%LOCALAPPDATA%\Roblox\mcp.bat` exists. If Studio
  is installed elsewhere, set `PINEAPPLE_MCP_ROBLOX_COMMAND=cmd.exe` and `PINEAPPLE_MCP_ROBLOX_ARGS=/d /c "<full path to mcp.bat>"`,
  or set `backends.roblox` in `pineapple-mcp.config.json`.
- **Windows: the agent lists no tools or the server exits at once** — the MCP entry probably runs
  `pineapple-mcp` (a `.cmd` shim) directly. Re-run `pineapple-mcp setup --force` so the entry uses
  `node.exe` and `dist\cli.js`, then restart the agent.

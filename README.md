# LoomWeave

Human-AI collaborative editor for Three.js (3D) and 2D web projects.

You tune the scene in a visual viewport and edit real project files. An AI agent
(via MCP) reads those files, writes code, and proposes nodes and field changes.
Every scene proposal lands as **pending** until you accept it. Human edits always
win over agent suggestions on the same field. The output is plain Three.js
source you own.

LoomWeave is not tied to one template. It works on **any working directory**:
open the folder of an existing Three.js, Vite, or plain-HTML project and the
file explorer, the AI file tools and `scene.loomweave.json` all operate inside it.

## Why

The market is split in two. Prompt-to-game platforms (Rosebud, Seele) generate
playable output but lock you into a chat box. Coding agents (Claude Code,
Cursor) write good Three.js but give you no visual handle on what they wrote.
LoomWeave sits in the gap: visual tuning on one side, agent code generation on
the other, with a human-confirm-first conflict rule.

68% of AI-made browser games in the GamesByAI catalog run on Three.js. The
tooling around it is still thin.

## Architecture

```
+----------------------------------------------------------------+
| Top Bar   working directory [...]  edit/preview  3D/2D  W E R T |
+----------+-------------------------------------+---------------+
| Files    | Viewport (Three.js)                 | Hierarchy     |
| (real    |   edit: grid, selection box         |  world / ui   |
|  disk)   |   preview: final render             +---------------+
|          |   pending nodes: 45% opacity        | Inspector     |
|          |                                     |  AI accept /  |
|          |                                     |  reject bars  |
+----------+-------------------------------------+---------------+
| Console / Assets / Code (file editor or live Three.js export)   |
+----------------------------------------------------------------+
```

- `src/doc.js` - scene document. Entity / Component / Field IDs, undo stack
  grouped by action, AI-pending state and per-field suggestions. No DOM, no Three.js.
- `public/editor.js` - viewport, file explorer, hierarchy, inspector, code panel,
  keyboard shortcuts (W/E/R/T, F focus, Shift+F reset, Delete, Ctrl+Z/Y, Ctrl+S).
- `electron/workspace.cjs` - the working directory. Every path is resolved
  inside the root and refused if it escapes; `fs.watch` keeps the tree live.
- `electron/hub.cjs` - in-app WebSocket hub. The editor is the document authority;
  MCP requests are forwarded to it and answered with a fresh snapshot.
- `mcp/server.mjs` - MCP server over stdio (see below).
- `electron/main.cjs` - desktop shell. Spawns the MCP server, opens the
  default working directory, loads the editor.

## Conflict rule

| Situation | Result |
|---|---|
| Human edits field X, agent proposes X | Human value stays. Agent proposal is pending. |
| Agent proposes X, human accepts | Field is committed. |
| Agent proposes X, human rejects | Entity is removed (if new) or the suggestion is discarded. |
| Human edits X while an agent suggestion on X is pending | Suggestion is discarded automatically. |
| Human undoes an accepted agent edit | Standard undo. Agent has no special lock. |

File writes (`loomweave_write_file`) are different by design: they are real
files in your project and land immediately. The agent is instructed to read
before writing and keep edits minimal.

## MCP for AI agents

Install in Claude Code / Cursor / any MCP client:

```bash
claude mcp add loomweave -- node G:/path/to/loomweave/mcp/server.mjs
```

The server announces its workflow in `initialize.instructions` so the agent
knows the contract without reading this file.

| Tool | Kind | Purpose |
|---|---|---|
| `loomweave_list_files` | files | Recursive listing of the working directory (skips node_modules, dist, .git) |
| `loomweave_read_file` | files | Read a text file by relative path |
| `loomweave_write_file` | files | Create or overwrite a file. Immediate, on disk. |
| `loomweave_open_workspace` | files | Switch the editor to another absolute directory |
| `loomweave_get_scene` | scene | Document + pending state + working directory |
| `loomweave_list_components` | scene | Component types and default fields |
| `loomweave_propose_nodes` | scene | Create entities (pending). 3D `world` or 2D `ui` layer, optional parent, components. |
| `loomweave_set_field` | scene | Propose a field change (pending suggestion) |
| `loomweave_withdraw_suggestion` | scene | Withdraw a pending node or field suggestion |
| `loomweave_list_pending` | scene | What is still waiting for the human |
| `loomweave_export_code` | scene | Confirmed scene as Three.js source |

Recommended agent loop:

1. `list_files` + `read_file` to understand the project.
2. `get_scene` for entity ids and current values; `list_components` for field names.
3. `propose_nodes` / `set_field` for scene changes; `write_file` for code.
4. `list_pending` to learn what the human accepted.

## Scene file

The scene is stored as `scene.loomweave.json` in the working directory. Drop
`src/loomweave-runtime.js` from `examples/three-starter` into your project to
instantiate it with plain Three.js. Scripts attached through a `Script`
component are loaded relative to the project root.

## Develop

```bash
npm install
npm run build          # bundles three.js into public/vendor
npm run dev            # launches electron from source
npm run build:exe      # portable .exe into dist/
node scripts/sync-portable.mjs   # refresh dist/LoomWeave-portable after edits
```

Verification:

```bash
node test/doc.test.mjs       # document model (41)
node test/hub.test.mjs       # hub framing / routing (6)
node .tmp/selftest.cjs       # in-Electron functional self-test
node .tmp/e2e.cjs            # real exe + external MCP process
```

## Status

v0.2.0 - real working directory, live file explorer, file CRUD over IPC with
path confinement, scene persistence, MCP with 11 tools and agent instructions.
UI-layer nodes render in the 2D viewport but have no layout engine yet.

## License

MIT

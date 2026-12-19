# LoomWeave

Human-AI collaborative Three.js game / web editor.

You tune the scene in a visual viewport. An AI agent (via MCP) proposes nodes and
field changes. Every agent proposal lands as **pending** until you accept it.
Human edits always win over agent suggestions on the same field. The output is
plain Three.js source you own.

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
+---------------------------------------------------------------+
| Top Bar     mode | 2D/3D | W E R T | undo redo play | AI status|
+----------+------------------------------------+---------------+
| Hierarchy| Viewport (Three.js)                | Inspector     |
| world    |   edit: grid, gizmo, selection box  | Transform     |
| ui       |   preview: final render            | Mesh / Light  |
|          |   pending nodes: 45% opacity       | pending lock  |
+----------+------------------------------------+---------------+
| Console / Assets / Code (live Three.js export)                 |
+---------------------------------------------------------------+
```

- `src/doc.js` - scene document. Entity / Component / Field / Asset IDs,
  undo stack keyed by field, AI-pending state. No DOM, no Three.js.
- `public/editor.js` - viewport, hierarchy, inspector, code panel, keyboard
  shortcuts (W/E/R/T, F focus, Shift+F reset, Delete, Ctrl+Z/Y).
- `mcp/server.mjs` - MCP server over stdio. Agents call `loomweave_propose_nodes`
  and `loomweave_set_field`; the editor shows them as pending.
- `electron/main.cjs` - desktop shell. Spawns the MCP server, loads the editor.

## Conflict rule

| Situation | Result |
|---|---|
| Human edits field X, agent proposes X | Human value stays. Agent proposal is pending. |
| Agent proposes X, human accepts | Field is committed. |
| Agent proposes X, human rejects | Entity is removed (if new) or field reverts. |
| Human undoes an accepted agent edit | Standard undo. Agent has no special lock. |

## Install MCP in Claude Code / Cursor

```bash
# from the repo root
claude mcp add loomweave -- node G:/path/to/loomweave/mcp/server.mjs
```

Tools:

| Tool | Purpose |
|---|---|
| `loomweave_get_scene` | Full document, including pending nodes |
| `loomweave_propose_nodes` | Create nodes (pending) |
| `loomweave_set_field` | Propose a field change (pending) |
| `loomweave_list_components` | Supported component types and defaults |
| `loomweave_list_pending` | Entities waiting for acceptance |
| `loomweave_export_code` | Current scene as Three.js source |

## Develop

```bash
npm install
npm run build        # bundles three.js into public/vendor
npm run dev          # launches electron
npm run build:exe    # portable .exe into dist/
```

## Status

v0.1.0 - editor shell, 2D/3D viewport, hierarchy, inspector, undo/redo, code
export, MCP server with 6 tools. UI layer nodes and asset panel are scaffolded
but not yet interactive.

## License

MIT

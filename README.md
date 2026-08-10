# pi-rm-to-trash

pi extension that redirects every `rm` invocation to the macOS `trash` command — nothing is ever permanently deleted, everything lands in the Trash and stays recoverable.

## Why

`rm` is permanent. One bad tool call, one typo, one prompt-injection trick — and files are gone forever. This extension makes the agent's `rm` a one-way ticket to the Trash instead.

## How it works

Two layers, so no shell context can slip through:

1. **`tool_call` rewrite** — the pi `bash` tool's command is rewritten in place: `rm` → `trash`, with `rm`-only flags (`-r -f -i -d -P -R`, combos) stripped and catastrophic targets refused.
2. **PATH shim** — on load the extension writes a `rm` script to `~/.local/bin/rm` (only if missing) and prepends `~/.local/bin` to the process PATH. Every shell-level `rm` that resolves through PATH — `ctx_execute` shell code, subshells, `xargs rm`, build scripts, the user's own terminal — hits the shim and goes to the Trash.

### Catastrophic-target guard

`/*` and `~/*` are glob-expanded by the shell *before* the shim sees them, so the guard is **depth-based**: `/` itself, any single-level absolute path (`/X`, e.g. `/Applications`), the home directory and its direct children (`$HOME/*`) are all refused with an error. Normal depth-2+ deletes (`/tmp/foo`, `~/Downloads/old-dir`) pass through to `trash`.

### Dry-run mode

Set `RM_SHIM_DRY_RUN=1` to make the shim print its decision without calling `trash` at all:

```bash
RM_SHIM_DRY_RUN=1 rm -rf /tmp/foo   # → rm→trash[DRY-RUN]: would move to Trash: /tmp/foo
```

## Install

```bash
pi install npm:pi-rm-to-trash        # once published
# or from a local checkout:
pi install ./pi-rm-to-trash
```

Restart pi (or `/reload`). New terminals pick up the PATH prepend from your shell profile automatically.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PI_RM_TO_TRASH_SHIM_DIR` | `~/.local/bin` | Directory where the `rm` shim is installed and prepended to PATH |

## Behavior notes

- `sudo rm` is **not** affected (sudo uses `secure_path`); system-level deletes keep their original semantics.
- `rm -f nonexistent-file` now errors (trash can't find the file) instead of silently returning 0 — a few scripts may notice.
- Files accumulate in the Trash — empty it occasionally.

## License

MIT

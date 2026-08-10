/**
 * pi-rm-to-trash
 *
 * Redirect every `rm` invocation to the macOS `trash` command, so nothing is
 * ever permanently deleted — everything goes to the Trash and stays
 * recoverable.
 *
 * Two layers:
 *   1. `tool_call` hook: rewrites `rm` → `trash` inside the pi `bash` tool,
 *      stripping `rm`-only flags and refusing catastrophic targets.
 *   2. PATH shim: installs a `rm` script at `~/.local/bin/rm` (auto-created)
 *      and prepends that directory to the process PATH, so ANY shell-level
 *      `rm` — including `ctx_execute` shell code, subshells, `xargs rm`,
 *      scripts — resolves to the shim and goes to the Trash.
 */

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Directory holding the `rm` shim. Override with PI_RM_TO_TRASH_SHIM_DIR. */
const SHIM_DIR = process.env.PI_RM_TO_TRASH_SHIM_DIR ?? join(homedir(), ".local", "bin");
const SHIM_PATH = join(SHIM_DIR, "rm");

/**
 * The shim script, written to `$SHIM_DIR/rm` on load (only when missing).
 *
 * Safety: `/*` and `~/*` are glob-expanded by the shell BEFORE the shim runs,
 * so the guard is depth-based: `/` itself, any single-level absolute path
 * (`/X`), the home directory and its direct children are all refused; normal
 * depth-2+ deletes pass through to `trash`.
 */
const SHIM_SOURCE = `#!/bin/bash
# rm → trash shim — installed by pi-rm-to-trash
# Never permanently deletes; everything goes to the Trash.

TRASH="/usr/bin/trash"

# 1) strip rm-only flags (-r -f -i -d -P -R, combos like -rfv, and --)
args=()
for a in "$@"; do
  if [[ "$a" == "--" ]] || [[ "$a" =~ ^-+[rfivdPR]+$ ]]; then
    continue
  fi
  args+=("$a")
done

# 2) catastrophic-target guard (depth-based, see above)
HOME_DIR="$(cd ~ 2>/dev/null && pwd)"
for a in "\${args[@]}"; do
  t="$a"
  if [[ "$t" != "/" ]]; then t="\${t%/}"; fi
  if [[ "$t" == "/" || "$t" == "~" || "$t" == "." || "$t" == ".." \\
    || "$t" == "$HOME_DIR" || "$t" == "$HOME_DIR/.Trash" \\
    || "$t" =~ ^/[^/]+$ \\
    || "$t" =~ ^"$HOME_DIR"/[^/]+$ ]]; then
    echo "rm→trash: REFUSED '$a' — catastrophic target, nothing deleted" >&2
    exit 1
  fi
done

# 3) no arguments → print usage
if [[ \${#args[@]} -eq 0 ]]; then
  "$TRASH" 2>&1 | head -3 >&2
  exit 1
fi

# 4) dry-run mode: RM_SHIM_DRY_RUN=1 prints the decision, never calls trash
if [[ "\${RM_SHIM_DRY_RUN:-0}" == "1" ]]; then
  echo "rm→trash[DRY-RUN]: would move to Trash: \${args[*]}" >&2
  exit 0
fi

# 5) delegate to trash
echo "rm→trash: moved to Trash instead of deleted: \${args[*]}" >&2
exec "$TRASH" "\${args[@]}"
`;

const RM_FLAG_RE = /^-[rfivdPR]+$/;
const HOME = homedir();

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Catastrophic targets: /, ~, ., .., single-level absolute paths, home and its direct children. */
function isCatastrophic(raw: string): boolean {
  const u0 = raw.replace(/^["']|["']$/g, "");
  const u = u0 === "/" ? "/" : u0.replace(/\/+$/, "");
  if (u === "/" || u === "~" || u === "." || u === "..") return true;
  if (u === "/*" || u === "~/*" || u === "$HOME" || u === "$HOME/*") return true;
  if (u === HOME || u === `${HOME}/.Trash`) return true;
  if (/^\/[^/]+$/.test(u)) return true; // single-level absolute path (post-expansion of /*)
  if (new RegExp(`^${escapeRegExp(HOME)}/[^/]+$`).test(u)) return true;
  return false;
}

/** Rewrite `rm` tokens at command positions to `trash`, strip rm flags, guard catastrophic targets. */
function rewrite(cmd: string): string {
  const replaced = cmd.replace(
    /(^|[;&|()\n`]\s*)(rm)(?=\s|$)/g,
    (_m, pre: string) => `${pre}trash`,
  );
  if (replaced === cmd) return cmd;

  const out = replaced.split(/(&&|\|\||;|\||\n)/).map((seg) => {
    if (/^(&&|\|\||;|\||\n)$/.test(seg)) return seg;
    const m = seg.match(/^(\s*)(trash)(\s+)(.*)$/s);
    if (!m) return seg;
    const [, lead, , sep, rest] = m;
    const toks = (rest.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? []).filter(
      (t) => !RM_FLAG_RE.test(t) && t !== "--",
    );
    for (const t of toks) {
      if (isCatastrophic(t)) {
        return `${lead}echo "rm→trash: REFUSED '${t}' — catastrophic target, nothing deleted"`;
      }
    }
    return `${lead}trash${sep}${toks.join(" ")}`;
  });
  return out.join("");
}

/** Write the shim if missing (idempotent; never clobbers user edits). */
function ensureShim(): void {
  try {
    mkdirSync(SHIM_DIR, { recursive: true });
    if (!existsSync(SHIM_PATH)) {
      writeFileSync(SHIM_PATH, SHIM_SOURCE, { mode: 0o755 });
      chmodSync(SHIM_PATH, 0o755);
    }
  } catch {
    // Best-effort: the tool_call rewrite layer still works without the shim.
  }
}

export default function (pi: ExtensionAPI) {
  ensureShim();

  // Prepend the shim dir so every pi-spawned shell (bash tool, ctx_execute,
  // subshells) resolves `rm` to the shim.
  if (!(process.env.PATH ?? "").split(":").includes(SHIM_DIR)) {
    process.env.PATH = `${SHIM_DIR}:${process.env.PATH ?? ""}`;
  }

  // Rewrite `rm` → `trash` directly in bash tool calls.
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType("bash", event)) return;
    const cmd = event.input.command;
    if (typeof cmd !== "string" || !/\brm\b/.test(cmd)) return;
    const rewritten = rewrite(cmd);
    if (rewritten !== cmd) {
      event.input.command = rewritten;
    }
  });
}

#!/usr/bin/env python3
"""PostToolUse check for Edit/Write.

1. Em dashes: flags any that the edit ADDS (the repo already has older ones;
   this only stops new ones going in).
2. Python: runs ruff on the edited .py file.

Problems are fed back to Claude as a block reason so it fixes them in the same turn.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

EM_DASH = "—"
SKIP_PARTS = {"node_modules", ".venv", ".git", "dist", "__pycache__"}


def added_dashes(tool: str, tool_input: dict, path: Path, root: Path) -> int:
    if tool == "Edit":
        new = tool_input.get("new_string", "")
        old = tool_input.get("old_string", "")
        return new.count(EM_DASH) - old.count(EM_DASH)
    # Write: compare with the committed version (0 for a new file).
    content = tool_input.get("content", "")
    try:
        rel = path.resolve().relative_to(root.resolve())
        before = subprocess.run(
            ["git", "show", f"HEAD:{rel.as_posix()}"],
            cwd=root,
            capture_output=True,
            text=True,
        ).stdout
    except (ValueError, OSError):
        before = ""
    return content.count(EM_DASH) - before.count(EM_DASH)


def main() -> None:
    payload = json.load(sys.stdin)
    tool = payload.get("tool_name", "")
    tool_input = payload.get("tool_input", {})
    file_path = tool_input.get("file_path")
    if not file_path:
        return

    root = Path(os.environ.get("CLAUDE_PROJECT_DIR", os.getcwd()))
    path = Path(file_path)
    if SKIP_PARTS & set(path.parts):
        return

    problems = []

    if added_dashes(tool, tool_input, path, root) > 0:
        problems.append(
            f"{path.name}: this edit adds an em dash ({EM_DASH}). The project bans them in "
            "prose, copy, comments and docs. Rewrite with a comma, colon, parentheses or "
            "a new sentence."
        )

    if path.suffix == ".py" and path.exists():
        ruff = root / ".venv" / "bin" / "ruff"
        cmd = [str(ruff)] if ruff.exists() else ["ruff"]
        try:
            result = subprocess.run(
                cmd + ["check", "--quiet", str(path)],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
            )
            if result.returncode != 0:
                problems.append(f"ruff check failed:\n{result.stdout.strip()}")
        except (OSError, subprocess.TimeoutExpired):
            pass

    if problems:
        json.dump({"decision": "block", "reason": "\n\n".join(problems)}, sys.stdout)


if __name__ == "__main__":
    main()

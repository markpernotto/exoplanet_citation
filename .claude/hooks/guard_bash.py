#!/usr/bin/env python3
"""PreToolUse guard for Bash: Claude shares database and secret commands, the user runs them.

Blocks:
  * psql / pg_restore (migrations, SELECTs against Neon: the user runs these)
  * reading .env (secrets; .env.example is fine)
  * ETL steps that write to Neon or R2, unless run with --dry-run

On a block, Claude is told to paste the command for the user instead.
"""

import json
import re
import sys

RULES = [
    (
        re.compile(r"(^|[\s;&|(])(psql|pg_restore)\b"),
        "psql/pg_restore runs against the user's database",
    ),
    (
        re.compile(r"(^|[\s/'\"=<])\.env(?![\w.])"),
        ".env holds secrets",
    ),
    (
        re.compile(
            r"\bmake\s+(?:[\w-]+\s+)*"
            r"(load|extract|diff|pipeline|dbt-run|enrich-gaia|enrich-gaia-refresh-all)\b(?!-)"
        ),
        "this make target writes to Neon or R2",
    ),
    (
        re.compile(
            r"\bpython3?\s+-m\s+etl\.("
            r"load|extract|diff|enrich_\w+|seed_\w+|backfill_\w+|"
            r"clear_manual_queue|resolve_citations)\b"
        ),
        "this ETL module writes to Neon or R2",
    ),
]
DRY_RUN_OK = {"this ETL module writes to Neon or R2"}


def main() -> None:
    payload = json.load(sys.stdin)
    command = payload.get("tool_input", {}).get("command", "")

    for pattern, why in RULES:
        if pattern.search(command):
            if why in DRY_RUN_OK and "--dry-run" in command:
                continue
            reason = (
                f"Blocked by project hook: {why}. "
                "Do not run it. Paste the exact command for the user to run "
                "themselves, and say what it will do."
            )
            json.dump(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason,
                    }
                },
                sys.stdout,
            )
            return


if __name__ == "__main__":
    main()

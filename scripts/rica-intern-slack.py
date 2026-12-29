#!/usr/bin/env python3
"""Run moe-slack with rica-intern's dedicated Bot token, never Rbot's."""

import os
import sys
from pathlib import Path


def main() -> None:
    token = os.environ.get("SLACK_RICA_INTERN_BOT_TOKEN")
    if not token:
        raise SystemExit("rica_intern_bot_token_missing")
    skill = Path("/Users/ricalei/.codex/skills/moe-slack/scripts/slack.py")
    if not skill.is_file():
        raise SystemExit("moe_slack_skill_missing")
    env = os.environ.copy()
    env["SLACK_BOT_TOKEN"] = token
    env["SLACK_WRITE_ACTOR"] = "bot"
    os.execvpe(sys.executable, [sys.executable, str(skill), *sys.argv[1:]], env)


if __name__ == "__main__":
    main()

#!/bin/zsh -f
# Task-independent configuration loading; no browser, business actions, or model override.
set +x
exec /Users/ricalei/.config/moego-ai-plugin/with-skill-env /Users/ricalei/.local/share/uv/python/cpython-3.13.12-macos-aarch64-none/bin/python3 "${0:A:h}/resolver-codex.py" "$@"

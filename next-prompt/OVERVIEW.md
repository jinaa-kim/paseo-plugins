# Next prompt

Adds a "추천" pill above each agent's composer. Pressing it writes one suggested next prompt (1–2 sentences) into the composer, so you can edit it or send it as is.

## How it works

Suggestions are generated only when you press the pill (or run "다음 프롬프트 추천" from the Command Center). The daemon reads the agent's last three turns plus the session's first request, reduces tool calls to their names, and asks Claude Opus 5.5 (medium effort) through the local `claude` CLI with no tools, settings, or MCP servers loaded. If the composer already has text, the suggestion is appended below it.

## Setup

Requires the Claude Code CLI signed in on the daemon machine. The plugin looks for `~/.local/bin/claude`, then `claude` on the daemon's PATH; set `PASEO_NEXT_PROMPT_CLAUDE` to override. Requires Paseo 0.18.1 or later.

## Data and cost

The recent transcript is sent to Anthropic through the Claude CLI, billed to whatever account that CLI uses. Each press is one Opus 5.5 request; per-request cost is written to the plugin logs.

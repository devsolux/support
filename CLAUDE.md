@AGENTS.md

## Claude Code

- Skills reach Claude Code through the symlinks in `.claude/skills/`. When a task needs one that did not load, run it with `/<name>`. Edit the shared copy in `.agents/skills/`.
- `make dev` and `pnpm dev` keep running. Start them in the background or in a terminal tab, and leave port 1420 free for Playwright, which starts its own `pnpm dev`.
- To see the interface without a native build, run the Playwright suite; its adapter supplies synthetic data. A plain browser on port 1420 shows the frontend-only message.
- Stay on `main`, with one commit per logical change. The Git rule in `AGENTS.md` replaces Claude Code's usual step of branching before a commit, and sessions and subagents here run without worktree isolation.
- Keep `AGENTS.md` as the single source of project rules. Add only Claude-specific notes here.

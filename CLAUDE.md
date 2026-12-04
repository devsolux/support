@AGENTS.md

## Claude Code

- Project skills in `.claude/skills/` load automatically. Reach for `/tauri-desktop`, `/vue-frontend`, or `/apple-design` when a task spans more than the description suggests. Read `/dependency-and-runtime-standards` before any version bump, new dependency, or lockfile change.
- `make dev` and `pnpm dev` keep running. Start them in the background or in a terminal tab, and leave port 1420 free for Playwright, which starts its own `pnpm dev`.
- To see the interface without a native build, run the Playwright suite; its adapter supplies synthetic data. A plain browser on port 1420 shows the frontend-only message.
- Stay on `main`, with one commit per logical change. The Git rule in `AGENTS.md` replaces Claude Code's usual step of branching before a commit, and sessions and subagents here run without worktree isolation.
- Keep `AGENTS.md` as the single source of project rules. Add only Claude-specific notes here.

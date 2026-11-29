# Agents

Landing: squash-merge the PR, then install it: fast-forward `main` in `~/Projects/puck` and run `pnpm install && pnpm build` there (`~/.local/bin/puck` runs that checkout's `dist/cli.js`). Running `puck mcp` servers keep the old code until their agent restarts; don't restart other agents' sessions.

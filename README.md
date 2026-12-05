# SisaKu

SisaKu tells commercial kitchens how much to cook tomorrow so less food is binned. Product scope is in `prd.md`; architecture is in `technical-design.md`.

## Setup

Requirements: Node 24.12.0 (see `.nvmrc`), pnpm 9.15.9, Docker.

```sh
pnpm install           # also installs Git hooks via Husky
cp .env.example .env   # fill in values; never commit .env
docker compose up -d   # Postgres, Redis, Qdrant
```

The Copilot also needs Anvia Lens for tracing: start it from `infra/lens` (see `infra/lens/README.md`) and put its keys in `.env`.

## Scripts

| Command             | What it does                                                              |
| ------------------- | ------------------------------------------------------------------------- |
| `pnpm lint`         | oxlint across the repo                                                    |
| `pnpm format:check` | Oxfmt check (`pnpm format` to fix)                                        |
| `pnpm typecheck`    | `tsc --noEmit` in every workspace package                                 |
| `pnpm test`         | Vitest across the repo                                                    |
| `pnpm build`        | Compile every workspace package to `dist/`                                |
| `pnpm test:e2e`     | Playwright tests in `e2e/` (root)                                         |
| `pnpm copilot`      | Run the Kitchen Copilot Telegram bot                                      |
| `pnpm worker`       | Run the nightly pipeline worker                                           |
| `pnpm pipeline:run` | Queue one pipeline run by hand: `--outlet <id or name> --date YYYY-MM-DD` |
| `pnpm board`        | Run Bull Board, the pipeline's job dashboard, on http://127.0.0.1:3003    |

The pre-commit hook runs `pnpm lint` and `pnpm typecheck`. CI (`.github/workflows/ci.yml`) runs install, lint, format check, typecheck, test, and build on every push, plus a separate Playwright e2e job.

## Run on the VM

pm2 keeps the Copilot, the worker, Bull Board and the HTTP MCP servers running (ADR 0027). Set `KITCHEN_MCP_URL`, `IMPACT_MCP_URL`, both `*_MCP_TOKEN` (`openssl rand -hex 32`) and `MCP_SSRF_PROTECTION=disabled` in `.env` so the apps use them. Start the infrastructure first, since the apps exit without Postgres and Redis:

```sh
docker compose up -d
(cd infra/lens && docker compose up -d)
npm i -g pm2
pm2 start ecosystem.config.cjs   # kitchen-mcp, impact-mcp, copilot, worker, board
pm2 startup && pm2 save           # run the sudo command `pm2 startup` prints, then save
pm2 install pm2-logrotate
```

Deploy: `git pull && pnpm install && pnpm db:migrate && pm2 restart all`. Logs: `pm2 logs <name>`.

Decisions and product notes are in `docs/` (see `AGENTS.md` for the index and format).

## Layout

- `apps/api`: Hono app serving Bull Board for the pipeline's queue, behind basic auth (ADR 0017). Needs `REDIS_URL` and `BULL_BOARD_PASSWORD`; sign in as `operator` unless `BULL_BOARD_USER` is set. Retrying a failed job there resumes its run. It works while no worker runs. Deleting a job or the queue there loses the jobs, not the finished steps: `pnpm pipeline:run` starts a run again.
- `apps/worker`: the nightly pipeline on BullMQ (ADR 0017). Needs `REDIS_URL`, `DATABASE_URL`, `LLM_API_KEY` and the three `ANVIA_LENS_*` settings, and reaches the MCP servers like the Copilot. `pnpm pipeline:run` queues a run, which a running worker executes. Ingest and Analyze are real (Analyze flags waste spikes and has the spike investigator explain the 3 largest, ADR 0018); the other steps are stubs for now. Every outlet's pipeline starts by itself at 22:00 its time while a worker runs; a worker started between 22:00 and 06:00 catches up a missed night at once. A step whose worker was killed runs again 30 to 60 seconds after a worker is back.
- `apps/copilot`: the Kitchen Copilot Telegram bot (polling). Needs `TELEGRAM_BOT_TOKEN`, `LLM_API_KEY`, `DATABASE_URL`, `PHOTOS_DIR` (a writable folder for waste photos) and the three `ANVIA_LENS_*` settings; it spawns both MCP servers over stdio unless `KITCHEN_MCP_URL` / `IMPACT_MCP_URL` are set (ADR 0012). A sender is answered only if their Telegram ID is in `users.telegram_user_id`. Waste photos and texts become a waste guess card; only a tap on Simpan saves it (ADR 0014). Data questions are answered from the tools, with at most one chart per answer drawn in-process (ADR 0015).
- `infra/lens`: self-hosted Anvia Lens, its own Compose project (ADR 0013)
- `packages/shared`, `packages/db`, `packages/kitchen-mcp`, `packages/impact-mcp`, `packages/agents`: placeholders for the shared code, Drizzle schema, the two MCP servers, and the agents

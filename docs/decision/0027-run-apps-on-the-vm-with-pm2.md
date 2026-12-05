# 0027: Run the apps on the VM with pm2

- Date: 2026-12-04
- Status: accepted

## Context

On the VM, the Copilot, the worker, Bull Board and the two MCP servers have to keep running, restart after a crash, and come back after a reboot. Postgres, Redis, Qdrant and Lens already run in Docker Compose with `restart: unless-stopped`, but the apps are started by hand with `pnpm copilot`, `pnpm worker` and `pnpm board`, and nothing runs `kitchen-mcp` or `impact-mcp` over HTTP, so the Copilot and worker spawn them over stdio.

## Decision

Run the five apps with pm2 from `ecosystem.config.cjs` in the repository root.

- Each app runs `pnpm start` in its own folder, the same command as the root scripts; `kitchen-mcp` and `impact-mcp` run `pnpm start:http` instead, the bearer-token HTTP transport of ADR 0009 and 0011 on ports 3001 and 3002. tsx loads the root `.env`, so pm2 sets no environment of its own and the VM needs no build step.
- `kill_timeout` is 30 s, not pm2's 1.6 s. The worker and Copilot shut down on SIGINT and SIGTERM: they flush Lens traces and let BullMQ finish the current job. A shorter timeout would SIGKILL them partway through.
- `restart_delay` is 5 s and `max_restarts` is 10. An app that starts before Postgres or Redis is ready exits, and pm2 retries it without a tight crash loop.
- `pm2 startup` and `pm2 save` bring the apps back after a reboot. Docker brings back the infrastructure.

We chose pm2 over Compose services for the apps because the apps run from the checked-out source with tsx and share the host's `node_modules`. Moving them into Compose would need images and a build, which the deploy does not need yet.

## Consequences

- Deploy is `git pull && pnpm install && pnpm db:migrate && pm2 restart all`.
- pm2 has to be installed on the VM (`npm i -g pm2`), and logs live in `~/.pm2/logs/`. Install `pm2-logrotate` so they do not fill the disk.
- The `.env` on the VM sets `KITCHEN_MCP_URL=http://127.0.0.1:3001/mcp`, `IMPACT_MCP_URL=http://127.0.0.1:3002/mcp`, both `*_MCP_TOKEN` values and `MCP_SSRF_PROTECTION=disabled`. The servers are reached on localhost, not by Docker service names as ADR 0012 describes. If the URLs are left unset, the Copilot and worker fall back to stdio and the two pm2 MCP processes sit unused.
- pm2 starts the apps together, with no ordering. A Copilot or worker that connects before an MCP server is listening fails and is restarted after `restart_delay`.
- Bull Board still listens on `127.0.0.1:3003`; reach it through an SSH tunnel.
- If the apps later move into Compose, this decision is superseded.

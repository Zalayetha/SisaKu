# 0027: Run the apps on the VM with pm2

- Date: 2026-12-04
- Status: accepted

## Context

On the VM, the Copilot, the worker and Bull Board have to keep running, restart after a crash, and come back after a reboot. Postgres, Redis, Qdrant and Lens already run in Docker Compose with `restart: unless-stopped`, but the three apps are started by hand with `pnpm copilot`, `pnpm worker` and `pnpm board`.

## Decision

Run the three apps with pm2 from `ecosystem.config.cjs` in the repository root.

- Each app runs `pnpm start` in its own folder, the same command as the root scripts. tsx loads the root `.env`, so pm2 sets no environment of its own and the VM needs no build step.
- `kill_timeout` is 30 s, not pm2's 1.6 s. The worker and Copilot shut down on SIGINT and SIGTERM: they flush Lens traces and let BullMQ finish the current job. A shorter timeout would SIGKILL them partway through.
- `restart_delay` is 5 s and `max_restarts` is 10. An app that starts before Postgres or Redis is ready exits, and pm2 retries it without a tight crash loop.
- `pm2 startup` and `pm2 save` bring the apps back after a reboot. Docker brings back the infrastructure.

We chose pm2 over Compose services for the apps because the apps run from the checked-out source with tsx and share the host's `node_modules`. Moving them into Compose would need images and a build, which the deploy does not need yet.

## Consequences

- Deploy is `git pull && pnpm install && pnpm db:migrate && pm2 restart all`.
- pm2 has to be installed on the VM (`npm i -g pm2`), and logs live in `~/.pm2/logs/`. Install `pm2-logrotate` so they do not fill the disk.
- Bull Board still listens on `127.0.0.1:3003`; reach it through an SSH tunnel.
- If the apps later move into Compose, this decision is superseded.

// pm2 process file for the VM (ADR 0027). Usage: pm2 start ecosystem.config.cjs
// Each app runs `pnpm start` in its own folder, which loads the root .env itself.
const app = (name, cwd) => ({
  name,
  cwd: `${__dirname}/${cwd}`,
  script: "pnpm",
  args: "start",
  interpreter: "none", // pnpm is a binary, not a JS file
  autorestart: true,
  max_restarts: 10,
  restart_delay: 5000, // don't hammer Postgres/Redis while they come up
  kill_timeout: 30000, // let the SIGINT shutdown handlers flush Lens and finish jobs
  time: true, // timestamps in logs
});

module.exports = {
  apps: [app("copilot", "apps/copilot"), app("worker", "apps/worker"), app("board", "apps/api")],
};

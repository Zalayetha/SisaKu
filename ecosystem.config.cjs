// pm2 process file for the VM (ADR 0027). Usage: pm2 start ecosystem.config.cjs
// Each app runs a pnpm script in its own folder, which loads the root .env itself.
const app = (name, cwd, args = "start") => ({
  name,
  cwd: `${__dirname}/${cwd}`,
  script: "pnpm",
  args,
  interpreter: "none", // pnpm is a binary, not a JS file
  autorestart: true,
  max_restarts: 10,
  restart_delay: 5000, // don't hammer Postgres/Redis while they come up
  kill_timeout: 30000, // let the SIGINT shutdown handlers flush Lens and finish jobs
  time: true, // timestamps in logs
});

module.exports = {
  apps: [
    // MCP servers over HTTP (ADR 0009, 0011); the Copilot and worker reach them via *_MCP_URL
    app("kitchen-mcp", "packages/kitchen-mcp", "start:http"),
    app("impact-mcp", "packages/impact-mcp", "start:http"),
    app("copilot", "apps/copilot"),
    app("worker", "apps/worker"),
    app("board", "apps/api"),
  ],
};

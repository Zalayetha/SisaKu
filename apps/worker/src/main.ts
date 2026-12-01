import { connectMcpServers, connectWeatherMcp, createLens, createModel } from "@sisaku/agents";
import { createDb } from "@sisaku/db";
import {
  createReportDeliveryQueue,
  createReportDeliveryWorker,
  createTelegramSender,
} from "./delivery";
import { initWorkerKnowledge } from "./knowledge";
import { createPipelineRuns } from "./runs";
import { createPipelineSchedule } from "./schedule";
import { assertPostgres, assertRedis, pipelineRedis } from "./settings";
import { defaultSteps } from "./steps";
import { createPipelineLens } from "./trace";
import { createPipelineWorker } from "./worker";

// Fails fast (ADR 0017): every setting, and every connection but Lens, is checked before a job is
// taken. A Lens outage must never stop a run.
const redis = pipelineRedis();
// Its own service name, apart from the Copilot's.
const lens = createLens("sisaku-pipeline");
const model = createModel();
const { db, pool } = createDb();
await assertPostgres(db);
await assertRedis(redis);
const mcp = await connectMcpServers();
// Optional: an Open-Meteo outage never blocks worker startup (ADR 0019).
const weather = await connectWeatherMcp();
// Optional: missing QDRANT_URL logs a warning and omits search_knowledge (ADR 0018, ADR 0021).
const knowledge = initWorkerKnowledge();
// Optional: missing TELEGRAM_BOT_TOKEN logs a warning and skips Telegram delivery (ADR 0022).
const telegramSender = createTelegramSender();

const deliveryQueue = createReportDeliveryQueue({ redis });
const runs = createPipelineRuns({ db, redis, delivery: deliveryQueue });
const schedule = createPipelineSchedule({ db, redis, runs });
await schedule.sync();
const deliveryWorker = createReportDeliveryWorker({ db, redis, sender: telegramSender });
const worker = createPipelineWorker({
  db,
  servers: mcp.servers,
  steps: defaultSteps({ model, weatherServer: weather?.server, knowledge }),
  redis,
  schedule,
  lens: createPipelineLens(lens),
  delivery: deliveryQueue,
});
console.error("Nightly pipeline worker is waiting for runs.");

const CLOSE_WAIT_MS = 5_000;
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled([worker.stop(), deliveryWorker.stop()]);
  // A step left behind may still hold a connection; its worker must exit all the same.
  setTimeout(() => process.exit(0), CLOSE_WAIT_MS);
  await Promise.allSettled([
    deliveryQueue.close(),
    schedule.close(),
    runs.close(),
    mcp.close(),
    weather?.close(),
    knowledge?.close(),
    lens.close(),
    pool.end(),
  ]);
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

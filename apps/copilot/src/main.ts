import { connectMcpServers, createLens, createModel } from "@sisaku/agents";
import { createDb } from "@sisaku/db";
import { telegram } from "@anvia/telegram";
import { sendTelegramHtml } from "@sisaku/shared";
import { sql } from "drizzle-orm";
import { createChartRenderer } from "./charts/render";
import { ChatHistory } from "./history";
import { initKnowledge } from "./knowledge";
import { createTelegramService } from "./telegram";
import { createTurnHandler } from "./turn";
import { createUserLookup } from "./users";
import { createPhotoStore } from "./waste/photos";

// Fails fast (ADR 0012): every setting and connection is checked before the bot polls.
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");
const model = createModel();
const lens = createLens("sisaku-copilot");
// The photos volume (ADR 0010); confirmed waste photos are written here.
const photos = await createPhotoStore(process.env.PHOTOS_DIR);
const charts = await createChartRenderer();
const knowledge = initKnowledge();
const { db, pool } = createDb();
await db.execute(sql`select 1`);
const mcp = await connectMcpServers();

const service = createTelegramService({
  channel: telegram({
    token,
    onError: (error, context) => console.error(`Telegram ${context.operation} error`, error),
  }),
  sendHtml: (chatId, text) => sendTelegramHtml({ token, chatId, text }),
  handleTurn: createTurnHandler({
    lookupUser: createUserLookup(db),
    db,
    servers: mcp.servers,
    model,
    // "safe": no prompt, reply or tool bodies in Lens (ADR 0012).
    observer: lens.observer({ captureMode: "safe" }),
    history: new ChatHistory(20),
    photos,
    charts,
    knowledge,
    scorer: { score: (args) => lens.score(args) },
  }),
});
await service.start();
console.error("Kitchen Copilot is polling Telegram.");

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await service.stop();
  await Promise.allSettled([
    mcp.close(),
    lens.close(),
    pool.end(),
    ...(knowledge ? [knowledge.close()] : []),
  ]);
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

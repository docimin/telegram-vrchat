import { mkdir, rm } from "node:fs/promises";
import { GrammyError, HttpError } from "grammy";
import { join } from "node:path";
import { startApi } from "./api.ts";
import { createBot, registerCommands } from "./bot.ts";
import { type Config, loadConfig } from "./config.ts";
import { JobQueue } from "./jobs.ts";
import { addSecret, logError } from "./log.ts";
import { TelegramPoller } from "./polling.ts";
import { Store } from "./store.ts";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error("Copy .env.example to .env and fill it in.");
  process.exit(1);
}
addSecret(config.telegramToken);
await mkdir(join(config.dataDir, "items"), { recursive: true });

const store = new Store(join(config.dataDir, "bot.sqlite"));
const queue = new JobQueue(store);
if (store.isNew) {
  console.log(
    `Created a new, empty database in ${config.dataDir}. If this bot has run here before, its storage is not persistent: every redeploy or restart loses all pairings and queued uploads, and companions answer "Unknown device". Mount a persistent volume at ${config.dataDir}.`,
  );
} else {
  console.log(`Opened the existing database in ${config.dataDir} (created ${store.createdAt().toISOString()}).`);
}
const server = startApi({ config, store, queue });
const bot = createBot({ config, store, queue, concurrent: true });

async function cleanup(): Promise<void> {
  const old = store.itemsOlderThan(Date.now() - RETENTION_MS);
  for (const item of old) {
    await rm(item.dir, { recursive: true, force: true });
    store.deleteItem(item.id);
  }
  if (old.length) console.log(`Cleaned up ${old.length} old item(s)`);
}

await cleanup();
const cleanupTimer = setInterval(() => {
  cleanup().catch((err) => logError("Cleanup failed:", err));
}, CLEANUP_INTERVAL_MS);

let stopping = false;
async function shutdown(reason: string, code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${reason}, shutting down`);
  clearInterval(cleanupTimer);
  try {
    if (bot.isRunning()) await bot.stop();
  } catch (err) {
    logError(`Telegram did not confirm the last updates while stopping: ${err instanceof Error ? err.message : String(err)}`);
  }
  await server.stop(true);
  store.close();
  process.exit(code);
}
process.on("SIGINT", () => void shutdown("SIGINT received"));
process.on("SIGTERM", () => void shutdown("SIGTERM received"));

// One sentence for the Telegram failures people actually run into; null means "show the details".
function telegramProblem(err: unknown): string | null {
  if (err instanceof GrammyError) {
    if (err.error_code === 401 || err.error_code === 404) {
      return "Telegram rejected TELEGRAM_BOT_TOKEN. Copy the token again from @BotFather.";
    }
  }
  if (err instanceof HttpError) return "Can't reach Telegram. Check this machine's internet connection.";
  return null;
}

function reportTelegramFailure(context: string, err: unknown): void {
  const problem = telegramProblem(err);
  if (problem) logError(`${context}: ${problem}`);
  else logError(`${context}:`, err);
}

try {
  await bot.init();
  await registerCommands(bot);
} catch (err) {
  reportTelegramFailure("Could not start the Telegram bot", err);
  await shutdown("Startup failed", 1);
}

console.log(`Companion API listening on ${server.url} (public URL ${config.publicUrl})`);
console.log(`Telegram bot @${bot.botInfo.username} is running`);
function seconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`;
}

const poller = new TelegramPoller({
  // Quick at first so a redeploy hands over within seconds, then gentle.
  retryMs: (attempt) => (attempt <= 12 ? 5_000 : 30_000) + Math.random() * 2_000,
  reminderMs: 5 * 60_000,
  isStopping: () => stopping,
  onConflict: () =>
    console.log(
      "Another copy of this bot is polling Telegram right now. That is normal for a moment during a redeploy; retrying until it stops. Companions can still connect meanwhile.",
    ),
  onStillConflicting: (ms) =>
    console.log(
      `Still not receiving messages after ${seconds(ms)}: another copy keeps polling with the same TELEGRAM_BOT_TOKEN. Check for a second replica, an old deployment, or a copy on a PC.`,
    ),
  onTookOver: (ms) => console.log(`Took over after ${seconds(ms)}: this copy is receiving Telegram messages now.`),
});
bot.api.config.use(async (prev, method, payload, signal) => {
  const result = await prev(method, payload, signal);
  if (method === "getUpdates" && result.ok && !stopping) poller.polled();
  return result;
});

try {
  await poller.run(() => bot.start({ allowed_updates: ["message", "callback_query"] }));
} catch (err) {
  reportTelegramFailure("Telegram polling stopped", err);
  await shutdown("Polling failed", 1);
}

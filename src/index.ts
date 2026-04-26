import { loadConfig } from "./config.js";
import { createBot } from "./bot.js";
import { log } from "./log.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const bot = createBot(cfg);

  const shutdown = async (signal: string) => {
    log.info("shutdown_start", { signal });
    try {
      await bot.stop();
    } catch (err) {
      log.error("shutdown_error", { err: String(err) });
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await bot.start();
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});

import { REST, Routes } from "discord.js";
import { loadConfig } from "./config.js";
import { commandDefinitions } from "./commands.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const rest = new REST({ version: "10" }).setToken(cfg.DISCORD_BOT_TOKEN);

  if (cfg.DISCORD_GUILD_ID) {
    console.log(`Registering ${commandDefinitions.length} guild command(s) on ${cfg.DISCORD_GUILD_ID}...`);
    await rest.put(Routes.applicationGuildCommands(cfg.DISCORD_APPLICATION_ID, cfg.DISCORD_GUILD_ID), {
      body: commandDefinitions,
    });
    console.log("Guild commands registered (available immediately).");
  } else {
    console.log(`Registering ${commandDefinitions.length} GLOBAL command(s) (may take up to an hour to propagate)...`);
    await rest.put(Routes.applicationCommands(cfg.DISCORD_APPLICATION_ID), {
      body: commandDefinitions,
    });
    console.log("Global commands registered.");
  }
}

main().catch((err) => {
  console.error("Failed to register commands:", err);
  process.exit(1);
});

import "@total-typescript/ts-reset";
import { loadConfig } from "./core/config";
import { DeploymentLock } from "./core/deployment-lock";
import { createLogger } from "./core/logger";
import { DiscordGateway } from "./discord/gateway";
import { DiscordMessenger } from "./discord/messenger";
import { ClaudeClient } from "./llm/claude";
import { DecisionClient } from "./llm/decisions";
import { createImageService } from "./image";
import { SupabaseClient } from "./supabase/client";
import type { Feature } from "./core/runtime";
import { ConversationFeature } from "./features/conversation";
import { ImageCommandFeature } from "./features/image-command";
import { ImageOfDayFeature } from "./features/image-of-day";
import { DankResponseFeature } from "./features/dank-response";
import { UsaCowboyFeature } from "./features/usa-cowboy";
import { SamebotEmojiFeature } from "./features/samebot-emoji";
import { GifEmojiFeature } from "./features/gif-emoji";
import { GifCommandFeature } from "./features/gif-command";
import { VideoCommandFeature } from "./features/video-command";
import { RobotEmojiReactFeature } from "./features/robot-emoji-react";
import { RememberImageFeature } from "./features/remember-image";
import { ScrapbookFeature } from "./features/scrapbook";
import { MemoryConsolidationFeature } from "./features/memory-consolidation";
import { HonchoMemoryService } from "./memory/service";
import { Brain } from "./brain/brain";
import { FileSessionStore, PostgresSessionStore } from "./brain/session-store";
import { OfflineMemoryService } from "./memory/offline";
import { RenderLogs } from "./selffix/render-logs";
import { SupabaseScrapbookStore } from "./scrapbook/supabase-store";
import { ScrapbookService } from "./scrapbook/service";

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  // A stray rejection in one handler should be logged, not take the bot down.
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "Unhandled promise rejection");
  });
  if (config.testMode) {
    logger.warn({ discordApiUrl: config.discordApiUrl }, "Test mode: fake Discord, no deployment lock, no Honcho");
  }
  const gateway = new DiscordGateway(config, logger);
  // A test run must not take prod's lock (or wait for it).
  const deploymentLock = config.testMode
    ? null
    : new DeploymentLock(config.supabaseDbConnectionUri, logger);
  const messenger = new DiscordMessenger(gateway.client, logger);
  const llm = new ClaudeClient(config, logger);
  const decisions = new DecisionClient(config, logger);
  const supabase = new SupabaseClient(config, logger);
  const image = createImageService(config, supabase, logger);

  const memoryService = config.testMode
    ? new OfflineMemoryService(config, logger)
    : new HonchoMemoryService(config, logger);

  const scrapbookStore = new SupabaseScrapbookStore(
    supabase.getClient(),
    logger,
  );
  const scrapbookService = new ScrapbookService(scrapbookStore, decisions, logger);

  const conversationFeature = new ConversationFeature();
  const brain = new Brain(
    config.anthropicApiKey,
    config.testMode
      ? new FileSessionStore(process.env.BRAIN_SESSIONS_FILE ?? ".fakecord/brain-sessions.json")
      : new PostgresSessionStore(config.supabaseDbConnectionUri),
    { ...(config.githubToken && { githubToken: config.githubToken }) },
    logger,
  );

  const runtime = {
    config,
    logger,
    discord: gateway.client,
    messenger,
    llm,
    decisions,
    image,
    supabase,
    memory: memoryService,
    scrapbook: scrapbookService,
    conversation: conversationFeature,
    brain,
    renderLogs: new RenderLogs(config.renderApiKey, logger),
    customEmoji: gateway.getCustomEmoji(),
  };

  const features: Feature[] = [
    conversationFeature,
    new ImageCommandFeature(),
    new ImageOfDayFeature(),
    new DankResponseFeature(),
    new UsaCowboyFeature(),
    new SamebotEmojiFeature(),
    new GifEmojiFeature(),
    new GifCommandFeature(),
    new VideoCommandFeature(),
    new RobotEmojiReactFeature(),
    new RememberImageFeature(),
    new ScrapbookFeature(),
    new MemoryConsolidationFeature(),
  ];

  features.forEach((feature) => feature.register(runtime));

  const { previousRunCrashed } = deploymentLock
    ? await deploymentLock.acquire()
    : { previousRunCrashed: false };
  conversationFeature.setAnnounceStartup(previousRunCrashed);
  const shutdown = async (signal: NodeJS.Signals) => {
    logger.info({ signal }, "Shutting down Samebot");
    await gateway.client.destroy();
    await deploymentLock?.release();
    process.exit(0);
  };
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  await gateway.start();
}

main().catch((error) => {
  console.error("Fatal error", error);
  process.exitCode = 1;
});

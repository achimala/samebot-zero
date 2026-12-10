import type { Logger } from "pino";
import type { Client, GuildEmoji } from "discord.js";
import type { AppConfig } from "./config";
import type { ClaudeClient } from "../llm/claude";
import type { DecisionClient } from "../llm/decisions";
import type { ImageService } from "../image";
import type { DiscordMessenger } from "../discord/messenger";
import type { SupabaseClient } from "../supabase/client";
import type { ConversationFeature } from "../features/conversation";
import type { Brain } from "../brain/brain";
import type { HonchoMemoryService } from "../memory/service";
import type { ScrapbookService } from "../scrapbook/service";
import type { RenderLogs } from "../selffix/render-logs";

export interface RuntimeContext {
  config: AppConfig;
  logger: Logger;
  discord: Client;
  llm: ClaudeClient;
  decisions: DecisionClient;
  image: ImageService;
  messenger: DiscordMessenger;
  supabase: SupabaseClient;
  memory: HonchoMemoryService;
  scrapbook: ScrapbookService;
  conversation?: ConversationFeature;
  brain: Brain;
  /** Reads prod logs from Render for the brain (the key stays here, never in the sandbox). */
  renderLogs: RenderLogs;
  customEmoji: Map<string, GuildEmoji>;
}

export interface Feature {
  register(context: RuntimeContext): void;
}

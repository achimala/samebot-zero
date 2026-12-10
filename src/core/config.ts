import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

/** Nano Banana 3: every still image, with native transparent PNG output. */
export const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3";
/** Gemini Omni 1.2 Flash: video, and the source clip for GIFs. */
export const DEFAULT_VIDEO_MODEL = "gemini-omni-1.2-flash";

const ConfigSchema = z.object({
  DISCORD_TOKEN: z.string().min(1, "DISCORD_TOKEN is required"),
  DISCORD_APP_ID: z.string().min(1, "DISCORD_APP_ID is required"),
  ANTHROPIC_API_KEY: z.string().min(1, "ANTHROPIC_API_KEY is required"),
  OPENROUTER_API_KEY: z.string().min(1, "OPENROUTER_API_KEY is required"),
  GOOGLE_API_KEY: z.string().min(1, "GOOGLE_API_KEY is required"),
  SUPABASE_URL: z.string().min(1, "SUPABASE_URL is required"),
  SUPABASE_SERVICE_ROLE_KEY: z
    .string()
    .min(1, "SUPABASE_SERVICE_ROLE_KEY is required"),
  SUPABASE_DB_CONNECTION_URI: z
    .string()
    .min(1, "SUPABASE_DB_CONNECTION_URI is required"),
  HONCHO_URL: z.string().url("HONCHO_URL must be a valid URL"),
  HONCHO_API_KEY: z.string().min(1, "HONCHO_API_KEY is required"),
  HONCHO_WORKSPACE_ID: z
    .string()
    .min(1, "HONCHO_WORKSPACE_ID is required"),
  HONCHO_ASSISTANT_PEER_ID: z
    .string()
    .min(1, "HONCHO_ASSISTANT_PEER_ID is required"),
  MAIN_CHANNEL_ID: z.string().min(1, "MAIN_CHANNEL_ID is required"),
  IMAGE_OF_DAY_CHANNEL_ID: z.string().optional(),
  EMOJI_GUILD_ID: z.string().min(1, "EMOJI_GUILD_ID is required"),
  MAIN_GUILD_ID: z.string().min(1, "MAIN_GUILD_ID is required"),
  /** Still-image model for every image, emoji and edit. */
  IMAGE_MODEL: z.string().min(1).optional(),
  /** Video model behind /video, /gif and GIF emoji. */
  VIDEO_MODEL: z.string().min(1).optional(),
  /** Lets samebot push branches and open PRs on its own repo. */
  GITHUB_TOKEN: z.string().optional(),
  /** Lets samebot's gateway read its prod logs for the brain (read_logs). Never given to the sandbox. */
  RENDER_API_KEY: z.string().optional(),
  /** Discord user ids (comma separated) allowed to merge and revert self-fixes from Discord. */
  APPROVER_IDS: z.string().optional(),
  /**
   * Base URL of Discord's REST API, e.g. http://127.0.0.1:3999/api to run
   * against fakecord. The gateway URL comes from GET /gateway/bot there.
   */
  DISCORD_API_URL: z.string().url().optional(),
  /** Overrides the decisions endpoint (fakecord serves a scripted one). */
  DECISIONS_URL: z.string().url().optional(),
  /**
   * Local test run against fakecord: file brain-session store, no deployment
   * lock, no Honcho. Refused unless DISCORD_API_URL is set too.
   */
  SAMEBOT_TEST: z.enum(["0", "1"]).optional(),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .optional(),
});

export type AppConfig = {
  discordToken: string;
  discordAppId: string;
  anthropicApiKey: string;
  openRouterApiKey: string;
  googleApiKey: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  supabaseDbConnectionUri: string;
  honchoUrl: string;
  honchoApiKey: string;
  honchoWorkspaceId: string;
  honchoAssistantPeerId: string;
  mainChannelId: string;
  imageOfDayChannelId: string;
  emojiGuildId: string;
  mainGuildId: string;
  imageModel: string;
  videoModel: string;
  githubToken?: string;
  renderApiKey?: string;
  /** Who may press Merge and Revert on self-fixes. Empty: nobody. */
  approverIds?: string[];
  discordApiUrl?: string;
  decisionsUrl?: string;
  testMode?: boolean;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
};

export function loadConfig(): AppConfig {
  const parsed = ConfigSchema.safeParse(process.env);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((err: z.ZodIssue) => `${err.path.join(".")}: ${err.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${formatted}`);
  }

  const env = parsed.data;
  const testMode = env.SAMEBOT_TEST === "1";
  if (testMode && !env.DISCORD_API_URL) {
    throw new Error("SAMEBOT_TEST=1 needs DISCORD_API_URL: test mode must never run against real Discord");
  }
  return {
    discordToken: env.DISCORD_TOKEN,
    discordAppId: env.DISCORD_APP_ID,
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    openRouterApiKey: env.OPENROUTER_API_KEY,
    googleApiKey: env.GOOGLE_API_KEY,
    supabaseUrl: env.SUPABASE_URL,
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
    supabaseDbConnectionUri: env.SUPABASE_DB_CONNECTION_URI,
    honchoUrl: env.HONCHO_URL,
    honchoApiKey: env.HONCHO_API_KEY,
    honchoWorkspaceId: env.HONCHO_WORKSPACE_ID,
    honchoAssistantPeerId: env.HONCHO_ASSISTANT_PEER_ID,
    mainChannelId: env.MAIN_CHANNEL_ID,
    imageOfDayChannelId: env.IMAGE_OF_DAY_CHANNEL_ID ?? env.MAIN_CHANNEL_ID,
    emojiGuildId: env.EMOJI_GUILD_ID,
    mainGuildId: env.MAIN_GUILD_ID,
    imageModel: env.IMAGE_MODEL ?? DEFAULT_IMAGE_MODEL,
    videoModel: env.VIDEO_MODEL ?? DEFAULT_VIDEO_MODEL,
    ...(env.GITHUB_TOKEN && { githubToken: env.GITHUB_TOKEN }),
    ...(env.RENDER_API_KEY && { renderApiKey: env.RENDER_API_KEY }),
    approverIds: (env.APPROVER_IDS ?? "").split(/[\s,]+/).filter((id) => /^\d+$/.test(id)),
    ...(env.DISCORD_API_URL && { discordApiUrl: env.DISCORD_API_URL }),
    ...(env.DECISIONS_URL && { decisionsUrl: env.DECISIONS_URL }),
    testMode,
    logLevel: env.LOG_LEVEL ?? "info",
  };
}

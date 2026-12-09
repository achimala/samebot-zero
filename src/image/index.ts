import type { Logger } from "pino";
import type { AppConfig } from "../core/config";
import type { SupabaseClient } from "../supabase/client";
import { GeminiProvider } from "./providers/gemini";
import { SubjectLibrary } from "./references";
import { ImageService } from "./service";

export { ImageService } from "./service";
export { fetchImageAsBase64 } from "./finish";
export * from "./types";

/** The image service the bot runs with: Gemini models, subjects from Supabase storage. */
export function createImageService(config: AppConfig, supabase: SupabaseClient, logger: Logger) {
  return new ImageService({
    provider: new GeminiProvider(
      { apiKey: config.googleApiKey, imageModel: config.imageModel, videoModel: config.videoModel },
      logger,
    ),
    library: new SubjectLibrary(supabase, logger),
    logger,
  });
}

import { z } from "zod";
import type { Logger } from "pino";
import type { ClaudeClient } from "../llm/claude";

const SCRAPBOOK_IMAGE_PROMPT_SYSTEM = `You write image generation prompts based on chat conversations.

Pick one lane and commit to it:
- ONE clear subject or scene — not a collage of everything mentioned
- ONE visual style (photograph, illustration, diagram, still life, landscape, etc.)
- ONE focal point

Include people only if a specific person is central to the joke or moment. Use at most one person unless the conversation is explicitly about multiple people together. Do not cram in every participant. Name people by their chat name.

Skip surrealism by default. Prefer concrete, readable images. Literal or stylized depictions are fine.

Keep the prompt concise (under 80 words). Describe what the image shows, not the conversation.`;

export interface ScrapbookMemoryForImagePrompt {
  keyMessage: string;
  author: string;
  context: Array<{ author: string; content: string }>;
}

/**
 * Asks Claude for an image prompt inspired by a scrapbook moment. People named
 * in it get their reference photos when the prompt goes to image.create.
 */
export async function writeScrapbookImagePrompt(
  llm: ClaudeClient,
  memory: ScrapbookMemoryForImagePrompt,
  logger: Logger,
): Promise<string | null> {
  const contextText = memory.context
    .map((message) => `<${message.author}> ${message.content}`)
    .join("\n");

  const result = await llm.chatStructured({
    model: "sonnet",
    messages: [
      { role: "system", content: SCRAPBOOK_IMAGE_PROMPT_SYSTEM },
      {
        role: "user",
        content: `Write an image prompt inspired by this conversation moment:

Conversation context:
${contextText}

Key quote: "${memory.keyMessage}" - ${memory.author}`,
      },
    ],
    schema: z.object({
      prompt: z.string().describe("The image generation prompt"),
    }),
  });

  if (result.isErr()) {
    logger.warn({ err: result.error }, "Failed to generate image prompt for scrapbook memory");
    return null;
  }
  return result.value.prompt;
}

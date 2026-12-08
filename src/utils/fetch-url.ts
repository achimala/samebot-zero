import type { Logger } from "pino";
import { z } from "zod";

const FETCH_TIMEOUT_MS = 15_000;
export const MAX_PAGE_CHARACTERS = 8000;
// Plenty of sites serve a stripped page or a 403 to non-browser user agents.
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const X_HOSTS = new Set([
  "x.com",
  "twitter.com",
  "mobile.x.com",
  "mobile.twitter.com",
  "fxtwitter.com",
  "vxtwitter.com",
  "fixupx.com",
]);

const tweetSchema = z.object({
  url: z.string(),
  text: z.string(),
  created_at: z.string(),
  likes: z.number(),
  retweets: z.number(),
  replies: z.number(),
  author: z.object({ name: z.string(), screen_name: z.string() }),
  media: z
    .object({
      all: z.array(z.object({ type: z.string(), url: z.string() })),
    })
    .nullish(),
});
const fxTwitterResponseSchema = z.object({
  code: z.number(),
  message: z.string(),
  tweet: tweetSchema
    .extend({ quote: tweetSchema.nullish() })
    .nullish(),
});

/**
 * Reads a web page as plain text for the model. X blocks plain fetches, so
 * posts go through the fxtwitter API and other X pages through Jina Reader.
 */
export async function fetchUrlText(url: string, logger: Logger): Promise<string> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return `Not a valid URL: ${url}`;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return `Only http and https URLs can be fetched: ${url}`;
  }

  try {
    const hostname = parsedUrl.hostname.replace(/^www\./, "");
    if (X_HOSTS.has(hostname)) {
      const statusId = parsedUrl.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1];
      if (statusId) {
        return await fetchTweet(statusId);
      }
      return await fetchPage(`https://r.jina.ai/${parsedUrl.href}`);
    }
    return await fetchPage(parsedUrl.href);
  } catch (error) {
    logger.warn({ err: error, url }, "Failed to fetch URL");
    if (error instanceof Error && error.name === "TimeoutError") {
      return `Timed out fetching ${url}.`;
    }
    return `Couldn't fetch ${url}: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}

async function fetchTweet(statusId: string): Promise<string> {
  const response = await fetch(`https://api.fxtwitter.com/status/${statusId}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = fxTwitterResponseSchema.parse(await response.json());
  if (!body.tweet) {
    return `Couldn't load that post: ${body.message} (${body.code}).`;
  }
  const lines = [formatTweet(body.tweet)];
  if (body.tweet.quote) {
    lines.push("", "Quoting:", formatTweet(body.tweet.quote));
  }
  return lines.join("\n");
}

function formatTweet(tweet: z.infer<typeof tweetSchema>): string {
  const lines = [
    `${tweet.author.name} (@${tweet.author.screen_name}), ${tweet.created_at}`,
    tweet.url,
    tweet.text,
    `${tweet.likes} likes, ${tweet.retweets} reposts, ${tweet.replies} replies`,
  ];
  for (const media of tweet.media?.all ?? []) {
    lines.push(`[${media.type}: ${media.url}]`);
  }
  return lines.join("\n");
}

async function fetchPage(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { "User-Agent": BROWSER_USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    return `Couldn't fetch ${url}: HTTP ${response.status}.`;
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!/^text\/|json|xml/.test(contentType)) {
    return `${url} is ${contentType || "an unknown type"}, not a readable page.`;
  }
  const body = await response.text();
  const text = contentType.includes("html") ? htmlToText(body) : body.trim();
  if (!text) {
    return `${url} loaded but had no readable text.`;
  }
  return truncate(text);
}

export function htmlToText(html: string): string {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|section|article|li|ul|ol|tr|h[1-6]|blockquote|pre|header|footer|nav|aside|main|table)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return title ? `${decodeEntities(title).trim()}\n\n${text}` : text;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    }
    if (code.startsWith("#")) {
      return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? entity;
  });
}

function truncate(text: string): string {
  if (text.length <= MAX_PAGE_CHARACTERS) {
    return text;
  }
  return `${text.slice(0, MAX_PAGE_CHARACTERS)}\n\n[truncated, ${text.length - MAX_PAGE_CHARACTERS} more characters]`;
}

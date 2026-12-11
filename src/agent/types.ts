export interface AgentMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  authorId?: string;
  author?: string;
  timestamp: number;
  /** Discord CDN URLs of attached images. */
  images?: string[];
  /** The message this one is a Discord reply to. */
  replyTo?: ReplyTarget;
}

export interface ReplyTarget {
  id: string;
  author?: string;
  /** The start of the replied-to message. */
  content?: string;
}

export interface AgentContext {
  history: AgentMessage[];
  isDm: boolean;
  channelId: string;
}

export interface IncomingMessage {
  id: string;
  content: string;
  authorId: string;
  authorName: string;
  channelId: string;
  timestamp: number;
  images: string[];
  isDm: boolean;
  replyTo?: ReplyTarget;
  mentionsBotId: boolean;
  repliesToBot: boolean;
}

export type ToolResult =
  | { success: true; message: string }
  | { success: false; error: string };

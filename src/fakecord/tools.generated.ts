// Generated from rust/contract.rs. Run UPDATE_TOOLS=1 cargo test fakecord_contract.
export type History = { start: string | null, end: string | null, query: string | null, author_id: string | null, before: string | null, after: string | null, };
export type Environment = "private" | "archive" | "network";
export type LanguageModel = "astra" | "sol" | "terra";
export type MessageId = string;
export type Aspect = "1:1" | "2:3" | "3:2" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9";
export type MediaKind = "img" | "emoji" | "gif" | "gifemoji" | "video";
export type Media = { kind: MediaKind,
/**
 * One focused scene. Name people by their chat names.
 */
prompt: string, aspect_ratio: Aspect | null,
/**
 * Source message for an edit or animation.
 */
edit_message_id: MessageId | null, };
export type Fix = { task: string, issue: number | null, };
export type LogKind = "logs" | "events" | "accounts";
export type Level = "all" | "warn" | "error";
export type Logs = { kind: LogKind, minutes: number | null, start: string | null, end: string | null, level: Level, query: string | null, limit: number | null, };
export type ScrapAction = "random" | "search" | "context" | "delete";
export type Cadence = "once" | "daily" | "weekdays" | "weekly" | "monthly";
export type Plan = {
/**
 * Preserve the goal and any conditions for staying silent.
 */
task: string,
/**
 * First local occurrence YYYY-MM-DDTHH:MM.
 */
at: string,
/**
 * IANA time zone, default America/Los_Angeles.
 */
timezone: string | null, repeat: Cadence | null,
/**
 * Occurrences including first. Null for ongoing.
 */
count: number | null,
/**
 * True for your own initiative, false for a user request.
 */
proactive: boolean, };
export type Schedule = { "action": "create", plan: Plan, } | { "action": "replace", id: number, plan: Plan, } | { "action": "cancel", id: number, } | { "action": "list" } | { "action": "usage" };
export type Tool = { "tool": "generate_media", "input": Media } | { "tool": "read_images", "input": { message_id: MessageId, } } | { "tool": "react", "input": { message_id: MessageId, emoji: string, } } | { "tool": "remember", "input": { name: string, text: string, } } | { "tool": "history", "input": History } | { "tool": "search_memory", "input": { query: string, } } | { "tool": "file_issue", "input": { title: string, description: string, } } | { "tool": "start_fix", "input": Fix } | { "tool": "background_task", "input": { task: string, environment: Environment,
/**
 * Use null unless the author explicitly asks for a named background model in this message.
 */
requested_model: LanguageModel | null, } } | { "tool": "coding_account", "input": Record<string, never> } | { "tool": "job_status", "input": Record<string, never> } | { "tool": "read_logs", "input": Logs } | { "tool": "schedule", "input": { request: Schedule, } } | { "tool": "scrapbook", "input": { action: ScrapAction, query: string | null, } } | { "tool": "stay_silent", "input": Record<string, never> };

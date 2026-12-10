import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LINGER_THRESHOLD_MS, formatSummary, summarize, type TraceSummary } from "./summary";
import type { TraceEvent } from "./trace";

interface ReplayAttachment {
  filename: string;
  contentType: string;
  /** A data: URI for images saved with the trace, else null. */
  src: string | null;
  description?: string;
}

interface ReplayState {
  t: number;
  display: string;
  attachments: ReplayAttachment[];
  components: unknown[];
  embeds: unknown[];
}

interface ReplayMessage {
  id: string;
  channelId: string;
  t: number;
  author: { id: string; name: string; bot: boolean };
  replyTo?: string;
  ephemeralTo?: string;
  /** The message as first posted, then each edit. */
  states: ReplayState[];
  deletedAt?: number;
  reactions: Array<{ t: number; emoji: string; user: string; op: 1 | -1 }>;
}

export interface ReplayData {
  name: string;
  description: string;
  durationMs: number;
  /** When samebot had connected and settled, before the scenario's first step. */
  readyAt: number;
  botId: string;
  mainChannelId: string;
  lingerThresholdMs: number;
  channels: Record<string, { name: string; type: number; parentId: string | null }>;
  messages: ReplayMessage[];
  typing: Array<{ channelId: string; user: string; start: number; end: number; reason: string }>;
  typingRequests: Array<{ channelId: string; sent: number; landed: number }>;
  steps: Array<{ t: number; label: string }>;
  brainTurns: Array<{ start: number; end: number }>;
  summaryText: string;
  summary: TraceSummary;
}

interface TraceAttachment {
  filename: string;
  contentType: string;
  file?: string;
  description?: string;
}

interface TraceMessage {
  id: string;
  channelId: string;
  author: { id: string; name: string; bot: boolean };
  content: string;
  display?: string;
  attachments: TraceAttachment[];
  components: unknown[];
  embeds: unknown[];
  replyTo?: string;
  ephemeralTo?: string;
}

/** Everything the replay page needs, from a trace and the files saved next to it. */
export function buildReplayData(events: TraceEvent[], traceDir: string): ReplayData {
  const start = events.find((event) => event.kind === "fakecord.start");
  const scenario = events.find((event) => event.kind === "scenario.start");
  const botId = String(start?.botId ?? "");
  const users = new Map<string, string>();

  const attachments = (list: TraceAttachment[]): ReplayAttachment[] =>
    list.map((attachment) => {
      const path = attachment.file ? join(traceDir, attachment.file) : null;
      const isImage = attachment.contentType.startsWith("image/");
      const src = path && isImage && existsSync(path) ? `data:${attachment.contentType};base64,${readFileSync(path).toString("base64")}` : null;
      return {
        filename: attachment.filename,
        contentType: attachment.contentType,
        src,
        ...(attachment.description && { description: attachment.description }),
      };
    });

  const channels: ReplayData["channels"] = {};
  const messages = new Map<string, ReplayMessage>();
  const steps: ReplayData["steps"] = [];
  const brainTurns: ReplayData["brainTurns"] = [];
  let turnStart: number | null = null;

  for (const event of events) {
    switch (event.kind) {
      case "channel.create":
      case "thread.create": {
        const channel = event.channel as { id: string; name: string; type: number; parent_id?: string | null };
        channels[channel.id] = { name: channel.name, type: channel.type, parentId: channel.parent_id ?? null };
        break;
      }
      case "message.create": {
        const message = event.message as TraceMessage;
        users.set(message.author.id, message.author.name);
        messages.set(message.id, {
          id: message.id,
          channelId: message.channelId,
          t: event.t,
          author: message.author,
          ...(message.replyTo && { replyTo: message.replyTo }),
          ...(message.ephemeralTo && { ephemeralTo: message.ephemeralTo }),
          states: [
            {
              t: event.t,
              display: message.display ?? message.content,
              attachments: attachments(message.attachments),
              components: message.components,
              embeds: message.embeds,
            },
          ],
          reactions: [],
        });
        break;
      }
      case "message.update": {
        const message = event.message as TraceMessage;
        messages.get(message.id)?.states.push({
          t: event.t,
          display: message.display ?? message.content,
          attachments: attachments(message.attachments),
          components: message.components,
          embeds: message.embeds,
        });
        break;
      }
      case "message.delete": {
        const message = messages.get(String(event.messageId));
        if (message) {
          message.deletedAt = event.t;
        }
        break;
      }
      case "reaction.add":
      case "reaction.remove":
        messages.get(String(event.messageId))?.reactions.push({
          t: event.t,
          emoji: String(event.emoji),
          user: String(event.user ?? event.userId),
          op: event.kind === "reaction.add" ? 1 : -1,
        });
        break;
      case "scenario.step":
        steps.push({ t: event.t, label: String(event.label ?? "") });
        break;
      case "brain.event":
        if (event.type === "session.status_running" && turnStart === null) {
          turnStart = event.t;
        } else if (event.type === "session.status_idle" && turnStart !== null) {
          brainTurns.push({ start: turnStart, end: event.t });
          turnStart = null;
        }
        break;
    }
  }

  const summary = summarize(events);
  return {
    name: String(scenario?.name ?? "fakecord recording"),
    description: String(scenario?.description ?? ""),
    durationMs: events.at(-1)?.t ?? 0,
    readyAt: events.find((event) => event.kind === "scenario.ready")?.t ?? 0,
    botId,
    mainChannelId: String(start?.mainChannelId ?? ""),
    lingerThresholdMs: LINGER_THRESHOLD_MS,
    channels,
    messages: [...messages.values()],
    typing: summary.typingIntervals.map((interval) => ({
      channelId: interval.channelId,
      user: users.get(interval.userId) ?? "samebot",
      start: interval.start,
      end: interval.end,
      reason: interval.reason,
    })),
    typingRequests: summary.typingRequests,
    steps,
    brainTurns,
    summaryText: formatSummary(summary),
    summary,
  };
}

export function buildReplayHtml(events: TraceEvent[], tracePath: string): string {
  const data = buildReplayData(events, dirname(tracePath));
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return TEMPLATE.replace("__TITLE__", escapeHtml(data.name)).replace("__DATA__", json);
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);
}

const TEMPLATE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__ · fakecord replay</title>
<style>
  :root {
    --bg: #313338; --bg-side: #2b2d31; --bg-dark: #1e1f22; --text: #dbdee1; --muted: #949ba4;
    --header: #f2f3f5; --blurple: #5865f2; --green: #23a55a; --red: #f23f43; --yellow: #f0b232;
    --line: #3f4147;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text);
    font: 15px/1.375 "gg sans", "Noto Sans", "Helvetica Neue", Helvetica, Arial, sans-serif; }
  .app { display: grid; grid-template-columns: 200px 1fr; grid-template-rows: 1fr auto; height: 100vh; }
  .side { background: var(--bg-side); padding: 12px 8px; overflow: auto; grid-row: 1 / 3; }
  .side h1 { font-size: 15px; color: var(--header); margin: 4px 8px 12px; }
  .side .chan { padding: 6px 8px; border-radius: 4px; color: var(--muted); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .side .chan.thread { padding-left: 22px; font-size: 14px; }
  .side .chan.active { background: #404249; color: var(--header); }
  .side .chan.unread { color: var(--header); font-weight: 600; }
  .side .about { margin: 18px 8px 0; font-size: 12px; color: var(--muted); }
  .main { display: flex; flex-direction: column; min-height: 0; }
  .topbar { height: 48px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 16px;
    border-bottom: 1px solid var(--bg-dark); color: var(--header); font-weight: 600; }
  .topbar .hash { color: var(--muted); font-size: 22px; font-weight: 400; }
  .topbar .clock { margin-left: auto; font: 600 13px ui-monospace, Menlo, monospace; color: var(--muted); }
  .messages { flex: 1; overflow-y: auto; padding: 16px 0 8px; }
  .msg { display: grid; grid-template-columns: 56px 1fr; padding: 2px 16px 2px 0; margin-top: 14px; }
  .msg.cont { margin-top: 0; }
  .msg.cont .head { display: none; }
  .msg.cont .avatar { visibility: hidden; height: 0; }
  .msg.fresh { animation: flash 1.2s ease-out; }
  @keyframes flash { from { background: rgba(88,101,242,.18); } to { background: transparent; } }
  .avatar { width: 40px; height: 40px; border-radius: 50%; margin-left: 16px; display: grid; place-items: center;
    font-weight: 700; color: white; font-size: 16px; }
  .body { min-width: 0; }
  .head { display: flex; align-items: baseline; gap: 6px; }
  .name { font-weight: 600; color: var(--header); }
  .tag { background: var(--blurple); color: white; font-size: 10px; font-weight: 700; padding: 0 4px; border-radius: 3px; line-height: 15px; }
  .time { color: var(--muted); font-size: 12px; }
  .text { white-space: pre-wrap; word-wrap: break-word; }
  .text code { background: var(--bg-dark); padding: 1px 4px; border-radius: 3px; font: 13px ui-monospace, Menlo, monospace; }
  .text pre { background: var(--bg-side); border: 1px solid var(--bg-dark); border-radius: 4px; padding: 8px; margin: 4px 0; white-space: pre-wrap;
    font: 13px ui-monospace, Menlo, monospace; }
  .text blockquote { margin: 2px 0; padding-left: 10px; border-left: 4px solid #4e5058; }
  .text .sub { color: var(--muted); font-size: 12px; }
  .text a { color: #00a8fc; }
  .mention { background: rgba(88,101,242,.3); color: #c9cdfb; border-radius: 3px; padding: 0 2px; }
  .edited { color: var(--muted); font-size: 10px; }
  .thinking { color: var(--muted); font-style: italic; }
  .reply { color: var(--muted); font-size: 13px; margin-bottom: 2px; }
  .ephemeral { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .attach img { max-width: 360px; max-height: 280px; border-radius: 6px; margin-top: 6px; display: block; background: #111; }
  .attach .file { margin-top: 6px; display: inline-block; background: var(--bg-side); border: 1px solid var(--bg-dark); border-radius: 6px; padding: 8px 12px; }
  .embed { border-left: 4px solid var(--blurple); background: var(--bg-side); border-radius: 4px; padding: 8px 12px; margin-top: 6px; max-width: 520px; }
  .embed .etitle { font-weight: 600; color: var(--header); }
  .buttons { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  .btn { border-radius: 3px; padding: 2px 16px; line-height: 30px; font-size: 14px; font-weight: 500; color: white; background: #4e5058; }
  .btn.s1 { background: var(--blurple); } .btn.s3 { background: var(--green); } .btn.s4 { background: #da373c; }
  .btn.s5 { background: #4e5058; } .btn.disabled { opacity: .45; filter: grayscale(.5); }
  .reactions { display: flex; gap: 4px; margin-top: 4px; }
  .reaction { background: var(--bg-side); border: 1px solid var(--bg-dark); border-radius: 8px; padding: 0 6px; font-size: 14px; line-height: 22px; }
  .reaction.me { background: rgba(88,101,242,.15); border-color: var(--blurple); }
  .thread-link { margin-top: 4px; font-size: 13px; color: #00a8fc; }
  .typingbar { height: 24px; flex: none; padding: 0 16px; font-size: 13px; color: var(--muted); display: flex; align-items: center; gap: 6px; }
  .typingbar b { color: var(--header); }
  .typingbar.lingering { color: var(--red); }
  .typingbar.lingering b { color: var(--red); }
  .dots span { display: inline-block; width: 6px; height: 6px; margin-right: 2px; border-radius: 50%; background: currentColor; animation: dot 1.2s infinite; }
  .dots span:nth-child(2) { animation-delay: .2s; } .dots span:nth-child(3) { animation-delay: .4s; }
  @keyframes dot { 0%, 60%, 100% { opacity: .3; } 30% { opacity: 1; } }
  .composer { margin: 0 16px 8px; background: #383a40; border-radius: 8px; padding: 11px 16px; color: var(--muted); }
  .bottom { grid-column: 2; background: var(--bg-dark); padding: 8px 16px 10px; }
  .controls { display: flex; align-items: center; gap: 10px; }
  .controls button { background: var(--blurple); color: white; border: 0; border-radius: 4px; padding: 4px 12px; font: inherit; cursor: pointer; min-width: 64px; }
  .controls select { background: var(--bg-side); color: var(--text); border: 1px solid var(--line); border-radius: 4px; }
  .controls input[type=range] { flex: 1; }
  .controls .t { font: 13px ui-monospace, Menlo, monospace; color: var(--muted); min-width: 120px; text-align: right; }
  svg.timeline { width: 100%; display: block; margin-top: 6px; cursor: pointer; }
  svg text { font: 11px ui-monospace, Menlo, monospace; fill: var(--muted); }
  details.summary { margin-top: 6px; font-size: 12px; color: var(--muted); }
  details.summary pre { white-space: pre-wrap; margin: 6px 0 0; font: 12px ui-monospace, Menlo, monospace; color: var(--text); }
  .verdict { font: 600 12px ui-monospace, Menlo, monospace; margin-top: 4px; }
  .verdict.bad { color: var(--red); } .verdict.good { color: var(--green); }
  body.render .controls, body.render details.summary, body.render .side .about { display: none; }
</style>
</head>
<body>
<div class="app">
  <nav class="side"><h1>fakecord</h1><div id="channels"></div><div class="about" id="about"></div></nav>
  <main class="main">
    <div class="topbar"><span class="hash">#</span><span id="chan-name"></span><span class="clock" id="clock"></span></div>
    <div class="messages" id="messages"></div>
    <div class="typingbar" id="typing"></div>
    <div class="composer" id="composer">Message</div>
  </main>
  <div class="bottom">
    <div class="controls">
      <button id="play">▶ Play</button>
      <select id="speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option><option value="0.5">½×</option></select>
      <input type="range" id="scrub" min="0" step="10">
      <span class="t" id="tlabel"></span>
    </div>
    <svg class="timeline" id="timeline" height="112"></svg>
    <div class="verdict" id="verdict"></div>
    <details class="summary"><summary>summary</summary><pre id="summary"></pre></details>
  </div>
</div>
<script>
const DATA = __DATA__;
const $ = (id) => document.getElementById(id);
const COLORS = ["#5865f2", "#eb459e", "#3ba55d", "#faa61a", "#ed4245", "#9b84ee", "#1abc9c"];
const colorFor = (name) => COLORS[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const fmt = (ms) => (ms / 1000).toFixed(1) + "s";
const params = new URLSearchParams(location.search);
if (params.has("render")) document.body.classList.add("render");

let now = 0, playing = false, speed = 1, pinned = params.get("channel"), last = null, seen = new Set();
const D = Math.max(DATA.durationMs, 1);

function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
function markdown(text) {
  const blocks = [];
  const links = [];
  let s = esc(text).replace(/\x60\x60\x60(?:\w+\n)?([\s\S]*?)\x60\x60\x60/g, (_, code) => { blocks.push(code); return "\u0000" + (blocks.length - 1) + "\u0000"; });
  s = s.replace(/\x60([^\x60\n]+)\x60/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|\s)\*([^*\n]+)\*/g, "$1<i>$2</i>")
    .replace(/(^|\n)-# ([^\n]*)/g, '$1<span class="sub">$2</span>')
    .replace(/(^|\n)&gt; ([^\n]*)/g, "$1<blockquote>$2</blockquote>")
    // Masked links, [text](url) or [text](<url>), become placeholders so the bare-URL rule skips them.
    .replace(/\[([^\]\n]+)\]\((?:&lt;)?(https?:\/\/[^\s)]+?)(?:&gt;)?\)/g, (_, label, url) => { links.push('<a href="' + url + '" target="_blank">' + label + "</a>"); return "\u0001" + (links.length - 1) + "\u0001"; })
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank">$1</a>')
    .replace(/(^|\s)(@[\w-]+)/g, '$1<span class="mention">$2</span>');
  return s
    .replace(/\u0001(\d+)\u0001/g, (_, i) => links[Number(i)])
    .replace(/\u0000(\d+)\u0000/g, (_, i) => "<pre>" + blocks[Number(i)] + "</pre>");
}

function stateAt(message, t) {
  let state = message.states[0];
  for (const candidate of message.states) if (candidate.t <= t) state = candidate;
  return state;
}

function visibleMessages(channelId, t) {
  return DATA.messages.filter((m) => m.channelId === channelId && m.t <= t && !(m.deletedAt !== undefined && m.deletedAt <= t));
}

/** The channel to show: the one picked, else wherever something last happened. */
function currentChannel(t) {
  if (pinned) return pinned;
  let channel = DATA.mainChannelId, at = -1;
  for (const m of DATA.messages) if (m.t <= t && m.t >= at) { channel = m.channelId; at = m.t; }
  for (const ty of DATA.typing) if (ty.start <= t && ty.start >= at) { channel = ty.channelId; at = ty.start; }
  return channel;
}

function renderChannels(active, t) {
  const ids = Object.keys(DATA.channels).sort((a, b) => {
    const pa = DATA.channels[a].parentId || a, pb = DATA.channels[b].parentId || b;
    return pa === pb ? (DATA.channels[a].parentId ? 1 : -1) : pa < pb ? -1 : 1;
  });
  $("channels").innerHTML = ids.filter((id) => DATA.messages.some((m) => m.channelId === id && m.t <= t) || id === DATA.mainChannelId || id === active).map((id) => {
    const c = DATA.channels[id];
    const unread = id !== active && DATA.messages.some((m) => m.channelId === id && m.t <= t && m.t > t - 4000);
    return '<div class="chan' + (c.parentId ? " thread" : "") + (id === active ? " active" : "") + (unread ? " unread" : "") + '" data-id="' + id + '">' + (c.parentId ? "🧵 " : "# ") + esc(c.name) + "</div>";
  }).join("");
  for (const el of document.querySelectorAll(".chan")) el.onclick = () => { pinned = el.dataset.id === pinned ? null : el.dataset.id; draw(); };
}

function renderMessage(m, prev, t) {
  const st = stateAt(m, t);
  const cont = prev && prev.author.id === m.author.id && m.t - prev.t < 5 * 60000 && !m.replyTo;
  const fresh = !seen.has(m.id) && t - m.t < 1200;
  seen.add(m.id);
  let html = '<div class="msg' + (cont ? " cont" : "") + (fresh ? " fresh" : "") + '">';
  html += '<div class="avatar" style="background:' + colorFor(m.author.name) + '">' + esc(m.author.name[0].toUpperCase()) + "</div><div class=\"body\">";
  if (m.replyTo) {
    const target = DATA.messages.find((x) => x.id === m.replyTo);
    if (target) html += '<div class="reply">↪ <b>' + esc(target.author.name) + "</b> " + esc(stateAt(target, t).display.slice(0, 80)) + "</div>";
  }
  html += '<div class="head"><span class="name" style="color:' + colorFor(m.author.name) + '">' + esc(m.author.name) + "</span>";
  if (m.author.bot) html += '<span class="tag">APP</span>';
  html += '<span class="time">' + fmt(m.t) + "</span></div>";
  if (st.display) html += '<div class="text">' + markdown(st.display) + (m.states.filter((s) => s.t <= t).length > 1 ? ' <span class="edited">(edited)</span>' : "") + "</div>";
  else if (!st.attachments.length && !st.embeds.length) html += '<div class="text thinking">' + esc(m.author.name) + " is thinking…</div>";
  for (const e of st.embeds || []) {
    html += '<div class="embed">' + (e.title ? '<div class="etitle">' + esc(e.title) + "</div>" : "") + (e.description ? '<div class="text">' + markdown(e.description) + "</div>" : "") + "</div>";
  }
  for (const a of st.attachments) {
    html += '<div class="attach">' + (a.src ? '<img src="' + a.src + '" alt="' + esc(a.description || a.filename) + '">' : '<span class="file">📎 ' + esc(a.filename) + "</span>") + "</div>";
  }
  const buttons = (st.components || []).flatMap((row) => row.components || []);
  if (buttons.length) html += '<div class="buttons">' + buttons.map((b) => '<span class="btn s' + (b.style || 2) + (b.disabled ? " disabled" : "") + '">' + esc((b.emoji && b.emoji.name ? b.emoji.name + " " : "") + (b.label || "")) + "</span>").join("") + "</div>";
  const counts = new Map();
  for (const r of m.reactions) if (r.t <= t) counts.set(r.emoji, (counts.get(r.emoji) || 0) + r.op);
  const shown = [...counts].filter(([, n]) => n > 0);
  if (shown.length) html += '<div class="reactions">' + shown.map(([emoji, n]) => '<span class="reaction">' + esc(emoji.includes(":") ? ":" + emoji.split(":")[0] + ":" : emoji) + " " + n + "</span>").join("") + "</div>";
  const thread = Object.entries(DATA.channels).find(([id, c]) => c.parentId === m.channelId && DATA.messages.some((x) => x.channelId === id && x.t <= t) && Math.abs((DATA.messages.find((x) => x.channelId === id) || { t: 0 }).t - m.t) < 60000);
  if (thread && m.author.bot) html += '<div class="thread-link">🧵 ' + esc(thread[1].name) + "</div>";
  if (m.ephemeralTo) html += '<div class="ephemeral">👁 only the person who used the command can see this</div>';
  return html + "</div></div>";
}

function draw() {
  const t = now;
  const channel = currentChannel(t);
  renderChannels(channel, t);
  const c = DATA.channels[channel] || { name: "?" };
  $("chan-name").textContent = c.name;
  $("composer").textContent = "Message " + (c.parentId ? "" : "#") + c.name;
  $("clock").textContent = fmt(t);
  const list = visibleMessages(channel, t);
  const key = channel + ":" + list.map((m) => m.id + "/" + m.states.filter((s) => s.t <= t).length + "/" + m.reactions.filter((r) => r.t <= t).length).join(",");
  if (key !== last) {
    last = key;
    const box = $("messages");
    box.innerHTML = list.map((m, i) => renderMessage(m, list[i - 1], t)).join("");
    box.scrollTop = box.scrollHeight;
    // Images decode after layout; keep the newest message in view.
    for (const img of box.querySelectorAll("img")) if (!img.complete) img.onload = () => { box.scrollTop = box.scrollHeight; };
  }
  const typing = DATA.typing.filter((ty) => ty.channelId === channel && ty.start <= t && t < ty.end);
  const lastBot = list.filter((m) => m.author.bot).at(-1);
  const lastUser = list.filter((m) => !m.author.bot).at(-1);
  const lingering = typing.length > 0 && lastBot && (!lastUser || lastBot.t > lastUser.t) && typing.every((ty) => ty.start > lastBot.t || t - lastBot.t > DATA.lingerThresholdMs);
  $("typing").className = "typingbar" + (lingering ? " lingering" : "");
  $("typing").innerHTML = typing.length
    ? '<span class="dots"><span></span><span></span><span></span></span><b>' + esc(typing.map((ty) => ty.user).join(", ")) + "</b> is typing…" + (lingering ? " (" + fmt(t - lastBot.t) + " after its message)" : "")
    : "";
  $("scrub").value = String(t);
  $("tlabel").textContent = fmt(t) + " / " + fmt(D);
  const head = document.getElementById("playhead");
  if (head) head.setAttribute("transform", "translate(" + x(t) + ",0)");
}

const LEFT = 118, W = () => $("timeline").clientWidth || 800;
const x = (t) => LEFT + (t / D) * (W() - LEFT - 8);
function timeline() {
  const svg = $("timeline");
  const lanes = ["steps", "messages", "typing sent→landed", "typing visible", "brain turn"];
  let s = "";
  lanes.forEach((name, i) => { s += '<text x="4" y="' + (i * 20 + 14) + '">' + name + "</text>" + '<line x1="' + LEFT + '" x2="' + (W() - 8) + '" y1="' + (i * 20 + 10) + '" y2="' + (i * 20 + 10) + '" stroke="#2b2d31"/>'; });
  for (const step of DATA.steps) s += '<line x1="' + x(step.t) + '" x2="' + x(step.t) + '" y1="3" y2="17" stroke="#949ba4"><title>' + esc(step.label) + "</title></line>";
  for (const m of DATA.messages) s += '<rect x="' + (x(m.t) - 2) + '" y="22" width="4" height="16" rx="1" fill="' + (m.author.bot ? "#5865f2" : "#dbdee1") + '"><title>' + esc(m.author.name + ": " + m.states[0].display.slice(0, 60)) + "</title></rect>";
  for (const r of DATA.typingRequests) {
    s += '<line x1="' + x(r.sent) + '" x2="' + Math.max(x(r.landed), x(r.sent) + 2) + '" y1="50" y2="50" stroke="#f0b232" stroke-width="3"><title>typing sent ' + fmt(r.sent) + ", landed " + fmt(r.landed) + "</title></line>";
    s += '<circle cx="' + x(r.landed) + '" cy="50" r="3" fill="#f0b232"/>';
  }
  const bots = DATA.messages.filter((m) => m.author.bot).map((m) => m.t);
  for (const ty of DATA.typing) {
    s += '<rect x="' + x(ty.start) + '" y="62" width="' + Math.max(1, x(ty.end) - x(ty.start)) + '" height="16" fill="#23a55a"><title>typing ' + fmt(ty.start) + "–" + fmt(ty.end) + " (" + ty.reason + ")</title></rect>";
    for (const b of bots) {
      const nextUser = DATA.messages.find((m) => !m.author.bot && m.t > b && m.channelId === ty.channelId);
      const from = Math.max(ty.start, b), to = Math.min(ty.end, nextUser ? nextUser.t : D);
      if (to - from > 0 && DATA.messages.some((m) => m.author.bot && m.t === b && m.channelId === ty.channelId)) s += '<rect x="' + x(from) + '" y="62" width="' + Math.max(1, x(to) - x(from)) + '" height="16" fill="#f23f43"><title>typing after samebot\'s message: ' + fmt(to - from) + "</title></rect>";
    }
  }
  for (const turn of DATA.brainTurns) s += '<rect x="' + x(turn.start) + '" y="82" width="' + Math.max(1, x(turn.end) - x(turn.start)) + '" height="16" fill="#9b84ee" opacity=".7"/>';
  for (let sec = 0; sec <= D / 1000; sec += D > 60000 ? 10 : D > 20000 ? 5 : 1) s += '<text x="' + x(sec * 1000) + '" y="110" text-anchor="middle">' + sec + "s</text>";
  s += '<g id="playhead"><line x1="0" x2="0" y1="0" y2="100" stroke="white" stroke-width="2"/></g>';
  svg.innerHTML = s;
}

function setTime(t) { now = Math.max(0, Math.min(D, t)); draw(); }
window.setTime = setTime;
window.REPLAY = DATA;

let lastFrame = 0;
function tick(ts) {
  if (playing) {
    if (lastFrame) setTime(now + (ts - lastFrame) * speed);
    if (now >= D) { playing = false; $("play").textContent = "▶ Play"; }
  }
  lastFrame = ts;
  requestAnimationFrame(tick);
}
$("play").onclick = () => { if (now >= D) setTime(0); playing = !playing; $("play").textContent = playing ? "❚❚ Pause" : "▶ Play"; };
$("speed").onchange = (e) => { speed = Number(e.target.value); };
$("scrub").max = String(D);
$("scrub").oninput = (e) => { setTime(Number(e.target.value)); };
$("timeline").onclick = (e) => { const r = $("timeline").getBoundingClientRect(); setTime(((e.clientX - r.left - LEFT) / (r.width - LEFT - 8)) * D); };
$("summary").textContent = DATA.summaryText;
$("about").textContent = DATA.name + (DATA.description ? " — " + DATA.description : "");
const v = $("verdict");
if (DATA.summary.botMessages.length) {
  v.className = "verdict " + (DATA.summary.lingeringMessages ? "bad" : "good");
  v.textContent = "typing visible " + fmt(DATA.summary.typingAfterLastMessageMs) + " after samebot's last message · lingering after " + DATA.summary.lingeringMessages + " of " + DATA.summary.botMessages.length + " messages";
}
window.addEventListener("resize", () => { timeline(); draw(); });
timeline();
setTime(Number(params.get("t") || 0));
if (params.has("autoplay")) $("play").click();
requestAnimationFrame(tick);
</script>
</body>
</html>
`;

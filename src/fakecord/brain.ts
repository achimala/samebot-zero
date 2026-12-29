import Ajv from "ajv";
import type { Tool } from "./tools.generated";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { Trace } from "./trace";

type Step =
  | { file: string | string[]; caption?: string; privateFiles?: string[] }
  | { delay: number }
  | { say: string; attachments?: string[] }
  | Tool
  // These scripted calls are checked against the worker's strict schema below.
  | { tool: "read_x_post"; input: { url: string } }
  | {
      tool: "search_history";
      input: {
        start: string | null;
        end: string | null;
        keywords: string[];
        author_id: string | null;
        before: string | null;
      };
    }
  | { tool: "history_context"; input: { message_id: string } }
  | { invalidCall: { tool: string; input: unknown } }
  | { error: { code: string; param?: string; message?: string } }
  | { disconnect: true };
export interface BrainScript {
  replies?: Array<{ match?: string; inputMatch?: string; instructions?: string; steps: Step[]; once?: boolean }>;
}
interface Request {
  stream_id: string;
  text?: { format: { name: string; schema: object } };
  tools?: Array<{ type: string; container?: unknown; name?: string; parameters?: object }>;
  instructions?: string;
  previous_response_id?: string;
  input: Array<{
    role?: string;
    content?: string | Array<{ text?: string }>;
    type?: string;
    output?: string | Array<{ type: string }>;
    call_id?: string;
  }>;
}
const schema = new Ajv();

export class ScriptedBrain {
  private ws = new WebSocketServer({ noServer: true });
  private next = new Map<string, Step[]>();
  private counter = 0;
  readonly files = new Map<string, { id: string; path: string }[]>();
  busy = 0;
  readonly toolResults: string[] = [];
  constructor(
    private script: BrainScript,
    private trace: Trace,
    private touch: () => void,
  ) {}
  setScript(script: BrainScript) {
    this.script = script;
  }
  close() {
    for (const client of this.ws.clients) client.terminate();
    this.ws.close();
  }
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    this.ws.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", async (raw) => {
        const body = JSON.parse(raw.toString()) as Request;
        try {
          const response = await this.reply(body, false);
          if (!response) {
            ws.terminate();
            return;
          }
          if ("error" in response) {
            ws.send(JSON.stringify({ type: "error", stream_id: body.stream_id, error: response.error }));
            return;
          }
          ws.send(JSON.stringify({ type: "response.completed", stream_id: body.stream_id, response }));
        } catch (e) {
          ws.send(JSON.stringify({ type: "error", stream_id: body.stream_id, error: { code: String(e) } }));
        }
      });
    });
  }
  async reply(req: Request, http: boolean) {
    this.busy++;
    this.touch();
    try {
      const id = "resp_" + ++this.counter;
      const content = req.input.filter((i) => i.role === "user").at(-1)?.content;
      const text = typeof content === "string" ? content : (content?.map((i) => i.text).join("\n") ?? "");
      const trigger = triggerOf(text);
      const last = req.input.at(-1);
      if (last?.type === "function_call_output" && typeof last.output === "string") this.toolResults.push(last.output);
      this.trace.record("brain.request", {
        http,
        lane: req.stream_id,
        previous: req.previous_response_id,
        items: req.input.length,
        images: Array.isArray(last?.output) ? last.output.filter((item) => item.type === "input_image").length : 0,
        text,
        context: req.input
          .filter((i) => i.role === "user")
          .map((i) => (typeof i.content === "string" ? i.content : i.content?.map((part) => part.text).join("\n"))),
        computer: req.tools?.find((tool) => tool.type === "code_interpreter")?.container,
        instructions: req.instructions,
      });
      let steps = this.next.get(req.previous_response_id ?? last?.call_id ?? "");
      if (!steps) {
        const reply = this.script.replies?.find(
          (r) =>
            (!r.instructions || new RegExp(r.instructions, "i").test(req.instructions ?? "")) &&
            (!r.inputMatch || new RegExp(r.inputMatch, "i").test(text)) &&
            (!r.match || new RegExp(r.match, "i").test(trigger.content)),
        );
        if (reply?.once) this.script.replies = this.script.replies?.filter((r) => r !== reply) ?? [];
        steps = reply?.steps.slice() ?? [{ say: "(no scripted reply)" }];
      }
      const output: unknown[] = [];
      for (;;) {
        const step = steps.shift();
        if (!step) break;
        if ("delay" in step) await sleep(step.delay);
        if ("error" in step) return step;
        if ("disconnect" in step && !http) return null;
        if ("file" in step || "say" in step) {
          const content = ("say" in step ? step.say : (step.caption ?? ""))
            .replaceAll("$result", typeof last?.output === "string" ? last.output : "")
            .replaceAll("$trigger", trigger.id);
          const attachments: string[] = "say" in step ? (step.attachments ?? []) : [];
          if ("file" in step) {
            const container_id = "cntr_" + id;
            attachments.push(...[step.file].flat().map((name) => "/mnt/data/" + name));
            this.files.set(
              container_id,
              [...(step.privateFiles ?? []).map((name) => "/mnt/data/" + name), ...attachments].map((path, i) => ({
                id: "file_" + i,
                path,
              })),
            );
            output.push({ type: "code_interpreter_call", container_id });
          }
          const format = req.text?.format;
          let text = content;
          if (format?.name === "discord_message") {
            const message = { content, attachments };
            if (!schema.validate(format.schema, message)) throw new Error(schema.errorsText());
            text = JSON.stringify(message);
          }
          output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
        }
        if ("tool" in step || "invalidCall" in step) {
          const { tool, input } = "tool" in step ? step : step.invalidCall;
          if ("tool" in step) {
            const def = req.tools?.find((t) => t.type === "function" && t.name === tool);
            if (!def?.parameters) throw new Error("Tool unavailable: " + tool);
            if (!schema.validate(def.parameters, input)) throw new Error(tool + " " + schema.errorsText());
          }
          this.next.set(id, steps);
          this.next.set("call_" + id, steps);
          output.push({
            type: "function_call",
            name: tool,
            arguments: JSON.stringify(input).replaceAll("$trigger", trigger.id),
            call_id: "call_" + id,
          });
          break;
        }
      }
      return { id, status: "completed", output, usage: { input_tokens: 10, output_tokens: 5 } };
    } finally {
      this.busy--;
      this.touch();
    }
  }
}
/** The message samebot was called for: the line before "→ reply to this". */
export function triggerOf(text: string): { id: string; content: string } {
  const lines = text.split("\n");
  const marker = lines.findIndex((line) => line.startsWith("→ reply to this"));
  for (let index = marker - 1; index >= 0; index--) {
    const match = /^\[msg (\d+)\] \[[^\]]*\] [^:]+: (.*)$/.exec(lines[index] ?? "");
    if (match) {
      return { id: match[1] ?? "", content: match[2] ?? "" };
    }
  }
  return { id: "", content: text };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

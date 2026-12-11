import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HonchoMemoryService } from "./service";
import { createLogger } from "../core/logger";
import type { AppConfig } from "../core/config";
import type { AgentMessage } from "../agent/types";

const honcho = vi.hoisted(() => ({
  delayMs: 0,
  queries: [] as Array<{ peer: string; query: string; topK: number }>,
  conclusions: {} as Record<string, string[]>,
}));

vi.mock("@honcho-ai/sdk", () => ({
  Honcho: class {
    peer(id: string) {
      return Promise.resolve({
        id,
        conclusionsOf: (target: { id: string }) => ({
          query: (query: string, topK: number) => {
            honcho.queries.push({ peer: target.id, query, topK });
            const found = (honcho.conclusions[target.id] ?? []).slice(0, topK).map((content, index) => ({
              id: `${target.id}-${index}`,
              content,
            }));
            return new Promise((resolve) => setTimeout(() => resolve(found), honcho.delayMs));
          },
        }),
      });
    }
  },
}));

const testConfig = {
  honchoUrl: "",
  honchoApiKey: "",
  honchoWorkspaceId: "",
  honchoAssistantPeerId: "samebot",
} as AppConfig;

const message = (id: string, authorId: string, author: string, content: string): AgentMessage => ({
  id,
  role: "user",
  authorId,
  author,
  content,
  timestamp: Number(id),
});

describe("HonchoMemoryService.recall", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    honcho.delayMs = 0;
    honcho.queries = [];
    honcho.conclusions = {
      "discord-user-1": ["alice is vegetarian", "alice lives in oakland", "alice hates cilantro"],
      "discord-user-2": ["bob runs a stock plinko bot", "bob is in nyc", "bob likes go"],
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const recall = async (messages: AgentMessage[]) => {
    const service = new HonchoMemoryService(testConfig, createLogger("silent"));
    const result = service.recall(messages);
    await vi.advanceTimersByTimeAsync(5_000);
    return result;
  };

  it("looks up each speaker with what was said, round-robin, capped at 5", async () => {
    const result = await recall([
      message("1", "1", "alice", "where should we eat"),
      { id: "2", role: "assistant", content: "somewhere", timestamp: 2 },
      message("3", "2", "bob", "tacos?"),
    ]);
    expect(honcho.queries.map((query) => query.peer).sort()).toEqual(["discord-user-1", "discord-user-2"]);
    expect(honcho.queries[0]?.query).toBe("where should we eat\ntacos?");
    expect(result.map((item) => item.text)).toEqual([
      "bob: bob runs a stock plinko bot",
      "alice: alice is vegetarian",
      "bob: bob is in nyc",
      "alice: alice lives in oakland",
      "bob: bob likes go",
    ]);
    expect(result[0]?.id).toBe("discord-user-2-0");
  });

  it("gives up after 2s rather than hold up the reply", async () => {
    honcho.delayMs = 3_000;
    expect(await recall([message("1", "1", "alice", "hi")])).toEqual([]);
  });

  it("does nothing when only samebot spoke", async () => {
    expect(await recall([{ id: "1", role: "assistant", content: "hi", timestamp: 1 }])).toEqual([]);
    expect(honcho.queries).toEqual([]);
  });
});

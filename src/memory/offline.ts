import type { AgentContext } from "../agent/types";
import { HonchoMemoryService, type HonchoSearchResult, type RecallResult } from "./service";

/**
 * Memory that remembers nothing, for local test runs against fakecord. Never
 * talks to Honcho, so tests can't write fake chat into prod memory.
 */
export class OfflineMemoryService extends HonchoMemoryService {
  override syncMessage(): Promise<void> {
    return Promise.resolve();
  }

  override syncMessages(): Promise<void> {
    return Promise.resolve();
  }

  override recall(): Promise<RecallResult[]> {
    return Promise.resolve([]);
  }

  override searchMemories(_query: string, _topK: number, _context?: AgentContext): Promise<HonchoSearchResult[]> {
    return Promise.resolve([]);
  }
}

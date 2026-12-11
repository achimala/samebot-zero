/**
 * Copies samebot's notes from one Anthropic workspace's memory store to
 * another's, for when prod's ANTHROPIC_API_KEY moves workspace (a new
 * workspace starts with an empty store, and samebot forgets everything).
 * Files already in the target are left alone unless --overwrite.
 *
 *   FROM_ANTHROPIC_API_KEY=... TO_ANTHROPIC_API_KEY=... pnpm memory:copy [--store samebot-brain] [--overwrite] [--dry-run]
 */
import "@total-typescript/ts-reset";
import Anthropic from "@anthropic-ai/sdk";

const args = process.argv.slice(2);
const storeName = args.includes("--store") ? (args[args.indexOf("--store") + 1] ?? "samebot-brain") : "samebot-brain";
const overwrite = args.includes("--overwrite");
const dryRun = args.includes("--dry-run");

const from = new Anthropic({ apiKey: required("FROM_ANTHROPIC_API_KEY") });
const to = new Anthropic({ apiKey: required("TO_ANTHROPIC_API_KEY") });

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`set ${name}`);
    process.exit(1);
  }
  return value;
}

async function storeId(client: Anthropic, create: boolean): Promise<string> {
  for await (const store of client.beta.memoryStores.list()) {
    if ((store as { name?: string }).name === storeName) {
      return store.id;
    }
  }
  if (!create || dryRun) {
    throw new Error(`no memory store named ${storeName}`);
  }
  return (await client.beta.memoryStores.create({ name: storeName })).id;
}

async function files(client: Anthropic, id: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for await (const item of client.beta.memoryStores.memories.list(id)) {
    const entry = item as { id?: string; path?: string };
    if (entry.id && entry.path) {
      found.set(entry.path, entry.id);
    }
  }
  return found;
}

async function main() {
  const source = await storeId(from, false);
  const target = await storeId(to, true);
  const existing = await files(to, target);
  let copied = 0;
  for (const [path, id] of await files(from, source)) {
    const memory = (await from.beta.memoryStores.memories.retrieve(id, { memory_store_id: source })) as { content?: string | null };
    const there = existing.get(path);
    if (there && !overwrite) {
      console.log(`skip  ${path} (already there)`);
      continue;
    }
    console.log(`${dryRun ? "would copy" : "copy"}  ${path}`);
    if (!dryRun) {
      if (there) {
        await to.beta.memoryStores.memories.update(there, { memory_store_id: target, content: memory.content ?? "" });
      } else {
        await to.beta.memoryStores.memories.create(target, { path, content: memory.content ?? "" });
      }
    }
    copied += 1;
  }
  console.log(`${copied} files ${dryRun ? "to copy" : "copied"}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

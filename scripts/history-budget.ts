// Only the opt-in trial uses this receipt. Each disposable DB still runs
// the production budget checks against its share of the remaining allowance.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { Client } from "pg";
import type { LanguageModel } from "../src/fakecord/tools.generated";

const ids = {
  astra: "gpt-6.3-astra",
  sol: "gpt-6.2-sol",
  terra: "gpt-6.1-terra",
} satisfies Record<LanguageModel, string>;

export function trialModel(name = "terra"): LanguageModel {
  if (!Object.hasOwn(ids, name)) throw Error("Use astra, sol or terra");
  return name as LanguageModel;
}

export async function usage(db: Client) {
  // Chat and child calls may now use the same model. Only child charges
  // reference the job. The hosted receipt uses its session ID.
  return (await db.query(`
    select case when u.model='agents' then 'host' when u.model='hosted reservation' then 'hold'
                when u.research_job is not null then 'reader' else 'chat' end as role,
           coalesce(j.background_model,u.model) as model, count(*)::int as calls,
           sum((u.tokens->>'input_tokens')::bigint) as input, sum(u.usd) as usd
    from samebot.usage u left join samebot.jobs j on u.model='agents' and u.id=j.session
    group by 1,2 order by 1,2`)).rows;
}

export function reserveTrial(options: {
  chat: LanguageModel; background: LanguageModel; reader: LanguageModel;
  scenario: string; discord: boolean; budget: number; run: number;
}) {
  const { budget, run, scenario, discord, chat, background, reader } = options;
  if (![budget, run].every((n) => Number.isFinite(n) && n >= 0.01))
    throw Error("Trial budgets are USD amounts of at least one cent");
  mkdirSync("fakecord-out", { recursive: true });
  const file = "fakecord-out/history-spend.json";
  const pending = file + ".pending";
  // Serialize paid trials. A hard kill or missing receipt blocks subsequent
  // runs until the operator reconciles the pending allowance.
  try {
    writeFileSync(pending, JSON.stringify({ started: new Date(), scenario, budget, run }), { flag: "wx", mode: 0o600 });
  } catch {
    throw Error("Cannot reserve a paid run. Check for an active or interrupted trial in " + pending);
  }
  try {
    const records = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    if (!Array.isArray(records) || !records.every((r) => Number.isFinite(r.usd) && r.usd >= 0))
      throw Error("Invalid history trial receipts");
    const spent = records.reduce((total, r) => total + r.usd, 0);
    const limit = Math.floor(Math.min(3, run, budget - spent) * 100 + 1e-8) / 100;
    if (limit <= 0) throw Error("History trial allowance exhausted. Check " + file);
    if (scenario === "race" && limit <= 2) throw Error("Two concurrent reservations need over $2 of allowance");
    console.warn("Paid trial estimates in USD", { chat, background, reader, spent, limit, budget });
    return {
      limit,
      async finish(db: Client) {
        const costs = await usage(db);
        const usd = costs.reduce((sum, c) => sum + Number(c.usd), 0);
        if (!Number.isFinite(usd) || usd < 0) throw Error("Invalid trial spend");
        const entry = { time: new Date(), scenario, discord, chat, background, reader, costs, usd };
        writeFileSync(pending, JSON.stringify([...records, entry], null, 2) + "\n", { flush: true });
        renameSync(pending, file);
        console.log("Trial USD", { costs, usd, cumulative: spent + usd, budget });
        if (usd > limit) throw Error("Worker exceeded the trial allowance");
        if (costs.some((c) => c.role === "chat" && c.model !== ids[chat] ||
          c.role === "reader" && c.model !== ids[reader] || c.role === "host" && c.model !== background))
          throw Error("Unexpected model in trial ledger");
      },
    };
  } catch (error) {
    unlinkSync(pending);
    throw error;
  }
}

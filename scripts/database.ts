import { fileURLToPath } from "node:url";
import { Client } from "pg";

// https://supabase-downloads.s3.ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
const root = fileURLToPath(new URL("./supabase-root-2021.crt", import.meta.url));

export function databaseUrl(uri: string) {
  const url = new URL(uri.replace(/^postgresql\+psycopg:/, "postgresql:"));
  if (
    (url.hostname.endsWith(".pooler.supabase.com") || url.hostname.endsWith(".supabase.co")) &&
    !url.searchParams.has("sslrootcert")
  ) {
    url.searchParams.set("sslrootcert", root);
    url.searchParams.set("sslmode", "verify-full");
  }
  return url.href;
}

export function databaseClient() {
  const uri = process.env.SUPABASE_DB_CONNECTION_URI;
  if (!uri) throw new Error("Set SUPABASE_DB_CONNECTION_URI");
  return new Client({ connectionString: databaseUrl(uri) });
}

// A model can serve more than one role. A hosted receipt uses its session
// ID. Reader charges reference the job even while the result is uncertain.
export function usageQuery(scope: "trial" | "month") {
  const monthly = scope === "month";
  return `select case when u.model='agents' then 'host' when u.model='hosted reservation' then 'hold'
                      when u.research_job is not null then 'reader' else 'chat' end as role,
                 coalesce(j.background_model,u.model) as model, ${monthly ? "u.channel," : ""}
                 count(*)::int as calls, sum(u.usd) as ${monthly ? "estimated_usd" : "usd"},
                 count(*) filter(where u.research_job is not null and u.tokens='{}')::int as pending,
                 sum((u.tokens->>'input_tokens')::bigint) as input,
                 sum((u.tokens->'input_tokens_details'->>'cached_tokens')::bigint) as cached
          from samebot.usage u left join samebot.jobs j on u.model='agents' and u.id=j.session
          ${monthly ? "where u.created>=date_trunc('month',now())" : ""}
          group by 1,2 ${monthly ? ",u.channel order by estimated_usd desc" : "order by 1,2"}`;
}

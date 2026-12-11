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

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { databaseUrl } from "./database";

it("uses the Supabase CA and verifies the pooler hostname", () => {
  const url = new URL(databaseUrl("postgresql+psycopg://user:a%2Fb@aws-0-test.pooler.supabase.com:6543/db?sslmode=require"));
  expect(url.protocol).toBe("postgresql:");
  expect(url.password).toBe("a%2Fb");
  expect(url.searchParams.get("sslmode")).toBe("verify-full");
  const cert = new X509Certificate(readFileSync(url.searchParams.get("sslrootcert")!));
  expect(cert.fingerprint256).toBe("80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA");
});

it("preserves local connections and explicit trust roots", () => {
  for (const uri of ["postgres://127.0.0.1:5555/db", "postgres://db.example.supabase.co/db?sslrootcert=custom.crt"]) {
    expect(databaseUrl(uri)).toBe(uri);
  }
});

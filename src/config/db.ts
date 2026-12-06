import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { env } from "./env";

function normalizeConnectionString(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    // Avoid pg v8 SSL mode deprecation warning while keeping TLS enabled via pool ssl option
    if (parsed.searchParams.get("sslmode") === "require") {
      parsed.searchParams.set("sslmode", "verify-full");
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export const pool = new Pool({
  connectionString: normalizeConnectionString(env.DATABASE_URL),
  ssl: { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 30_000,
  keepAlive: true,
});

pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL pool error:", err);
});

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params);
}

export async function verifyDatabaseConnection(retries = 3): Promise<void> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const result = await pool.query<{ now: string }>("SELECT NOW() AS now");
      console.log(`NeonDB PostgreSQL connected (${result.rows[0]?.now})`);
      return;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        console.warn(
          `NeonDB connection attempt ${attempt}/${retries} failed (waking database...). Retrying in 2s...`,
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  throw lastError;
}

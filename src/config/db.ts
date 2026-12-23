import { Pool, types as pgTypes, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { env } from "./env";

// Preserve PostgreSQL DATE values as YYYY-MM-DD strings instead of local-time Date objects.
pgTypes.setTypeParser(1082, (value: string) => value);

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

/** Run a callback inside a single PostgreSQL transaction, always releasing the client. */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Run a query on either the shared pool or an active transaction client. */
export function runQuery<T extends QueryResultRow = QueryResultRow>(
  client: PoolClient | undefined,
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> {
  return client ? client.query<T>(text, params) : query<T>(text, params);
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

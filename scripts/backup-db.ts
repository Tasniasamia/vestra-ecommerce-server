/**
 * Logical database backup utility (requires no pg_dump).
 *
 * Usage: npx tsx scripts/backup-db.ts [outputDir]
 *
 * Produces under backups/<timestamp>/:
 *   - data/<table>.json   full row export for every base table in `public`
 *   - schema.json         columns, constraints, indexes and checks for every table
 *   - schema.sql          best-effort CREATE TABLE DDL reconstructed from the catalog
 *   - manifest.json       table row counts + SHA-256 checksums of every dump file
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { pool } from "../src/config/db";

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function ident(name: string) {
  return `"${name.replace(/"/g, '""')}"`;
}

async function main() {
  const outArg = process.argv[2];
  const stamp = timestamp();
  const outDir = path.resolve(process.cwd(), outArg ?? path.join("backups", stamp));
  const dataDir = path.join(outDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const client = await pool.connect();
  try {
    const { rows: tables } = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );

    const manifest: {
      created_at: string;
      database: string;
      tables: Record<string, { rows: number; file: string; sha256: string; bytes: number }>;
    } = {
      created_at: new Date().toISOString(),
      database: "",
      tables: {},
    };
    const dbInfo = await client.query<{ db: string }>("SELECT current_database() AS db");
    manifest.database = dbInfo.rows[0]?.db ?? "";

    // Row data dumps
    for (const { tablename } of tables) {
      const { rows } = await client.query(`SELECT * FROM public.${ident(tablename)}`);
      const file = path.join(dataDir, `${tablename}.json`);
      const content = JSON.stringify(rows, null, 2);
      fs.writeFileSync(file, content, "utf8");
      manifest.tables[tablename] = {
        rows: rows.length,
        file: path.relative(outDir, file).replace(/\\/g, "/"),
        sha256: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
        bytes: Buffer.byteLength(content, "utf8"),
      };
      console.log(`dumped ${tablename}: ${rows.length} row(s)`);
    }

    // Schema metadata
    const schema: Record<string, unknown> = {};
    for (const { tablename } of tables) {
      const columns = await client.query(
        `SELECT column_name, data_type, udt_name, is_nullable, column_default,
                character_maximum_length, numeric_precision, numeric_scale
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1
         ORDER BY ordinal_position`,
        [tablename],
      );
      const constraints = await client.query(
        `SELECT c.conname, c.contype, pg_get_constraintdef(c.oid) AS definition
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public' AND t.relname = $1
         ORDER BY c.contype, c.conname`,
        [tablename],
      );
      const indexes = await client.query(
        `SELECT indexname, indexdef FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = $1 ORDER BY indexname`,
        [tablename],
      );
      schema[tablename] = {
        columns: columns.rows,
        constraints: constraints.rows,
        indexes: indexes.rows,
      };
    }
    const schemaJson = JSON.stringify(schema, null, 2);
    fs.writeFileSync(path.join(outDir, "schema.json"), schemaJson, "utf8");

    // Best-effort SQL DDL (tables only, columns/types/defaults + PK/unique/check/FK constraints)
    const sqlLines: string[] = [
      "-- Best-effort DDL generated from live catalog (columns, defaults, constraints).",
      "-- Row data lives in data/<table>.json.",
      "",
    ];
    for (const { tablename } of tables) {
      const meta = schema[tablename] as {
        columns: Array<{
          column_name: string;
          data_type: string;
          udt_name: string;
          is_nullable: string;
          column_default: string | null;
          character_maximum_length: number | null;
          numeric_precision: number | null;
          numeric_scale: number | null;
        }>;
        constraints: Array<{ conname: string; contype: string; definition: string }>;
      };
      const cols = meta.columns.map((col) => {
        let type = col.data_type;
        if (col.data_type === "character varying" && col.character_maximum_length) {
          type = `varchar(${col.character_maximum_length})`;
        } else if (col.data_type === "numeric" && col.numeric_precision != null) {
          type = `numeric(${col.numeric_precision},${col.numeric_scale ?? 0})`;
        } else if (col.data_type === "ARRAY") {
          type = `${col.udt_name.replace(/^_/, "")}[]`;
        } else if (col.data_type === "USER-DEFINED") {
          type = col.udt_name;
        }
        return `  ${ident(col.column_name)} ${type}${col.is_nullable === "NO" ? " NOT NULL" : ""}${
          col.column_default ? ` DEFAULT ${col.column_default}` : ""
        }`;
      });
      for (const c of meta.constraints) {
        if (c.contype === "p" || c.contype === "u" || c.contype === "c") {
          cols.push(
            `  CONSTRAINT ${ident(c.conname)} ${c.contype === "p" ? "PRIMARY KEY" : c.contype === "u" ? "UNIQUE" : "CHECK"} ${c.definition.replace(/^PRIMARY KEY /, "").replace(/^UNIQUE /, "").replace(/^CHECK /, "")}`,
          );
        }
      }
      sqlLines.push(`CREATE TABLE public.${ident(tablename)} (`);
      sqlLines.push(cols.join(",\n"));
      sqlLines.push(");");
      for (const c of meta.constraints) {
        if (c.contype === "f") {
          sqlLines.push(
            `ALTER TABLE public.${ident(tablename)} ADD CONSTRAINT ${ident(c.conname)} ${c.definition};`,
          );
        }
      }
      sqlLines.push("");
    }
    fs.writeFileSync(path.join(outDir, "schema.sql"), sqlLines.join("\n"), "utf8");
    fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    console.log(`\nBackup written to: ${outDir}`);
    console.log(`Tables: ${tables.length}`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Backup failed:", err);
  process.exit(1);
});

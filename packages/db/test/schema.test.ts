import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect, it } from "vitest";

// Requires TEST_DATABASE_URL pointing at an empty Postgres database whose name ends in _test
// (the test rolls the schema back, which drops every table). DATABASE_URL is never used here.
const url = process.env.TEST_DATABASE_URL;
const cwd = fileURLToPath(new URL("..", import.meta.url));
const run = (d: string) =>
  execSync(`pnpm exec tsx scripts/migrate.ts ${d}`, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, DATABASE_URL: url },
  });
const tables = async (pool: pg.Pool) =>
  (
    await pool.query(
      "select table_name from information_schema.tables where table_schema='public' order by 1",
    )
  ).rows.map((r) => r.table_name);

const columns = async (pool: pg.Pool, table: string) =>
  (
    await pool.query(
      "select column_name from information_schema.columns where table_schema='public' and table_name=$1 order by 1",
      [table],
    )
  ).rows.map((r) => r.column_name);

const enumValues = async (pool: pg.Pool, typeName: string) =>
  (
    await pool.query(
      "select e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = $1 order by e.enumsortorder",
      [typeName],
    )
  ).rows.map((r) => r.enumlabel);

it.skipIf(!url)(
  "migrations apply, create 15 tables, and roll back",
  async () => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      run("up");
      expect(await tables(pool)).toEqual([
        "agent_runs",
        "emission_factors",
        "forecasts",
        "menu_items",
        "outlets",
        "pickup_requests",
        "pipeline_job_results",
        "pipeline_jobs",
        "prep_logs",
        "recommendations",
        "report_deliveries",
        "reports",
        "sales",
        "users",
        "waste_entries",
      ]);
      expect(await enumValues(pool, "recommendation_status")).toEqual([
        "pending",
        "approved",
        "rejected",
        "not_required",
      ]);
      expect(await enumValues(pool, "report_kind")).toEqual(["daily_brief", "weekly_report"]);
      expect(await enumValues(pool, "report_delivery_status")).toEqual([
        "pending",
        "sent",
        "skipped",
        "failed",
      ]);
      await expect(
        pool
          .query("insert into outlets(name) values ('x') returning id")
          .then((r) =>
            pool.query("insert into users(outlet_id,name,role) values ($1,'u','admin')", [
              r.rows[0].id,
            ]),
          ),
      ).rejects.toThrow();
      expect(await columns(pool, "reports")).toContain("body_html");
      // `down` rolls back only the latest migration (0009 adds reports.body_html).
      run("down");
      expect(await columns(pool, "reports")).not.toContain("body_html");
      expect(await tables(pool)).toContain("report_deliveries");
      run("up");
      expect(await columns(pool, "reports")).toContain("body_html");
      run("reset");
      expect(await tables(pool)).toEqual([]);
      run("up");
    } finally {
      await pool.end();
    }
  },
  15_000,
);

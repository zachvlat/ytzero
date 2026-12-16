import { SQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseEngine } from "./databaseConfig";

export interface RunResult {
  changes: number;
  lastInsertRowid: number | string | null;
}

export interface AsyncStatement {
  get<T = any>(...params: unknown[]): Promise<T | null>;
  all<T = any>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<RunResult>;
}

function replaceQuestionParameters(sql: string): string {
  let output = "";
  let parameter = 0;
  let state: "normal" | "single" | "double" | "line" | "block" = "normal";
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index];
    const next = sql[index + 1];
    if (state === "normal") {
      if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "-" && next === "-") { state = "line"; output += char; continue; }
      else if (char === "/" && next === "*") { state = "block"; output += char; continue; }
      else if (char === "?") { output += `$${++parameter}`; continue; }
    } else if (state === "single" && char === "'") {
      if (next === "'") { output += char + next; index++; continue; }
      state = "normal";
    } else if (state === "double" && char === '"') {
      if (next === '"') { output += char + next; index++; continue; }
      state = "normal";
    } else if (state === "line" && char === "\n") state = "normal";
    else if (state === "block" && char === "*" && next === "/") { state = "normal"; output += char + next; index++; continue; }
    output += char;
  }
  return output;
}

const POSTGRES_UTC_NOW = "to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')";

export function postgresQuery(sql: string): string {
  let translated = replaceQuestionParameters(sql)
    .replace(/\s+COLLATE\s+NOCASE\b/gi, "")
    .replace(/\bCAST\(([^)]+)\s+AS\s+REAL\)/gi, "CAST($1 AS DOUBLE PRECISION)")
    .replace(/\bdatetime\('now'\)/gi, POSTGRES_UTC_NOW)
    .replace(/\bdatetime\('now',\s*(\$\d+)\)/gi, `to_char((CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + $1::interval, 'YYYY-MM-DD HH24:MI:SS')`)
    .replace(/\bdatetime\('now',\s*'([+-]?\d+\s+(?:hour|hours|day|days|month|months))'\)/gi, (_match, interval) => {
      const normalized = String(interval).replace(/^\+/, "");
      return `to_char((CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '${normalized}', 'YYYY-MM-DD HH24:MI:SS')`;
    })
    .replace(/\bdate\('now'\)/gi, "CURRENT_DATE::text")
    .replace(/\bIS\s+(\$\d+)/gi, "IS NOT DISTINCT FROM $1")
    .replace(/\bmax\(([^,()]+),\s*([^()]+)\)/gi, "GREATEST($1, $2)");

  if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(translated)) {
    translated = translated.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, "INSERT INTO").replace(/;\s*$/, "");
    translated += " ON CONFLICT DO NOTHING";
  }
  return translated;
}

/** PostgreSQL BIGINT columns arrive as BigInt; the application works with plain numbers. */
function bigIntsToNumbers<T>(rows: T[]): T[] {
  for (const row of rows as Record<string, unknown>[]) {
    for (const name of Object.keys(row)) if (typeof row[name] === "bigint") row[name] = Number(row[name]);
  }
  return rows;
}

export class AsyncDatabaseClient {
  readonly engine: DatabaseEngine;
  readonly #root: SQL;
  readonly #transaction = new AsyncLocalStorage<SQL>();
  #lastTransaction: Promise<unknown> = Promise.resolve();

  constructor(engine: DatabaseEngine, url: string) {
    this.engine = engine;
    this.#root = engine === "sqlite"
      ? new SQL(url, { adapter: "sqlite", create: true, strict: true })
      // Without this BIGINT arrives as text, and "1" === 1 is false.
      // Bun 1.3 hangs or fails on named prepared statements when many queries run at once.
      : new SQL(url, { max: 10, bigint: true, prepare: false });
  }

  #sql(): SQL {
    return this.#transaction.getStore() ?? this.#root;
  }

  #query(source: string, params: unknown[] = []) {
    const sql = this.engine === "postgres" ? postgresQuery(source) : source;
    return this.#sql().unsafe(sql, params);
  }

  prepare(source: string): AsyncStatement {
    return {
      get: async <T>(...params: unknown[]) => {
        return bigIntsToNumbers<T>(await this.#query(source, params))[0] ?? null;
      },
      all: async <T>(...params: unknown[]) => {
        return bigIntsToNumbers<T>(await this.#query(source, params));
      },
      run: async (...params: unknown[]) => {
        const result = this.#query(source, params);
        const rows = await result;
        return {
          changes: Number((rows as any).count ?? (rows as any).affectedRows ?? 0),
          lastInsertRowid: (rows as any).lastInsertRowid ?? bigIntsToNumbers<any>(rows)[0]?.id ?? null,
        };
      },
    };
  }

  query(source: string): AsyncStatement {
    return this.prepare(source);
  }

  async exec(source: string): Promise<void> {
    const sql = this.engine === "postgres" ? postgresQuery(source) : source;
    await this.#sql().unsafe(sql).simple();
  }

  transaction<Args extends unknown[], Result>(callback: (...args: Args) => Result | Promise<Result>): (...args: Args) => Promise<Result> {
    return async (...args: Args) => {
      if (this.#transaction.getStore()) return await callback(...args);
      const begin = () => this.#root.begin((tx) => this.#transaction.run(tx, () => callback(...args))) as Promise<Result>;
      if (this.engine === "postgres") return begin();
      // SQLite has one connection and cannot hold two open transactions, so each waits its turn.
      const result = this.#lastTransaction.then(begin);
      this.#lastTransaction = result.catch(() => {});
      return result;
    };
  }

  async close(): Promise<void> {
    await this.#root.close();
  }
}

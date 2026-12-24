/**
 * Escapa un valor JS como literal SQL seguro de PostgreSQL en una sola pasada.
 */
function formatSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (typeof value === 'bigint') return value.toString();

  const raw =
    typeof value === 'string'
      ? value
      : (() => {
          try {
            return JSON.stringify(value);
          } catch {
            return String(value);
          }
        })();

  const sanitized = raw.replace(/\u0000/g, '');
  if (sanitized.includes('\\')) {
    return `E'${sanitized.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  }
  return `'${sanitized.replace(/'/g, "''")}'`;
}

/**
 * Sustituye placeholders `?N` (1-indexed) y `?` posicionales en UNA SOLA PASADA,
 * respetando literales SQL entrecomillados ('...') y comentarios (-- y /* ... *\/).
 * Esto elimina la colisión e inyección SQL cuando un parámetro contiene texto como "?1".
 */
export function bindSqlSinglePass(sql: string, params: unknown[] = []): string {
  if (!params || params.length === 0) return sql;

  let out = '';
  let i = 0;
  let posCursor = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Comentario de línea: -- ... \n
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2);
      if (nl === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    // Comentario de bloque: /* ... */
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Literal de cadena SQL: '...' (con escapes '')
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "'") {
          if (j + 1 < len && sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Identificador entre comillas dobles: "..."
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"') {
          if (j + 1 < len && sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Placeholder numerado (?1, ?2, ?10...) o posicional (?)
    if (ch === '?') {
      let j = i + 1;
      while (j < len && sql.charCodeAt(j) >= 48 && sql.charCodeAt(j) <= 57) {
        j += 1;
      }
      if (j > i + 1) {
        const idx = Number(sql.slice(i + 1, j)) - 1;
        out += idx >= 0 && idx < params.length ? formatSqlLiteral(params[idx]) : 'NULL';
        i = j;
        continue;
      }
      out += posCursor < params.length ? formatSqlLiteral(params[posCursor]) : 'NULL';
      posCursor += 1;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Adaptador compatible con la interfaz D1Database de Cloudflare Workers
 * respaldado por Supabase PostgreSQL (vía RPC `public.d1_exec` sobre HTTPS fetch).
 * Permite que el mismo código Hono funcione sin cambios tanto en Cloudflare Workers + D1
 * como en Vercel + Supabase.
 */
export function createSupabaseD1Adapter(
  supabaseUrl: string,
  supabaseServiceRoleKey: string
): D1Database {
  const cleanUrl = supabaseUrl.replace(/\/$/, '');

  async function callRpc(
    sql: string,
    params: unknown[]
  ): Promise<{ results: unknown[]; changes: number; last_row_id: number }> {
    const boundSql = bindSqlSinglePass(sql, params);

    const response = await fetch(`${cleanUrl}/rest/v1/rpc/d1_exec`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: supabaseServiceRoleKey,
        Authorization: `Bearer ${supabaseServiceRoleKey}`,
      },
      body: JSON.stringify({
        sql_query: boundSql,
        sql_params: [],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Supabase D1 RPC error (${response.status}): ${errText}`);
    }

    const data = (await response.json()) as {
      results?: unknown[];
      changes?: number;
      last_row_id?: number;
    };

    return {
      results: Array.isArray(data?.results) ? data.results : [],
      changes: Number(data?.changes || 0),
      last_row_id: Number(data?.last_row_id || 0),
    };
  }

  const db = {
    prepare(query: string) {
      let boundParams: unknown[] = [];

      const statement = {
        bind(...values: unknown[]) {
          boundParams = values;
          return statement;
        },
        async all<T = Record<string, unknown>>() {
          const res = await callRpc(query, boundParams);
          return {
            results: res.results as T[],
            success: true,
            meta: {
              duration: 1,
              changes: res.changes,
              last_row_id: res.last_row_id,
              changed_db: res.changes > 0,
              size_after: 0,
              rows_read: res.results.length,
              rows_written: res.changes,
            },
          };
        },
        async first<T = Record<string, unknown>>(colName?: string) {
          const res = await callRpc(query, boundParams);
          const firstRow = (res.results[0] as Record<string, unknown>) || null;
          if (!firstRow) return null;
          if (colName) return (firstRow[colName] as T) ?? null;
          return firstRow as T;
        },
        async run() {
          const res = await callRpc(query, boundParams);
          return {
            results: [],
            success: true,
            meta: {
              duration: 1,
              changes: res.changes,
              last_row_id: res.last_row_id,
              changed_db: res.changes > 0,
              size_after: 0,
              rows_read: 0,
              rows_written: res.changes,
            },
          };
        },
        async raw<T = unknown[]>() {
          const res = await callRpc(query, boundParams);
          return res.results.map((r) =>
            Object.values(r as Record<string, unknown>)
          ) as unknown as T[];
        },
      };

      return statement;
    },
    async batch(statements: Array<{ all: () => Promise<unknown> }>) {
      const out = [];
      for (const st of statements) {
        out.push(await st.all());
      }
      return out;
    },
    async exec(query: string) {
      await callRpc(query, []);
      return { count: 1, duration: 1 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  };

  return db as unknown as D1Database;
}

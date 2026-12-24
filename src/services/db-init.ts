import { Env } from '../types';

const NEW_TABLE_DDL: Array<{ name: string; sql: string }> = [
  {
    name: 'cotizaciones',
    sql: `CREATE TABLE IF NOT EXISTS cotizaciones (
      code TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      estado TEXT NOT NULL,
      cliente_telefono TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: 'gastos_caja',
    sql: `CREATE TABLE IF NOT EXISTS gastos_caja (
      id TEXT PRIMARY KEY,
      fecha_ymd TEXT NOT NULL,
      categoria TEXT NOT NULL,
      concepto TEXT NOT NULL,
      monto_cop INTEGER NOT NULL,
      metodo_pago TEXT NOT NULL,
      nota TEXT,
      created_at TEXT NOT NULL
    )`,
  },
  {
    name: 'bloqueos_agenda',
    sql: `CREATE TABLE IF NOT EXISTS bloqueos_agenda (
      id TEXT PRIMARY KEY,
      fecha_inicio_iso TEXT NOT NULL,
      fecha_fin_iso TEXT NOT NULL,
      motivo TEXT NOT NULL,
      todo_el_dia INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
  },
  {
    name: 'webhook_eventos',
    sql: `CREATE TABLE IF NOT EXISTS webhook_eventos (
      event_id TEXT PRIMARY KEY,
      canal TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  },
  {
    name: 'fichas_clientas',
    sql: `CREATE TABLE IF NOT EXISTS fichas_clientas (
      telefono TEXT PRIMARY KEY,
      nombre TEXT NOT NULL,
      notas_tecnicas TEXT NOT NULL DEFAULT '',
      alergias TEXT NOT NULL DEFAULT '',
      tono_formula TEXT NOT NULL DEFAULT '',
      preferencias TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: 'citas_meta',
    sql: `CREATE TABLE IF NOT EXISTS citas_meta (
      cita_id TEXT PRIMARY KEY,
      modalidad_pago TEXT NOT NULL DEFAULT 'TOTAL',
      monto_online_esperado INTEGER NOT NULL DEFAULT 0,
      monto_pagado INTEGER NOT NULL DEFAULT 0,
      saldo_pendiente INTEGER NOT NULL DEFAULT 0,
      metodo_saldo TEXT,
      combo_servicios_json TEXT,
      terminos_aceptados_at TEXT,
      reagendamientos INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
  },
];

const initializedDbs = new WeakSet<object>();
const initInFlight = new WeakMap<object, Promise<void>>();

/**
 * Crea automáticamente las tablas relacionales v3 (cotizaciones, gastos_caja,
 * bloqueos_agenda, webhook_eventos, fichas_clientas) tanto en Cloudflare D1 (SQLite)
 * como en Supabase (PostgreSQL), activando RLS cuando se usa Supabase.
 * Se ejecuta como máximo una vez por instancia/BD y reintenta si falla.
 */
export async function ensurePlatformTables(env: Env): Promise<void> {
  const db = env.DB;
  if (!db) return;

  const dbKey = db as unknown as object;
  if (initializedDbs.has(dbKey)) return;

  const existingPromise = initInFlight.get(dbKey);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async () => {
    const isSupabase = Boolean(env.SUPABASE_URL);
    for (const tbl of NEW_TABLE_DDL) {
      await db.prepare(tbl.sql).run();
      if (isSupabase) {
        try {
          await db.prepare(`ALTER TABLE public.${tbl.name} ENABLE ROW LEVEL SECURITY`).run();
        } catch {
          // Continuar si RLS ya está activo o el dialecto no soporta esta sentencia
        }
      }
    }
    initializedDbs.add(dbKey);
  })().finally(() => {
    initInFlight.delete(dbKey);
  });

  initInFlight.set(dbKey, run);
  return run;
}

/**
 * Fuerza la reinicialización en pruebas automatizadas o tras recrear el objeto DB.
 */
export function resetPlatformTablesInitForTest(db: D1Database): void {
  const dbKey = db as unknown as object;
  initializedDbs.delete(dbKey);
  initInFlight.delete(dbKey);
}

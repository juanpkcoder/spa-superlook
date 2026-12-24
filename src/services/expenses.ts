import { ChatSesionRow, Env } from '../types';
import { getTodayBogotaYmd } from './availability';
import { ensurePlatformTables } from './db-init';

export const EXPENSES_STORAGE_KEY = '__GASTOS_CAJA__';

export type ExpensePaymentMethod = 'EFECTIVO' | 'QR' | 'TRANSFERENCIA' | 'TARJETA';

export interface ExpenseRecord {
  id: string;
  fecha_ymd: string;
  categoria: string;
  concepto: string;
  monto_cop: number;
  metodo_pago: ExpensePaymentMethod;
  nota?: string;
  created_at: string;
}

interface StoredExpensesDoc {
  seq: number;
  items: ExpenseRecord[];
}

const ALLOWED_METHODS: ExpensePaymentMethod[] = ['EFECTIVO', 'QR', 'TRANSFERENCIA', 'TARJETA'];
const migratedDbs = new WeakSet<object>();

/**
 * Migra una sola vez los gastos legados guardados en chat_sesiones.__GASTOS_CAJA__
 * hacia la tabla relacional `gastos_caja` sin pérdida ni sobrescritura.
 */
async function ensureExpensesMigrated(env: Env): Promise<void> {
  await ensurePlatformTables(env);
  const dbKey = env.DB as unknown as object;
  if (migratedDbs.has(dbKey)) return;

  try {
    const legacy = await env.DB.prepare(
      'SELECT historial_json FROM chat_sesiones WHERE telefono = ?1'
    )
      .bind(EXPENSES_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json'>>();

    if (legacy?.historial_json) {
      const parsed = JSON.parse(legacy.historial_json) as Partial<StoredExpensesDoc>;
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      for (const item of items) {
        if (!item?.id || !item?.fecha_ymd || !item?.concepto) continue;
        const metodo = ALLOWED_METHODS.includes(String(item.metodo_pago || '').toUpperCase() as ExpensePaymentMethod)
          ? (String(item.metodo_pago).toUpperCase() as ExpensePaymentMethod)
          : 'EFECTIVO';
        await env.DB.prepare(
          `INSERT INTO gastos_caja (id, fecha_ymd, categoria, concepto, monto_cop, metodo_pago, nota, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
           ON CONFLICT(id) DO NOTHING`
        )
          .bind(
            String(item.id).slice(0, 64),
            String(item.fecha_ymd).slice(0, 10),
            String(item.categoria || 'Insumos / Productos').slice(0, 80),
            String(item.concepto).slice(0, 180),
            Math.max(0, Math.round(Number(item.monto_cop || 0))),
            metodo,
            item.nota ? String(item.nota).slice(0, 220) : null,
            String(item.created_at || new Date().toISOString())
          )
          .run();
      }
    }
    migratedDbs.add(dbKey);
  } catch (err) {
    console.error('[Gastos] Aviso en migración automática:', err);
  }
}

export async function listExpenses(env: Env): Promise<ExpenseRecord[]> {
  await ensureExpensesMigrated(env);
  const { results } = await env.DB.prepare(
    `SELECT id, fecha_ymd, categoria, concepto, monto_cop, metodo_pago, nota, created_at
     FROM gastos_caja
     ORDER BY fecha_ymd DESC, created_at DESC`
  ).all<{
    id: string;
    fecha_ymd: string;
    categoria: string;
    concepto: string;
    monto_cop: number;
    metodo_pago: string;
    nota: string | null;
    created_at: string;
  }>();

  return (results || []).map((row) => ({
    id: row.id,
    fecha_ymd: row.fecha_ymd,
    categoria: row.categoria,
    concepto: row.concepto,
    monto_cop: Number(row.monto_cop || 0),
    metodo_pago: ALLOWED_METHODS.includes(row.metodo_pago as ExpensePaymentMethod)
      ? (row.metodo_pago as ExpensePaymentMethod)
      : 'EFECTIVO',
    ...(row.nota ? { nota: row.nota } : {}),
    created_at: row.created_at,
  }));
}

function parseCopInput(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw ?? '').trim();
  if (!str) return NaN;
  const cleaned = str.replace(/[^\d.,-]/g, '');
  if (!cleaned) return NaN;
  // Formato colombiano con separadores de miles (ej: 45.000, 1.250.000, 45,000)
  if (/^\d{1,3}([.,]\d{3})+$/.test(cleaned)) {
    return Number(cleaned.replace(/[.,]/g, ''));
  }
  return Number(cleaned.replace(/,/g, ''));
}

function generateExpenseId(): string {
  const ts = Date.now().toString(36).toUpperCase().slice(-5);
  const rand = crypto.randomUUID().slice(0, 4).toUpperCase();
  return `GAS-${ts}${rand}`;
}

export async function createExpense(
  env: Env,
  input: {
    fecha_ymd?: string;
    categoria?: string;
    concepto?: string;
    monto_cop?: number | string;
    metodo_pago?: string;
    nota?: string;
  }
): Promise<{ ok: boolean; gasto?: ExpenseRecord; error?: string }> {
  await ensureExpensesMigrated(env);
  const concepto = String(input.concepto || '').trim();
  const categoria = String(input.categoria || 'Insumos / Productos').trim() || 'Insumos / Productos';
  const fechaYmd = String(input.fecha_ymd || getTodayBogotaYmd()).trim();
  const montoRaw = parseCopInput(input.monto_cop);
  const metodoRaw = String(input.metodo_pago || 'EFECTIVO').trim().toUpperCase() as ExpensePaymentMethod;
  const metodoPago: ExpensePaymentMethod = ALLOWED_METHODS.includes(metodoRaw) ? metodoRaw : 'EFECTIVO';
  const nota = String(input.nota || '').trim();

  if (!concepto) {
    return { ok: false, error: 'Escribe en qué fue el gasto (ej: Esmaltes, Tinte, Arriendo).' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaYmd)) {
    return { ok: false, error: 'Fecha inválida. Usa formato YYYY-MM-DD.' };
  }
  if (!Number.isFinite(montoRaw) || montoRaw < 100) {
    return { ok: false, error: 'Ingresa un valor válido en pesos colombianos (mínimo $100 COP).' };
  }

  const gasto: ExpenseRecord = {
    id: generateExpenseId(),
    fecha_ymd: fechaYmd,
    categoria: categoria.slice(0, 80),
    concepto: concepto.slice(0, 180),
    monto_cop: Math.round(montoRaw),
    metodo_pago: metodoPago,
    ...(nota ? { nota: nota.slice(0, 220) } : {}),
    created_at: new Date().toISOString(),
  };

  await env.DB.prepare(
    `INSERT INTO gastos_caja (id, fecha_ymd, categoria, concepto, monto_cop, metodo_pago, nota, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  )
    .bind(
      gasto.id,
      gasto.fecha_ymd,
      gasto.categoria,
      gasto.concepto,
      gasto.monto_cop,
      gasto.metodo_pago,
      gasto.nota || null,
      gasto.created_at
    )
    .run();

  return { ok: true, gasto };
}

export async function deleteExpense(
  env: Env,
  expenseId: string
): Promise<{ ok: boolean; deleted: boolean; error?: string }> {
  await ensureExpensesMigrated(env);
  const cleanId = String(expenseId || '').trim().toUpperCase();
  if (!cleanId) {
    return { ok: false, deleted: false, error: 'ID de gasto inválido.' };
  }

  const res = await env.DB.prepare('DELETE FROM gastos_caja WHERE UPPER(id) = ?1')
    .bind(cleanId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    return { ok: false, deleted: false, error: 'Gasto no encontrado.' };
  }

  return { ok: true, deleted: true };
}

import { ChatSesionRow, Env } from '../types';
import { getTodayBogotaYmd } from './availability';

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

async function readExpensesDoc(db: D1Database): Promise<StoredExpensesDoc> {
  try {
    const row = await db
      .prepare('SELECT historial_json FROM chat_sesiones WHERE telefono = ?1')
      .bind(EXPENSES_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json'>>();

    if (row?.historial_json) {
      const parsed = JSON.parse(row.historial_json) as Partial<StoredExpensesDoc>;
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      const seq = typeof parsed.seq === 'number' && parsed.seq >= 100 ? parsed.seq : 100 + items.length;
      return { seq, items };
    }
  } catch {
    // Fallback a documento vacío
  }
  return { seq: 100, items: [] };
}

async function saveExpensesDoc(db: D1Database, doc: StoredExpensesDoc): Promise<void> {
  // Conservar hasta los últimos 600 gastos para mantener ligera la fila JSON
  const trimmedItems = doc.items.length > 600 ? doc.items.slice(0, 600) : doc.items;
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
    .bind(
      EXPENSES_STORAGE_KEY,
      JSON.stringify({ seq: doc.seq, items: trimmedItems }),
      nowIso
    )
    .run();
}

export async function listExpenses(env: Env): Promise<ExpenseRecord[]> {
  const doc = await readExpensesDoc(env.DB);
  return [...doc.items].sort((a, b) => {
    if (a.fecha_ymd !== b.fecha_ymd) return b.fecha_ymd.localeCompare(a.fecha_ymd);
    return b.created_at.localeCompare(a.created_at);
  });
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

  const doc = await readExpensesDoc(env.DB);
  const nextSeq = doc.seq + 1;
  const gasto: ExpenseRecord = {
    id: `GAS-${nextSeq}`,
    fecha_ymd: fechaYmd,
    categoria: categoria.slice(0, 80),
    concepto: concepto.slice(0, 180),
    monto_cop: Math.round(montoRaw),
    metodo_pago: metodoPago,
    ...(nota ? { nota: nota.slice(0, 220) } : {}),
    created_at: new Date().toISOString(),
  };

  doc.seq = nextSeq;
  doc.items.unshift(gasto);
  await saveExpensesDoc(env.DB, doc);

  return { ok: true, gasto };
}

export async function deleteExpense(
  env: Env,
  expenseId: string
): Promise<{ ok: boolean; deleted: boolean; error?: string }> {
  const cleanId = String(expenseId || '').trim().toUpperCase();
  if (!cleanId) {
    return { ok: false, deleted: false, error: 'ID de gasto inválido.' };
  }

  const doc = await readExpensesDoc(env.DB);
  const before = doc.items.length;
  doc.items = doc.items.filter((item) => item.id.toUpperCase() !== cleanId);

  if (doc.items.length === before) {
    return { ok: false, deleted: false, error: 'Gasto no encontrado.' };
  }

  await saveExpensesDoc(env.DB, doc);
  return { ok: true, deleted: true };
}

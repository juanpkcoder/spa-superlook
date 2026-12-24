export interface Env {
  // Bindings de Cloudflare
  DB: D1Database;
  BUCKET?: R2Bucket;
  ASSETS?: Fetcher;

  // Variables públicas en [vars] (wrangler.toml) / Vercel Environment
  DASHBOARD_URL: string;
  ADMIN_PHONE: string;
  ADMIN_PHONES?: string;
  WOMPI_BASE_URL: string;

  // Soporte dual Cloudflare D1 / Supabase PostgreSQL (en Vercel)
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  CRON_SECRET?: string;

  // Integración bidireccional con Notion / Notion Calendar
  NOTION_TOKEN?: string;
  NOTION_DATABASE_ID?: string;
  NOTION_WEBHOOK_SECRET?: string;

  // Variables secretas (.dev.vars / wrangler secret / Vercel Env)
  ADMIN_DASHBOARD_SECRET: string;
  WOMPI_PUBLIC_KEY: string;
  WOMPI_PRIVATE_KEY: string;
  WOMPI_EVENTS_SECRET: string;
  WOMPI_INTEGRITY_SECRET: string;
  BOLD_IDENTITY_KEY?: string;
  BOLD_SECRET_KEY?: string;
  WHATSAPP_PHONE_NUMBER_ID: string;
  WHATSAPP_ACCESS_TOKEN: string;
  WHATSAPP_VERIFY_TOKEN: string;
  META_APP_SECRET?: string;
  GEMINI_API_KEY: string;
}

export type EstadoCita =
  | 'PENDIENTE_APROBACION'
  | 'PENDIENTE_PAGO'
  | 'CONFIRMADA'
  | 'CANCELADA'
  | 'RECHAZADA'
  | 'REEMBOLSO_MANUAL_PENDIENTE'
  | 'REEMBOLSADA';

export const CASH_PENDING_TX_MARKER = 'SOLICITUD_EFECTIVO_PENDIENTE';
export const CASH_APPROVAL_HOLD_MINUTES = 120;
export const ONLINE_PAYMENT_HOLD_MINUTES = 20;
export const UNPAID_AUTO_CANCEL_HOURS = 6;
export const UNPAID_EXPIRED_TX_MARKER = 'EXPIRADA_6H_SIN_PAGO';
export const COMPLETED_TX_MARKER = 'COMPLETADA';
export const MIN_CLIENT_CANCEL_NOTICE_HOURS = 6;
export const MIN_CLIENT_RESCHEDULE_NOTICE_HOURS = 12;
export const MAX_CLIENT_RESCHEDULES = 2;
export const DEPOSIT_MIN_TOTAL_COP = 40000;
export const DEPOSIT_PERCENT = 0.30;
export const DEPOSIT_MIN_AMOUNT_COP = 15000;

export function calculateDepositAmountCop(totalCop: number): number {
  const safeTotal = Math.max(0, Math.round(totalCop || 0));
  if (safeTotal < DEPOSIT_MIN_TOTAL_COP) return safeTotal;
  const raw = Math.ceil((safeTotal * DEPOSIT_PERCENT) / 1000) * 1000;
  return Math.min(safeTotal, Math.max(DEPOSIT_MIN_AMOUNT_COP, raw));
}

export function isPendingCashApprovalCita(cita: {
  estado?: string | null;
  metodo_pago?: string | null;
  wompi_transaction_id?: string | null;
}): boolean {
  if (cita.estado === 'PENDIENTE_APROBACION') return true;
  if (cita.estado === 'PENDIENTE_PAGO') {
    const metodo = String(cita.metodo_pago || '').toUpperCase();
    const tx = String(cita.wompi_transaction_id || '').toUpperCase();
    return metodo === 'EFECTIVO_PENDIENTE' || tx === CASH_PENDING_TX_MARKER;
  }
  return false;
}

export function isCompletedCita(cita: {
  estado?: string | null;
  wompi_transaction_id?: string | null;
}): boolean {
  const estado = String(cita?.estado || '').toUpperCase();
  if (estado === 'COMPLETADA') return true;
  if (estado !== 'CONFIRMADA') return false;
  const tx = String(cita?.wompi_transaction_id || '').toUpperCase();
  return tx === COMPLETED_TX_MARKER || tx.includes(`· ${COMPLETED_TX_MARKER}`) || tx.includes(`${COMPLETED_TX_MARKER} ·`) || tx.startsWith(`${COMPLETED_TX_MARKER}:`);
}

/**
 * Determina si una cita ya fue efectivamente pagada (online, manual confirmada o completada)
 * frente a citas aprobadas con pago en efectivo al asistir aún no cobradas ni completadas.
 */
export function isPrepaidCita(cita: {
  estado?: string | null;
  wompi_transaction_id?: string | null;
  monto_pagado?: number | null;
}): boolean {
  const estado = String(cita?.estado || '').toUpperCase();
  if (estado === 'REEMBOLSO_MANUAL_PENDIENTE' || estado === 'REEMBOLSADA') return true;
  if (typeof cita?.monto_pagado === 'number' && cita.monto_pagado > 0) return true;
  if (estado !== 'CONFIRMADA') return false;
  if (isCompletedCita(cita)) return true;
  const tx = String(cita?.wompi_transaction_id || '').trim().toUpperCase();
  if (tx.startsWith('EFECTIVO_APROBADO') || tx === 'NOTION-MANUAL') {
    return false;
  }
  return true;
}

export interface CitaMetaRow {
  cita_id: string;
  modalidad_pago: 'TOTAL' | 'ABONO_30' | 'EFECTIVO' | string;
  monto_online_esperado: number;
  monto_pagado: number;
  saldo_pendiente: number;
  metodo_saldo: string | null;
  combo_servicios_json: string | null;
  terminos_aceptados_at: string | null;
  reagendamientos: number;
  updated_at: string;
}

export interface FichaClientaRow {
  telefono: string;
  nombre: string;
  notas_tecnicas: string;
  alergias: string;
  tono_formula: string;
  preferencias: string;
  updated_at: string;
}

export interface BloqueoAgendaRow {
  id: string;
  fecha_inicio_iso: string;
  fecha_fin_iso: string;
  motivo: string;
  todo_el_dia: number;
  created_at: string;
}

export interface ServicioRow {
  id: number;
  categoria?: string;
  nombre: string;
  descripcion: string;
  duracion_minutos: number;
  precio_cop: number;
  activo: number;
}

export function isMaintenanceService(
  srv?: Pick<ServicioRow, 'categoria' | 'nombre'> | null
): boolean {
  if (!srv) return false;
  const cat = (srv.categoria || '').trim().toLowerCase();
  const nom = (srv.nombre || '').trim().toLowerCase();
  return cat === 'mantenimiento' || nom === 'mantenimiento';
}

export function isCustomService(
  srv?: Pick<ServicioRow, 'categoria' | 'nombre'> | null
): boolean {
  if (!srv) return false;
  const cat = (srv.categoria || '').trim().toLowerCase();
  const nom = (srv.nombre || '').trim().toLowerCase();
  return cat === 'personalizado' || nom === 'servicio personalizado' || nom === 'personalizado';
}

export interface CitaRow {
  id: string;
  cliente_nombre: string;
  cliente_telefono: string;
  servicio_id: number;
  fecha_hora_inicio: string;
  fecha_hora_fin: string;
  estado: EstadoCita;
  monto_total: number;
  monto_reembolso_80: number;
  wompi_reference: string | null;
  wompi_transaction_id: string | null;
  metodo_pago: string | null;
  recordatorio_24h: number;
  recordatorio_2h: number;
  created_at: string;
}

export interface CitaConServicioRow extends CitaRow {
  servicio_nombre: string;
  servicio_categoria?: string;
}

export interface ChatSesionRow {
  telefono: string;
  historial_json: string;
  updated_at: string;
}

export const NOMBRE_OFICIAL_NEGOCIO = 'Spa Superlook';

export const MODALIDAD_ATENCION_RESERVA =
  'Atención ÚNICAMENTE bajo reserva previa confirmada. No manejamos horario fijo de atención al público sin cita; la disponibilidad depende de los bloques libres en agenda.';

export const TEXTO_LEGAL_RETENCION_20 =
  'Política obligatoria de reserva y cancelación de Spa Superlook: Atendemos únicamente bajo reserva previa con pago anticipado del 100%. En caso de cancelación, se reembolsa el 80% del valor pagado y se retiene el 20% por gastos administrativos y reserva de agenda.';

export function formatCOP(valor: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(valor);
}

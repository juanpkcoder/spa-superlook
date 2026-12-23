import {
  CASH_APPROVAL_HOLD_MINUTES,
  CASH_PENDING_TX_MARKER,
  ChatSesionRow,
  CitaRow,
  ONLINE_PAYMENT_HOLD_MINUTES,
  UNPAID_AUTO_CANCEL_HOURS,
  UNPAID_EXPIRED_TX_MARKER,
} from '../types';

export type BusyBlockRow = Pick<
  CitaRow,
  'fecha_hora_inicio' | 'fecha_hora_fin' | 'estado' | 'wompi_transaction_id' | 'created_at'
>;

export const BUSINESS_OPEN_HOUR = 8;
export const BUSINESS_LAST_START_HOUR = 17;
export const BUSINESS_CLOSE_HOUR = 18;
export const SLOT_STEP_MINUTES = 30;
export const MIN_LEAD_MINUTES_TODAY = 15;
export const SCHEDULE_CONFIG_STORAGE_KEY = '__HORARIO_CONFIG__';

export interface ScheduleConfig {
  open_hhmm: string;
  last_start_hhmm: string;
  close_hhmm: string;
  openMinutes: number;
  lastStartMinutes: number;
  closeMinutes: number;
  updated_at?: string;
}

export function parseHhmmToMinutes(raw: string | undefined | null, fallbackMinutes: number): number {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallbackMinutes;
  }
  return hh * 60 + mm;
}

export function minutesToHhmm(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function getDefaultScheduleConfig(): ScheduleConfig {
  const openMinutes = BUSINESS_OPEN_HOUR * 60;
  const lastStartMinutes = BUSINESS_LAST_START_HOUR * 60;
  const closeMinutes = BUSINESS_CLOSE_HOUR * 60;
  return {
    open_hhmm: minutesToHhmm(openMinutes),
    last_start_hhmm: minutesToHhmm(lastStartMinutes),
    close_hhmm: minutesToHhmm(closeMinutes),
    openMinutes,
    lastStartMinutes,
    closeMinutes,
  };
}

export function normalizeScheduleConfig(raw?: {
  open_hhmm?: string;
  last_start_hhmm?: string;
  close_hhmm?: string;
  updated_at?: string;
}): ScheduleConfig {
  const def = getDefaultScheduleConfig();
  const openMinutes = Math.max(
    5 * 60,
    Math.min(20 * 60, parseHhmmToMinutes(raw?.open_hhmm, def.openMinutes))
  );
  const closeMinutes = Math.max(
    openMinutes + 60,
    Math.min(22 * 60, parseHhmmToMinutes(raw?.close_hhmm, def.closeMinutes))
  );
  const parsedLastStart = parseHhmmToMinutes(raw?.last_start_hhmm, Math.min(def.lastStartMinutes, closeMinutes));
  const lastStartMinutes = Math.max(openMinutes, Math.min(closeMinutes, parsedLastStart));
  return {
    open_hhmm: minutesToHhmm(openMinutes),
    last_start_hhmm: minutesToHhmm(lastStartMinutes),
    close_hhmm: minutesToHhmm(closeMinutes),
    openMinutes,
    lastStartMinutes,
    closeMinutes,
    ...(raw?.updated_at ? { updated_at: raw.updated_at } : {}),
  };
}

let cachedScheduleConfig: { value: ScheduleConfig; expiresAt: number } | null = null;

export function resetScheduleConfigCache(): void {
  cachedScheduleConfig = null;
}

export async function readScheduleConfig(db?: D1Database): Promise<ScheduleConfig> {
  if (!db) return getDefaultScheduleConfig();
  if (cachedScheduleConfig && Date.now() < cachedScheduleConfig.expiresAt) {
    return cachedScheduleConfig.value;
  }
  try {
    const row = await db
      .prepare('SELECT historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1')
      .bind(SCHEDULE_CONFIG_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json' | 'updated_at'>>();

    if (row?.historial_json) {
      const parsed = JSON.parse(row.historial_json) as {
        open_hhmm?: string;
        last_start_hhmm?: string;
        close_hhmm?: string;
      };
      const cfg = normalizeScheduleConfig({ ...parsed, updated_at: row.updated_at });
      cachedScheduleConfig = { value: cfg, expiresAt: Date.now() + 30_000 };
      return cfg;
    }
  } catch {
    // Fallback al horario por defecto
  }
  const def = getDefaultScheduleConfig();
  cachedScheduleConfig = { value: def, expiresAt: Date.now() + 30_000 };
  return def;
}

export async function saveScheduleConfig(
  db: D1Database,
  input: { open_hhmm?: string; last_start_hhmm?: string; close_hhmm?: string }
): Promise<{ ok: boolean; config?: ScheduleConfig; error?: string }> {
  const openRaw = String(input.open_hhmm || '').trim();
  const lastRaw = String(input.last_start_hhmm || '').trim();
  const closeRaw = String(input.close_hhmm || '').trim();

  if (!/^\d{2}:\d{2}$/.test(openRaw) || !/^\d{2}:\d{2}$/.test(lastRaw) || !/^\d{2}:\d{2}$/.test(closeRaw)) {
    return {
      ok: false,
      error: 'Usa formato de hora válido HH:MM (ej: apertura 08:00, última cita 17:00, cierre 18:00).',
    };
  }

  const openMinutes = parseHhmmToMinutes(openRaw, -1);
  const lastStartMinutes = parseHhmmToMinutes(lastRaw, -1);
  const closeMinutes = parseHhmmToMinutes(closeRaw, -1);

  if (openMinutes < 5 * 60 || closeMinutes > 22 * 60) {
    return { ok: false, error: 'El horario debe estar entre las 05:00 y las 22:00.' };
  }
  if (lastStartMinutes < openMinutes) {
    return { ok: false, error: 'La hora límite de agendamiento no puede ser menor a la hora de apertura.' };
  }
  if (closeMinutes < lastStartMinutes || closeMinutes - openMinutes < 60) {
    return {
      ok: false,
      error: 'La hora de cierre debe ser mayor o igual a la última hora de inicio (y al menos 1 hora después de apertura).',
    };
  }

  const nowIso = new Date().toISOString();
  const cfg = normalizeScheduleConfig({
    open_hhmm: openRaw,
    last_start_hhmm: lastRaw,
    close_hhmm: closeRaw,
    updated_at: nowIso,
  });

  await db
    .prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
    .bind(
      SCHEDULE_CONFIG_STORAGE_KEY,
      JSON.stringify({
        open_hhmm: cfg.open_hhmm,
        last_start_hhmm: cfg.last_start_hhmm,
        close_hhmm: cfg.close_hhmm,
      }),
      nowIso
    )
    .run();

  cachedScheduleConfig = { value: cfg, expiresAt: Date.now() + 30_000 };
  return { ok: true, config: cfg };
}

/**
 * Valida si una fecha/hora de inicio (ISO) y duración respetan el horario de atención
 * y la hora límite nocturna configurada por Mamá en Colombia (UTC-5).
 */
export function isWithinScheduleHours(
  fechaHoraInicioIso: string,
  duracionMinutos: number,
  scheduleCfg: ScheduleConfig = getDefaultScheduleConfig()
): { allowed: boolean; reason?: string } {
  const d = new Date(fechaHoraInicioIso);
  if (Number.isNaN(d.getTime())) {
    return { allowed: false, reason: 'Fecha y hora inválidas.' };
  }
  const bogota = new Date(d.getTime() - 5 * 60 * 60 * 1000);
  const startMinutes = bogota.getUTCHours() * 60 + bogota.getUTCMinutes();
  const safeDuration = Math.max(15, Number(duracionMinutos) || 60);
  const endMinutes = startMinutes + safeDuration;

  if (startMinutes < scheduleCfg.openMinutes) {
    return {
      allowed: false,
      reason: `Atendemos a partir de las ${scheduleCfg.open_hhmm}. Por favor elige una hora dentro del horario disponible.`,
    };
  }
  if (startMinutes > scheduleCfg.lastStartMinutes) {
    return {
      allowed: false,
      reason: `El horario límite para agendar nuevas citas es hasta las ${scheduleCfg.last_start_hhmm} (no se agendan turnos más tarde en la noche).`,
    };
  }
  if (endMinutes > scheduleCfg.closeMinutes) {
    return {
      allowed: false,
      reason: `Este servicio dura ${safeDuration} min y superaría la hora máxima de cierre (${scheduleCfg.close_hhmm}). Elige una hora un poco más temprano.`,
    };
  }
  return { allowed: true };
}

/**
 * Devuelve la fecha actual en Colombia (UTC-5) en formato YYYY-MM-DD.
 */
export function getTodayBogotaYmd(nowMs = Date.now()): string {
  return new Date(nowMs - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Convierte un ISO string a representación legible en hora Colombia (UTC-5).
 */
export function formatBogotaDateTimeReadable(isoString: string): string {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return isoString;
  const bogota = new Date(d.getTime() - 5 * 60 * 60 * 1000);
  const ymd = bogota.toISOString().slice(0, 10);
  const hhmm = bogota.toISOString().slice(11, 16);
  return `${ymd} ${hhmm} (Colombia)`;
}

/**
 * Calcula la ventana UTC exacta que cubre un día completo en Colombia (UTC-5),
 * con un pequeño margen de seguridad para citas que cruzan medianoche UTC.
 */
export function getBogotaDayUtcBounds(fechaYmd: string): { dayStartUtc: string; dayEndUtc: string } {
  const start = new Date(`${fechaYmd}T00:00:00-05:00`);
  if (Number.isNaN(start.getTime())) {
    return {
      dayStartUtc: `${fechaYmd}T00:00:00.000Z`,
      dayEndUtc: `${fechaYmd}T23:59:59.999Z`,
    };
  }
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
  return {
    dayStartUtc: start.toISOString(),
    dayEndUtc: end.toISOString(),
  };
}

/**
 * Consulta una ÚNICA vez los bloques ocupados activos en la fecha solicitada:
 * - CONFIRMADA: bloquea siempre
 * - PENDIENTE_APROBACION / solicitud efectivo pendiente: bloquea por 2 horas (120 min)
 * - PENDIENTE_PAGO (online): bloquea por 20 minutos
 */
export async function fetchBusyBlocksForDate(
  db: D1Database,
  fechaYmd: string
): Promise<BusyBlockRow[]> {
  const { dayStartUtc, dayEndUtc } = getBogotaDayUtcBounds(fechaYmd);
  const nowMs = Date.now();
  const cutoffOnlineIso = new Date(nowMs - ONLINE_PAYMENT_HOLD_MINUTES * 60 * 1000).toISOString();
  const cutoffCashIso = new Date(nowMs - CASH_APPROVAL_HOLD_MINUTES * 60 * 1000).toISOString();

  const { results } = await db
    .prepare(
      `SELECT fecha_hora_inicio, fecha_hora_fin, estado, wompi_transaction_id, created_at
       FROM citas
       WHERE fecha_hora_inicio <= ?1
         AND fecha_hora_fin >= ?2
         AND (
           estado = 'CONFIRMADA'
           OR (estado = 'PENDIENTE_APROBACION' AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND wompi_transaction_id = ?5 AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND COALESCE(wompi_transaction_id, '') != ?5 AND created_at > ?3)
         )
       ORDER BY fecha_hora_inicio ASC`
    )
    .bind(dayEndUtc, dayStartUtc, cutoffOnlineIso, cutoffCashIso, CASH_PENDING_TX_MARKER)
    .all<BusyBlockRow>();

  return results || [];
}

/**
 * Verifica si existe un solapamiento real contra citas activas antes de insertar una nueva reserva.
 */
export async function findBookingConflict(
  db: D1Database,
  fechaHoraInicioIso: string,
  fechaHoraFinIso: string
): Promise<Pick<CitaRow, 'id' | 'estado'> | null> {
  const nowMs = Date.now();
  const cutoffOnlineIso = new Date(nowMs - ONLINE_PAYMENT_HOLD_MINUTES * 60 * 1000).toISOString();
  const cutoffCashIso = new Date(nowMs - CASH_APPROVAL_HOLD_MINUTES * 60 * 1000).toISOString();

  const conflicto = await db
    .prepare(
      `SELECT id, estado FROM citas
       WHERE fecha_hora_inicio < ?1
         AND fecha_hora_fin > ?2
         AND (
           estado = 'CONFIRMADA'
           OR (estado = 'PENDIENTE_APROBACION' AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND wompi_transaction_id = ?5 AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND COALESCE(wompi_transaction_id, '') != ?5 AND created_at > ?3)
         )
       LIMIT 1`
    )
    .bind(
      fechaHoraFinIso,
      fechaHoraInicioIso,
      cutoffOnlineIso,
      cutoffCashIso,
      CASH_PENDING_TX_MARKER
    )
    .first<Pick<CitaRow, 'id' | 'estado'>>();

  return conflicto || null;
}

/**
 * Calcula en memoria (0 consultas adicionales) los horarios libres para una fecha y duración,
 * filtrando automáticamente horas pasadas cuando la fecha corresponde a hoy (hora Colombia)
 * y respetando el horario de apertura, última hora de inicio (límite nocturno) y cierre.
 */
export function computeAvailableSlotsFromBusy(
  fechaYmd: string,
  duracionMinutos: number,
  citasOcupadas: Array<Pick<CitaRow, 'fecha_hora_inicio' | 'fecha_hora_fin'>>,
  nowMs = Date.now(),
  scheduleCfg: ScheduleConfig = getDefaultScheduleConfig()
): string[] {
  const safeDuration = Math.max(15, Number(duracionMinutos) || 60);
  const todayBogota = getTodayBogotaYmd(nowMs);
  if (fechaYmd < todayBogota) {
    return [];
  }

  const minAllowedStartMs =
    fechaYmd === todayBogota ? nowMs + MIN_LEAD_MINUTES_TODAY * 60 * 1000 : 0;

  const busyIntervals = (citasOcupadas || [])
    .map((c) => ({
      start: new Date(c.fecha_hora_inicio).getTime(),
      end: new Date(c.fecha_hora_fin).getTime(),
    }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end));

  const bloquesDisponibles: string[] = [];

  for (
    let mins = scheduleCfg.openMinutes;
    mins <= scheduleCfg.lastStartMinutes && mins + safeDuration <= scheduleCfg.closeMinutes;
    mins += SLOT_STEP_MINUTES
  ) {
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    const slotStartMs = new Date(`${fechaYmd}T${hh}:${mm}:00-05:00`).getTime();
    if (!Number.isFinite(slotStartMs)) continue;
    if (minAllowedStartMs && slotStartMs < minAllowedStartMs) continue;

    const slotEndMs = slotStartMs + safeDuration * 60 * 1000;
    const hayCruce = busyIntervals.some((b) => slotStartMs < b.end && b.start < slotEndMs);

    if (!hayCruce) {
      bloquesDisponibles.push(`${hh}:${mm}`);
    }
  }

  return bloquesDisponibles;
}

/**
 * Atajo en una sola consulta para el Bot IA o verificaciones de disponibilidad.
 */
export async function calcularBloquesDisponiblesFast(
  db: D1Database,
  fechaYmd: string,
  duracionMinutos: number,
  scheduleCfg?: ScheduleConfig
): Promise<string[]> {
  const [busy, cfg] = await Promise.all([
    fetchBusyBlocksForDate(db, fechaYmd),
    scheduleCfg ? Promise.resolve(scheduleCfg) : readScheduleConfig(db),
  ]);
  return computeAvailableSlotsFromBusy(fechaYmd, duracionMinutos, busy, Date.now(), cfg);
}

let lastUnpaidCleanupAt = 0;

/**
 * Elimina automáticamente los turnos que llevan más de 6 horas en estado `PENDIENTE_PAGO`
 * sin haber recibido pago (excluyendo solicitudes de efectivo que esperan aprobación de Mamá),
 * manteniendo la agenda del día y la base de datos completamente limpias.
 */
export async function cancelExpiredUnpaidCitas(
  db: D1Database,
  options: { minIntervalMs?: number; nowMs?: number } = {}
): Promise<{ cancelledCount: number; cancelledIds: string[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const minIntervalMs = options.minIntervalMs ?? 0;

  if (minIntervalMs > 0 && lastUnpaidCleanupAt > 0 && nowMs - lastUnpaidCleanupAt < minIntervalMs) {
    return { cancelledCount: 0, cancelledIds: [] };
  }
  lastUnpaidCleanupAt = nowMs;

  const cutoffIso = new Date(nowMs - UNPAID_AUTO_CANCEL_HOURS * 60 * 60 * 1000).toISOString();

  const { results: expiredRows } = await db
    .prepare(
      `SELECT id FROM citas
       WHERE estado = 'PENDIENTE_PAGO'
         AND COALESCE(wompi_transaction_id, '') != ?1
         AND created_at <= ?2
       LIMIT 100`
    )
    .bind(CASH_PENDING_TX_MARKER, cutoffIso)
    .all<{ id: string }>();

  const expiredIds = (expiredRows || []).map((r) => r.id);
  if (expiredIds.length === 0) {
    return { cancelledCount: 0, cancelledIds: [] };
  }

  await db
    .prepare(
      `DELETE FROM citas
       WHERE estado = 'PENDIENTE_PAGO'
         AND COALESCE(wompi_transaction_id, '') != ?1
         AND created_at <= ?2`
    )
    .bind(CASH_PENDING_TX_MARKER, cutoffIso)
    .run();

  return {
    cancelledCount: expiredIds.length,
    cancelledIds: expiredIds,
  };
}

let lastCancelledPurgeAt = 0;

/**
 * Elimina automáticamente citas en estado CANCELADA o RECHAZADA para limpiar la agenda del día
 * (conservando siempre REEMBOLSO_MANUAL_PENDIENTE y REEMBOLSADA para control contable del 80%/20%).
 */
export async function purgeCancelledCitas(
  db: D1Database,
  options: { minIntervalMs?: number; nowMs?: number } = {}
): Promise<{ deletedCount: number; deletedIds: string[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const minIntervalMs = options.minIntervalMs ?? 0;

  if (minIntervalMs > 0 && lastCancelledPurgeAt > 0 && nowMs - lastCancelledPurgeAt < minIntervalMs) {
    return { deletedCount: 0, deletedIds: [] };
  }
  lastCancelledPurgeAt = nowMs;

  const { results: rows } = await db
    .prepare(
      `SELECT id FROM citas
       WHERE estado IN ('CANCELADA', 'RECHAZADA')
       LIMIT 200`
    )
    .all<{ id: string }>();

  const deletedIds = (rows || []).map((r) => r.id);
  if (deletedIds.length === 0) {
    return { deletedCount: 0, deletedIds: [] };
  }

  await db
    .prepare(`DELETE FROM citas WHERE estado IN ('CANCELADA', 'RECHAZADA')`)
    .run();

  return {
    deletedCount: deletedIds.length,
    deletedIds,
  };
}

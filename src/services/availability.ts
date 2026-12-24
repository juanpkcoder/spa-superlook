import {
  BloqueoAgendaRow,
  CASH_APPROVAL_HOLD_MINUTES,
  CASH_PENDING_TX_MARKER,
  ChatSesionRow,
  CitaRow,
  Env,
  ONLINE_PAYMENT_HOLD_MINUTES,
  UNPAID_AUTO_CANCEL_HOURS,
  UNPAID_EXPIRED_TX_MARKER,
} from '../types';
import { ensurePlatformTables } from './db-init';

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
  closed_weekdays: number[]; // 0=Dom .. 6=Sáb
  lunch_enabled: boolean;
  lunch_start_hhmm: string;
  lunch_end_hhmm: string;
  lunchStartMinutes: number;
  lunchEndMinutes: number;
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
  const lunchStartMinutes = 12 * 60 + 30;
  const lunchEndMinutes = 13 * 60 + 30;
  return {
    open_hhmm: minutesToHhmm(openMinutes),
    last_start_hhmm: minutesToHhmm(lastStartMinutes),
    close_hhmm: minutesToHhmm(closeMinutes),
    openMinutes,
    lastStartMinutes,
    closeMinutes,
    closed_weekdays: [],
    lunch_enabled: false,
    lunch_start_hhmm: minutesToHhmm(lunchStartMinutes),
    lunch_end_hhmm: minutesToHhmm(lunchEndMinutes),
    lunchStartMinutes,
    lunchEndMinutes,
  };
}

function normalizeClosedWeekdays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const set = new Set<number>();
  for (const item of raw) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n <= 6) {
      set.add(n);
    }
  }
  // Permitir al menos 1 día abierto para no bloquear toda la semana por accidente
  if (set.size >= 7) return [];
  return Array.from(set).sort((a, b) => a - b);
}

export function normalizeScheduleConfig(raw?: {
  open_hhmm?: string;
  last_start_hhmm?: string;
  close_hhmm?: string;
  closed_weekdays?: number[];
  lunch_enabled?: boolean;
  lunch_start_hhmm?: string;
  lunch_end_hhmm?: string;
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
  const parsedLastStart = parseHhmmToMinutes(
    raw?.last_start_hhmm,
    Math.min(def.lastStartMinutes, closeMinutes)
  );
  const lastStartMinutes = Math.max(openMinutes, Math.min(closeMinutes, parsedLastStart));
  const lunchStartMinutes = parseHhmmToMinutes(raw?.lunch_start_hhmm, def.lunchStartMinutes);
  const rawLunchEnd = parseHhmmToMinutes(raw?.lunch_end_hhmm, def.lunchEndMinutes);
  const lunchEndMinutes =
    rawLunchEnd > lunchStartMinutes ? rawLunchEnd : Math.min(22 * 60, lunchStartMinutes + 60);
  const lunchEnabled = Boolean(raw?.lunch_enabled) && lunchEndMinutes > lunchStartMinutes;
  const closedWeekdays = normalizeClosedWeekdays(raw?.closed_weekdays);

  return {
    open_hhmm: minutesToHhmm(openMinutes),
    last_start_hhmm: minutesToHhmm(lastStartMinutes),
    close_hhmm: minutesToHhmm(closeMinutes),
    openMinutes,
    lastStartMinutes,
    closeMinutes,
    closed_weekdays: closedWeekdays,
    lunch_enabled: lunchEnabled,
    lunch_start_hhmm: minutesToHhmm(lunchStartMinutes),
    lunch_end_hhmm: minutesToHhmm(lunchEndMinutes),
    lunchStartMinutes,
    lunchEndMinutes,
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
        closed_weekdays?: number[];
        lunch_enabled?: boolean;
        lunch_start_hhmm?: string;
        lunch_end_hhmm?: string;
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
  input: {
    open_hhmm?: string;
    last_start_hhmm?: string;
    close_hhmm?: string;
    closed_weekdays?: number[];
    lunch_enabled?: boolean;
    lunch_start_hhmm?: string;
    lunch_end_hhmm?: string;
  }
): Promise<{ ok: boolean; config?: ScheduleConfig; error?: string }> {
  const existing = await readScheduleConfig(db);
  const openRaw = String(input.open_hhmm ?? existing.open_hhmm).trim();
  const lastRaw = String(input.last_start_hhmm ?? existing.last_start_hhmm).trim();
  const closeRaw = String(input.close_hhmm ?? existing.close_hhmm).trim();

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

  const lunchEnabled =
    input.lunch_enabled !== undefined ? Boolean(input.lunch_enabled) : existing.lunch_enabled;
  const lunchStartRaw = String(input.lunch_start_hhmm ?? existing.lunch_start_hhmm).trim();
  const lunchEndRaw = String(input.lunch_end_hhmm ?? existing.lunch_end_hhmm).trim();
  if (lunchEnabled) {
    const ls = parseHhmmToMinutes(lunchStartRaw, -1);
    const le = parseHhmmToMinutes(lunchEndRaw, -1);
    if (ls < 0 || le < 0 || le <= ls) {
      return { ok: false, error: 'La hora de fin de almuerzo debe ser mayor a la hora de inicio.' };
    }
  }

  const closedWeekdays =
    input.closed_weekdays !== undefined
      ? normalizeClosedWeekdays(input.closed_weekdays)
      : existing.closed_weekdays;

  const nowIso = new Date().toISOString();
  const cfg = normalizeScheduleConfig({
    open_hhmm: openRaw,
    last_start_hhmm: lastRaw,
    close_hhmm: closeRaw,
    closed_weekdays: closedWeekdays,
    lunch_enabled: lunchEnabled,
    lunch_start_hhmm: lunchStartRaw,
    lunch_end_hhmm: lunchEndRaw,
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
        closed_weekdays: cfg.closed_weekdays,
        lunch_enabled: cfg.lunch_enabled,
        lunch_start_hhmm: cfg.lunch_start_hhmm,
        lunch_end_hhmm: cfg.lunch_end_hhmm,
      }),
      nowIso
    )
    .run();

  cachedScheduleConfig = { value: cfg, expiresAt: Date.now() + 30_000 };
  return { ok: true, config: cfg };
}

const WEEKDAY_NAMES_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

/**
 * Valida si una fecha/hora de inicio (ISO) y duración respetan el horario de atención,
 * días cerrados, hora de almuerzo y la hora límite nocturna en Colombia (UTC-5).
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
  const weekday = bogota.getUTCDay();
  if (scheduleCfg.closed_weekdays.includes(weekday)) {
    return {
      allowed: false,
      reason: `Los días ${WEEKDAY_NAMES_ES[weekday]} no atendemos en Spa Superlook. Elige otro día disponible.`,
    };
  }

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
  if (
    scheduleCfg.lunch_enabled &&
    startMinutes < scheduleCfg.lunchEndMinutes &&
    endMinutes > scheduleCfg.lunchStartMinutes
  ) {
    return {
      allowed: false,
      reason: `El horario de ${scheduleCfg.lunch_start_hhmm} a ${scheduleCfg.lunch_end_hhmm} está reservado para descanso/almuerzo.`,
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
 * - bloqueos_agenda (festivos, vacaciones, descansos)
 */
export async function fetchBusyBlocksForDate(
  db: D1Database,
  fechaYmd: string,
  envForInit?: Env
): Promise<BusyBlockRow[]> {
  const { dayStartUtc, dayEndUtc } = getBogotaDayUtcBounds(fechaYmd);
  const nowMs = Date.now();
  const cutoffOnlineIso = new Date(nowMs - ONLINE_PAYMENT_HOLD_MINUTES * 60 * 1000).toISOString();
  const cutoffCashIso = new Date(nowMs - CASH_APPROVAL_HOLD_MINUTES * 60 * 1000).toISOString();

  if (envForInit) {
    await ensurePlatformTables(envForInit).catch(() => {});
  }

  const [citasRes, blocksRes] = await Promise.all([
    db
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
      .all<BusyBlockRow>(),
    db
      .prepare(
        `SELECT fecha_inicio_iso, fecha_fin_iso, motivo, todo_el_dia, created_at
         FROM bloqueos_agenda
         WHERE fecha_inicio_iso <= ?1
           AND fecha_fin_iso >= ?2`
      )
      .bind(dayEndUtc, dayStartUtc)
      .all<Pick<BloqueoAgendaRow, 'fecha_inicio_iso' | 'fecha_fin_iso' | 'created_at'>>()
      .catch(() => ({ results: [] as Array<Pick<BloqueoAgendaRow, 'fecha_inicio_iso' | 'fecha_fin_iso' | 'created_at'>> })),
  ]);

  const blocksAsBusy: BusyBlockRow[] = (blocksRes.results || []).map((b) => ({
    fecha_hora_inicio: b.fecha_inicio_iso,
    fecha_hora_fin: b.fecha_fin_iso,
    estado: 'CONFIRMADA',
    wompi_transaction_id: 'BLOQUEO_AGENDA',
    created_at: b.created_at,
  }));

  return [...(citasRes.results || []), ...blocksAsBusy];
}

/**
 * Verifica si existe un solapamiento real contra citas activas o bloqueos de agenda
 * antes de insertar, aprobar o reagendar una reserva.
 */
export async function findBookingConflict(
  db: D1Database,
  fechaHoraInicioIso: string,
  fechaHoraFinIso: string,
  excludeCitaId?: string,
  envForInit?: Env
): Promise<Pick<CitaRow, 'id' | 'estado'> | null> {
  const nowMs = Date.now();
  const cutoffOnlineIso = new Date(nowMs - ONLINE_PAYMENT_HOLD_MINUTES * 60 * 1000).toISOString();
  const cutoffCashIso = new Date(nowMs - CASH_APPROVAL_HOLD_MINUTES * 60 * 1000).toISOString();

  if (envForInit) {
    await ensurePlatformTables(envForInit).catch(() => {});
  }

  const sql = excludeCitaId
    ? `SELECT id, estado FROM citas
       WHERE id != ?6
         AND fecha_hora_inicio < ?1
         AND fecha_hora_fin > ?2
         AND (
           estado = 'CONFIRMADA'
           OR (estado = 'PENDIENTE_APROBACION' AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND wompi_transaction_id = ?5 AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND COALESCE(wompi_transaction_id, '') != ?5 AND created_at > ?3)
         )
       LIMIT 1`
    : `SELECT id, estado FROM citas
       WHERE fecha_hora_inicio < ?1
         AND fecha_hora_fin > ?2
         AND (
           estado = 'CONFIRMADA'
           OR (estado = 'PENDIENTE_APROBACION' AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND wompi_transaction_id = ?5 AND created_at > ?4)
           OR (estado = 'PENDIENTE_PAGO' AND COALESCE(wompi_transaction_id, '') != ?5 AND created_at > ?3)
         )
       LIMIT 1`;

  const stmt = excludeCitaId
    ? db
        .prepare(sql)
        .bind(
          fechaHoraFinIso,
          fechaHoraInicioIso,
          cutoffOnlineIso,
          cutoffCashIso,
          CASH_PENDING_TX_MARKER,
          excludeCitaId
        )
    : db
        .prepare(sql)
        .bind(
          fechaHoraFinIso,
          fechaHoraInicioIso,
          cutoffOnlineIso,
          cutoffCashIso,
          CASH_PENDING_TX_MARKER
        );

  const [conflicto, bloqueo] = await Promise.all([
    stmt.first<Pick<CitaRow, 'id' | 'estado'>>(),
    db
      .prepare(
        `SELECT id, motivo FROM bloqueos_agenda
         WHERE fecha_inicio_iso < ?1
           AND fecha_fin_iso > ?2
         LIMIT 1`
      )
      .bind(fechaHoraFinIso, fechaHoraInicioIso)
      .first<{ id: string; motivo: string }>()
      .catch(() => null),
  ]);

  if (conflicto) return conflicto;
  if (bloqueo) return { id: bloqueo.id, estado: 'CONFIRMADA' };
  return null;
}

/**
 * Calcula en memoria (0 consultas adicionales) los horarios libres para una fecha y duración,
 * filtrando horas pasadas de hoy, días cerrados, hora de almuerzo, citas activas y bloqueos.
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

  const dayAnchor = new Date(`${fechaYmd}T12:00:00-05:00`);
  if (!Number.isNaN(dayAnchor.getTime())) {
    const bogotaWeekday = new Date(dayAnchor.getTime() - 5 * 60 * 60 * 1000).getUTCDay();
    if (scheduleCfg.closed_weekdays.includes(bogotaWeekday)) {
      return [];
    }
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
    if (
      scheduleCfg.lunch_enabled &&
      mins < scheduleCfg.lunchEndMinutes &&
      mins + safeDuration > scheduleCfg.lunchStartMinutes
    ) {
      continue;
    }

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

/**
 * CRUD de bloqueos manuales de agenda (festivos, vacaciones, tardes libres, almuerzos puntuales).
 */
export async function listAgendaBlocks(env: Env): Promise<BloqueoAgendaRow[]> {
  await ensurePlatformTables(env);
  const { results } = await env.DB.prepare(
    `SELECT id, fecha_inicio_iso, fecha_fin_iso, motivo, todo_el_dia, created_at
     FROM bloqueos_agenda
     ORDER BY fecha_inicio_iso ASC
     LIMIT 200`
  ).all<BloqueoAgendaRow>();
  return results || [];
}

export async function createAgendaBlock(
  env: Env,
  input: {
    fecha_inicio_ymd?: string;
    fecha_fin_ymd?: string;
    hora_inicio?: string;
    hora_fin?: string;
    todo_el_dia?: boolean;
    motivo?: string;
  }
): Promise<{ ok: boolean; bloqueo?: BloqueoAgendaRow; error?: string }> {
  await ensurePlatformTables(env);
  const startYmd = String(input.fecha_inicio_ymd || '').trim();
  const endYmd = String(input.fecha_fin_ymd || startYmd).trim();
  const todoElDia = input.todo_el_dia !== false;
  const motivo = String(input.motivo || 'Día / horario no disponible').trim().slice(0, 140);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(startYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(endYmd)) {
    return { ok: false, error: 'Selecciona fechas válidas (YYYY-MM-DD).' };
  }
  if (endYmd < startYmd) {
    return { ok: false, error: 'La fecha final no puede ser anterior a la inicial.' };
  }

  let startIso: string;
  let endIso: string;
  if (todoElDia) {
    const startD = new Date(`${startYmd}T00:00:00-05:00`);
    const endD = new Date(`${endYmd}T23:59:59-05:00`);
    if (Number.isNaN(startD.getTime()) || Number.isNaN(endD.getTime())) {
      return { ok: false, error: 'Fechas inválidas.' };
    }
    startIso = startD.toISOString();
    endIso = endD.toISOString();
  } else {
    const hIni = String(input.hora_inicio || '').trim();
    const hFin = String(input.hora_fin || '').trim();
    if (!/^\d{2}:\d{2}$/.test(hIni) || !/^\d{2}:\d{2}$/.test(hFin)) {
      return { ok: false, error: 'Indica hora de inicio y fin en formato HH:MM.' };
    }
    const startD = new Date(`${startYmd}T${hIni}:00-05:00`);
    const endD = new Date(`${endYmd}T${hFin}:00-05:00`);
    if (Number.isNaN(startD.getTime()) || Number.isNaN(endD.getTime()) || endD <= startD) {
      return { ok: false, error: 'La hora de fin debe ser posterior a la hora de inicio.' };
    }
    startIso = startD.toISOString();
    endIso = endD.toISOString();
  }

  const bloqueo: BloqueoAgendaRow = {
    id: `BLK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    fecha_inicio_iso: startIso,
    fecha_fin_iso: endIso,
    motivo: motivo || 'Horario bloqueado',
    todo_el_dia: todoElDia ? 1 : 0,
    created_at: new Date().toISOString(),
  };

  await env.DB.prepare(
    `INSERT INTO bloqueos_agenda (id, fecha_inicio_iso, fecha_fin_iso, motivo, todo_el_dia, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
  )
    .bind(
      bloqueo.id,
      bloqueo.fecha_inicio_iso,
      bloqueo.fecha_fin_iso,
      bloqueo.motivo,
      bloqueo.todo_el_dia,
      bloqueo.created_at
    )
    .run();

  return { ok: true, bloqueo };
}

export async function deleteAgendaBlock(
  env: Env,
  blockId: string
): Promise<{ ok: boolean; error?: string }> {
  await ensurePlatformTables(env);
  const cleanId = String(blockId || '').trim();
  if (!cleanId) return { ok: false, error: 'ID inválido.' };
  const res = await env.DB.prepare('DELETE FROM bloqueos_agenda WHERE id = ?1').bind(cleanId).run();
  if ((res.meta?.changes ?? 0) === 0) {
    return { ok: false, error: 'Bloqueo no encontrado.' };
  }
  return { ok: true };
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

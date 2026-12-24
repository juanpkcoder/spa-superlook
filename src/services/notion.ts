import {
  CASH_PENDING_TX_MARKER,
  ChatSesionRow,
  CitaConServicioRow,
  Env,
  EstadoCita,
  formatCOP,
  isCompletedCita,
  isPendingCashApprovalCita,
  isPrepaidCita,
  NOMBRE_OFICIAL_NEGOCIO,
  ServicioRow,
  TEXTO_LEGAL_RETENCION_20,
} from '../types';
import {
  buildClientCitaUrl,
  decryptSecretAtRest,
  encryptSecretAtRest,
  getDashboardSigningSecret,
  hmacSha256Hex,
  timingSafeEqualStr,
} from './security';
import { normalizeWhatsAppPhone, notifyAdminPhonesText, sendWhatsAppText } from './whatsapp';
import { formatBogotaDateTimeReadable, getTodayBogotaYmd } from './availability';

export const NOTION_SYNC_STORAGE_KEY = '__NOTION_SYNC__';
export const NOTION_CONFIG_STORAGE_KEY = '__NOTION_CONFIG__';
const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_API_VERSION = '2022-06-28';

interface StoredNotionConfig {
  token: string;
  databaseId: string;
  connectedAt: string;
}

export interface ResolvedNotionConfig {
  token: string;
  databaseId: string;
  source: 'db' | 'env' | 'none';
  connectedAt?: string;
}

interface NotionSyncState {
  citaToPage: Record<string, string>;
  pageToCita: Record<string, string>;
  citaHashes?: Record<string, string>;
  titlePropName?: string;
  datePropName?: string;
  propTypes?: Record<string, string>;
  lastPullAt?: number;
  lastError?: string;
  lastErrorAt?: number;
}

function computeCitaSyncHash(cita: CitaConServicioRow): string {
  return [
    cita.estado,
    cita.fecha_hora_inicio,
    cita.fecha_hora_fin,
    cita.monto_total,
    cita.metodo_pago || '',
    cita.wompi_transaction_id || '',
    cita.servicio_nombre || cita.servicio_id,
    cita.cliente_nombre || '',
  ].join('|');
}

export interface NotionSyncSummary {
  configured: boolean;
  pulledCreated: number;
  pulledUpdated: number;
  pulledApprovedCash: number;
  pulledRejectedCash: number;
  pushed: number;
  skipped?: boolean;
  error?: string;
}

/**
 * Extrae limpiamente el ID de 32 caracteres de una base de datos de Notion
 * aceptando tanto el ID directo (con o sin guiones) como la URL completa pegada desde Notion.
 */
export function extractNotionDatabaseId(rawInput: string): string {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) return '';

  // Quitar query string (?v=...) y hash (#...) para no confundir el view ID con el database ID
  const withoutQuery = trimmed.split('?')[0].split('#')[0];

  // Buscar UUID con guiones primero
  const dashedMatch = withoutQuery.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
  );
  if (dashedMatch) {
    return dashedMatch[1].toLowerCase();
  }

  // Buscar bloque de 32 hex seguidos (al final de la URL de Notion o pegado directo)
  const hexMatches = withoutQuery.match(/[0-9a-f]{32}/gi);
  if (hexMatches && hexMatches.length > 0) {
    return normalizeNotionId(hexMatches[hexMatches.length - 1].toLowerCase());
  }

  return normalizeNotionId(trimmed);
}

export function isNotionConfigured(env: Env): boolean {
  return Boolean((env.NOTION_TOKEN || '').trim() && (env.NOTION_DATABASE_ID || '').trim());
}

/**
 * Lee las credenciales activas de Notion (descifra AES-GCM si está cifrado en Supabase
 * y usa variables de entorno de Vercel/Wrangler como respaldo).
 */
export async function resolveNotionConfig(env: Env): Promise<ResolvedNotionConfig> {
  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        'SELECT historial_json FROM chat_sesiones WHERE telefono = ?1'
      )
        .bind(NOTION_CONFIG_STORAGE_KEY)
        .first<Pick<ChatSesionRow, 'historial_json'>>();

      if (row?.historial_json) {
        const parsed = JSON.parse(row.historial_json) as Partial<StoredNotionConfig>;
        const rawToken = (parsed.token || '').trim();
        const masterSecret = getDashboardSigningSecret(env);
        const token = rawToken.startsWith('enc:v1:')
          ? await decryptSecretAtRest(rawToken, masterSecret)
          : rawToken;
        const dbId = extractNotionDatabaseId(parsed.databaseId || '');
        if (token && dbId) {
          return {
            token,
            databaseId: dbId,
            source: 'db',
            connectedAt: parsed.connectedAt,
          };
        }
      }
    } catch {
      // Fallback a env vars
    }
  }

  const envToken = (env.NOTION_TOKEN || '').trim();
  const envDbId = extractNotionDatabaseId(env.NOTION_DATABASE_ID || '');
  if (envToken && envDbId) {
    return { token: envToken, databaseId: envDbId, source: 'env' };
  }

  return { token: '', databaseId: '', source: 'none' };
}

export async function saveNotionConfigInDb(
  db: D1Database,
  token: string,
  databaseId: string,
  encryptionSecret = ''
): Promise<void> {
  const cleanToken = token.trim();
  const storedToken = encryptionSecret
    ? await encryptSecretAtRest(cleanToken, encryptionSecret)
    : cleanToken;
  const payload: StoredNotionConfig = {
    token: storedToken,
    databaseId: extractNotionDatabaseId(databaseId),
    connectedAt: new Date().toISOString(),
  };
  await db
    .prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
    .bind(NOTION_CONFIG_STORAGE_KEY, JSON.stringify(payload), payload.connectedAt)
    .run();
  resetNotionMemoryThrottle();
}

export async function clearNotionConfigInDb(db: D1Database): Promise<void> {
  await db
    .prepare('DELETE FROM chat_sesiones WHERE telefono = ?1')
    .bind(NOTION_CONFIG_STORAGE_KEY)
    .run();
  resetNotionMemoryThrottle();
}

export async function getNotionConnectionStatus(env: Env): Promise<{
  connected: boolean;
  source: 'db' | 'env' | 'none';
  database_id_masked: string;
  connected_at: string | null;
  last_pull_at: number | null;
  synced_count: number;
  last_error: string | null;
  last_error_at: number | null;
}> {
  const cfg = await resolveNotionConfig(env);
  const syncState = env.DB ? await readNotionSyncState(env.DB) : { citaToPage: {}, pageToCita: {} };
  const masked =
    cfg.databaseId && cfg.databaseId.length >= 8
      ? `${cfg.databaseId.slice(0, 8)}...${cfg.databaseId.slice(-4)}`
      : '';
  return {
    connected: cfg.source !== 'none',
    source: cfg.source,
    database_id_masked: masked,
    connected_at: cfg.connectedAt || null,
    last_pull_at: syncState.lastPullAt || null,
    synced_count: Object.keys(syncState.citaToPage || {}).length,
    last_error: syncState.lastError || null,
    last_error_at: syncState.lastErrorAt || null,
  };
}

function normalizeNotionId(rawId: string): string {
  const clean = (rawId || '').trim().replace(/-/g, '');
  if (/^[0-9a-f]{32}$/i.test(clean)) {
    return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
  }
  return (rawId || '').trim();
}

function toBogotaOffsetIso(isoString: string): string {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return isoString;
  const bogota = new Date(d.getTime() - 5 * 60 * 60 * 1000);
  return `${bogota.toISOString().slice(0, 19)}-05:00`;
}

function normalizeTextForMatch(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function mapCitaEstadoToNotionLabel(cita: {
  estado?: string | null;
  metodo_pago?: string | null;
  wompi_transaction_id?: string | null;
}): string {
  if (isPendingCashApprovalCita(cita)) return 'Por aprobar (Efectivo)';
  switch (cita.estado) {
    case 'CONFIRMADA':
      return 'Confirmada';
    case 'PENDIENTE_PAGO':
      return 'Pendiente pago';
    case 'CANCELADA':
    case 'RECHAZADA':
      return 'Cancelada';
    case 'REEMBOLSO_MANUAL_PENDIENTE':
      return 'Reembolso pendiente';
    case 'REEMBOLSADA':
      return 'Reembolsada';
    default:
      return 'Pendiente pago';
  }
}

function mapNotionLabelToEstado(label: string): EstadoCita {
  const norm = normalizeTextForMatch(label);
  if (norm.includes('confirm')) return 'CONFIRMADA';
  if (norm.includes('aprobar') || norm.includes('solicitud')) return 'PENDIENTE_APROBACION';
  if (norm.includes('reembolso') && norm.includes('pendiente')) return 'REEMBOLSO_MANUAL_PENDIENTE';
  if (norm.includes('reembols')) return 'REEMBOLSADA';
  if (norm.includes('cancel') || norm.includes('rechaz')) return 'CANCELADA';
  if (norm.includes('pendiente')) return 'PENDIENTE_PAGO';
  return 'CONFIRMADA';
}

function mapMetodoPagoToNotionLabel(rawMetodo?: string | null): string {
  const m = String(rawMetodo || '').toUpperCase();
  if (m.includes('EFECTIVO')) return 'Efectivo';
  if (m === 'QR' || m === 'QR_BOLD') return 'QR';
  if (m === 'TRANSFERENCIA') return 'Transferencia';
  if (m === 'WOMPI') return 'Wompi';
  if (m === 'BOLD') return 'Bold';
  return m || 'Bold';
}

function mapNotionLabelToMetodoPago(label: string): string {
  const norm = normalizeTextForMatch(label);
  if (norm.includes('efectivo')) return 'EFECTIVO';
  if (norm.includes('qr')) return 'QR';
  if (norm.includes('transfer')) return 'TRANSFERENCIA';
  if (norm.includes('wompi')) return 'WOMPI';
  if (norm.includes('bold')) return 'BOLD';
  return 'EFECTIVO';
}

async function readNotionSyncState(db: D1Database): Promise<NotionSyncState> {
  try {
    const row = await db
      .prepare('SELECT historial_json FROM chat_sesiones WHERE telefono = ?1')
      .bind(NOTION_SYNC_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json'>>();

    if (!row?.historial_json) {
      return { citaToPage: {}, pageToCita: {}, lastPullAt: 0 };
    }
    const parsed = JSON.parse(row.historial_json) as Partial<NotionSyncState>;
    return {
      citaToPage: parsed.citaToPage && typeof parsed.citaToPage === 'object' ? parsed.citaToPage : {},
      pageToCita: parsed.pageToCita && typeof parsed.pageToCita === 'object' ? parsed.pageToCita : {},
      citaHashes: parsed.citaHashes && typeof parsed.citaHashes === 'object' ? parsed.citaHashes : {},
      titlePropName: typeof parsed.titlePropName === 'string' ? parsed.titlePropName : undefined,
      datePropName: typeof parsed.datePropName === 'string' ? parsed.datePropName : undefined,
      propTypes:
        parsed.propTypes && typeof parsed.propTypes === 'object' ? parsed.propTypes : undefined,
      lastPullAt: typeof parsed.lastPullAt === 'number' ? parsed.lastPullAt : 0,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
      lastErrorAt: typeof parsed.lastErrorAt === 'number' ? parsed.lastErrorAt : undefined,
    };
  } catch {
    return { citaToPage: {}, pageToCita: {}, citaHashes: {}, lastPullAt: 0 };
  }
}

async function saveNotionSyncState(db: D1Database, state: NotionSyncState): Promise<void> {
  // Limitar a las últimas 500 entradas para mantener ligero el JSON
  const entries = Object.entries(state.citaToPage);
  if (entries.length > 500) {
    const trimmed = entries.slice(entries.length - 500);
    const keepIds = new Set(trimmed.map(([cId]) => cId));
    state.citaToPage = Object.fromEntries(trimmed);
    state.pageToCita = Object.fromEntries(trimmed.map(([cId, pId]) => [pId, cId]));
    if (state.citaHashes) {
      state.citaHashes = Object.fromEntries(
        Object.entries(state.citaHashes).filter(([cId]) => keepIds.has(cId))
      );
    }
  }

  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
    .bind(NOTION_SYNC_STORAGE_KEY, JSON.stringify(state), nowIso)
    .run();
}

async function recordNotionError(db: D1Database | undefined, errorMsg: string): Promise<void> {
  if (!db) return;
  try {
    const st = await readNotionSyncState(db);
    st.lastError = String(errorMsg || 'Error desconocido en Notion').slice(0, 320);
    st.lastErrorAt = Date.now();
    await saveNotionSyncState(db, st);
  } catch {
    // No bloquear por registro de diagnóstico
  }
}

async function notionFetch<T = Record<string, unknown>>(
  token: string,
  path: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const cleanToken = (token || '').trim();
  if (!cleanToken) {
    return { ok: false, status: 0, error: 'Token de Notion no configurado' };
  }

  try {
    const res = await fetch(`${NOTION_API_BASE}${path}`, {
      method: options.method || 'GET',
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        'Notion-Version': NOTION_API_VERSION,
        'Content-Type': 'application/json',
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(options.timeoutMs || 7000),
    });

    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, status: res.status, error: errText.slice(0, 300) };
    }

    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : 'Error de red comunicando con Notion',
    };
  }
}

interface NotionSchemaInfo {
  titlePropName: string;
  datePropName: string;
  propTypes: Record<string, string>;
}

function extractPropTypesMap(
  rawProps?: Record<string, { id?: string; name?: string; type?: string }>
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!rawProps) return map;
  for (const [name, def] of Object.entries(rawProps)) {
    if (def?.type) map[name] = def.type;
  }
  return map;
}

/**
 * Inspecciona la base de datos de Notion y asegura que tenga todas las columnas
 * necesarias para la agenda de Mamá y Notion Calendar.
 */
export async function ensureNotionDatabaseSchema(
  env: Env,
  overrideCfg?: { token: string; databaseId: string }
): Promise<{
  ok: boolean;
  titlePropName: string;
  datePropName: string;
  propTypes?: Record<string, string>;
  databaseTitle?: string;
  error?: string;
}> {
  const cfg = overrideCfg
    ? { token: overrideCfg.token.trim(), databaseId: extractNotionDatabaseId(overrideCfg.databaseId) }
    : await resolveNotionConfig(env);

  if (!cfg.token || !cfg.databaseId) {
    return {
      ok: false,
      titlePropName: 'Cita',
      datePropName: 'Fecha',
      error: 'Notion no está conectado todavía.',
    };
  }

  const dbId = normalizeNotionId(cfg.databaseId);
  const getRes = await notionFetch<{
    title?: Array<{ plain_text?: string }>;
    properties?: Record<string, { id?: string; name?: string; type?: string }>;
  }>(cfg.token, `/databases/${dbId}`);

  if (!getRes.ok || !getRes.data?.properties) {
    const friendlyErr =
      getRes.status === 404
        ? 'No se encontró esa base de datos en Notion. Verifica que le diste acceso a tu integración (••• → Connections).'
        : getRes.status === 401
          ? 'El token de Notion es inválido o fue revocado.'
          : getRes.error || 'No se pudo leer la base de datos de Notion.';
    await recordNotionError(env.DB, friendlyErr);
    return {
      ok: false,
      titlePropName: 'Cita',
      datePropName: 'Fecha',
      error: friendlyErr,
    };
  }

  const existingProps = getRes.data.properties;
  const databaseTitle = (getRes.data.title || []).map((t) => t.plain_text || '').join('').trim();

  let titlePropName = 'Cita';
  for (const [propName, propDef] of Object.entries(existingProps)) {
    if (propDef?.type === 'title') {
      titlePropName = propName;
      break;
    }
  }

  // Reutilizar columna Fecha (o la columna date ya conectada a Notion Calendar, ej. "Date")
  let datePropName = '';
  if (existingProps.Fecha?.type === 'date') {
    datePropName = 'Fecha';
  } else {
    for (const [propName, propDef] of Object.entries(existingProps)) {
      if (propDef?.type === 'date') {
        datePropName = propName;
        break;
      }
    }
  }
  const needsFechaCreate = !datePropName;
  if (!datePropName) {
    datePropName = 'Fecha';
  }

  const desiredProps: Record<string, unknown> = {
    ...(needsFechaCreate ? { Fecha: { date: {} } } : {}),
    Estado: {
      select: {
        options: [
          { name: 'Confirmada', color: 'green' },
          { name: 'Por aprobar (Efectivo)', color: 'yellow' },
          { name: 'Pendiente pago', color: 'orange' },
          { name: 'Cancelada', color: 'gray' },
          { name: 'Reembolso pendiente', color: 'red' },
          { name: 'Reembolsada', color: 'blue' },
        ],
      },
    },
    Servicio: { rich_text: {} },
    Clienta: { rich_text: {} },
    WhatsApp: { phone_number: {} },
    'Chat WhatsApp': { url: {} },
    'Medio de Pago': {
      select: {
        options: [
          { name: 'Bold', color: 'pink' },
          { name: 'Wompi', color: 'purple' },
          { name: 'Efectivo', color: 'green' },
          { name: 'QR', color: 'blue' },
          { name: 'Transferencia', color: 'default' },
        ],
      },
    },
    'Valor COP': { number: { format: 'colombian_peso' } },
    Origen: {
      select: {
        options: [
          { name: 'Web', color: 'pink' },
          { name: 'WhatsApp Bot', color: 'green' },
          { name: 'Panel Mamá', color: 'blue' },
          { name: 'Manual Notion', color: 'purple' },
        ],
      },
    },
    'Código': { rich_text: {} },
    Notas: { rich_text: {} },
    'ID Sistema': { rich_text: {} },
  };

  const missingProps: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(desiredProps)) {
    if (!(key in existingProps)) {
      missingProps[key] = schema;
    }
  }

  let finalPropTypes = extractPropTypesMap(existingProps);

  if (Object.keys(missingProps).length > 0) {
    let patchRes = await notionFetch<{
      properties?: Record<string, { id?: string; name?: string; type?: string }>;
    }>(cfg.token, `/databases/${dbId}`, {
      method: 'PATCH',
      body: { properties: missingProps },
    });

    // Fallback si Notion rechaza el formato 'colombian_peso' en ciertas versiones
    if (!patchRes.ok && 'Valor COP' in missingProps) {
      const retryProps = {
        ...missingProps,
        'Valor COP': { number: { format: 'number_with_commas' } },
      };
      patchRes = await notionFetch<{
        properties?: Record<string, { id?: string; name?: string; type?: string }>;
      }>(cfg.token, `/databases/${dbId}`, {
        method: 'PATCH',
        body: { properties: retryProps },
      });
    }

    if (patchRes.ok && patchRes.data?.properties) {
      finalPropTypes = extractPropTypesMap(patchRes.data.properties);
    } else if (!patchRes.ok) {
      console.error('Error actualizando columnas en Notion:', patchRes.error);
      await recordNotionError(
        env.DB,
        `No se pudieron crear algunas columnas en Notion: ${patchRes.error || 'error desconocido'}`
      );
    }
  }

  if (env.DB) {
    const syncState = await readNotionSyncState(env.DB);
    syncState.titlePropName = titlePropName;
    syncState.datePropName = datePropName;
    syncState.propTypes = finalPropTypes;
    if (finalPropTypes[datePropName] === 'date') {
      delete syncState.lastError;
      delete syncState.lastErrorAt;
    }
    await saveNotionSyncState(env.DB, syncState);
  }

  return { ok: true, titlePropName, datePropName, propTypes: finalPropTypes, databaseTitle };
}

function buildNotionPropertiesForCita(
  cita: CitaConServicioRow,
  schema: NotionSchemaInfo,
  origen?: 'Web' | 'WhatsApp Bot' | 'Panel Mamá' | 'Manual Notion',
  notasExtra?: string
): Record<string, unknown> {
  const { titlePropName, datePropName, propTypes } = schema;
  const hasSchemaMap = Object.keys(propTypes || {}).length > 0;
  const getType = (name: string, fallback: string): string | null => {
    if (!hasSchemaMap) return fallback;
    return propTypes[name] || null;
  };

  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const cleanPhone = normalizeWhatsAppPhone(cita.cliente_telefono || '');
  const hasRealPhone = cleanPhone.length >= 10 && cleanPhone !== '0000000000';
  const waUrl = hasRealPhone ? `https://wa.me/${cleanPhone}` : null;
  const estadoLabel = mapCitaEstadoToNotionLabel(cita);
  const metodoLabel = mapMetodoPagoToNotionLabel(cita.metodo_pago);
  const titleText = `${cita.cliente_nombre} — ${servicioNombre}`.slice(0, 180);

  const props: Record<string, unknown> = {
    [titlePropName]: {
      title: [{ text: { content: titleText } }],
    },
  };

  const setTypedProp = (name: string, expectedType: string, value: string | number | null) => {
    const actualType = getType(name, expectedType);
    if (!actualType) return;
    if (actualType === 'select') {
      if (value) props[name] = { select: { name: String(value) } };
    } else if (actualType === 'rich_text') {
      props[name] = {
        rich_text: value ? [{ text: { content: String(value) } }] : [],
      };
    } else if (actualType === 'phone_number') {
      props[name] = { phone_number: value ? String(value) : null };
    } else if (actualType === 'url') {
      props[name] = { url: value ? String(value) : null };
    } else if (actualType === 'number') {
      const n = Number(value);
      props[name] = { number: Number.isFinite(n) ? n : null };
    }
    // Si el tipo real en Notion es incompatible (ej. formula/status personalizado), se omite para no causar HTTP 400
  };

  if (getType(datePropName, 'date') === 'date') {
    props[datePropName] = {
      date: {
        start: toBogotaOffsetIso(cita.fecha_hora_inicio),
        end: toBogotaOffsetIso(cita.fecha_hora_fin),
      },
    };
  }

  setTypedProp('Estado', 'select', estadoLabel);
  setTypedProp('Servicio', 'rich_text', servicioNombre.slice(0, 200));
  setTypedProp('Clienta', 'rich_text', (cita.cliente_nombre || '').slice(0, 200));
  setTypedProp('WhatsApp', 'phone_number', hasRealPhone ? `+${cleanPhone}` : null);
  setTypedProp('Chat WhatsApp', 'url', waUrl);
  setTypedProp('Medio de Pago', 'select', metodoLabel);
  setTypedProp('Valor COP', 'number', Number(cita.monto_total || 0));
  setTypedProp('Código', 'rich_text', String(cita.wompi_reference || cita.id.slice(0, 8)).slice(0, 100));
  setTypedProp('ID Sistema', 'rich_text', cita.id);

  if (origen) {
    setTypedProp('Origen', 'select', origen);
  }

  if (notasExtra && notasExtra.trim()) {
    setTypedProp('Notas', 'rich_text', notasExtra.trim().slice(0, 300));
  }

  return props;
}

function buildMinimalNotionPropertiesForCita(
  cita: CitaConServicioRow,
  schema: NotionSchemaInfo
): Record<string, unknown> {
  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const titleText = `${cita.cliente_nombre} — ${servicioNombre}`.slice(0, 180);
  const props: Record<string, unknown> = {
    [schema.titlePropName]: {
      title: [{ text: { content: titleText } }],
    },
  };
  if (!Object.keys(schema.propTypes).length || schema.propTypes[schema.datePropName] === 'date') {
    props[schema.datePropName] = {
      date: {
        start: toBogotaOffsetIso(cita.fecha_hora_inicio),
        end: toBogotaOffsetIso(cita.fecha_hora_fin),
      },
    };
  }
  if (schema.propTypes['ID Sistema'] === 'rich_text') {
    props['ID Sistema'] = { rich_text: [{ text: { content: cita.id } }] };
  }
  return props;
}

/**
 * Crea o actualiza una cita específica de Superlook en la base de datos de Notion de Mamá.
 */
export async function syncCitaToNotion(
  env: Env,
  citaOrId: CitaConServicioRow | string,
  origen?: 'Web' | 'WhatsApp Bot' | 'Panel Mamá' | 'Manual Notion',
  notasExtra?: string,
  options: { isNew?: boolean } = {}
): Promise<{ ok: boolean; pageId?: string; skipped?: boolean; error?: string }> {
  const cfg = await resolveNotionConfig(env);
  if (cfg.source === 'none') {
    return { ok: false, skipped: true };
  }

  try {
    let cita: CitaConServicioRow | null = null;
    if (typeof citaOrId === 'string') {
      cita = await env.DB.prepare(
        `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria
         FROM citas c
         LEFT JOIN servicios s ON s.id = c.servicio_id
         WHERE c.id = ?1`
      )
        .bind(citaOrId)
        .first<CitaConServicioRow>();
    } else {
      cita = citaOrId;
    }

    if (!cita) {
      return { ok: false, error: 'Cita no encontrada para sincronizar con Notion' };
    }

    // Las citas completadas se limpian de Notion y permanecen únicamente como registro histórico
    if (isCompletedCita(cita)) {
      return { ok: true, skipped: true };
    }

    // Las citas canceladas, rechazadas o reembolsadas se eliminan/archivan automáticamente de Notion para limpiar la agenda del día
    if (
      cita.estado === 'CANCELADA' ||
      cita.estado === 'RECHAZADA' ||
      cita.estado === 'REEMBOLSADA'
    ) {
      const archivedRes = await archiveCitaFromNotion(env, cita.id);
      return {
        ok: archivedRes.ok,
        pageId: archivedRes.pageId,
        skipped: !archivedRes.archived,
        error: archivedRes.error,
      };
    }

    const dbId = normalizeNotionId(cfg.databaseId);
    let syncState = await readNotionSyncState(env.DB);
    let schema: NotionSchemaInfo = {
      titlePropName: syncState.titlePropName || '',
      datePropName: syncState.datePropName || '',
      propTypes: syncState.propTypes || {},
    };

    if (!schema.titlePropName || !schema.datePropName || Object.keys(schema.propTypes).length === 0) {
      const schemaRes = await ensureNotionDatabaseSchema(env, cfg);
      if (!schemaRes.ok) {
        return { ok: false, error: schemaRes.error };
      }
      schema = {
        titlePropName: schemaRes.titlePropName || 'Cita',
        datePropName: schemaRes.datePropName || 'Fecha',
        propTypes: schemaRes.propTypes || {},
      };
      syncState = await readNotionSyncState(env.DB);
    }

    let pageId = syncState.citaToPage[cita.id];
    const currentHash = computeCitaSyncHash(cita);
    if (!syncState.citaHashes) syncState.citaHashes = {};

    // Omitir PATCH redundante si la cita ya existe en Notion y su estado/fecha/monto no cambió
    if (pageId && !options.isNew && syncState.citaHashes[cita.id] === currentHash) {
      return { ok: true, pageId, skipped: true };
    }

    // Solo buscar en Notion por "ID Sistema" si NO es una cita recién creada y la columna existe
    if (!pageId && !options.isNew && schema.propTypes['ID Sistema'] === 'rich_text') {
      const lookupRes = await notionFetch<{ results?: Array<{ id: string }> }>(
        cfg.token,
        `/databases/${dbId}/query`,
        {
          method: 'POST',
          body: {
            filter: {
              property: 'ID Sistema',
              rich_text: { equals: cita.id },
            },
            page_size: 1,
          },
        }
      );
      if (lookupRes.ok && lookupRes.data?.results?.[0]?.id) {
        pageId = lookupRes.data.results[0].id;
      }
    }

    let properties = buildNotionPropertiesForCita(cita, schema, origen, notasExtra);

    if (pageId) {
      const updateRes = await notionFetch<{ id: string }>(cfg.token, `/pages/${pageId}`, {
        method: 'PATCH',
        body: { properties },
      });

      if (updateRes.ok) {
        syncState.citaToPage[cita.id] = pageId;
        syncState.pageToCita[pageId] = cita.id;
        syncState.citaHashes[cita.id] = currentHash;
        delete syncState.lastError;
        delete syncState.lastErrorAt;
        await saveNotionSyncState(env.DB, syncState);
        return { ok: true, pageId };
      }

      // Si hubo HTTP 400 (posible cambio de columnas en Notion), refrescar esquema y reintentar PATCH
      if (updateRes.status === 400) {
        const refreshed = await ensureNotionDatabaseSchema(env, cfg);
        if (refreshed.ok) {
          schema = {
            titlePropName: refreshed.titlePropName,
            datePropName: refreshed.datePropName,
            propTypes: refreshed.propTypes || {},
          };
          properties = buildNotionPropertiesForCita(cita, schema, origen, notasExtra);
          const retryUpdate = await notionFetch<{ id: string }>(cfg.token, `/pages/${pageId}`, {
            method: 'PATCH',
            body: { properties },
          });
          if (retryUpdate.ok) {
            syncState = await readNotionSyncState(env.DB);
            syncState.citaToPage[cita.id] = pageId;
            syncState.pageToCita[pageId] = cita.id;
            if (!syncState.citaHashes) syncState.citaHashes = {};
            syncState.citaHashes[cita.id] = currentHash;
            delete syncState.lastError;
            delete syncState.lastErrorAt;
            await saveNotionSyncState(env.DB, syncState);
            return { ok: true, pageId };
          }
        }
      }

      // Si la página fue archivada/eliminada en Notion (404/400), recrearla si sigue activa
      if (updateRes.status !== 404 && updateRes.status !== 400) {
        await recordNotionError(env.DB, updateRes.error || 'Error actualizando cita en Notion');
        return { ok: false, error: updateRes.error };
      }
    }

    let createRes = await notionFetch<{ id: string }>(cfg.token, '/pages', {
      method: 'POST',
      body: {
        parent: { database_id: dbId },
        properties,
      },
    });

    // Si Notion devuelve 400 por diferencia de columnas, re-inspeccionar esquema y reintentar
    if (!createRes.ok && createRes.status === 400) {
      const refreshed = await ensureNotionDatabaseSchema(env, cfg);
      if (refreshed.ok) {
        schema = {
          titlePropName: refreshed.titlePropName,
          datePropName: refreshed.datePropName,
          propTypes: refreshed.propTypes || {},
        };
        properties = buildNotionPropertiesForCita(cita, schema, origen, notasExtra);
        createRes = await notionFetch<{ id: string }>(cfg.token, '/pages', {
          method: 'POST',
          body: {
            parent: { database_id: dbId },
            properties,
          },
        });
      }

      // Último respaldo seguro: enviar solo Título + Fecha (+ ID Sistema) para que SIEMPRE aparezca en Notion Calendar
      if (!createRes.ok && createRes.status === 400) {
        createRes = await notionFetch<{ id: string }>(cfg.token, '/pages', {
          method: 'POST',
          body: {
            parent: { database_id: dbId },
            properties: buildMinimalNotionPropertiesForCita(cita, schema),
          },
        });
      }
    }

    if (!createRes.ok || !createRes.data?.id) {
      const errMsg = createRes.error || 'No se pudo crear la página en Notion';
      console.error('Error creando página en Notion:', errMsg);
      await recordNotionError(env.DB, errMsg);
      return { ok: false, error: errMsg };
    }

    const createdPageId = createRes.data.id;
    syncState = await readNotionSyncState(env.DB);
    syncState.citaToPage[cita.id] = createdPageId;
    syncState.pageToCita[createdPageId] = cita.id;
    if (!syncState.citaHashes) syncState.citaHashes = {};
    syncState.citaHashes[cita.id] = currentHash;
    syncState.titlePropName = schema.titlePropName;
    syncState.datePropName = schema.datePropName;
    syncState.propTypes = schema.propTypes;
    delete syncState.lastError;
    delete syncState.lastErrorAt;
    await saveNotionSyncState(env.DB, syncState);

    return { ok: true, pageId: createdPageId };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Error inesperado en Notion';
    console.error('syncCitaToNotion unexpected error:', errMsg);
    await recordNotionError(env.DB, errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Archiva (limpia) una cita de la base de datos y calendario de Notion cuando Mamá
 * la marca como COMPLETADA en el panel interno, dejando únicamente el registro histórico en BD.
 */
export async function archiveCitaFromNotion(
  env: Env,
  citaId: string
): Promise<{ ok: boolean; archived: boolean; skipped?: boolean; pageId?: string; error?: string }> {
  const cfg = await resolveNotionConfig(env);
  if (cfg.source === 'none') {
    return { ok: true, archived: false, skipped: true };
  }

  try {
    const dbId = normalizeNotionId(cfg.databaseId);
    const syncState = await readNotionSyncState(env.DB);
    let pageId = syncState.citaToPage[citaId];

    if (!pageId && (!syncState.propTypes || syncState.propTypes['ID Sistema'] === 'rich_text')) {
      const lookupRes = await notionFetch<{ results?: Array<{ id: string }> }>(
        cfg.token,
        `/databases/${dbId}/query`,
        {
          method: 'POST',
          body: {
            filter: {
              property: 'ID Sistema',
              rich_text: { equals: citaId },
            },
            page_size: 1,
          },
        }
      );
      if (lookupRes.ok && lookupRes.data?.results?.[0]?.id) {
        pageId = lookupRes.data.results[0].id;
      }
    }

    if (!pageId) {
      return { ok: true, archived: false };
    }

    const archiveRes = await notionFetch<{ id: string }>(cfg.token, `/pages/${pageId}`, {
      method: 'PATCH',
      body: { archived: true },
    });

    if (!archiveRes.ok && archiveRes.status !== 404) {
      const errMsg = archiveRes.error || 'No se pudo limpiar la cita en Notion';
      await recordNotionError(env.DB, errMsg);
      return { ok: false, archived: false, pageId, error: errMsg };
    }

    delete syncState.citaToPage[citaId];
    delete syncState.pageToCita[pageId];
    await saveNotionSyncState(env.DB, syncState);

    return { ok: true, archived: true, pageId };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Error archivando cita en Notion';
    await recordNotionError(env.DB, errMsg);
    return { ok: false, archived: false, error: errMsg };
  }
}

interface NotionPageObject {
  id: string;
  archived?: boolean;
  in_trash?: boolean;
  last_edited_time?: string;
  properties?: Record<string, Record<string, unknown>>;
}

function readNotionPlainText(prop: Record<string, unknown> | undefined): string {
  if (!prop) return '';
  if (prop.type === 'title' && Array.isArray(prop.title)) {
    return prop.title
      .map((t: { plain_text?: string }) => t?.plain_text || '')
      .join('')
      .trim();
  }
  if (prop.type === 'rich_text' && Array.isArray(prop.rich_text)) {
    return prop.rich_text
      .map((t: { plain_text?: string }) => t?.plain_text || '')
      .join('')
      .trim();
  }
  if (prop.type === 'select' && prop.select && typeof prop.select === 'object') {
    return String((prop.select as { name?: string }).name || '').trim();
  }
  if (prop.type === 'status' && prop.status && typeof prop.status === 'object') {
    return String((prop.status as { name?: string }).name || '').trim();
  }
  if (prop.type === 'phone_number') {
    return String(prop.phone_number || '').trim();
  }
  if (prop.type === 'url') {
    return String(prop.url || '').trim();
  }
  return '';
}

function readNotionNumber(prop: Record<string, unknown> | undefined): number | null {
  if (!prop || prop.type !== 'number') return null;
  const val = Number(prop.number);
  return Number.isFinite(val) && val > 0 ? Math.round(val) : null;
}

function readNotionDateRange(
  prop: Record<string, unknown> | undefined
): { start: string; end?: string } | null {
  if (!prop || prop.type !== 'date' || !prop.date || typeof prop.date !== 'object') return null;
  const dateObj = prop.date as { start?: string; end?: string | null };
  if (!dateObj.start) return null;
  return {
    start: dateObj.start,
    end: dateObj.end || undefined,
  };
}

function parseNotionDateToIso(raw: string, fallbackEndHour?: number): Date | null {
  if (!raw) return null;
  // Si Mamá puso solo fecha sin hora (YYYY-MM-DD), asumir 09:00 hora Colombia
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const hh = String(fallbackEndHour ?? 9).padStart(2, '0');
    const d = new Date(`${raw}T${hh}:00:00-05:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function matchServicioByName(servicios: ServicioRow[], rawName: string): ServicioRow | null {
  if (!servicios.length) return null;
  const needle = normalizeTextForMatch(rawName);
  if (!needle) return servicios[0];

  // 1. Match exacto o contenido directo
  const exact = servicios.find((s) => normalizeTextForMatch(s.nombre) === needle);
  if (exact) return exact;

  const partial = servicios.find(
    (s) =>
      normalizeTextForMatch(s.nombre).includes(needle) ||
      needle.includes(normalizeTextForMatch(s.nombre))
  );
  if (partial) return partial;

  // 2. Match por palabras clave
  const tokens = needle.split(/[\s\-–—,/]+/).filter((t) => t.length >= 4);
  let best: ServicioRow | null = null;
  let bestScore = 0;
  for (const srv of servicios) {
    const hay = normalizeTextForMatch(`${srv.categoria || ''} ${srv.nombre}`);
    let score = 0;
    for (const tk of tokens) {
      if (hay.includes(tk)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = srv;
    }
  }
  return best || servicios[0];
}

let lastMemoryNotionPullAt = 0;
let passiveNotionPullInFlight: Promise<NotionSyncSummary> | null = null;

export function resetNotionMemoryThrottle(): void {
  lastMemoryNotionPullAt = 0;
}

/**
 * Sincronización bidireccional:
 * 1. Trae citas creadas manualmente por Mamá en Notion (o editadas/aprobadas/reagendadas en Notion)
 *    hacia Supabase para mantener la disponibilidad web y WhatsApp 100% real.
 * 2. Opcionalmente empuja citas recientes/futuras de Supabase que falten en Notion.
 */
export async function syncNotionBidirectional(
  env: Env,
  options: { minIntervalMs?: number; includePush?: boolean } = {}
): Promise<NotionSyncSummary> {
  const minInterval = options.minIntervalMs ?? 0;

  // En consultas pasivas (ej. GET /api/disponibilidad bajo picos de clientas),
  // evitar 2 consultas extra a Supabase + llamadas duplicadas a Notion dentro del intervalo activo.
  if (minInterval > 0 && !options.includePush) {
    if (lastMemoryNotionPullAt > 0 && Date.now() - lastMemoryNotionPullAt < minInterval) {
      return {
        configured: true,
        pulledCreated: 0,
        pulledUpdated: 0,
        pulledApprovedCash: 0,
        pulledRejectedCash: 0,
        pushed: 0,
        skipped: true,
      };
    }
    if (passiveNotionPullInFlight) {
      return passiveNotionPullInFlight;
    }
    const runPassive = executeSyncNotionBidirectional(env, options).finally(() => {
      passiveNotionPullInFlight = null;
    });
    passiveNotionPullInFlight = runPassive;
    return runPassive;
  }

  return executeSyncNotionBidirectional(env, options);
}

async function executeSyncNotionBidirectional(
  env: Env,
  options: { minIntervalMs?: number; includePush?: boolean } = {}
): Promise<NotionSyncSummary> {
  const cfg = await resolveNotionConfig(env);
  if (cfg.source === 'none') {
    lastMemoryNotionPullAt = Date.now();
    return {
      configured: false,
      pulledCreated: 0,
      pulledUpdated: 0,
      pulledApprovedCash: 0,
      pulledRejectedCash: 0,
      pushed: 0,
      skipped: true,
    };
  }

  const syncState = await readNotionSyncState(env.DB);
  const minInterval = options.minIntervalMs ?? 0;
  if (minInterval > 0 && syncState.lastPullAt && Date.now() - syncState.lastPullAt < minInterval) {
    lastMemoryNotionPullAt = syncState.lastPullAt;
    return {
      configured: true,
      pulledCreated: 0,
      pulledUpdated: 0,
      pulledApprovedCash: 0,
      pulledRejectedCash: 0,
      pushed: 0,
      skipped: true,
    };
  }

  lastMemoryNotionPullAt = Date.now();

  const dbId = normalizeNotionId(cfg.databaseId);
  let titlePropName = syncState.titlePropName || '';
  let datePropName = syncState.datePropName || '';
  let propTypes = syncState.propTypes || {};

  if (!titlePropName || !datePropName || Object.keys(propTypes).length === 0) {
    const schemaRes = await ensureNotionDatabaseSchema(env, cfg);
    if (!schemaRes.ok) {
      return {
        configured: true,
        pulledCreated: 0,
        pulledUpdated: 0,
        pulledApprovedCash: 0,
        pulledRejectedCash: 0,
        pushed: 0,
        error: schemaRes.error,
      };
    }
    titlePropName = schemaRes.titlePropName;
    datePropName = schemaRes.datePropName;
    propTypes = schemaRes.propTypes || {};
  }

    const yesterdayYmd = getTodayBogotaYmd(Date.now() - 24 * 60 * 60 * 1000);
  const runNotionQuery = (colName: string) =>
    notionFetch<{ results?: NotionPageObject[]; has_more?: boolean }>(
      cfg.token,
      `/databases/${dbId}/query`,
      {
        method: 'POST',
        body: {
          filter: {
            property: colName,
            date: { on_or_after: yesterdayYmd },
          },
          sorts: [{ property: colName, direction: 'ascending' }],
          page_size: 100,
        },
      }
    );

  let queryRes = await runNotionQuery(datePropName);

  // Si la columna de fecha fue renombrada en Notion, re-detectar esquema y reintentar una vez
  if (!queryRes.ok && queryRes.status === 400) {
    const refreshed = await ensureNotionDatabaseSchema(env, cfg);
    if (refreshed.ok) {
      titlePropName = refreshed.titlePropName;
      datePropName = refreshed.datePropName;
      propTypes = refreshed.propTypes || {};
      queryRes = await runNotionQuery(datePropName);
    }
  }

  if (!queryRes.ok) {
    await recordNotionError(env.DB, queryRes.error || 'Error consultando base de datos de Notion');
    return {
      configured: true,
      pulledCreated: 0,
      pulledUpdated: 0,
      pulledApprovedCash: 0,
      pulledRejectedCash: 0,
      pushed: 0,
      error: queryRes.error,
    };
  }

  const pages = queryRes.data?.results || [];
  const returnedPageIds = new Set(pages.map((p) => p.id));
  const { results: servicios } = await env.DB.prepare(
    'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios ORDER BY activo DESC, id ASC'
  ).all<ServicioRow>();
  const serviciosList = servicios || [];

  let pulledCreated = 0;
  let pulledUpdated = 0;
  let pulledApprovedCash = 0;
  let pulledRejectedCash = 0;

  for (const page of pages) {
    const props = page.properties || {};
    const dateRange = readNotionDateRange(props[datePropName] || props.Fecha || props.Date);
    const startDate = dateRange ? parseNotionDateToIso(dateRange.start) : null;
    if (!startDate) continue;

    const existingIdFromProp = readNotionPlainText(props['ID Sistema']);
    const mappedCitaId = existingIdFromProp || syncState.pageToCita[page.id] || '';
    const titleRaw = readNotionPlainText(props[titlePropName]) || 'Cita Manual';
    const clientaProp = readNotionPlainText(props.Clienta);
    const servicioProp = readNotionPlainText(props.Servicio);
    const whatsappProp = readNotionPlainText(props.WhatsApp);
    const estadoProp = readNotionPlainText(props.Estado);
    const metodoProp = readNotionPlainText(props['Medio de Pago']);
    const valorProp = readNotionNumber(props['Valor COP']);

    // Inferir nombre y servicio si Mamá solo escribió el título (ej: "Laura - Manicure")
    const titleParts = titleRaw.split(/\s*[—–-]\s*/);
    const clienteNombre = (clientaProp || titleParts[0] || 'Clienta Agenda').trim();
    const servicioHint = (servicioProp || titleParts.slice(1).join(' ') || titleRaw).trim();
    const matchedSrv = matchServicioByName(serviciosList, servicioHint);
    const duracionMin = matchedSrv?.duracion_minutos || 60;

    let endDate = dateRange?.end ? parseNotionDateToIso(dateRange.end) : null;
    if (!endDate || endDate.getTime() <= startDate.getTime()) {
      endDate = new Date(startDate.getTime() + duracionMin * 60 * 1000);
    }

    const startIso = startDate.toISOString();
    const endIso = endDate.toISOString();
    const notionEstado: EstadoCita =
      page.archived || page.in_trash ? 'CANCELADA' : mapNotionLabelToEstado(estadoProp);

    if (mappedCitaId) {
      // Cita existente: verificar si Mamá aprobó/rechazó/canceló/reagendó desde Notion
      const existingCita = await env.DB.prepare(
        `SELECT c.*, s.nombre AS servicio_nombre
         FROM citas c
         LEFT JOIN servicios s ON s.id = c.servicio_id
         WHERE c.id = ?1`
      )
        .bind(mappedCitaId)
        .first<CitaConServicioRow>();

      if (existingCita) {
        // Si la cita ya fue marcada COMPLETADA por Mamá, jamás revertirla ni cancelarla por haber sido archivada en Notion
        if (isCompletedCita(existingCita)) {
          delete syncState.citaToPage[existingCita.id];
          delete syncState.pageToCita[page.id];
          if (syncState.citaHashes) delete syncState.citaHashes[existingCita.id];
          continue;
        }

        syncState.citaToPage[existingCita.id] = page.id;
        syncState.pageToCita[page.id] = existingCita.id;

        const wasPendingCash = isPendingCashApprovalCita(existingCita);
        const startChanged =
          Math.abs(new Date(existingCita.fecha_hora_inicio).getTime() - startDate.getTime()) > 60_000;
        const endChanged =
          Math.abs(new Date(existingCita.fecha_hora_fin).getTime() - endDate.getTime()) > 60_000;

        // Caso A: Mamá aprobó desde Notion una solicitud de pago en efectivo
        if (wasPendingCash && notionEstado === 'CONFIRMADA') {
          await env.DB.prepare(
            `UPDATE citas
             SET estado = 'CONFIRMADA',
                 metodo_pago = 'EFECTIVO',
                 wompi_transaction_id = 'EFECTIVO_APROBADO_NOTION',
                 fecha_hora_inicio = ?1,
                 fecha_hora_fin = ?2
             WHERE id = ?3`
          )
            .bind(startIso, endIso, existingCita.id)
            .run();

          pulledApprovedCash++;

          const cleanPhone = normalizeWhatsAppPhone(existingCita.cliente_telefono || '');
          if (cleanPhone && cleanPhone !== '0000000000') {
            const { url: manageUrl } = await buildClientCitaUrl(env, existingCita.id);
            const srvName = existingCita.servicio_nombre || `Servicio #${existingCita.servicio_id}`;
            await sendWhatsAppText(
              env,
              cleanPhone,
              `✅ *¡Tu solicitud de pago en efectivo fue ACEPTADA en ${NOMBRE_OFICIAL_NEGOCIO}!* 🌸\n\n` +
                `Hola *${existingCita.cliente_nombre}*, nuestra especialista confirmó tu cita:\n` +
                `• *Servicio:* ${srvName}\n` +
                `• *Fecha/Hora:* ${formatBogotaDateTimeReadable(startIso)}\n` +
                `• *Valor a pagar en efectivo en tu cita:* ${formatCOP(existingCita.monto_total)}\n` +
                `• *Ubicación:* Transversal 86A #83A-30\n` +
                `• *Tu ticket privado:* ${manageUrl}\n\n` +
                `¡Te esperamos con mucho cariño! ✨`
            ).catch(() => {});
          }
          continue;
        }

        // Caso B: Mamá rechazó desde Notion una solicitud de pago en efectivo -> eliminar para limpiar agenda
        if (wasPendingCash && notionEstado === 'CANCELADA') {
          await env.DB.prepare('DELETE FROM citas WHERE id = ?1').bind(existingCita.id).run();
          delete syncState.citaToPage[existingCita.id];
          delete syncState.pageToCita[page.id];
          if (syncState.citaHashes) delete syncState.citaHashes[existingCita.id];
          if (!page.archived && !page.in_trash) {
            await notionFetch(cfg.token, `/pages/${page.id}`, {
              method: 'PATCH',
              body: { archived: true },
            }).catch(() => {});
          }

          pulledRejectedCash++;

          const cleanPhone = normalizeWhatsAppPhone(existingCita.cliente_telefono || '');
          if (cleanPhone && cleanPhone !== '0000000000') {
            const webUrl = env.DASHBOARD_URL || 'https://spa-superlook.vercel.app';
            const srvName = existingCita.servicio_nombre || `Servicio #${existingCita.servicio_id}`;
            await sendWhatsAppText(
              env,
              cleanPhone,
              `🌸 *Actualización de tu solicitud en ${NOMBRE_OFICIAL_NEGOCIO}*\n\n` +
                `Hola *${existingCita.cliente_nombre}*, por el momento no pudimos aprobar el pago en efectivo para tu turno de *${srvName}* (${formatBogotaDateTimeReadable(existingCita.fecha_hora_inicio)}).\n\n` +
                `Si deseas asegurar tu espacio de inmediato con confirmación automática, puedes reservar con pago en línea aquí: ${webUrl} ✨`
            ).catch(() => {});
          }
          continue;
        }

        // Caso C: Mamá canceló una cita o reagendó fecha/hora en Notion Calendar
        const shouldCancel =
          notionEstado === 'CANCELADA' &&
          existingCita.estado !== 'CANCELADA' &&
          existingCita.estado !== 'REEMBOLSADA' &&
          existingCita.estado !== 'REEMBOLSO_MANUAL_PENDIENTE';

        if (shouldCancel) {
          if (isPrepaidCita(existingCita)) {
            await env.DB.prepare(
              `UPDATE citas SET estado = 'REEMBOLSO_MANUAL_PENDIENTE' WHERE id = ?1`
            )
              .bind(existingCita.id)
              .run();
            await notifyAdminPhonesText(
              env,
              `⚠️ *[${NOMBRE_OFICIAL_NEGOCIO} - Cancelada en Notion (Requiere Reembolso 80%)]*\n` +
                `• Clienta: ${existingCita.cliente_nombre}\n` +
                `• Servicio: ${existingCita.servicio_nombre || 'Servicio'}\n` +
                `• Reembolso 80% estimado: ${formatCOP(existingCita.monto_reembolso_80)}`
            ).catch(() => {});
          } else {
            await env.DB.prepare('DELETE FROM citas WHERE id = ?1').bind(existingCita.id).run();
          }
          delete syncState.citaToPage[existingCita.id];
          delete syncState.pageToCita[page.id];
          if (syncState.citaHashes) delete syncState.citaHashes[existingCita.id];
          if (!page.archived && !page.in_trash) {
            await notionFetch(cfg.token, `/pages/${page.id}`, {
              method: 'PATCH',
              body: { archived: true },
            }).catch(() => {});
          }
          pulledUpdated++;
          continue;
        }

        if (startChanged || endChanged) {
          const nextMonto = valorProp && valorProp >= 5000 ? valorProp : existingCita.monto_total;
          const nextReembolso = Math.round(nextMonto * 0.8);
          const nextMetodo = metodoProp
            ? mapNotionLabelToMetodoPago(metodoProp)
            : existingCita.metodo_pago;

          await env.DB.prepare(
            `UPDATE citas
             SET fecha_hora_inicio = ?1,
                 fecha_hora_fin = ?2,
                 monto_total = ?3,
                 monto_reembolso_80 = ?4,
                 metodo_pago = ?5
             WHERE id = ?6`
          )
            .bind(
              startIso,
              endIso,
              nextMonto,
              nextReembolso,
              nextMetodo,
              existingCita.id
            )
            .run();

          if (syncState.citaHashes) delete syncState.citaHashes[existingCita.id];
          pulledUpdated++;
        }
        continue;
      }
    }

    // Caso D: Cita NUEVA creada manualmente por Mamá directamente en Notion (agenda personal)
    if (notionEstado === 'CANCELADA' || page.archived || page.in_trash || !matchedSrv) {
      continue;
    }

    const citaId = crypto.randomUUID();
    const montoTotal = valorProp && valorProp >= 1000 ? valorProp : matchedSrv.precio_cop;
    const montoReembolso80 = Math.round(montoTotal * 0.8);
    const metodoPago = metodoProp ? mapNotionLabelToMetodoPago(metodoProp) : 'EFECTIVO';
    const cleanPhone = normalizeWhatsAppPhone(whatsappProp) || '0000000000';
    const refCode = `NTM-${citaId.slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toISOString();
    const dbEstado: EstadoCita =
      notionEstado === 'PENDIENTE_PAGO' || notionEstado === 'CONFIRMADA'
        ? notionEstado
        : 'CONFIRMADA';

    await env.DB.prepare(
      `INSERT INTO citas (
        id, cliente_nombre, cliente_telefono, servicio_id,
        fecha_hora_inicio, fecha_hora_fin, estado,
        monto_total, monto_reembolso_80, wompi_reference,
        wompi_transaction_id, metodo_pago, recordatorio_24h, recordatorio_2h, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13)`
    )
      .bind(
        citaId,
        clienteNombre,
        cleanPhone,
        matchedSrv.id,
        startIso,
        endIso,
        dbEstado,
        montoTotal,
        montoReembolso80,
        refCode,
        'NOTION-MANUAL',
        metodoPago,
        createdAt
      )
      .run();

    syncState.citaToPage[citaId] = page.id;
    syncState.pageToCita[page.id] = citaId;
    pulledCreated++;

    // Devolver el ID Sistema y campos normalizados a la página de Notion adaptados al esquema real
    const writeBackProps: Record<string, unknown> = {
      [datePropName]: {
        date: {
          start: toBogotaOffsetIso(startIso),
          end: toBogotaOffsetIso(endIso),
        },
      },
    };
    if (!Object.keys(propTypes).length || propTypes['ID Sistema'] === 'rich_text') {
      writeBackProps['ID Sistema'] = { rich_text: [{ text: { content: citaId } }] };
    }
    if (!Object.keys(propTypes).length || propTypes.Origen === 'select') {
      writeBackProps.Origen = { select: { name: 'Manual Notion' } };
    }
    if (!Object.keys(propTypes).length || propTypes.Estado === 'select') {
      writeBackProps.Estado = {
        select: { name: dbEstado === 'CONFIRMADA' ? 'Confirmada' : 'Pendiente pago' },
      };
    }
    if (!Object.keys(propTypes).length || propTypes['Medio de Pago'] === 'select') {
      writeBackProps['Medio de Pago'] = { select: { name: mapMetodoPagoToNotionLabel(metodoPago) } };
    }
    if (!valorProp && (!Object.keys(propTypes).length || propTypes['Valor COP'] === 'number')) {
      writeBackProps['Valor COP'] = { number: montoTotal };
    }
    if (!servicioProp && (!Object.keys(propTypes).length || propTypes.Servicio === 'rich_text')) {
      writeBackProps.Servicio = { rich_text: [{ text: { content: matchedSrv.nombre } }] };
    }
    if (!clientaProp && (!Object.keys(propTypes).length || propTypes.Clienta === 'rich_text')) {
      writeBackProps.Clienta = { rich_text: [{ text: { content: clienteNombre } }] };
    }

    await notionFetch(cfg.token, `/pages/${page.id}`, {
      method: 'PATCH',
      body: { properties: writeBackProps },
    }).catch(() => {});
  }

  // Detectar páginas enviadas a la papelera en Notion Calendar (query nunca las retorna)
  if (!queryRes.data?.has_more) {
    const yesterdayStartIso = new Date(`${yesterdayYmd}T00:00:00-05:00`).toISOString();
    const { results: activeWindowCitas } = await env.DB.prepare(
      `SELECT c.*, s.nombre AS servicio_nombre
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.fecha_hora_inicio >= ?1
         AND c.estado IN ('CONFIRMADA', 'PENDIENTE_APROBACION', 'PENDIENTE_PAGO')
       LIMIT 100`
    )
      .bind(yesterdayStartIso)
      .all<CitaConServicioRow>();

    const missingCandidates = (activeWindowCitas || [])
      .filter((c) => !isCompletedCita(c) && syncState.citaToPage[c.id] && !returnedPageIds.has(syncState.citaToPage[c.id]))
      .slice(0, 8);

    for (const candidate of missingCandidates) {
      const pId = syncState.citaToPage[candidate.id];
      const pageRes = await notionFetch<NotionPageObject>(cfg.token, `/pages/${pId}`);
      if (pageRes.status === 404 || pageRes.data?.archived || pageRes.data?.in_trash) {
        if (isPrepaidCita(candidate)) {
          await env.DB.prepare(
            `UPDATE citas SET estado = 'REEMBOLSO_MANUAL_PENDIENTE' WHERE id = ?1`
          )
            .bind(candidate.id)
            .run();
        } else {
          await env.DB.prepare('DELETE FROM citas WHERE id = ?1').bind(candidate.id).run();
        }
        delete syncState.citaToPage[candidate.id];
        delete syncState.pageToCita[pId];
        if (syncState.citaHashes) delete syncState.citaHashes[candidate.id];
        pulledUpdated++;
      }
    }
  }

  syncState.lastPullAt = Date.now();
  syncState.titlePropName = titlePropName;
  syncState.datePropName = datePropName;
  syncState.propTypes = propTypes;
  delete syncState.lastError;
  delete syncState.lastErrorAt;
  await saveNotionSyncState(env.DB, syncState);

  let pushed = 0;
  let lastPushError: string | undefined;
  if (options.includePush) {
    const weekAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { results: dbCitas } = await env.DB.prepare(
      `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.fecha_hora_inicio >= ?1
         AND c.estado NOT IN ('CANCELADA', 'RECHAZADA', 'REEMBOLSADA')
       ORDER BY c.fecha_hora_inicio ASC
       LIMIT 80`
    )
      .bind(weekAgoIso)
      .all<CitaConServicioRow>();

    const toPush = (dbCitas || []).filter((cita) => {
      if (isCompletedCita(cita)) return false;
      const pageId = syncState.citaToPage[cita.id];
      const currentHash = computeCitaSyncHash(cita);
      return !(pageId && syncState.citaHashes?.[cita.id] === currentHash);
    });

    // Empujar en lotes de 3 en paralelo para respetar el límite de Notion (3 req/s) y evitar timeouts
    const BATCH_SIZE = 3;
    for (let i = 0; i < toPush.length; i += BATCH_SIZE) {
      const batch = toPush.slice(i, i + BATCH_SIZE);
      const batchRes = await Promise.all(
        batch.map(async (cita) => {
          const originLabel =
            cita.wompi_transaction_id === 'NOTION-MANUAL'
              ? 'Manual Notion'
              : String(cita.wompi_transaction_id || '').startsWith('MANUAL-')
                ? 'Panel Mamá'
                : String(cita.wompi_reference || '').startsWith('SLK-')
                  ? 'WhatsApp Bot'
                  : 'Web';
          return syncCitaToNotion(env, cita, originLabel);
        })
      );
      for (const pushRes of batchRes) {
        if (pushRes.ok && !pushRes.skipped) {
          pushed++;
        } else if (!pushRes.ok && pushRes.error) {
          lastPushError = pushRes.error;
        }
      }
    }
  }

  return {
    configured: true,
    pulledCreated,
    pulledUpdated,
    pulledApprovedCash,
    pulledRejectedCash,
    pushed,
    ...(lastPushError && pushed === 0 ? { error: lastPushError } : {}),
  };
}

/**
 * Verifica la firma `X-Notion-Signature` (sha256=...) en webhooks entrantes de Notion.
 */
export async function verifyNotionWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined | null,
  webhookSecret: string
): Promise<boolean> {
  if (!signatureHeader || !webhookSecret) return false;
  const cleanHeader = signatureHeader.trim().toLowerCase();
  const providedHex = cleanHeader.startsWith('sha256=')
    ? cleanHeader.slice('sha256='.length)
    : cleanHeader;
  const expectedHex = (await hmacSha256Hex(webhookSecret, rawBody)).toLowerCase();
  return timingSafeEqualStr(providedHex, expectedHex);
}

/**
 * Helper seguro para distinguir si la cita está en estado pendiente de aprobación en efectivo
 * (re-exportado para uso en rutas/servicios).
 */
export { CASH_PENDING_TX_MARKER };

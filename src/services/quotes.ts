import {
  ChatSesionRow,
  Env,
  formatCOP,
  isMaintenanceService,
  NOMBRE_OFICIAL_NEGOCIO,
  ServicioRow,
  TEXTO_LEGAL_RETENCION_20,
} from '../types';
import {
  getAuthorizedAdminPhones,
  isAuthorizedAdminPhone,
  normalizeWhatsAppPhone,
  notifyAdminPhonesImageById,
  notifyAdminPhonesText,
  sendWhatsAppText,
} from './whatsapp';
import { parseChatSession } from './gemini-bot';

export const QUOTES_STORAGE_KEY = '__COTIZACIONES__';

/**
 * Garantiza que exista el servicio interno "Mantenimiento" en la tabla `servicios`
 * (activo = 0 para no exponer un checkout público en $0, pero disponible en Panel Mamá,
 * Cotizador, Escáner IA y reservas con cotización aprobada).
 */
export async function ensureMaintenanceService(db: D1Database): Promise<ServicioRow> {
  const existing = await db
    .prepare(
      `SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo
       FROM servicios
       WHERE LOWER(nombre) = 'mantenimiento' OR LOWER(categoria) = 'mantenimiento'
       ORDER BY id ASC
       LIMIT 1`
    )
    .first<ServicioRow>();

  if (existing) {
    return existing;
  }

  const categoria = 'Mantenimiento';
  const nombre = 'Mantenimiento';
  const descripcion =
    'Servicio de mantenimiento (uñas, cabello, pestañas u otro) con valor acordado en cotización con la especialista.';
  const duracionMinutos = 60;
  const precioCop = 0;
  const activo = 0;

  const insertRes = await db
    .prepare(
      `INSERT INTO servicios (categoria, nombre, descripcion, duracion_minutos, precio_cop, activo)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
    .bind(categoria, nombre, descripcion, duracionMinutos, precioCop, activo)
    .run();

  const insertedId = Number(insertRes.meta?.last_row_id || 0);
  if (insertedId > 0) {
    return {
      id: insertedId,
      categoria,
      nombre,
      descripcion,
      duracion_minutos: duracionMinutos,
      precio_cop: precioCop,
      activo,
    };
  }

  const refetched = await db
    .prepare(
      `SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo
       FROM servicios
       WHERE LOWER(nombre) = 'mantenimiento' OR LOWER(categoria) = 'mantenimiento'
       ORDER BY id ASC
       LIMIT 1`
    )
    .first<ServicioRow>();

  if (!refetched) {
    throw new Error('No se pudo inicializar el servicio de Mantenimiento en la base de datos.');
  }
  return refetched;
}

/**
 * Garantiza que exista el servicio interno "Servicio Personalizado" en la tabla `servicios`
 * (activo = 0 para no exponer un checkout público en $0, pero disponible en el Panel Mamá
 * para que ella escriba exactamente qué realizará y el valor acordado).
 */
export async function ensureCustomService(db: D1Database): Promise<ServicioRow> {
  const existing = await db
    .prepare(
      `SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo
       FROM servicios
       WHERE LOWER(nombre) IN ('servicio personalizado', 'personalizado')
          OR LOWER(categoria) = 'personalizado'
       ORDER BY id ASC
       LIMIT 1`
    )
    .first<ServicioRow>();

  if (existing) {
    return existing;
  }

  const categoria = 'Personalizado';
  const nombre = 'Servicio Personalizado';
  const descripcion =
    'Trabajo o combinación personalizada registrada por la especialista con descripción y valor acordado.';
  const duracionMinutos = 60;
  const precioCop = 0;
  const activo = 0;

  const insertRes = await db
    .prepare(
      `INSERT INTO servicios (categoria, nombre, descripcion, duracion_minutos, precio_cop, activo)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
    .bind(categoria, nombre, descripcion, duracionMinutos, precioCop, activo)
    .run();

  const insertedId = Number(insertRes.meta?.last_row_id || 0);
  if (insertedId > 0) {
    return {
      id: insertedId,
      categoria,
      nombre,
      descripcion,
      duracion_minutos: duracionMinutos,
      precio_cop: precioCop,
      activo,
    };
  }

  const refetched = await db
    .prepare(
      `SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo
       FROM servicios
       WHERE LOWER(nombre) IN ('servicio personalizado', 'personalizado')
          OR LOWER(categoria) = 'personalizado'
       ORDER BY id ASC
       LIMIT 1`
    )
    .first<ServicioRow>();

  if (!refetched) {
    throw new Error('No se pudo inicializar el Servicio Personalizado en la base de datos.');
  }
  return refetched;
}

export interface QuoteRecord {
  code: string;
  origen: 'WhatsApp Bot' | 'Página Web';
  cliente_nombre: string;
  cliente_telefono: string;
  categoria: string;
  mantenimiento_para?: string;
  servicio_id?: number;
  servicio_nombre?: string;
  descripcion_diseno: string;
  analisis_ia?: string;
  estimado_cop?: number;
  estimado_rango?: string;
  fecha_tentativa?: string;
  media_id?: string;
  foto_preview_data_url?: string;
  estado: 'PENDIENTE' | 'APROBADA' | 'RECHAZADA';
  precio_aprobado_cop?: number;
  nota_mama?: string;
  created_at: string;
  approved_at?: string;
}

interface QuotesStorePayload {
  seq: number;
  quotes: QuoteRecord[];
}

export interface ParsedAdminQuoteCommand {
  type: 'LIST' | 'APROBAR' | 'PRECIO' | 'RECHAZAR';
  code?: string;
  priceCop?: number;
  note?: string;
}

import { ensurePlatformTables } from './db-init';

const migratedQuotesDbs = new WeakSet<object>();

async function ensureQuotesMigrated(env: Env): Promise<void> {
  await ensurePlatformTables(env);
  const dbKey = env.DB as unknown as object;
  if (migratedQuotesDbs.has(dbKey)) return;

  try {
    const legacy = await env.DB.prepare(
      'SELECT historial_json FROM chat_sesiones WHERE telefono = ?1'
    )
      .bind(QUOTES_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json'>>();

    if (legacy?.historial_json) {
      const parsed = JSON.parse(legacy.historial_json) as Partial<QuotesStorePayload>;
      const items = Array.isArray(parsed.quotes) ? parsed.quotes : [];
      for (const q of items) {
        if (!q?.code) continue;
        const createdAt = String(q.created_at || new Date().toISOString());
        await env.DB.prepare(
          `INSERT INTO cotizaciones (code, payload_json, estado, cliente_telefono, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(code) DO NOTHING`
        )
          .bind(
            String(q.code).toUpperCase(),
            JSON.stringify(q),
            String(q.estado || 'PENDIENTE'),
            q.cliente_telefono || null,
            createdAt,
            String(q.approved_at || createdAt)
          )
          .run();
      }
    }
    migratedQuotesDbs.add(dbKey);
  } catch (err) {
    console.error('[Cotizaciones] Aviso en migración automática:', err);
  }
}

async function generateNextQuoteCode(env: Env): Promise<string> {
  let seq = 100;
  try {
    const row = await env.DB.prepare(
      'SELECT historial_json FROM chat_sesiones WHERE telefono = ?1'
    )
      .bind(QUOTES_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json'>>();
    if (row?.historial_json) {
      const parsed = JSON.parse(row.historial_json) as Partial<QuotesStorePayload>;
      if (typeof parsed.seq === 'number' && parsed.seq >= 100) {
        seq = parsed.seq;
      }
    }
  } catch {
    // Continuar con contador base
  }

  try {
    const existingCodes = await env.DB.prepare(
      'SELECT code FROM cotizaciones ORDER BY created_at DESC LIMIT 200'
    ).all<{ code: string }>();
    for (const r of existingCodes.results || []) {
      const m = String(r.code || '').match(/^COT-(\d+)$/i);
      if (m) {
        const num = Number(m[1]);
        if (Number.isFinite(num) && num > seq) seq = num;
      }
    }
  } catch {
    // ignore
  }

  const nextSeq = seq + 1;
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(telefono) DO UPDATE SET
       historial_json = excluded.historial_json,
       updated_at = excluded.updated_at`
  )
    .bind(QUOTES_STORAGE_KEY, JSON.stringify({ seq: nextSeq, quotes: [] }), nowIso)
    .run()
    .catch(() => {});

  return `COT-${nextSeq}`;
}

async function saveQuoteRow(env: Env, quote: QuoteRecord): Promise<void> {
  const updatedAt = quote.approved_at || new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO cotizaciones (code, payload_json, estado, cliente_telefono, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(code) DO UPDATE SET
       payload_json = excluded.payload_json,
       estado = excluded.estado,
       cliente_telefono = excluded.cliente_telefono,
       updated_at = excluded.updated_at`
  )
    .bind(
      quote.code.toUpperCase(),
      JSON.stringify(quote),
      quote.estado,
      quote.cliente_telefono || null,
      quote.created_at,
      updatedAt
    )
    .run();
}

export async function listQuotes(env: Env): Promise<QuoteRecord[]> {
  await ensureQuotesMigrated(env);
  const { results } = await env.DB.prepare(
    'SELECT payload_json FROM cotizaciones ORDER BY created_at DESC LIMIT 250'
  ).all<{ payload_json: string }>();

  const out: QuoteRecord[] = [];
  for (const row of results || []) {
    try {
      const parsed = JSON.parse(row.payload_json) as QuoteRecord;
      if (parsed && parsed.code) out.push(parsed);
    } catch {
      // Omitir filas corruptas
    }
  }
  return out;
}

/**
 * Parsea montos escritos de forma natural en Colombia por WhatsApp:
 * "85000", "85.000", "$85.000", "85,000", "85k", "85 mil", "160mil" -> número COP entero.
 */
export function parseColombianPrice(raw: string): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/\$/g, '').replace(/\s+/g, '');

  const milMatch = cleaned.match(/^(\d+(?:[.,]\d+)?)(k|mil)$/);
  if (milMatch) {
    const num = Number(milMatch[1].replace(',', '.'));
    if (Number.isFinite(num) && num >= 5 && num <= 5000) {
      return Math.round(num * 1000);
    }
  }

  const digitsOnly = cleaned.replace(/[.,]/g, '');
  if (/^\d{4,7}$/.test(digitsOnly)) {
    const val = Number(digitsOnly);
    if (val >= 5000 && val <= 5000000) {
      return val;
    }
  }

  return null;
}

/**
 * Crea una cotización persistente con código corto (COT-101, COT-102...)
 * y envía la alerta (con foto real incluida si la clienta envió imagen) al WhatsApp personal de Mamá.
 */
export async function createQuoteAndNotifyAdmin(
  env: Env,
  input: {
    origen: 'WhatsApp Bot' | 'Página Web';
    clienteNombre: string;
    clienteTelefono: string;
    categoria: string;
    mantenimientoPara?: string;
    servicioId?: number;
    servicioNombre?: string;
    descripcionDiseno: string;
    analisisIa?: string;
    estimadoCop?: number;
    estimadoRango?: string;
    fechaTentativa?: string;
    mediaId?: string;
    fotoPreviewDataUrl?: string;
  }
): Promise<QuoteRecord> {
  await ensureQuotesMigrated(env);
  const fullPhone = normalizeWhatsAppPhone(input.clienteTelefono);
  const nowIso = new Date().toISOString();
  const mantenimientoPara = input.mantenimientoPara?.trim() || undefined;
  const safePreview =
    input.fotoPreviewDataUrl &&
    input.fotoPreviewDataUrl.startsWith('data:image/') &&
    input.fotoPreviewDataUrl.length < 180_000
      ? input.fotoPreviewDataUrl
      : undefined;

  let code = await generateNextQuoteCode(env);
  let quote: QuoteRecord = {
    code,
    origen: input.origen,
    cliente_nombre: (input.clienteNombre || 'Clienta').trim(),
    cliente_telefono: fullPhone,
    categoria: (input.categoria || 'Diseño Personalizado').trim(),
    mantenimiento_para: mantenimientoPara,
    servicio_id: input.servicioId && input.servicioId > 0 ? input.servicioId : undefined,
    servicio_nombre: input.servicioNombre?.trim() || undefined,
    descripcion_diseno: input.descripcionDiseno.trim(),
    analisis_ia: input.analisisIa?.trim() || undefined,
    estimado_cop:
      input.estimadoCop && Number.isFinite(input.estimadoCop) && input.estimadoCop >= 5000
        ? Math.round(input.estimadoCop)
        : undefined,
    estimado_rango: input.estimadoRango?.trim() || undefined,
    fecha_tentativa: input.fechaTentativa?.trim() || undefined,
    media_id: input.mediaId?.trim() || undefined,
    foto_preview_data_url: safePreview,
    estado: 'PENDIENTE',
    created_at: nowIso,
  };

  // Reintentar con sufijo único si dos solicitudes concurrentes obtuvieron el mismo código
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const insertRes = await env.DB.prepare(
        `INSERT INTO cotizaciones (code, payload_json, estado, cliente_telefono, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(code) DO NOTHING`
      )
        .bind(
          quote.code,
          JSON.stringify(quote),
          quote.estado,
          quote.cliente_telefono || null,
          quote.created_at,
          quote.created_at
        )
        .run();
      if ((insertRes.meta?.changes ?? 1) > 0) {
        break;
      }
      code = `COT-${Date.now().toString(36).slice(-4).toUpperCase()}${attempt + 1}`;
      quote = { ...quote, code };
    } catch {
      code = `COT-${Date.now().toString(36).slice(-4).toUpperCase()}${crypto.randomUUID().slice(0, 2).toUpperCase()}`;
      quote = { ...quote, code };
    }
  }

  if (getAuthorizedAdminPhones(env).length > 0) {
    const isMaint =
      Boolean(quote.mantenimiento_para) ||
      isMaintenanceService({ categoria: quote.categoria, nombre: quote.servicio_nombre || '' });
    const sugeridoTxt = quote.estimado_cop
      ? `${formatCOP(quote.estimado_cop)}${quote.estimado_rango ? ` (${quote.estimado_rango})` : ''}`
      : quote.estimado_rango || 'Pendiente de tu valoración';

    const hasPhoto = Boolean(quote.media_id || quote.foto_preview_data_url);
    const headerEmoji = hasPhoto ? (isMaint ? '📸🛠️' : '📸💅') : isMaint ? '🛠️✨' : '💅✨';
    const serviceSuffix =
      quote.servicio_nombre &&
      quote.servicio_nombre.toLowerCase() !== quote.categoria.toLowerCase()
        ? ` · ${quote.servicio_nombre}`
        : '';
    const caption =
      `${headerEmoji} *[${NOMBRE_OFICIAL_NEGOCIO} · Cotización ${code}]*\n` +
      `• *Clienta:* ${quote.cliente_nombre}${fullPhone ? ` (+${fullPhone})` : ''}\n` +
      `• *Categoría:* ${quote.categoria}${serviceSuffix}\n` +
      (quote.mantenimiento_para ? `• *Mantenimiento para:* ${quote.mantenimiento_para}\n` : '') +
      `• *Solicitud:* ${quote.descripcion_diseno}\n` +
      (quote.analisis_ia ? `• *Análisis visual IA:* ${quote.analisis_ia}\n` : '') +
      `• *Precio sugerido Bot:* ${sugeridoTxt}\n` +
      (quote.fecha_tentativa ? `• *Fecha tentativa:* ${quote.fecha_tentativa}\n` : '') +
      (quote.foto_preview_data_url && !quote.media_id
        ? `• *Foto adjunta en web:* visible en tu pestaña Cotizaciones del Panel\n`
        : '') +
      `\n👇 *Responde aquí para aprobar y avisar a la clienta:*\n` +
      (quote.estimado_cop
        ? `✅ *APROBAR ${code}*  (aprueba ${formatCOP(quote.estimado_cop)})\n`
        : '') +
      `💰 *PRECIO ${code} ${isMaint ? '50000' : '85000'}*  (escribe el valor que consideres + nota opcional)\n` +
      `❌ *RECHAZAR ${code} motivo*\n` +
      `📲 Panel: ${env.DASHBOARD_URL || 'https://spa-superlook.vercel.app'}/panel-mama`;

    if (quote.media_id) {
      await notifyAdminPhonesImageById(env, quote.media_id, caption);
    } else {
      await notifyAdminPhonesText(env, caption);
    }
  }

  return quote;
}

/**
 * Detecta comandos enviados por Mamá desde ADMIN_PHONE (573102319617) para aprobar,
 * ajustar precio, rechazar o listar cotizaciones pendientes.
 */
export function parseAdminQuoteCommand(rawText: string): ParsedAdminQuoteCommand | null {
  const text = (rawText || '').trim().replace(/^[/\\!#]+/, '').trim();
  if (!text) return null;

  const norm = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[/\\¿?¡!.,;:*_#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 1. Listar cotizaciones pendientes (comando corto o pregunta natural)
  if (
    /^(cotizaciones|pendientes|ver cotizaciones|cotizaciones pendientes)$/.test(norm) ||
    (/\bcotizaciones\b/.test(norm) &&
      /\b(pendiente|pendientes|hay|tengo|ver|aprobar|cuales|quien)\b/.test(norm))
  ) {
    return { type: 'LIST' };
  }

  // 2. APROBAR COT-101 [nota]  o  OK COT 101  o  SI COT-101
  const approveCodeMatch = text.match(
    /^(?:aprobar|aprobado|ok|si|sí|confirmar)\s+cot[\s-]?(\d+)(?:\s+(.+))?$/i
  );
  if (approveCodeMatch) {
    const code = `COT-${approveCodeMatch[1]}`;
    const rest = (approveCodeMatch[2] || '').trim();
    // Por si Mamá escribió "APROBAR COT-101 85000 nota"
    const restParts = rest.split(/\s+/);
    const maybePrice = restParts[0] ? parseColombianPrice(restParts[0]) : null;
    if (maybePrice) {
      return {
        type: 'PRECIO',
        code,
        priceCop: maybePrice,
        note: restParts.slice(1).join(' ').trim() || undefined,
      };
    }
    return {
      type: 'APROBAR',
      code,
      note: rest || undefined,
    };
  }

  // 3. PRECIO COT-101 85000 [nota]  o  COTIZAR COT 101 85000 [nota]  o  COT-101 85000 [nota]
  const priceCodeMatch = text.match(
    /^(?:(?:precio|cotizar|valor|poner)\s+)?cot[\s-]?(\d+)\s+(\$?[\d.,]+(?:\s*(?:k|mil))?)(?:\s+(.+))?$/i
  );
  if (priceCodeMatch) {
    const priceCop = parseColombianPrice(priceCodeMatch[2]);
    if (priceCop) {
      return {
        type: 'PRECIO',
        code: `COT-${priceCodeMatch[1]}`,
        priceCop,
        note: (priceCodeMatch[3] || '').trim() || undefined,
      };
    }
  }

  // 4. RECHAZAR COT-101 [motivo]
  const rejectCodeMatch = text.match(
    /^(?:rechazar|cancelar|no)\s+cot[\s-]?(\d+)(?:\s+(.+))?$/i
  );
  if (rejectCodeMatch) {
    return {
      type: 'RECHAZAR',
      code: `COT-${rejectCodeMatch[1]}`,
      note: (rejectCodeMatch[2] || '').trim() || undefined,
    };
  }

  // 5. Atajo rápido para Mamá (aplica a la última cotización PENDIENTE):
  //    "APROBAR" / "PRECIO 85000 [nota]" / "85000 [nota]" / "$85.000"
  if (/^(?:aprobar|aprobado)$/i.test(text)) {
    return { type: 'APROBAR' };
  }

  const quickPriceMatch = text.match(
    /^(?:(?:precio|valor|cotizar)\s+)?(\$?[\d.,]+(?:\s*(?:k|mil))?)(?:\s+(.+))?$/i
  );
  if (quickPriceMatch) {
    const priceCop = parseColombianPrice(quickPriceMatch[1]);
    if (priceCop) {
      return {
        type: 'PRECIO',
        priceCop,
        note: (quickPriceMatch[2] || '').trim() || undefined,
      };
    }
  }

  return null;
}

/**
 * Resuelve (aprueba con precio sugerido, fija precio personalizado o rechaza) una cotización,
 * sincroniza el precio oficial en la memoria de `chat_sesiones` de la clienta y le envía
 * notificación automática por WhatsApp desde +57 312 459 7896.
 */
export async function resolveQuoteAndNotifyClient(
  env: Env,
  params: {
    code?: string;
    action: 'APROBAR' | 'PRECIO' | 'RECHAZAR';
    customPriceCop?: number;
    notaMama?: string;
  }
): Promise<{ ok: boolean; quote?: QuoteRecord; error?: string }> {
  await ensureQuotesMigrated(env);
  let quote: QuoteRecord | undefined;

  if (params.code) {
    const row = await env.DB.prepare(
      'SELECT payload_json FROM cotizaciones WHERE UPPER(code) = UPPER(?1) LIMIT 1'
    )
      .bind(params.code)
      .first<{ payload_json: string }>();
    if (row?.payload_json) {
      try {
        quote = JSON.parse(row.payload_json) as QuoteRecord;
      } catch {
        quote = undefined;
      }
    }
  } else {
    const row = await env.DB.prepare(
      `SELECT payload_json FROM cotizaciones WHERE estado = 'PENDIENTE' ORDER BY created_at DESC LIMIT 1`
    ).first<{ payload_json: string }>();
    if (row?.payload_json) {
      try {
        quote = JSON.parse(row.payload_json) as QuoteRecord;
      } catch {
        quote = undefined;
      }
    }
  }

  if (!quote) {
    return {
      ok: false,
      error: params.code
        ? `No encontré ninguna cotización con código ${params.code}.`
        : 'No hay cotizaciones pendientes por aprobar en este momento.',
    };
  }

  const nowIso = new Date().toISOString();

  if (params.action === 'RECHAZAR') {
    quote.estado = 'RECHAZADA';
    quote.nota_mama = params.notaMama?.trim() || 'Por el momento no podemos realizar ese diseño específico.';
    quote.approved_at = nowIso;
    await saveQuoteRow(env, quote);

    if (quote.cliente_telefono) {
      const clientRejectMsg =
        `🌸 *Actualización de tu cotización ${quote.code} · ${NOMBRE_OFICIAL_NEGOCIO}*\n\n` +
        `Hola *${quote.cliente_nombre}*, nuestra especialista revisó tu solicitud y nos comenta:\n` +
        `_"${quote.nota_mama}"_\n\n` +
        `Si deseas, podemos ofrecerte otra opción linda de nuestro catálogo o ajustar el diseño. ¡Cuéntame qué te gustaría! ✨`;

      await sendWhatsAppText(env, quote.cliente_telefono, clientRejectMsg);
    }

    return { ok: true, quote };
  }

  const finalPriceCop =
    params.customPriceCop && params.customPriceCop >= 5000
      ? Math.round(params.customPriceCop)
      : quote.estimado_cop;

  if (!finalPriceCop || finalPriceCop < 5000) {
    return {
      ok: false,
      error: `La cotización ${quote.code} no tiene un monto base sugerido. Por favor indícame el valor exacto, ejemplo: PRECIO ${quote.code} 85000`,
    };
  }

  quote.estado = 'APROBADA';
  quote.precio_aprobado_cop = finalPriceCop;
  quote.nota_mama = params.notaMama?.trim() || undefined;
  quote.approved_at = nowIso;
  await saveQuoteRow(env, quote);

  const reembolso80 = Math.round(finalPriceCop * 0.8);
  const retencion20 = finalPriceCop - reembolso80;

  const clientApprovedMsg =
    `✨ *¡Cotización Aprobada en ${NOMBRE_OFICIAL_NEGOCIO}!* 🌸\n\n` +
    `Hola *${quote.cliente_nombre}*, nuestra especialista ya revisó tu solicitud (*${quote.code}*) y confirmó tu precio oficial:\n\n` +
    `• *Servicio / Diseño:* ${quote.servicio_nombre || quote.categoria}\n` +
    (quote.mantenimiento_para ? `• *Mantenimiento para:* ${quote.mantenimiento_para}\n` : '') +
    `• *Detalle:* ${quote.descripcion_diseno}\n` +
    `• *Precio oficial aprobado:* *${formatCOP(finalPriceCop)}*\n` +
    (quote.nota_mama ? `• *Nota de la especialista:* ${quote.nota_mama}\n` : '') +
    `• *Política de cancelación:* ${TEXTO_LEGAL_RETENCION_20} (Reembolso 80%: ${formatCOP(reembolso80)} / Retención 20%: ${formatCOP(retencion20)}).\n\n` +
    (quote.fecha_tentativa
      ? `🗓️ Me habías comentado como fecha tentativa: *${quote.fecha_tentativa}*. ¿Confirmamos ese día y hora (o dime qué día y hora prefieres) para enviarte de inmediato tu link de pago en *Bold* por *${formatCOP(finalPriceCop)}*? 💖`
      : `🗓️ ¿Qué *día y hora* prefieres para reservar tu cita? Apenas me confirmes, te envío de inmediato tu link de pago en *Bold* por *${formatCOP(finalPriceCop)}* 💖.`);

  // Inyectar la cotización aprobada en la memoria persistente del chat de la clienta
  // para que cuando responda con día/hora, el Bot genere el link de Bold por el precio EXACTO aprobado por Mamá.
  if (quote.cliente_telefono) {
    const existingSession = await env.DB.prepare(
      'SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1'
    )
      .bind(quote.cliente_telefono)
      .first<ChatSesionRow>();

    const session = parseChatSession(existingSession?.historial_json);
    session.memory.cliente_nombre = quote.cliente_nombre || session.memory.cliente_nombre;
    if (quote.servicio_id) {
      session.memory.servicio_id = quote.servicio_id;
    }
    if (quote.servicio_nombre) {
      session.memory.servicio_nombre = quote.servicio_nombre;
    }
    const detalleConMant = quote.mantenimiento_para
      ? `Mantenimiento (${quote.mantenimiento_para}): ${quote.descripcion_diseno}`
      : quote.descripcion_diseno;
    session.memory.cotizacion_aprobada_code = quote.code;
    session.memory.cotizacion_aprobada_cop = finalPriceCop;
    session.memory.cotizacion_aprobada_detalle = detalleConMant.slice(0, 200);
    session.memory.notas = `Cotización ${quote.code} aprobada por Mamá en ${formatCOP(finalPriceCop)}: ${detalleConMant.slice(0, 140)}`;
    session.turns.push({
      role: 'model',
      text: clientApprovedMsg,
      sender: 'admin',
      timestamp: nowIso,
    });
    if (session.turns.length > 24) {
      session.turns = session.turns.slice(session.turns.length - 24);
    }

    await env.DB.prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
      .bind(quote.cliente_telefono, JSON.stringify(session), nowIso)
      .run();

    await sendWhatsAppText(env, quote.cliente_telefono, clientApprovedMsg);
  }

  return { ok: true, quote };
}

/**
 * Procesa un mensaje entrante desde el WhatsApp personal de Mamá (ADMIN_PHONE).
 * Devuelve true si era un comando de gestión de cotizaciones (ya respondido),
 * o false si Mamá está escribiendo como usuaria normal para probar el bot.
 */
export async function handleAdminWhatsAppQuoteCommand(
  env: Env,
  fromPhone: string,
  incomingText: string
): Promise<boolean> {
  const senderClean = normalizeWhatsAppPhone(fromPhone);
  if (!isAuthorizedAdminPhone(env, senderClean)) {
    return false;
  }
  const adminClean = senderClean;

  const cmd = parseAdminQuoteCommand(incomingText);
  if (!cmd) {
    return false;
  }

  // Si usó el atajo rápido (solo un número o "APROBAR" sin código), solo interceptar si hay al menos una pendiente
  if (!cmd.code && cmd.type !== 'LIST') {
    const quotes = await listQuotes(env);
    const hasPending = quotes.some((q) => q.estado === 'PENDIENTE');
    if (!hasPending) {
      return false;
    }
  }

  if (cmd.type === 'LIST') {
    const quotes = await listQuotes(env);
    const pending = quotes.filter((q) => q.estado === 'PENDIENTE');
    if (pending.length === 0) {
      await sendWhatsAppText(
        env,
        adminClean,
        `✅ No tienes cotizaciones pendientes en *${NOMBRE_OFICIAL_NEGOCIO}* en este momento.`
      );
      return true;
    }

    const lines = pending.slice(0, 10).map((q) => {
      const sug = q.estimado_cop ? formatCOP(q.estimado_cop) : q.estimado_rango || 'Sin estimado';
      const catTxt = q.mantenimiento_para ? `${q.categoria} (${q.mantenimiento_para})` : q.categoria;
      return `• *${q.code}* | ${q.cliente_nombre} | ${catTxt} | Sug: ${sug}\n  _${q.descripcion_diseno.slice(0, 80)}_`;
    });

    await sendWhatsAppText(
      env,
      adminClean,
      `📋 *Cotizaciones Pendientes (${pending.length})*\n\n${lines.join('\n\n')}\n\n💡 Responde *APROBAR COT-XXX* o *PRECIO COT-XXX 85000* para confirmar.`
    );
    return true;
  }

  const result = await resolveQuoteAndNotifyClient(env, {
    code: cmd.code,
    action: cmd.type,
    customPriceCop: cmd.priceCop,
    notaMama: cmd.note,
  });

  if (!result.ok || !result.quote) {
    await sendWhatsAppText(env, adminClean, `⚠️ ${result.error || 'No se pudo procesar la cotización.'}`);
    return true;
  }

  const q = result.quote;
  if (cmd.type === 'RECHAZAR') {
    await sendWhatsAppText(
      env,
      adminClean,
      `❌ Cotización *${q.code}* marcada como rechazada. Ya avisamos amablemente a *${q.cliente_nombre}*.`
    );
  } else {
    await sendWhatsAppText(
      env,
      adminClean,
      `✅ *¡Listo!* Cotización *${q.code}* aprobada en *${formatCOP(q.precio_aprobado_cop || 0)}*.\n` +
        `Ya le enviamos el mensaje a *${q.cliente_nombre}* (+${q.cliente_telefono}) desde el WhatsApp oficial de *${NOMBRE_OFICIAL_NEGOCIO}*. Apenas ella confirme día y hora, el Bot le generará su link de pago de *Bold* por ese valor exacto 💖.`
    );
  }

  return true;
}

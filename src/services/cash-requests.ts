import {
  CASH_PENDING_TX_MARKER,
  ChatSesionRow,
  CitaConServicioRow,
  Env,
  formatCOP,
  isPendingCashApprovalCita,
  NOMBRE_OFICIAL_NEGOCIO,
  ServicioRow,
} from '../types';
import { buildAdminCashDecisionUrl, buildClientCitaUrl } from './security';
import {
  getAuthorizedAdminPhones,
  isAuthorizedAdminPhone,
  normalizeWhatsAppPhone,
  notifyAdminPhonesText,
  sendWhatsAppText,
} from './whatsapp';
import {
  findBookingConflict,
  formatBogotaDateTimeReadable,
  getBogotaDayUtcBounds,
  getTodayBogotaYmd,
} from './availability';
import { archiveCitaFromNotion, syncCitaToNotion } from './notion';
import { parseChatSession } from './gemini-bot';
import { listQuotes } from './quotes';

export const CASH_SEQ_STORAGE_KEY = '__CASH_SEQ__';

async function getNextCashRequestCode(db: D1Database): Promise<string> {
  let seq = 100;
  try {
    const row = await db
      .prepare('SELECT historial_json FROM chat_sesiones WHERE telefono = ?1')
      .bind(CASH_SEQ_STORAGE_KEY)
      .first<Pick<ChatSesionRow, 'historial_json'>>();
    if (row?.historial_json) {
      const parsed = JSON.parse(row.historial_json) as { seq?: number };
      if (typeof parsed.seq === 'number' && parsed.seq >= 100) {
        seq = parsed.seq;
      }
    }
  } catch {
    // Continuar con secuencia por defecto
  }

  const nextSeq = seq + 1;
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
    .bind(CASH_SEQ_STORAGE_KEY, JSON.stringify({ seq: nextSeq }), nowIso)
    .run()
    .catch(() => {});

  return `EFE-${nextSeq}`;
}

export interface CreateCashRequestParams {
  clienteNombre: string;
  clienteTelefono: string;
  servicio: ServicioRow;
  fechaHoraInicioIso: string;
  fechaHoraFinIso: string;
  montoTotalOverride?: number;
  txNoteOverride?: string;
}

export interface CreateCashRequestResult {
  citaId: string;
  code: string;
  estadoAlmacenado: 'PENDIENTE_APROBACION' | 'PENDIENTE_PAGO';
  montoTotal: number;
  montoReembolso80: number;
  montoRetencion20: number;
  createdAt: string;
  citaManageUrl: string;
  citaAccessToken: string;
  decisionUrl: string;
}

/**
 * Crea una solicitud de reserva con pago en efectivo sujeta a aprobación de Mamá.
 * Usa estado `PENDIENTE_APROBACION` y tiene fallback automático a `PENDIENTE_PAGO` + marcador
 * `SOLICITUD_EFECTIVO_PENDIENTE` si la base de datos aún no ha corrido el ALTER TABLE.
 */
export async function createCashApprovalRequest(
  env: Env,
  params: CreateCashRequestParams
): Promise<CreateCashRequestResult> {
  const citaId = crypto.randomUUID();
  let code = await getNextCashRequestCode(env.DB);
  const montoTotal =
    typeof params.montoTotalOverride === 'number' && params.montoTotalOverride > 0
      ? Math.round(params.montoTotalOverride)
      : params.servicio.precio_cop;
  const montoReembolso80 = Math.round(montoTotal * 0.8);
  const montoRetencion20 = montoTotal - montoReembolso80;
  const createdAt = new Date().toISOString();

  let estadoAlmacenado: 'PENDIENTE_APROBACION' | 'PENDIENTE_PAGO' = 'PENDIENTE_APROBACION';

  const insertSql = `INSERT INTO citas (
    id, cliente_nombre, cliente_telefono, servicio_id,
    fecha_hora_inicio, fecha_hora_fin, estado,
    monto_total, monto_reembolso_80, wompi_reference,
    wompi_transaction_id, metodo_pago, recordatorio_24h, recordatorio_2h, created_at
  ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13)`;

  const txMarker = params.txNoteOverride
    ? `${CASH_PENDING_TX_MARKER} · ${params.txNoteOverride}`
    : CASH_PENDING_TX_MARKER;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await env.DB.prepare(insertSql)
        .bind(
          citaId,
          params.clienteNombre,
          params.clienteTelefono,
          params.servicio.id,
          params.fechaHoraInicioIso,
          params.fechaHoraFinIso,
          estadoAlmacenado,
          montoTotal,
          montoReembolso80,
          code,
          txMarker,
          'EFECTIVO',
          createdAt
        )
        .run();
      break;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      if (msg.includes('unique') || msg.includes('duplicate') || msg.includes('wompi_reference')) {
        code = `EFE-${Date.now().toString(36).slice(-4).toUpperCase()}${citaId.slice(0, 2).toUpperCase()}`;
        continue;
      }
      // Fallback sin caída si el CHECK constraint antiguo de citas.estado aún no incluye PENDIENTE_APROBACION
      if (estadoAlmacenado === 'PENDIENTE_APROBACION' && (msg.includes('check') || msg.includes('constraint'))) {
        estadoAlmacenado = 'PENDIENTE_PAGO';
        continue;
      }
      throw err;
    }
  }

  const [{ token: citaAccessToken, url: citaManageUrl }, decisionUrl] = await Promise.all([
    buildClientCitaUrl(env, citaId),
    buildAdminCashDecisionUrl(env, citaId),
  ]);

  return {
    citaId,
    code,
    estadoAlmacenado,
    montoTotal,
    montoReembolso80,
    montoRetencion20,
    createdAt,
    citaManageUrl,
    citaAccessToken,
    decisionUrl,
  };
}

/**
 * Envía alertas de nueva solicitud en efectivo a Mamá (teléfono personal + corporativo)
 * y confirmación de recepción a la clienta, y sincroniza con Notion.
 */
export async function dispatchCashRequestNotifications(
  env: Env,
  params: {
    citaId: string;
    code: string;
    clienteNombre: string;
    clienteTelefono: string;
    servicio: ServicioRow;
    fechaHoraInicioIso: string;
    fechaHoraFinIso: string;
    montoTotal: number;
    montoReembolso80: number;
    createdAt: string;
    citaManageUrl: string;
    decisionUrl: string;
  }
): Promise<void> {
  const cleanPhone = normalizeWhatsAppPhone(params.clienteTelefono);
  const fechaLegible = formatBogotaDateTimeReadable(params.fechaHoraInicioIso);

  const adminMsg =
    `💵⏳ *[${NOMBRE_OFICIAL_NEGOCIO} · Solicitud Pago en Efectivo ${params.code}]*\n\n` +
    `Una clienta solicitó reservar pagando en *EFECTIVO* y espera tu decisión:\n` +
    `• *Clienta:* ${params.clienteNombre} (+${cleanPhone})\n` +
    `• *Chat directo:* https://wa.me/${cleanPhone}\n` +
    `• *Servicio:* ${params.servicio.nombre}\n` +
    `• *Fecha/Hora:* ${fechaLegible}\n` +
    `• *Valor a cobrar en efectivo:* ${formatCOP(params.montoTotal)}\n` +
    `_(El horario queda apartado 2 horas mientras decides)_\n\n` +
    `👇 *Responde aquí desde tu WhatsApp:*\n` +
    `✅ *ACEPTAR ${params.code}*\n` +
    `❌ *RECHAZAR ${params.code} motivo opcional*\n\n` +
    `⚡ *O decide en 1 toque aquí:*\n${params.decisionUrl}`;

  const clientMsg =
    `💵✨ *Solicitud de Reserva en Efectivo Recibida (${params.code}) · ${NOMBRE_OFICIAL_NEGOCIO}*\n\n` +
    `Hola *${params.clienteNombre}*, recibimos tu solicitud de cita con pago en *efectivo*:\n` +
    `• *Servicio:* ${params.servicio.nombre}\n` +
    `• *Fecha/Hora:* ${fechaLegible}\n` +
    `• *Valor en efectivo:* ${formatCOP(params.montoTotal)}\n\n` +
    `⏳ Tu turno quedó pre-apartado mientras nuestra especialista revisa y aprueba tu solicitud. Apenas confirme te avisaremos aquí mismo por WhatsApp 🌸.\n` +
    `🎟️ *Estado de tu solicitud:* ${params.citaManageUrl}`;

  const citaForNotion: CitaConServicioRow = {
    id: params.citaId,
    cliente_nombre: params.clienteNombre,
    cliente_telefono: params.clienteTelefono,
    servicio_id: params.servicio.id,
    servicio_nombre: params.servicio.nombre,
    servicio_categoria: params.servicio.categoria,
    fecha_hora_inicio: params.fechaHoraInicioIso,
    fecha_hora_fin: params.fechaHoraFinIso,
    estado: 'PENDIENTE_APROBACION',
    monto_total: params.montoTotal,
    monto_reembolso_80: params.montoReembolso80,
    wompi_reference: params.code,
    wompi_transaction_id: CASH_PENDING_TX_MARKER,
    metodo_pago: 'EFECTIVO',
    recordatorio_24h: 0,
    recordatorio_2h: 0,
    created_at: params.createdAt,
  };

  await Promise.allSettled([
    notifyAdminPhonesText(env, adminMsg),
    sendWhatsAppText(env, cleanPhone, clientMsg),
    syncCitaToNotion(env, citaForNotion, 'Web', undefined, { isNew: true }),
  ]);
}

/**
 * Aprueba o rechaza una solicitud de pago en efectivo, notifica a la clienta y actualiza Notion.
 */
export async function resolveCashApprovalRequest(
  env: Env,
  params: {
    citaIdOrCode?: string;
    decision: 'APROBAR' | 'RECHAZAR';
    motivo?: string;
    decidedVia?: 'WHATSAPP' | 'PANEL' | 'LINK_RAPIDO' | 'NOTION';
  }
): Promise<{ ok: boolean; cita?: CitaConServicioRow; error?: string }> {
  let cita: CitaConServicioRow | null = null;
  const key = (params.citaIdOrCode || '').trim();

  if (key) {
    cita = await env.DB.prepare(
      `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.id = ?1 OR UPPER(COALESCE(c.wompi_reference, '')) = UPPER(?1)
       LIMIT 1`
    )
      .bind(key)
      .first<CitaConServicioRow>();
  } else {
    // Última solicitud pendiente de efectivo
    cita = await env.DB.prepare(
      `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.estado = 'PENDIENTE_APROBACION'
          OR (c.estado = 'PENDIENTE_PAGO' AND c.wompi_transaction_id = ?1)
       ORDER BY c.created_at DESC
       LIMIT 1`
    )
      .bind(CASH_PENDING_TX_MARKER)
      .first<CitaConServicioRow>();
  }

  if (!cita) {
    return {
      ok: false,
      error: key
        ? `No encontré ninguna solicitud con código o ID "${key}".`
        : 'No tienes solicitudes de pago en efectivo pendientes en este momento.',
    };
  }

  if (!isPendingCashApprovalCita(cita)) {
    return {
      ok: false,
      error: `La cita ${cita.wompi_reference || cita.id.slice(0, 8)} ya está en estado ${cita.estado}.`,
    };
  }

  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const fechaLegible = formatBogotaDateTimeReadable(cita.fecha_hora_inicio);
  const cleanPhone = normalizeWhatsAppPhone(cita.cliente_telefono || '');
  const viaTag = params.decidedVia || 'PANEL';

  if (params.decision === 'APROBAR') {
    const conflict = await findBookingConflict(
      env.DB,
      cita.fecha_hora_inicio,
      cita.fecha_hora_fin,
      cita.id,
      env
    );
    if (conflict) {
      return {
        ok: false,
        error: `No se puede aprobar este horario porque ya se cruza con otra cita o bloqueo en agenda (${formatBogotaDateTimeReadable(cita.fecha_hora_inicio)}). Rechaza esta solicitud o coordina otra hora con la clienta.`,
      };
    }

    await env.DB.prepare(
      `UPDATE citas
       SET estado = 'CONFIRMADA',
           metodo_pago = 'EFECTIVO',
           wompi_transaction_id = ?1
       WHERE id = ?2`
    )
      .bind(`EFECTIVO_APROBADO_${viaTag}`, cita.id)
      .run();

    const updatedCita: CitaConServicioRow = {
      ...cita,
      estado: 'CONFIRMADA',
      metodo_pago: 'EFECTIVO',
      wompi_transaction_id: `EFECTIVO_APROBADO_${viaTag}`,
    };

    const { url: manageUrl } = await buildClientCitaUrl(env, cita.id);
    const clientApprovedMsg =
      `✅ *¡Tu cita en efectivo fue ACEPTADA y CONFIRMADA en ${NOMBRE_OFICIAL_NEGOCIO}!* 🌸\n\n` +
      `Hola *${cita.cliente_nombre}*, nuestra especialista aprobó tu solicitud (*${cita.wompi_reference || 'EFECTIVO'}*):\n` +
      `• *Servicio:* ${servicioNombre}\n` +
      `• *Fecha/Hora:* ${fechaLegible}\n` +
      `• *Pago en efectivo al asistir:* ${formatCOP(cita.monto_total)}\n` +
      `• *Ubicación:* Transversal 86A #83A-30\n` +
      `• *Tu ticket privado:* ${manageUrl}\n\n` +
      `¡Te esperamos con mucho cariño! Si necesitas cambiar o cancelar, avísanos con anticipación ✨.`;

    await Promise.allSettled([
      cleanPhone && cleanPhone !== '0000000000'
        ? sendWhatsAppText(env, cleanPhone, clientApprovedMsg)
        : Promise.resolve(),
      syncCitaToNotion(env, updatedCita),
    ]);

    return { ok: true, cita: updatedCita };
  }

  // RECHAZAR: eliminar automáticamente para liberar el turno y mantener limpia la agenda del día
  const motivo = (params.motivo || '').trim();
  await env.DB.prepare('DELETE FROM citas WHERE id = ?1').bind(cita.id).run();

  const updatedCita: CitaConServicioRow = {
    ...cita,
    estado: 'CANCELADA',
    wompi_transaction_id: `EFECTIVO_RECHAZADO_${viaTag}`,
  };

  const webUrl = env.DASHBOARD_URL || 'https://spa-superlook.vercel.app';
  const clientRejectMsg =
    `🌸 *Actualización sobre tu solicitud ${cita.wompi_reference || ''} · ${NOMBRE_OFICIAL_NEGOCIO}*\n\n` +
    `Hola *${cita.cliente_nombre}*, en este momento no pudimos aprobar el pago en efectivo para tu turno de *${servicioNombre}* (${fechaLegible}).` +
    (motivo ? `\n💬 *Nota de la especialista:* _"${motivo}"_` : '') +
    `\n\nSi deseas asegurar tu cita con confirmación inmediata, puedes agendar y pagar en línea directamente aquí:\n${webUrl} ✨`;

  await Promise.allSettled([
    cleanPhone && cleanPhone !== '0000000000'
      ? sendWhatsAppText(env, cleanPhone, clientRejectMsg)
      : Promise.resolve(),
    archiveCitaFromNotion(env, cita.id),
  ]);

  return { ok: true, cita: updatedCita };
}

/**
 * Construye el mensaje directo fijo (pinneable) para el WhatsApp de Mamá con el resumen
 * en vivo y todos los comandos del Bot de Autorización y Consulta.
 */
export async function buildAdminFixedGuideMessage(env: Env): Promise<string> {
  const todayYmd = getTodayBogotaYmd();
  const { dayStartUtc, dayEndUtc } = getBogotaDayUtcBounds(todayYmd);

  let citasHoyCount = 0;
  let efectivoPendienteCount = 0;
  let cotizacionesPendientesCount = 0;

  try {
    const [hoyRes, cashRes, quotes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, estado, metodo_pago, wompi_transaction_id
         FROM citas
         WHERE fecha_hora_inicio >= ?1
           AND fecha_hora_inicio <= ?2
           AND estado IN ('CONFIRMADA', 'PENDIENTE_APROBACION', 'PENDIENTE_PAGO')`
      )
        .bind(dayStartUtc, dayEndUtc)
        .all<Pick<CitaConServicioRow, 'id' | 'estado' | 'metodo_pago' | 'wompi_transaction_id'>>(),
      env.DB.prepare(
        `SELECT id
         FROM citas
         WHERE estado = 'PENDIENTE_APROBACION'
            OR (estado = 'PENDIENTE_PAGO' AND wompi_transaction_id = ?1)`
      )
        .bind(CASH_PENDING_TX_MARKER)
        .all<{ id: string }>(),
      listQuotes(env),
    ]);

    citasHoyCount = (hoyRes.results || []).filter(
      (c) => c.estado === 'CONFIRMADA' || isPendingCashApprovalCita(c)
    ).length;
    efectivoPendienteCount = (cashRes.results || []).length;
    cotizacionesPendientesCount = (quotes || []).filter((q) => q.estado === 'PENDIENTE').length;
  } catch {
    // Enviar la guía incluso si alguna consulta de conteo falla
  }

  const panelUrl = `${(env.DASHBOARD_URL || 'https://spa-superlook.vercel.app').replace(/\/$/, '')}/panel-mama`;

  return (
    `🌸 *Bot de Autorización y Consulta · ${NOMBRE_OFICIAL_NEGOCIO}* ✨\n\n` +
    `Hola Mamá 💖 Este es tu chat directo con el asistente administrativo. *Guárdalo y fíjalo (📌)* para autorizar efectivo, cotizar diseños/mantenimientos y consultar tu agenda desde WhatsApp en segundos:\n\n` +
    `📊 *Resumen ahora mismo (${todayYmd}):*\n` +
    `• Citas de hoy: *${citasHoyCount}*\n` +
    `• Efectivo por aprobar: *${efectivoPendienteCount}*\n` +
    `• Cotizaciones pendientes: *${cotizacionesPendientesCount}*\n\n` +
    `💵 *AUTORIZAR PAGOS EN EFECTIVO*\n` +
    `• *EFECTIVO* → Ver solicitudes pendientes\n` +
    `• *ACEPTAR EFE-101* → Aprobar y confirmar turno\n` +
    `• *RECHAZAR EFE-101 motivo* → Rechazar y liberar turno\n\n` +
    `💅 *COTIZACIONES Y MANTENIMIENTOS*\n` +
    `• *COTIZACIONES* → Ver solicitudes pendientes\n` +
    `• *PRECIO COT-101 50000* → Dar valor exacto y avisar a la clienta\n` +
    `• *APROBAR COT-101* → Aprobar valor sugerido\n` +
    `• *RECHAZAR COT-101 motivo* → Rechazar solicitud\n\n` +
    `📅 *CONSULTAR AGENDA, CAJA Y BOT*\n` +
    `• *AGENDA HOY* / *MAÑANA* / *SEMANA* → Ver tus citas\n` +
    `• *CAJA* (o *RESUMEN*) → Total vendido y pendientes de hoy\n` +
    `• *BOT 3105551234 OFF* / *ON* → Pausar o reactivar bot en un chat\n` +
    `• *MENU* (o *AYUDA*) → Volver a ver esta guía fija\n\n` +
    `📲 *Panel Privado Mamá:*\n${panelUrl}\n\n` +
    `📌 _Tip: mantén presionado este mensaje en WhatsApp y toca "Fijar" (y fija este chat arriba) para tenerlo siempre presente._`
  );
}

/**
 * Envía el mensaje directo de guía fija del Bot de Autorización y Consulta
 * a todos los números administrativos configurados (teléfono personal de Mamá + corporativo).
 */
export async function sendAdminFixedGuideToWhatsApp(env: Env): Promise<{
  ok: boolean;
  phones_sent: string[];
  phones_failed: Array<{ phone: string; error: string }>;
  message_preview: string;
  whatsapp_bot_link: string;
}> {
  const phones = getAuthorizedAdminPhones(env);
  const message = await buildAdminFixedGuideMessage(env);
  const whatsappBotLink = 'https://wa.me/573124597896?text=MENU';

  if (phones.length === 0) {
    return {
      ok: false,
      phones_sent: [],
      phones_failed: [{ phone: '', error: 'No hay ADMIN_PHONE configurado en el servidor.' }],
      message_preview: message,
      whatsapp_bot_link: whatsappBotLink,
    };
  }

  const settled = await Promise.all(
    phones.map(async (phone) => {
      const res = await sendWhatsAppText(env, phone, message);
      return { phone, res };
    })
  );

  const phonesSent: string[] = [];
  const phonesFailed: Array<{ phone: string; error: string }> = [];

  for (const item of settled) {
    if (item.res.ok) {
      phonesSent.push(item.phone);
    } else {
      phonesFailed.push({
        phone: item.phone,
        error: item.res.error || 'No se pudo entregar el mensaje por WhatsApp Cloud API',
      });
    }
  }

  return {
    ok: phonesSent.length > 0,
    phones_sent: phonesSent,
    phones_failed: phonesFailed,
    message_preview: message,
    whatsapp_bot_link: whatsappBotLink,
  };
}

/**
 * Responde siempre como Asistente Administrativo cuando Mamá escribe desde su WhatsApp
 * autorizado un mensaje que no coincide con un comando específico, evitando que caiga al bot de clientas.
 */
export async function sendAdminFallbackReply(env: Env, fromPhone: string): Promise<void> {
  const senderClean = normalizeWhatsAppPhone(fromPhone);
  const guideMsg = await buildAdminFixedGuideMessage(env);
  await sendWhatsAppText(
    env,
    senderClean,
    `👩‍💼 *Modo Asistente Administrativo activo (Spa Superlook)*\n` +
      `No identifiqué una acción exacta en ese mensaje, pero aquí tienes tus opciones rápidas (puedes escribirlas con o sin \`/\`):\n\n` +
      guideMsg +
      `\n\n🧪 _Si deseas probar el bot como si fueras clienta, escribe: *PROBAR BOT hola quiero manicure*_\n` +
      `🗑️ _Para borrar un chat viejo y empezar de cero, escribe: *REINICIAR*_`
  );
}

/**
 * Intercepta comandos enviados por Mamá desde cualquiera de sus teléfonos autorizados
 * (personal o corporativo) para aprobar/rechazar efectivo, consultar agenda o controlar el bot.
 */
export async function handleAdminWhatsAppCashAndAgendaCommand(
  env: Env,
  fromPhone: string,
  incomingText: string
): Promise<boolean> {
  if (!isAuthorizedAdminPhone(env, fromPhone)) {
    return false;
  }

  const rawTrimmed = (incomingText || '').trim();
  if (!rawTrimmed) return false;
  const text = rawTrimmed.replace(/^[/\\!#]+/, '').trim();
  if (!text) return false;

  const senderClean = normalizeWhatsAppPhone(fromPhone);
  const norm = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[/\\¿?¡!.,;:*_#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Si Mamá quiere probar explícitamente el bot como clienta (ej. "quiero agendar manicure"), dejarlo pasar
  const isClientBookingIntent =
    /\b(quiero\s+agendar|quiero\s+reservar|agendarme|reservarme|probar\s+bot|modo\s+clienta)\b/.test(norm);

  // 0A. REINICIAR / BORRAR CHAT / EMPEZAR DE CERO (propio o de una clienta: "REINICIAR 3105551234")
  const resetTargetMatch = norm.match(
    /^(?:reiniciar|reset|limpiar|borrar|empezar de cero|nuevo chat)(?:\s+(?:chat|historial|memoria))?(?:\s+(\d{10,15}))?$/
  );
  if (resetTargetMatch) {
    const targetPhone = resetTargetMatch[1]
      ? normalizeWhatsAppPhone(resetTargetMatch[1])
      : senderClean;

    await env.DB.prepare('DELETE FROM chat_sesiones WHERE telefono = ?1')
      .bind(targetPhone)
      .run()
      .catch(() => {});

    if (targetPhone === senderClean) {
      const guideMsg = await buildAdminFixedGuideMessage(env);
      await sendWhatsAppText(
        env,
        senderClean,
        `🧹 *¡Listo! Memoria del chat borrada desde cero.* Ya no recordaré conversaciones viejas de prueba.\n\n${guideMsg}`
      );
    } else {
      await sendWhatsAppText(
        env,
        senderClean,
        `🧹 *¡Listo!* Se borró el historial y memoria del chat de *+${targetPhone}*. Su próxima conversación empezará desde cero.`
      );
    }
    return true;
  }

  // 0B. MENU / AYUDA / COMANDOS / SALUDOS SIMPLES -> Responder como Asistente Administrativo de Mamá
  if (
    /^(?:menu|ayuda|comandos|panel|guia|inicio|admin|asistente|hola|buenos dias|buenas tardes|buenas noches|hola asistente|hola bot|hola mama|que comandos hay|como funciona|que puedes hacer)$/.test(
      norm
    )
  ) {
    const guideMsg = await buildAdminFixedGuideMessage(env);
    await sendWhatsAppText(env, senderClean, guideMsg);
    return true;
  }

  // 1. ACEPTAR / APROBAR EFE-101 (acepta espacio o guión: EFE-101 o EFE 101)
  const acceptMatch = text.match(/^(?:aceptar|acepto|aprobar|aprobado|confirmar|ok|si|sí)\s+efe[\s-]?(\d+)$/i);
  if (acceptMatch) {
    const code = `EFE-${acceptMatch[1]}`;
    const res = await resolveCashApprovalRequest(env, {
      citaIdOrCode: code,
      decision: 'APROBAR',
      decidedVia: 'WHATSAPP',
    });
    if (!res.ok || !res.cita) {
      await sendWhatsAppText(env, senderClean, `⚠️ ${res.error || 'No se pudo aprobar la solicitud.'}`);
      return true;
    }
    await sendWhatsAppText(
      env,
      senderClean,
      `✅ *¡Listo!* Solicitud *${code}* ACEPTADA.\n` +
        `• *Clienta:* ${res.cita.cliente_nombre}\n` +
        `• *Servicio:* ${res.cita.servicio_nombre || 'Servicio'}\n` +
        `• *Fecha:* ${formatBogotaDateTimeReadable(res.cita.fecha_hora_inicio)}\n` +
        `• *Efectivo:* ${formatCOP(res.cita.monto_total)}\n\n` +
        `Ya le enviamos la confirmación a la clienta por WhatsApp y actualizamos tu agenda en Notion 📅.`
    );
    return true;
  }

  // 2. RECHAZAR EFE-101 [motivo]
  const rejectMatch = text.match(/^(?:rechazar|rechazo|cancelar|denegar|no)\s+efe[\s-]?(\d+)(?:\s+(.+))?$/i);
  if (rejectMatch) {
    const code = `EFE-${rejectMatch[1]}`;
    const motivo = (rejectMatch[2] || '').trim();
    const res = await resolveCashApprovalRequest(env, {
      citaIdOrCode: code,
      decision: 'RECHAZAR',
      motivo: motivo || undefined,
      decidedVia: 'WHATSAPP',
    });
    if (!res.ok || !res.cita) {
      await sendWhatsAppText(env, senderClean, `⚠️ ${res.error || 'No se pudo rechazar la solicitud.'}`);
      return true;
    }
    await sendWhatsAppText(
      env,
      senderClean,
      `❌ Solicitud *${code}* rechazada y horario liberado. Ya avisamos amablemente a *${res.cita.cliente_nombre}* y actualizamos Notion.`
    );
    return true;
  }

  // 3. Listar solicitudes de efectivo pendientes (comando corto o lenguaje natural)
  if (
    !isClientBookingIntent &&
    (/^(?:efectivo|solicitudes|efectivo pendiente|ver solicitudes)$/.test(norm) ||
      (/\b(efectivo|solicitudes)\b/.test(norm) &&
        /\b(pendiente|pendientes|aprobar|hay|tengo|ver|cuales|quien|por aprobar)\b/.test(norm)))
  ) {
    const { results } = await env.DB.prepare(
      `SELECT c.*, s.nombre AS servicio_nombre
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.estado = 'PENDIENTE_APROBACION'
          OR (c.estado = 'PENDIENTE_PAGO' AND c.wompi_transaction_id = ?1)
       ORDER BY c.fecha_hora_inicio ASC
       LIMIT 15`
    )
      .bind(CASH_PENDING_TX_MARKER)
      .all<CitaConServicioRow>();

    const pending = results || [];
    if (pending.length === 0) {
      await sendWhatsAppText(
        env,
        senderClean,
        `✅ No tienes solicitudes de pago en efectivo pendientes en *${NOMBRE_OFICIAL_NEGOCIO}*.`
      );
      return true;
    }

    const lines = pending.map(
      (c) =>
        `• *${c.wompi_reference || c.id.slice(0, 8)}* | ${c.cliente_nombre} | ${c.servicio_nombre || 'Servicio'} | ${formatBogotaDateTimeReadable(c.fecha_hora_inicio)} | ${formatCOP(c.monto_total)}`
    );
    await sendWhatsAppText(
      env,
      senderClean,
      `💵 *Solicitudes en Efectivo Pendientes (${pending.length})*\n\n${lines.join('\n')}\n\n💡 Responde *ACEPTAR EFE-XXX* o *RECHAZAR EFE-XXX motivo*.`
    );
    return true;
  }

  // 3B. Consultar resumen / caja / ingresos de hoy
  if (
    !isClientBookingIntent &&
    (/^(?:caja|resumen|ingresos|ventas|caja hoy|resumen hoy)$/.test(norm) ||
      (/\b(caja|ingresos|vendido|ganado|resumen)\b/.test(norm) &&
        /\b(hoy|dia|cuanto|como vamos|ver)\b/.test(norm)))
  ) {
    const todayYmd = getTodayBogotaYmd();
    const { dayStartUtc, dayEndUtc } = getBogotaDayUtcBounds(todayYmd);
    const { results } = await env.DB.prepare(
      `SELECT c.estado, c.monto_total, c.metodo_pago, c.wompi_transaction_id
       FROM citas c
       WHERE c.fecha_hora_inicio >= ?1 AND c.fecha_hora_inicio <= ?2`
    )
      .bind(dayStartUtc, dayEndUtc)
      .all<Pick<CitaConServicioRow, 'estado' | 'monto_total' | 'metodo_pago' | 'wompi_transaction_id'>>();

    const rows = results || [];
    const confirmadas = rows.filter((r) => r.estado === 'CONFIRMADA');
    const totalHoy = confirmadas.reduce((acc, r) => acc + Number(r.monto_total || 0), 0);
    const pendientesEfectivo = rows.filter((r) => isPendingCashApprovalCita(r)).length;
    const quotes = await listQuotes(env);
    const cotPendientes = quotes.filter((q) => q.estado === 'PENDIENTE').length;

    await sendWhatsAppText(
      env,
      senderClean,
      `💰 *Resumen de Hoy (${todayYmd}) · ${NOMBRE_OFICIAL_NEGOCIO}*\n\n` +
        `• *Citas confirmadas hoy:* ${confirmadas.length}\n` +
        `• *Total confirmado hoy:* ${formatCOP(totalHoy)}\n` +
        `• *Efectivo por aprobar:* ${pendientesEfectivo}\n` +
        `• *Cotizaciones pendientes:* ${cotPendientes}\n\n` +
        `💡 Escribe *AGENDA HOY*, *EFECTIVO* o *COTIZACIONES* para ver el detalle.`
    );
    return true;
  }

  // 4. Consultar agenda de HOY, MAÑANA o SEMANA (comando corto O pregunta natural: "Hola, que tengo en la agenda hoy")
  const wantsAgenda =
    !isClientBookingIntent &&
    (/^agenda(?:\s+(?:de\s+)?(hoy|manana|semana))?$/.test(norm) ||
      /\b(agenda|citas|turnos|clientas)\b/.test(norm) &&
        /\b(hoy|manana|semana|proximas|tengo|hay|ver|mostrar|dime|cuales|quien)\b/.test(norm) ||
      /\b(que tengo|que hay)\b.*\b(hoy|manana|esta semana)\b/.test(norm));

  if (wantsAgenda) {
    const isWeek = /\b(semana|proximas|proximos|7 dias)\b/.test(norm);
    const isTomorrow = !isWeek && /\bmanana\b/.test(norm);

    if (isWeek) {
      const startYmd = getTodayBogotaYmd();
      const endYmd = getTodayBogotaYmd(Date.now() + 6 * 24 * 60 * 60 * 1000);
      const { dayStartUtc } = getBogotaDayUtcBounds(startYmd);
      const { dayEndUtc } = getBogotaDayUtcBounds(endYmd);

      const { results } = await env.DB.prepare(
        `SELECT c.*, s.nombre AS servicio_nombre
         FROM citas c
         LEFT JOIN servicios s ON s.id = c.servicio_id
         WHERE c.fecha_hora_inicio >= ?1
           AND c.fecha_hora_inicio <= ?2
           AND c.estado IN ('CONFIRMADA', 'PENDIENTE_APROBACION', 'PENDIENTE_PAGO')
         ORDER BY c.fecha_hora_inicio ASC
         LIMIT 35`
      )
        .bind(dayStartUtc, dayEndUtc)
        .all<CitaConServicioRow>();

      const citas = (results || []).filter(
        (c) => c.estado === 'CONFIRMADA' || isPendingCashApprovalCita(c)
      );

      if (citas.length === 0) {
        await sendWhatsAppText(
          env,
          senderClean,
          `📅 *Agenda Próximos 7 Días (${startYmd} a ${endYmd}) · ${NOMBRE_OFICIAL_NEGOCIO}*\nNo hay citas registradas para esta semana.`
        );
        return true;
      }

      const lines = citas.map((c) => {
        const legible = formatBogotaDateTimeReadable(c.fecha_hora_inicio).replace(' (Colombia)', '');
        const badge = isPendingCashApprovalCita(c) ? '⏳ Efectivo' : '✅';
        return `• *${legible}* — ${c.cliente_nombre} | ${c.servicio_nombre || 'Servicio'} | ${formatCOP(c.monto_total)} ${badge}`;
      });

      await sendWhatsAppText(
        env,
        senderClean,
        `📅 *Agenda Próximos 7 Días (${citas.length} cita/s)*\n\n${lines.join('\n')}`
      );
      return true;
    }

    const targetYmd = getTodayBogotaYmd(Date.now() + (isTomorrow ? 24 * 60 * 60 * 1000 : 0));
    const { dayStartUtc, dayEndUtc } = getBogotaDayUtcBounds(targetYmd);

    const { results } = await env.DB.prepare(
      `SELECT c.*, s.nombre AS servicio_nombre
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.fecha_hora_inicio >= ?1
         AND c.fecha_hora_inicio <= ?2
         AND c.estado IN ('CONFIRMADA', 'PENDIENTE_APROBACION', 'PENDIENTE_PAGO')
       ORDER BY c.fecha_hora_inicio ASC`
    )
      .bind(dayStartUtc, dayEndUtc)
      .all<CitaConServicioRow>();

    const citas = (results || []).filter(
      (c) => c.estado === 'CONFIRMADA' || isPendingCashApprovalCita(c)
    );
    const labelDia = isTomorrow ? `MAÑANA (${targetYmd})` : `HOY (${targetYmd})`;

    if (citas.length === 0) {
      await sendWhatsAppText(
        env,
        senderClean,
        `📅 *Agenda ${labelDia} · ${NOMBRE_OFICIAL_NEGOCIO}*\nNo hay citas registradas para este día.\n\n💡 Puedes escribir *AGENDA MAÑANA*, *AGENDA SEMANA* o *MENU* para ver todos tus comandos.`
      );
      return true;
    }

    const lines = citas.map((c) => {
      const hhmm = formatBogotaDateTimeReadable(c.fecha_hora_inicio).slice(11, 16);
      const badge = isPendingCashApprovalCita(c) ? '⏳ Efectivo por aprobar' : '✅ Confirmada';
      return `• *${hhmm}* — ${c.cliente_nombre} | ${c.servicio_nombre || 'Servicio'} | ${formatCOP(c.monto_total)} (${c.metodo_pago || 'ONLINE'}) · ${badge}`;
    });

    await sendWhatsAppText(
      env,
      senderClean,
      `📅 *Agenda ${labelDia} (${citas.length} cita/s)*\n\n${lines.join('\n')}`
    );
    return true;
  }

  // 5. Reactivar o pausar el bot para una clienta desde WhatsApp: "BOT 3105551234 ON" / "BOT 3105551234 OFF"
  const botToggleMatch = text.match(/^bot\s+(\+?\d{10,15})\s+(on|off|activar|pausar)$/i);
  if (botToggleMatch) {
    const targetPhone = normalizeWhatsAppPhone(botToggleMatch[1]);
    const turnOn = /^(?:on|activar)$/i.test(botToggleMatch[2]);

    const existing = await env.DB.prepare(
      'SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1'
    )
      .bind(targetPhone)
      .first<ChatSesionRow>();

    const session = parseChatSession(existing?.historial_json);
    session.human_takeover = !turnOn;
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
      .bind(targetPhone, JSON.stringify(session), nowIso)
      .run();

    await sendWhatsAppText(
      env,
      senderClean,
      turnOn
        ? `🤖 Bot IA *REACTIVADO* para +${targetPhone}.`
        : `✋ Bot IA *PAUSADO* para +${targetPhone} (atención manual de Mamá).`
    );
    return true;
  }

  return false;
}

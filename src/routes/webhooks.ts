import { Hono } from 'hono';
import {
  ChatSesionRow,
  CitaConServicioRow,
  CitaMetaRow,
  Env,
  formatCOP,
  isCompletedCita,
  isPrepaidCita,
  NOMBRE_OFICIAL_NEGOCIO,
  TEXTO_LEGAL_RETENCION_20,
} from '../types';
import {
  verifyWompiWebhookSignature,
  WompiWebhookPayload,
} from '../services/wompi';
import {
  BoldWebhookEvent,
  verifyBoldWebhookSignature,
} from '../services/bold';
import {
  downloadWhatsAppMediaAsBase64,
  isAuthorizedAdminPhone,
  normalizeWhatsAppPhone,
  notifyAdminPhonesText,
  sendWhatsAppTemplate,
} from '../services/whatsapp';
import { handleIncomingWhatsAppMessage, parseChatSession } from '../services/gemini-bot';
import { handleAdminWhatsAppQuoteCommand } from '../services/quotes';
import {
  handleAdminWhatsAppCashAndAgendaCommand,
  sendAdminFallbackReply,
} from '../services/cash-requests';
import {
  archiveCitaFromNotion,
  syncCitaToNotion,
  syncNotionBidirectional,
  verifyNotionWebhookSignature,
} from '../services/notion';
import {
  findBookingConflict,
  formatBogotaDateTimeReadable,
} from '../services/availability';
import {
  buildClientCitaUrl,
  isLocalDevEnv,
  verifyMetaWebhookSignature,
} from '../services/security';
import { ensurePlatformTables } from '../services/db-init';

export const webhookRoutes = new Hono<{ Bindings: Env }>();

const recentWebhookIds = new Set<string>();
let lastWebhookCleanupAt = 0;

async function claimWebhookEvent(env: Env, eventId: string, canal: string): Promise<boolean> {
  if (!eventId) return true;
  if (recentWebhookIds.has(eventId)) return false;

  try {
    await ensurePlatformTables(env);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const res = await env.DB.prepare(
      `INSERT INTO webhook_eventos (event_id, canal, created_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(event_id) DO NOTHING`
    )
      .bind(eventId, canal, nowIso)
      .run();

    if ((res.meta?.changes ?? 0) === 0) {
      recentWebhookIds.add(eventId);
      return false;
    }

    if (recentWebhookIds.size > 1000) {
      recentWebhookIds.clear();
    }
    recentWebhookIds.add(eventId);

    // Limpieza ocasional de eventos mayores a 7 días
    if (nowMs - lastWebhookCleanupAt > 6 * 60 * 60 * 1000) {
      lastWebhookCleanupAt = nowMs;
      const cutoff = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
      await env.DB.prepare('DELETE FROM webhook_eventos WHERE created_at < ?1')
        .bind(cutoff)
        .run()
        .catch(() => {});
    }

    return true;
  } catch {
    // No bloquear procesamiento si falla la tabla de deduplicación
    recentWebhookIds.add(eventId);
    return true;
  }
}

async function readCitaMeta(env: Env, citaId: string): Promise<CitaMetaRow | null> {
  try {
    await ensurePlatformTables(env);
    const row = await env.DB.prepare(
      `SELECT cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
              metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
       FROM citas_meta
       WHERE cita_id = ?1`
    )
      .bind(citaId)
      .first<CitaMetaRow>();
    return row || null;
  } catch {
    return null;
  }
}

async function upsertPaidMeta(
  env: Env,
  cita: CitaConServicioRow,
  existingMeta: CitaMetaRow | null,
  paidCop: number
): Promise<{ montoPagado: number; saldoPendiente: number }> {
  const safePaid = Math.max(0, Math.round(paidCop));
  const saldoPendiente = Math.max(0, Math.round(cita.monto_total - safePaid));
  const nowIso = new Date().toISOString();
  const modalidad = existingMeta?.modalidad_pago || (saldoPendiente > 0 ? 'ABONO_30' : 'TOTAL');

  await ensurePlatformTables(env).catch(() => {});
  await env.DB.prepare(
    `INSERT INTO citas_meta (
       cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
       metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT(cita_id) DO UPDATE SET
       monto_pagado = excluded.monto_pagado,
       saldo_pendiente = excluded.saldo_pendiente,
       updated_at = excluded.updated_at`
  )
    .bind(
      cita.id,
      modalidad,
      existingMeta?.monto_online_esperado || safePaid,
      safePaid,
      saldoPendiente,
      existingMeta?.metodo_saldo || null,
      existingMeta?.combo_servicios_json || null,
      existingMeta?.terminos_aceptados_at || null,
      existingMeta?.reagendamientos || 0,
      nowIso
    )
    .run()
    .catch(() => {});

  return { montoPagado: safePaid, saldoPendiente };
}

/**
 * POST /webhooks/wompi
 * 1. Valida obligatoriamente la firma criptográfica `x-event-checksum` usando SHA-256 con WOMPI_EVENTS_SECRET.
 * 2. Busca por `transaction.reference`, `payment_link_id` o `sku`.
 * 3. Verifica moneda COP y monto contra `citas_meta.monto_online_esperado` (o `cita.monto_total`).
 * 4. NO borra la fila en DECLINED/ERROR (permite reintentos en el mismo link).
 * 5. Detecta pagos aprobados tardíos con cruce de horario para alertar y jamás perder el dinero.
 */
webhookRoutes.post('/wompi', async (c) => {
  let payload: WompiWebhookPayload;
  try {
    payload = await c.req.json<WompiWebhookPayload>();
  } catch {
    return c.json({ ok: false, error: 'Payload JSON inválido' }, 400);
  }

  const headerChecksum =
    c.req.header('x-event-checksum') || c.req.header('X-Event-Checksum');

  const isValidSignature = await verifyWompiWebhookSignature(
    payload,
    headerChecksum,
    c.env.WOMPI_EVENTS_SECRET
  );

  if (!isValidSignature) {
    return c.json(
      { ok: false, error: 'Firma x-event-checksum inválida o no autorizada' },
      401
    );
  }

  if (payload.event !== 'transaction.updated' || !payload.data?.transaction) {
    return c.json({ ok: true, ignored: true, event: payload.event });
  }

  const tx = payload.data.transaction;
  const primaryRef = (tx.reference || '').trim();
  const secondaryRef = (tx.payment_link_id || tx.sku || primaryRef).trim();

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.wompi_reference = ?1 OR c.wompi_reference = ?2
     LIMIT 1`
  )
    .bind(primaryRef, secondaryRef)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json(
      { ok: false, error: `No se encontró cita con referencia=${primaryRef || secondaryRef}` },
      404
    );
  }

  if (tx.status === 'APPROVED') {
    const meta = await readCitaMeta(c.env, cita.id);
    const expectedCop =
      meta && meta.monto_online_esperado > 0 ? meta.monto_online_esperado : cita.monto_total;
    const paidCop = Math.round(Number(tx.amount_in_cents || 0) / 100);
    const currency = String(tx.currency || 'COP').toUpperCase();

    if (currency !== 'COP' || paidCop < expectedCop - 1) {
      await notifyAdminPhonesText(
        c.env,
        `🚨 *[${NOMBRE_OFICIAL_NEGOCIO} - Alerta de Monto en Wompi]*\nCita: ${cita.id}\nEsperado: ${formatCOP(expectedCop)}\nRecibido: ${paidCop} ${currency}\nTx: ${tx.id}`
      ).catch(() => {});
      return c.json(
        { ok: false, error: 'El monto o moneda del pago no coincide con el valor esperado.' },
        400
      );
    }

    // IDEMPOTENCIA: Si la cita ya fue confirmada o está en reembolso por cruce tardío, no duplicar alertas
    if (cita.estado === 'CONFIRMADA' || cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE') {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: cita.estado,
        transaction_id: tx.id,
        message: 'Evento ya procesado previamente; no se reenvían notificaciones duplicadas.',
      });
    }

    const lateConflict = await findBookingConflict(
      c.env.DB,
      cita.fecha_hora_inicio,
      cita.fecha_hora_fin,
      cita.id,
      c.env
    );
    const targetEstado = lateConflict ? 'REEMBOLSO_MANUAL_PENDIENTE' : 'CONFIRMADA';
    const paidReembolso80 = Math.round(paidCop * 0.8);

    const updateRes = await c.env.DB.prepare(
      `UPDATE citas
       SET estado = ?1,
           wompi_transaction_id = ?2,
           metodo_pago = ?3,
           monto_reembolso_80 = ?4
       WHERE id = ?5 AND estado NOT IN ('CONFIRMADA', 'REEMBOLSO_MANUAL_PENDIENTE', 'REEMBOLSADA')`
    )
      .bind(targetEstado, tx.id, tx.payment_method_type || 'WOMPI', paidReembolso80, cita.id)
      .run();

    if (updateRes.meta.changes === 0) {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: targetEstado,
        transaction_id: tx.id,
      });
    }

    const { montoPagado, saldoPendiente } = await upsertPaidMeta(c.env, cita, meta, paidCop);

    const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
    const fechaLegible = formatBogotaDateTimeReadable(cita.fecha_hora_inicio);
    const totalStr = formatCOP(cita.monto_total);
    const pagadoStr = formatCOP(montoPagado);
    const reembolso80Str = formatCOP(paidReembolso80);
    const { url: linkGestionCita } = await buildClientCitaUrl(c.env, cita.id);

    if (lateConflict) {
      const clientConflictText =
        `⚠️ *Recibimos tu pago en ${NOMBRE_OFICIAL_NEGOCIO}, pero ese horario se ocupó*\n\n` +
        `Hola *${cita.cliente_nombre}*, tu pago de *${pagadoStr}* en Wompi (Tx: ${tx.id}) llegó después de los 20 min de bloqueo y ese bloque ya fue reservado.\n` +
        `¡Tu dinero está 100% seguro! Ya notificamos prioritariamente a nuestra especialista para **reagendarte a una nueva hora** o gestionar tu devolución.\n` +
        `🎟️ *Tu ticket privado:* ${linkGestionCita}`;
      const adminConflictText =
        `🚨 *[${NOMBRE_OFICIAL_NEGOCIO} - Pago Wompi Tardío con Horario Ocupado]*\n` +
        `• ID Cita: ${cita.id}\n` +
        `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
        `• Servicio: ${servicioNombre}\n` +
        `• Hora deseada (ocupada): ${fechaLegible}\n` +
        `• Pagado recibido: ${pagadoStr} (Tx: ${tx.id})\n` +
        `• Acción: Reagendar con la clienta en tu Panel o procesar reembolso.`;

      await Promise.allSettled([
        sendWhatsAppTemplate(c.env, cita.cliente_telefono, 'cita_confirmada', [cita.cliente_nombre, servicioNombre, fechaLegible, pagadoStr, reembolso80Str], 'es_CO', clientConflictText),
        notifyAdminPhonesText(c.env, adminConflictText),
      ]);

      return c.json({
        ok: true,
        cita_id: cita.id,
        estado: 'REEMBOLSO_MANUAL_PENDIENTE',
        conflict: true,
        transaction_id: tx.id,
      });
    }

    const saldoLine =
      saldoPendiente > 0
        ? `\n• *Abono pagado hoy:* ${pagadoStr}\n• *Saldo pendiente al asistir:* ${formatCOP(saldoPendiente)}`
        : `\n• *Total pagado (100%):* ${pagadoStr}`;

    const clientConfirmationText =
      `✅ *¡Pago Aprobado y Reserva Confirmada en ${NOMBRE_OFICIAL_NEGOCIO}!*\n\n` +
      `Hola *${cita.cliente_nombre}*, hemos recibido tu pago en Wompi.\n` +
      `• *Servicio:* ${servicioNombre}\n` +
      `• *Fecha/Hora:* ${fechaLegible}${saldoLine}\n` +
      `• *Ref. Wompi:* ${primaryRef || secondaryRef} (Tx: ${tx.id})\n` +
      `• *Ver o gestionar tu cita:* ${linkGestionCita}\n\n` +
      `📌 ${TEXTO_LEGAL_RETENCION_20} (Reembolso 80% sobre lo pagado: ${reembolso80Str}).`;

    await sendWhatsAppTemplate(
      c.env,
      cita.cliente_telefono,
      'cita_confirmada',
      [
        cita.cliente_nombre,
        servicioNombre,
        fechaLegible,
        pagadoStr,
        reembolso80Str,
      ],
      'es_CO',
      clientConfirmationText
    );

    const adminAlertText =
      `💰 *[${NOMBRE_OFICIAL_NEGOCIO} - Nueva Reserva Confirmada y Pagada]*\n` +
      `• ID Cita: ${cita.id}\n` +
      `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
      `• Servicio: ${servicioNombre}\n` +
      `• Fecha/Hora: ${fechaLegible}\n` +
      `• Valor total: ${totalStr} | Pagado hoy: ${pagadoStr}` +
      (saldoPendiente > 0 ? ` | Saldo en salón: ${formatCOP(saldoPendiente)}` : '') +
      `\n• Reembolso 80% sobre pagado si cancela: ${reembolso80Str}\n` +
      `• Transacción Wompi: ${tx.id} (${tx.payment_method_type || 'WOMPI'})`;

    await Promise.allSettled([
      notifyAdminPhonesText(c.env, adminAlertText),
      syncCitaToNotion(c.env, {
        ...cita,
        estado: 'CONFIRMADA',
        wompi_transaction_id: tx.id,
        metodo_pago: tx.payment_method_type || 'WOMPI',
        monto_reembolso_80: paidReembolso80,
      }),
    ]);

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CONFIRMADA',
      transaction_id: tx.id,
    });
  }

  // NO borrar la cita en DECLINED / ERROR para permitir reintentos inmediatos en el mismo checkout.
  // Solo eliminar en VOIDED cuando no esté completada ni ya cobrada.
  if (tx.status === 'VOIDED' && !isCompletedCita(cita) && cita.estado === 'PENDIENTE_PAGO') {
    await c.env.DB.prepare(`DELETE FROM citas WHERE id = ?1 AND estado = 'PENDIENTE_PAGO'`)
      .bind(cita.id)
      .run();
    await archiveCitaFromNotion(c.env, cita.id).catch(() => {});
    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CANCELADA',
      eliminada_de_agenda: true,
      transaction_status: tx.status,
    });
  }

  return c.json({ ok: true, status: tx.status, retained_for_retry: ['DECLINED', 'ERROR'].includes(tx.status) });
});

/**
 * POST /webhooks/bold
 * 1. Valida firma `x-bold-signature` EXCLUSIVAMENTE con `BOLD_SECRET_KEY`.
 * 2. Verifica moneda y monto contra `citas_meta.monto_online_esperado` (o `cita.monto_total`).
 * 3. NO borra la cita en `SALE_REJECTED` (permite reintentos en el mismo link).
 * 4. Maneja pagos aprobados tardíos con conflicto sin perder el dinero.
 */
webhookRoutes.post('/bold', async (c) => {
  const rawBody = await c.req.text();
  const signatureHeader =
    c.req.header('x-bold-signature') || c.req.header('X-Bold-Signature');

  const isValidSignature = await verifyBoldWebhookSignature(
    rawBody,
    signatureHeader,
    c.env.BOLD_SECRET_KEY
  );

  if (!isValidSignature) {
    return c.json(
      { ok: false, error: 'Firma x-bold-signature inválida o no autorizada' },
      401
    );
  }

  let payload: BoldWebhookEvent;
  try {
    payload = JSON.parse(rawBody) as BoldWebhookEvent;
  } catch {
    return c.json({ ok: false, error: 'Payload JSON inválido' }, 400);
  }

  const reference =
    payload.data?.metadata?.reference ||
    payload.data?.payment_link ||
    payload.data?.reference ||
    payload.subject ||
    '';

  if (!reference) {
    return c.json({ ok: true, ignored: true, reason: 'Sin referencia de cita' });
  }

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.wompi_reference = ?1`
  )
    .bind(reference)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json(
      { ok: false, error: `No se encontró cita con referencia=${reference}` },
      404
    );
  }

  const txId = payload.data?.payment_id || payload.id || `bold-${Date.now()}`;

  if (payload.type === 'SALE_APPROVED') {
    const meta = await readCitaMeta(c.env, cita.id);
    const expectedCop =
      meta && meta.monto_online_esperado > 0 ? meta.monto_online_esperado : cita.monto_total;

    const reportedTotal = payload.data?.amount?.total;
    const reportedCurrency = String(payload.data?.amount?.currency || 'COP').toUpperCase();
    const paidCop =
      typeof reportedTotal === 'number' && Number.isFinite(reportedTotal) && reportedTotal > 0
        ? Math.round(reportedTotal)
        : expectedCop;

    if (reportedCurrency !== 'COP' || paidCop < expectedCop - 1) {
      await notifyAdminPhonesText(
        c.env,
        `🚨 *[${NOMBRE_OFICIAL_NEGOCIO} - Alerta de Monto en Bold]*\nCita: ${cita.id}\nEsperado: ${formatCOP(expectedCop)}\nRecibido: ${paidCop} ${reportedCurrency}\nTx: ${txId}`
      ).catch(() => {});
      return c.json(
        { ok: false, error: 'El monto o moneda del pago Bold no coincide con el valor esperado.' },
        400
      );
    }

    if (cita.estado === 'CONFIRMADA' || cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE') {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: cita.estado,
        transaction_id: txId,
      });
    }

    const lateConflict = await findBookingConflict(
      c.env.DB,
      cita.fecha_hora_inicio,
      cita.fecha_hora_fin,
      cita.id,
      c.env
    );
    const targetEstado = lateConflict ? 'REEMBOLSO_MANUAL_PENDIENTE' : 'CONFIRMADA';
    const paidReembolso80 = Math.round(paidCop * 0.8);

    const updateRes = await c.env.DB.prepare(
      `UPDATE citas
       SET estado = ?1,
           wompi_transaction_id = ?2,
           metodo_pago = ?3,
           monto_reembolso_80 = ?4
       WHERE id = ?5 AND estado NOT IN ('CONFIRMADA', 'REEMBOLSO_MANUAL_PENDIENTE', 'REEMBOLSADA')`
    )
      .bind(targetEstado, txId, payload.data?.payment_method || 'BOLD', paidReembolso80, cita.id)
      .run();

    if (updateRes.meta.changes === 0) {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: targetEstado,
        transaction_id: txId,
      });
    }

    const { montoPagado, saldoPendiente } = await upsertPaidMeta(c.env, cita, meta, paidCop);

    const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
    const fechaLegible = formatBogotaDateTimeReadable(cita.fecha_hora_inicio);
    const totalStr = formatCOP(cita.monto_total);
    const pagadoStr = formatCOP(montoPagado);
    const reembolso80Str = formatCOP(paidReembolso80);
    const { url: linkGestionCita } = await buildClientCitaUrl(c.env, cita.id);

    if (lateConflict) {
      const clientConflictText =
        `⚠️ *Recibimos tu pago en Bold (${NOMBRE_OFICIAL_NEGOCIO}), pero ese horario se ocupó*\n\n` +
        `Hola *${cita.cliente_nombre}*, tu pago de *${pagadoStr}* (Tx: ${txId}) llegó después de la ventana de bloqueo y ese espacio ya fue ocupado.\n` +
        `¡Tu dinero está seguro! Ya avisamos con prioridad a nuestra especialista para **reagendarte a una nueva hora** o devolverte el valor.\n` +
        `🎟️ *Tu ticket privado:* ${linkGestionCita}`;
      const adminConflictText =
        `🚨 *[${NOMBRE_OFICIAL_NEGOCIO} - Pago Bold Tardío con Horario Ocupado]*\n` +
        `• ID Cita: ${cita.id}\n` +
        `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
        `• Servicio: ${servicioNombre}\n` +
        `• Hora deseada (ocupada): ${fechaLegible}\n` +
        `• Pagado recibido: ${pagadoStr} (Tx: ${txId})\n` +
        `• Acción: Reagendar con la clienta en tu Panel o procesar reembolso.`;

      await Promise.allSettled([
        sendWhatsAppTemplate(c.env, cita.cliente_telefono, 'cita_confirmada', [cita.cliente_nombre, servicioNombre, fechaLegible, pagadoStr, reembolso80Str], 'es_CO', clientConflictText),
        notifyAdminPhonesText(c.env, adminConflictText),
      ]);

      return c.json({
        ok: true,
        cita_id: cita.id,
        estado: 'REEMBOLSO_MANUAL_PENDIENTE',
        conflict: true,
        transaction_id: txId,
      });
    }

    const saldoLine =
      saldoPendiente > 0
        ? `\n• *Abono pagado hoy:* ${pagadoStr}\n• *Saldo pendiente al asistir:* ${formatCOP(saldoPendiente)}`
        : `\n• *Total pagado (100%):* ${pagadoStr}`;

    const clientConfirmationText =
      `✅ *¡Pago Aprobado en Bold y Reserva Confirmada en ${NOMBRE_OFICIAL_NEGOCIO}!*\n\n` +
      `Hola *${cita.cliente_nombre}*, hemos recibido tu pago en Bold.\n` +
      `• *Servicio:* ${servicioNombre}\n` +
      `• *Fecha/Hora:* ${fechaLegible}${saldoLine}\n` +
      `• *Referencia:* ${reference} (Tx: ${txId})\n` +
      `• *Ver o gestionar tu cita:* ${linkGestionCita}\n\n` +
      `📌 ${TEXTO_LEGAL_RETENCION_20} (Reembolso 80% sobre lo pagado: ${reembolso80Str}).`;

    await sendWhatsAppTemplate(
      c.env,
      cita.cliente_telefono,
      'cita_confirmada',
      [
        cita.cliente_nombre,
        servicioNombre,
        fechaLegible,
        pagadoStr,
        reembolso80Str,
      ],
      'es_CO',
      clientConfirmationText
    );

    const adminAlertText =
      `💰 *[${NOMBRE_OFICIAL_NEGOCIO} - Nueva Reserva Confirmada y Pagada en Bold]*\n` +
      `• ID Cita: ${cita.id}\n` +
      `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
      `• Servicio: ${servicioNombre}\n` +
      `• Fecha/Hora: ${fechaLegible}\n` +
      `• Valor total: ${totalStr} | Pagado hoy: ${pagadoStr}` +
      (saldoPendiente > 0 ? ` | Saldo en salón: ${formatCOP(saldoPendiente)}` : '') +
      `\n• Reembolso 80% sobre pagado si cancela: ${reembolso80Str}\n` +
      `• Transacción Bold: ${txId}`;

    await Promise.allSettled([
      notifyAdminPhonesText(c.env, adminAlertText),
      syncCitaToNotion(c.env, {
        ...cita,
        estado: 'CONFIRMADA',
        wompi_transaction_id: txId,
        metodo_pago: payload.data?.payment_method || 'BOLD',
        monto_reembolso_80: paidReembolso80,
      }),
    ]);

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CONFIRMADA',
      transaction_id: txId,
    });
  }

  // Solo borrar si la venta fue anulada (VOID_APPROVED) y nunca en SALE_REJECTED para permitir reintentos
  if (payload.type === 'VOID_APPROVED' && !isCompletedCita(cita)) {
    if (isPrepaidCita(cita)) {
      await c.env.DB.prepare(
        `UPDATE citas SET estado = 'REEMBOLSO_MANUAL_PENDIENTE' WHERE id = ?1`
      )
        .bind(cita.id)
        .run();
      await archiveCitaFromNotion(c.env, cita.id).catch(() => {});
    } else if (cita.estado === 'PENDIENTE_PAGO') {
      await c.env.DB.prepare(`DELETE FROM citas WHERE id = ?1 AND estado = 'PENDIENTE_PAGO'`)
        .bind(cita.id)
        .run();
      await archiveCitaFromNotion(c.env, cita.id).catch(() => {});
    }

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CANCELADA',
      event_type: payload.type,
    });
  }

  return c.json({
    ok: true,
    event_type: payload.type,
    retained_for_retry: payload.type === 'SALE_REJECTED',
  });
});

/**
 * GET /webhooks/whatsapp
 * Validación oficial de Meta Cloud API (hub.challenge).
 */
webhookRoutes.get('/whatsapp', (c) => {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  if (mode === 'subscribe' && token && token === c.env.WHATSAPP_VERIFY_TOKEN) {
    return c.text(challenge || '', 200);
  }

  return c.text('Forbidden: WHATSAPP_VERIFY_TOKEN no coincide', 403);
});

interface MetaWhatsAppWebhookBody {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        contacts?: Array<{
          profile?: { name?: string };
          wa_id?: string;
        }>;
        messages?: Array<{
          from: string;
          id: string;
          timestamp: string;
          type: string;
          text?: {
            body: string;
          };
          image?: {
            id?: string;
            caption?: string;
            mime_type?: string;
          };
        }>;
        // Coexistencia WhatsApp Business App: mensajes que Mamá responde directo desde la app del celular
        message_echoes?: Array<{
          from?: string;
          to?: string;
          id?: string;
          timestamp?: string;
          type?: string;
          text?: {
            body?: string;
          };
        }>;
      };
    }>;
  }>;
}

/**
 * POST /webhooks/whatsapp
 * 1. Exige firma `X-Hub-Signature-256` con `META_APP_SECRET` fuera de entorno local.
 * 2. Deduplica `msg.id` y `echo.id` vía `webhook_eventos` para evitar respuestas/cotizaciones duplicadas en reintentos.
 * 3. Responde 200 OK de inmediato usando `c.executionCtx.waitUntil(...)` (habilitado en Vercel Edge y Cloudflare).
 */
webhookRoutes.post('/whatsapp', async (c) => {
  const rawBody = await c.req.text();
  const metaSecret = (c.env.META_APP_SECRET || '').trim();

  if (!metaSecret && !isLocalDevEnv(c.env)) {
    return c.json(
      { ok: false, error: 'Webhook no configurado: falta META_APP_SECRET en producción.' },
      503
    );
  }

  if (metaSecret) {
    const signatureHeader =
      c.req.header('X-Hub-Signature-256') || c.req.header('x-hub-signature-256');
    const isValidMetaSig = await verifyMetaWebhookSignature(
      rawBody,
      signatureHeader,
      metaSecret
    );
    if (!isValidMetaSig) {
      return c.json(
        { ok: false, error: 'Firma X-Hub-Signature-256 inválida o no autorizada' },
        401
      );
    }
  }

  let body: MetaWhatsAppWebhookBody;
  try {
    body = JSON.parse(rawBody) as MetaWhatsAppWebhookBody;
  } catch {
    return c.json({ ok: false, error: 'Payload JSON inválido' }, 400);
  }

  const entries = body.entry || [];
  const incomingTasks: Array<{
    msgId?: string;
    from: string;
    text: string;
    isImage?: boolean;
    mediaId?: string;
    mimeType?: string;
    contactName?: string;
  }> = [];

  const echoTasks: Array<{ echoId?: string; to: string; text: string }> = [];

  for (const entry of entries) {
    for (const change of entry.changes || []) {
      if (change.field === 'smb_message_echoes' || Array.isArray(change.value?.message_echoes)) {
        for (const echo of change.value?.message_echoes || []) {
          const toPhone = normalizeWhatsAppPhone(echo.to || '');
          const echoText = (echo.text?.body || '').trim();
          if (toPhone && echoText) {
            echoTasks.push({ echoId: echo.id, to: toPhone, text: echoText });
          }
        }
      }

      const contactName = change.value?.contacts?.[0]?.profile?.name || 'Clienta WhatsApp';
      const messages = change.value?.messages || [];
      for (const msg of messages) {
        if (msg.type === 'text' && msg.text?.body && msg.from) {
          incomingTasks.push({ msgId: msg.id, from: msg.from, text: msg.text.body, contactName });
        } else if (msg.type === 'image' && msg.from) {
          const caption = (msg.image?.caption || '').trim();
          const syntheticText = caption
            ? `[Foto enviada para cotizar] Comentario de la clienta: "${caption}"`
            : '[Foto enviada de referencia de uñas o cabello para cotizar precio exacto]';
          incomingTasks.push({
            msgId: msg.id,
            from: msg.from,
            text: syntheticText,
            isImage: true,
            mediaId: msg.image?.id,
            mimeType: msg.image?.mime_type,
            contactName,
          });
        }
      }
    }
  }

  const processAllMessages = async () => {
    for (const echo of echoTasks) {
      try {
        if (echo.echoId) {
          const isNew = await claimWebhookEvent(c.env, `echo:${echo.echoId}`, 'WHATSAPP_ECHO');
          if (!isNew) continue;
        }
        const existing = await c.env.DB.prepare(
          'SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1'
        )
          .bind(echo.to)
          .first<ChatSesionRow>();

        const session = parseChatSession(existing?.historial_json);
        const nowIso = new Date().toISOString();
        const wantsReactivate = /^(\/bot|reactivar\s+bot|bot\s+on)$/i.test(echo.text);
        session.human_takeover = !wantsReactivate;
        session.turns.push({
          role: 'model',
          text: echo.text,
          sender: 'admin',
          timestamp: nowIso,
        });
        if (session.turns.length > 25) {
          session.turns = session.turns.slice(session.turns.length - 25);
        }

        await c.env.DB.prepare(
          `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
           VALUES (?1, ?2, ?3)
           ON CONFLICT(telefono) DO UPDATE SET
             historial_json = excluded.historial_json,
             updated_at = excluded.updated_at`
        )
          .bind(echo.to, JSON.stringify(session), nowIso)
          .run();
      } catch (err) {
        console.error(`Error procesando echo WhatsApp Business hacia ${echo.to}:`, err);
      }
    }

    for (const task of incomingTasks) {
      try {
        if (task.msgId) {
          const isNew = await claimWebhookEvent(c.env, `msg:${task.msgId}`, 'WHATSAPP');
          if (!isNew) continue;
        }

        // 1. Si el mensaje viene de alguno de los teléfonos autorizados de Mamá (personal o corporativo)
        if (!task.isImage && isAuthorizedAdminPhone(c.env, task.from)) {
          const testClientMatch = task.text
            .trim()
            .match(/^[/\\]?(?:probar\s+bot|modo\s+clienta)\s+(.+)$/i);
          if (testClientMatch) {
            await handleIncomingWhatsAppMessage(c.env, task.from, testClientMatch[1].trim());
            continue;
          }

          const handledAsAdminCashOrAgenda = await handleAdminWhatsAppCashAndAgendaCommand(
            c.env,
            task.from,
            task.text
          );
          if (handledAsAdminCashOrAgenda) {
            continue;
          }

          const handledAsAdminQuote = await handleAdminWhatsAppQuoteCommand(
            c.env,
            task.from,
            task.text
          );
          if (handledAsAdminQuote) {
            continue;
          }

          await sendAdminFallbackReply(c.env, task.from);
          continue;
        }

        if (task.isImage && task.mediaId) {
          const downloaded = await downloadWhatsAppMediaAsBase64(c.env, task.mediaId);
          await handleIncomingWhatsAppMessage(c.env, task.from, task.text, {
            base64: downloaded.ok ? downloaded.base64 : undefined,
            mimeType: downloaded.mimeType || task.mimeType || 'image/jpeg',
            mediaId: task.mediaId,
            contactName: task.contactName,
          });
          continue;
        }

        await handleIncomingWhatsAppMessage(c.env, task.from, task.text);
      } catch (err) {
        console.error(`Error procesando mensaje WhatsApp de ${task.from}:`, err);
      }
    }
  };

  try {
    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(processAllMessages());
    } else {
      await processAllMessages();
    }
  } catch {
    await processAllMessages();
  }

  return c.json({
    ok: true,
    queued: incomingTasks.length,
    echoes: echoTasks.length,
  });
});

/**
 * POST /webhooks/notion
 * Recibe eventos en tiempo real de Notion Webhooks.
 * - Solo permite handshake verification_token cuando NOTION_WEBHOOK_SECRET no está configurado
 *   y NO devuelve el token en el JSON.
 * - Exige X-Notion-Signature válida fuera de localhost cuando NOTION_WEBHOOK_SECRET está configurado.
 */
webhookRoutes.post('/notion', async (c) => {
  const rawBody = await c.req.text();
  const notionSecret = (c.env.NOTION_WEBHOOK_SECRET || '').trim();

  let payload: { verification_token?: string; type?: string; [key: string]: unknown };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ ok: false, error: 'Payload JSON inválido' }, 400);
  }

  if (payload.verification_token) {
    if (notionSecret) {
      return c.json({ ok: false, error: 'El webhook de Notion ya está verificado.' }, 403);
    }
    console.log('Notion webhook verification handshake recibido (configura NOTION_WEBHOOK_SECRET en el entorno).');
    return c.json({ ok: true });
  }

  if (!notionSecret && !isLocalDevEnv(c.env)) {
    return c.json(
      { ok: false, error: 'Webhook no configurado: falta NOTION_WEBHOOK_SECRET en producción.' },
      503
    );
  }

  if (notionSecret) {
    const sig =
      c.req.header('X-Notion-Signature') || c.req.header('x-notion-signature');
    const valid = await verifyNotionWebhookSignature(rawBody, sig, notionSecret);
    if (!valid) {
      return c.json({ ok: false, error: 'Firma X-Notion-Signature inválida' }, 401);
    }
  }

  const runSync = async () => {
    await syncNotionBidirectional(c.env, { minIntervalMs: 0, includePush: false });
  };

  try {
    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(runSync());
    } else {
      await runSync();
    }
  } catch {
    await runSync();
  }

  return c.json({ ok: true, event: payload.type || 'notion.sync' });
});

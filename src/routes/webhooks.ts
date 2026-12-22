import { Hono } from 'hono';
import {
  ChatSesionRow,
  CitaConServicioRow,
  Env,
  formatCOP,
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
  syncCitaToNotion,
  syncNotionBidirectional,
  verifyNotionWebhookSignature,
} from '../services/notion';
import { formatBogotaDateTimeReadable } from '../services/availability';
import {
  buildClientCitaUrl,
  verifyMetaWebhookSignature,
} from '../services/security';

export const webhookRoutes = new Hono<{ Bindings: Env }>();

/**
 * POST /webhooks/wompi
 * REQUISITO 3D:
 * 1. Valida obligatoriamente la firma criptográfica `x-event-checksum` usando SHA-256 con WOMPI_EVENTS_SECRET
 *    (rechaza con 401 si falla o no está configurada).
 * 2. Actualización idempotente en D1: si la cita ya se encuentra en estado `CONFIRMADA`,
 *    no reenvía alertas duplicadas a la clienta ni al ADMIN_PHONE.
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
  const reference = tx.reference;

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
      { ok: false, error: `No se encontró cita con wompi_reference=${reference}` },
      404
    );
  }

  if (tx.status === 'APPROVED') {
    // IDEMPOTENCIA: Si la cita ya fue confirmada en un intento previo del webhook, no duplicar alertas
    if (cita.estado === 'CONFIRMADA') {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: 'CONFIRMADA',
        transaction_id: tx.id,
        message: 'Evento ya procesado previamente; no se reenvían notificaciones duplicadas.',
      });
    }

    const updateRes = await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'CONFIRMADA',
           wompi_transaction_id = ?1,
           metodo_pago = ?2
       WHERE id = ?3 AND estado != 'CONFIRMADA'`
    )
      .bind(tx.id, tx.payment_method_type || 'WOMPI', cita.id)
      .run();

    // Si otra petición concurrente ya actualizó la fila a CONFIRMADA, salir sin duplicar mensajes
    if (updateRes.meta.changes === 0) {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: 'CONFIRMADA',
        transaction_id: tx.id,
      });
    }

    const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
    const totalStr = formatCOP(cita.monto_total);
    const reembolso80Str = formatCOP(cita.monto_reembolso_80);
    const { url: linkGestionCita } = await buildClientCitaUrl(c.env, cita.id);

    const clientConfirmationText =
      `✅ *¡Pago Aprobado y Reserva Confirmada en ${NOMBRE_OFICIAL_NEGOCIO}!*\n\n` +
      `Hola *${cita.cliente_nombre}*, hemos recibido tu pago en Wompi.\n` +
      `• *Servicio:* ${servicioNombre}\n` +
      `• *Inicio:* ${cita.fecha_hora_inicio}\n` +
      `• *Total pagado (100%):* ${totalStr}\n` +
      `• *Ref. Wompi:* ${reference} (Tx: ${tx.id})\n` +
      `• *Ver o gestionar tu cita:* ${linkGestionCita}\n\n` +
      `📌 ${TEXTO_LEGAL_RETENCION_20} (Monto de reembolso 80%: ${reembolso80Str}).`;

    await sendWhatsAppTemplate(
      c.env,
      cita.cliente_telefono,
      'cita_confirmada',
      [
        cita.cliente_nombre,
        servicioNombre,
        cita.fecha_hora_inicio,
        totalStr,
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
      `• Fecha/Hora: ${formatBogotaDateTimeReadable(cita.fecha_hora_inicio)}\n` +
      `• Pagado (100%): ${totalStr}\n` +
      `• Reembolso 80% si cancela: ${reembolso80Str}\n` +
      `• Transacción Wompi: ${tx.id} (${tx.payment_method_type || 'WOMPI'})`;

    await Promise.allSettled([
      notifyAdminPhonesText(c.env, adminAlertText),
      syncCitaToNotion(c.env, {
        ...cita,
        estado: 'CONFIRMADA',
        wompi_transaction_id: tx.id,
        metodo_pago: tx.payment_method_type || 'WOMPI',
      }),
    ]);

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CONFIRMADA',
      transaction_id: tx.id,
    });
  }

  if (['DECLINED', 'VOIDED', 'ERROR'].includes(tx.status)) {
    await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'CANCELADA',
           wompi_transaction_id = ?1,
           metodo_pago = ?2
       WHERE id = ?3 AND estado = 'PENDIENTE_PAGO'`
    )
      .bind(tx.id, tx.payment_method_type || 'WOMPI', cita.id)
      .run();

    await syncCitaToNotion(c.env, {
      ...cita,
      estado: 'CANCELADA',
      wompi_transaction_id: tx.id,
      metodo_pago: tx.payment_method_type || 'WOMPI',
    }).catch(() => {});

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CANCELADA',
      transaction_status: tx.status,
    });
  }

  return c.json({ ok: true, status: tx.status });
});

/**
 * POST /webhooks/bold
 * Valida obligatoriamente la firma `x-bold-signature` con `BOLD_SECRET_KEY` (HMAC-SHA256)
 * y actualiza la cita de forma idempotente en D1 / Supabase.
 */
webhookRoutes.post('/bold', async (c) => {
  const rawBody = await c.req.text();
  const signatureHeader =
    c.req.header('x-bold-signature') || c.req.header('X-Bold-Signature');

  const isValidSignature = await verifyBoldWebhookSignature(
    rawBody,
    signatureHeader,
    c.env.BOLD_SECRET_KEY,
    c.env.BOLD_IDENTITY_KEY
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
    if (cita.estado === 'CONFIRMADA') {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: 'CONFIRMADA',
        transaction_id: txId,
      });
    }

    const updateRes = await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'CONFIRMADA',
           wompi_transaction_id = ?1,
           metodo_pago = ?2
       WHERE id = ?3 AND estado != 'CONFIRMADA'`
    )
      .bind(txId, payload.data?.payment_method || 'BOLD', cita.id)
      .run();

    if (updateRes.meta.changes === 0) {
      return c.json({
        ok: true,
        idempotent: true,
        cita_id: cita.id,
        estado: 'CONFIRMADA',
        transaction_id: txId,
      });
    }

    const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
    const totalStr = formatCOP(cita.monto_total);
    const reembolso80Str = formatCOP(cita.monto_reembolso_80);
    const { url: linkGestionCita } = await buildClientCitaUrl(c.env, cita.id);

    const clientConfirmationText =
      `✅ *¡Pago Aprobado en Bold y Reserva Confirmada en ${NOMBRE_OFICIAL_NEGOCIO}!*\n\n` +
      `Hola *${cita.cliente_nombre}*, hemos recibido tu pago en Bold.\n` +
      `• *Servicio:* ${servicioNombre}\n` +
      `• *Inicio:* ${cita.fecha_hora_inicio}\n` +
      `• *Total pagado (100%):* ${totalStr}\n` +
      `• *Referencia:* ${reference} (Tx: ${txId})\n` +
      `• *Ver o gestionar tu cita:* ${linkGestionCita}\n\n` +
      `📌 ${TEXTO_LEGAL_RETENCION_20} (Monto de reembolso 80%: ${reembolso80Str}).`;

    await sendWhatsAppTemplate(
      c.env,
      cita.cliente_telefono,
      'cita_confirmada',
      [
        cita.cliente_nombre,
        servicioNombre,
        cita.fecha_hora_inicio,
        totalStr,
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
      `• Fecha/Hora: ${formatBogotaDateTimeReadable(cita.fecha_hora_inicio)}\n` +
      `• Pagado (100%): ${totalStr}\n` +
      `• Reembolso 80% si cancela: ${reembolso80Str}\n` +
      `• Transacción Bold: ${txId}`;

    await Promise.allSettled([
      notifyAdminPhonesText(c.env, adminAlertText),
      syncCitaToNotion(c.env, {
        ...cita,
        estado: 'CONFIRMADA',
        wompi_transaction_id: txId,
        metodo_pago: payload.data?.payment_method || 'BOLD',
      }),
    ]);

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CONFIRMADA',
      transaction_id: txId,
    });
  }

  if (payload.type === 'SALE_REJECTED' || payload.type === 'VOID_APPROVED') {
    await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'CANCELADA',
           wompi_transaction_id = ?1,
           metodo_pago = 'BOLD'
       WHERE id = ?2 AND estado = 'PENDIENTE_PAGO'`
    )
      .bind(txId, cita.id)
      .run();

    await syncCitaToNotion(c.env, {
      ...cita,
      estado: 'CANCELADA',
      wompi_transaction_id: txId,
      metodo_pago: 'BOLD',
    }).catch(() => {});

    return c.json({
      ok: true,
      cita_id: cita.id,
      estado: 'CANCELADA',
      event_type: payload.type,
    });
  }

  return c.json({ ok: true, event_type: payload.type });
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
 * REQUISITO 3D:
 * 1. Valida la firma `X-Hub-Signature-256` si `META_APP_SECRET` está configurado.
 * 2. Responde 200 OK de inmediato para evitar reintentos de Meta, delegando el procesamiento
 *    del bot Gemini a `c.executionCtx.waitUntil(...)`.
 * 3. Soporta mensajes de texto y fotos de referencia (uñas / cabello) notificando a Mamá.
 */
webhookRoutes.post('/whatsapp', async (c) => {
  const rawBody = await c.req.text();

  if (c.env.META_APP_SECRET && c.env.META_APP_SECRET.trim() !== '') {
    const signatureHeader =
      c.req.header('X-Hub-Signature-256') || c.req.header('x-hub-signature-256');
    const isValidMetaSig = await verifyMetaWebhookSignature(
      rawBody,
      signatureHeader,
      c.env.META_APP_SECRET.trim()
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
    from: string;
    text: string;
    isImage?: boolean;
    mediaId?: string;
    mimeType?: string;
    contactName?: string;
  }> = [];

  const echoTasks: Array<{ to: string; text: string }> = [];

  for (const entry of entries) {
    for (const change of entry.changes || []) {
      // Coexistencia WhatsApp Business App: detectar cuando Mamá responde manualmente desde su teléfono corporativo
      if (change.field === 'smb_message_echoes' || Array.isArray(change.value?.message_echoes)) {
        for (const echo of change.value?.message_echoes || []) {
          const toPhone = normalizeWhatsAppPhone(echo.to || '');
          const echoText = (echo.text?.body || '').trim();
          if (toPhone && echoText) {
            echoTasks.push({ to: toPhone, text: echoText });
          }
        }
      }

      const contactName = change.value?.contacts?.[0]?.profile?.name || 'Clienta WhatsApp';
      const messages = change.value?.messages || [];
      for (const msg of messages) {
        if (msg.type === 'text' && msg.text?.body && msg.from) {
          incomingTasks.push({ from: msg.from, text: msg.text.body, contactName });
        } else if (msg.type === 'image' && msg.from) {
          const caption = (msg.image?.caption || '').trim();
          const syntheticText = caption
            ? `[Foto enviada para cotizar] Comentario de la clienta: "${caption}"`
            : '[Foto enviada de referencia de uñas o cabello para cotizar precio exacto]';
          incomingTasks.push({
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
    // 0. Coexistencia WhatsApp Business App: si Mamá respondió directamente desde la app,
    //    guardar su mensaje y pausar automáticamente el Bot en ese chat (o reactivarlo si escribió "/bot")
    for (const echo of echoTasks) {
      try {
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
        // 1. Si el mensaje viene de alguno de los teléfonos autorizados de Mamá (personal o corporativo)
        if (!task.isImage && isAuthorizedAdminPhone(c.env, task.from)) {
          // Permitir probar explícitamente el bot como clienta solo si escribe "PROBAR BOT ..." o "MODO CLIENTA ..."
          const testClientMatch = task.text
            .trim()
            .match(/^[/\\]?(?:probar\s+bot|modo\s+clienta)\s+(.+)$/i);
          if (testClientMatch) {
            await handleIncomingWhatsAppMessage(c.env, task.from, testClientMatch[1].trim());
            continue;
          }

          // 1A. Comandos administrativos de agenda, efectivo, caja, menú o reinicio (con o sin "/")
          const handledAsAdminCashOrAgenda = await handleAdminWhatsAppCashAndAgendaCommand(
            c.env,
            task.from,
            task.text
          );
          if (handledAsAdminCashOrAgenda) {
            continue;
          }

          // 1B. Comandos de cotizaciones (ej: "APROBAR COT-101", "PRECIO COT-101 85000", "85000")
          const handledAsAdminQuote = await handleAdminWhatsAppQuoteCommand(
            c.env,
            task.from,
            task.text
          );
          if (handledAsAdminQuote) {
            continue;
          }

          // 1C. Nunca caer al bot de clientas por accidente desde el teléfono de Mamá:
          //     responder siempre como su Asistente Administrativo con el menú rápido.
          await sendAdminFallbackReply(c.env, task.from);
          continue;
        }

        // 2. Si la clienta envió una FOTO, descargarla en base64 para que Gemini Vision la analice,
        //    calcule el estimado según los rangos de Mamá y reenvíe la foto real + COT-XXX a Mamá.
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

  // Ejecutar en background con waitUntil para responder 200 OK rápido a Meta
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
 * Recibe eventos en tiempo real de Notion Webhooks (creación manual de citas por Mamá,
 * cambio de estado de efectivo o reagendamiento en Notion Calendar) y sincroniza hacia Supabase.
 */
webhookRoutes.post('/notion', async (c) => {
  const rawBody = await c.req.text();

  let payload: { verification_token?: string; type?: string; [key: string]: unknown };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ ok: false, error: 'Payload JSON inválido' }, 400);
  }

  // Handshake oficial de verificación de Webhook en Notion Developer Portal
  if (payload.verification_token) {
    console.log('Notion webhook verification_token recibido:', payload.verification_token);
    return c.json({ ok: true, verification_token: payload.verification_token });
  }

  if (c.env.NOTION_WEBHOOK_SECRET && c.env.NOTION_WEBHOOK_SECRET.trim() !== '') {
    const sig =
      c.req.header('X-Notion-Signature') || c.req.header('x-notion-signature');
    const valid = await verifyNotionWebhookSignature(
      rawBody,
      sig,
      c.env.NOTION_WEBHOOK_SECRET.trim()
    );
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

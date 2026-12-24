import {
  ChatSesionRow,
  CitaConServicioRow,
  CitaRow,
  Env,
  formatCOP,
  isCompletedCita,
  isMaintenanceService,
  isPendingCashApprovalCita,
  MODALIDAD_ATENCION_RESERVA,
  NOMBRE_OFICIAL_NEGOCIO,
  ServicioRow,
  TEXTO_LEGAL_RETENCION_20,
} from '../types';
import { createWompiPaymentLink } from './wompi';
import { createBoldPaymentLink } from './bold';
import { sendWhatsAppText, notifyAdminPhonesText } from './whatsapp';
import { buildClientCitaUrl } from './security';
import { createQuoteAndNotifyAdmin, ensureMaintenanceService, listQuotes } from './quotes';
import {
  calcularBloquesDisponiblesFast,
  findBookingConflict,
  formatBogotaDateTimeReadable,
  getBogotaDayUtcBounds,
  getTodayBogotaYmd,
  isWithinScheduleHours,
  readScheduleConfig,
} from './availability';
import { getNotionConnectionStatus, syncCitaToNotion } from './notion';
import { listExpenses } from './expenses';

export interface AttachedImageInput {
  base64?: string;
  mimeType?: string;
  mediaId?: string;
  contactName?: string;
}

export interface ChatTurn {
  role: 'user' | 'model';
  text: string;
  sender?: 'client' | 'bot' | 'admin';
  timestamp?: string;
}

export interface ChatMemory {
  cliente_nombre?: string;
  servicio_id?: number;
  servicio_nombre?: string;
  fecha_ymd?: string;
  hora_hhmm?: string;
  ultima_cita_id?: string;
  ultimo_payment_link?: string;
  ultimo_ticket_link?: string;
  notas?: string;
  mantenimientos_enviados?: string[];
  cotizacion_aprobada_code?: string;
  cotizacion_aprobada_cop?: number;
  cotizacion_aprobada_detalle?: string;
}

export interface StoredChatSession {
  turns: ChatTurn[];
  human_takeover: boolean;
  memory: ChatMemory;
}

export function parseChatSession(rawJson: string | null | undefined): StoredChatSession {
  if (!rawJson) return { turns: [], human_takeover: false, memory: {} };
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      return { turns: parsed as ChatTurn[], human_takeover: false, memory: {} };
    }
    if (parsed && typeof parsed === 'object') {
      return {
        turns: Array.isArray(parsed.turns) ? (parsed.turns as ChatTurn[]) : [],
        human_takeover: Boolean(parsed.human_takeover),
        memory:
          parsed.memory && typeof parsed.memory === 'object'
            ? (parsed.memory as ChatMemory)
            : {},
      };
    }
  } catch {
    // JSON corrupto: reiniciar sesión segura
  }
  return { turns: [], human_takeover: false, memory: {} };
}

interface GeminiFunctionCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

interface GeminiCandidatePart {
  text?: string;
  functionCall?: GeminiFunctionCall;
  thoughtSignature?: string;
  [key: string]: unknown;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiCandidatePart[];
    };
  }>;
}

/**
 * Construye el calendario exacto de los próximos 10 días en zona horaria Colombia (UTC-5)
 * para que Gemini jamás confunda qué día de la semana corresponde a "mañana", "lunes 23", etc.
 */
function buildColombiaCalendarContext(): string {
  const dias = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  const meses = [
    'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
  ];
  const nowBogotaMs = Date.now() - 5 * 60 * 60 * 1000;
  const nowDate = new Date(nowBogotaMs);
  const currentTimeStr = `${String(nowDate.getUTCHours()).padStart(2, '0')}:${String(nowDate.getUTCMinutes()).padStart(2, '0')}`;

  const lines: string[] = [];
  for (let i = 0; i < 10; i++) {
    const d = new Date(nowBogotaMs + i * 24 * 60 * 60 * 1000);
    const ymd = d.toISOString().slice(0, 10);
    const label = i === 0 ? 'HOY' : i === 1 ? 'MAÑANA' : `En ${i} días`;
    lines.push(
      `- ${label}: ${dias[d.getUTCDay()]} ${d.getUTCDate()} de ${meses[d.getUTCMonth()]} de ${d.getUTCFullYear()} (${ymd})`
    );
  }
  return `Hora actual en Colombia (UTC-5): ${currentTimeStr}\nCalendario oficial exacto:\n${lines.join('\n')}`;
}

/**
 * Calcula los bloques horarios disponibles en una fecha dada (YYYY-MM-DD)
 * filtrando horas pasadas de hoy (hora Colombia) y citas activas (confirmadas, pago online 20m, efectivo 2h).
 */
export async function calcularBloquesDisponibles(
  db: D1Database,
  fechaYmd: string,
  duracionMinutos: number
): Promise<string[]> {
  return calcularBloquesDisponiblesFast(db, fechaYmd, duracionMinutos);
}

/**
 * Envía una alerta estructurada al WhatsApp personal de Mamá (ADMIN_PHONE)
 * cuando un cliente solicita cotizar un diseño de uñas, colorimetría, cabello o servicio especial.
 */
export async function sendQuoteAlertToAdmin(
  env: Env,
  params: {
    origen: 'WhatsApp Bot' | 'Página Web';
    clienteNombre: string;
    clienteTelefono: string;
    categoria: string;
    descripcionDiseno: string;
    estimadoOrientativo?: string;
    fechaTentativa?: string;
  }
): Promise<{ ok: boolean }> {
  const cleanPhone = (params.clienteTelefono || '').replace(/\D/g, '');
  const fullPhone =
    cleanPhone.length === 10 && cleanPhone.startsWith('3') ? `57${cleanPhone}` : cleanPhone;
  const waDirectLink = fullPhone ? `https://wa.me/${fullPhone}` : 'No proporcionado';

  const adminMsg =
    `💅✨ *[${NOMBRE_OFICIAL_NEGOCIO} - Nueva Cotización de Diseño / Servicio]*\n` +
    `• *Origen:* ${params.origen}\n` +
    `• *Cliente:* ${params.clienteNombre}\n` +
    `• *WhatsApp:* ${fullPhone ? '+' + fullPhone : 'No indicado'}\n` +
    `• *Responder directo:* ${waDirectLink}\n` +
    `• *Categoría:* ${params.categoria}\n` +
    `• *Detalle / Diseño solicitado:* ${params.descripcionDiseno}\n` +
    (params.fechaTentativa ? `• *Fecha tentativa:* ${params.fechaTentativa}\n` : '') +
    (params.estimadoOrientativo ? `• *Referencia catálogo:* ${params.estimadoOrientativo}\n` : '') +
    `\n💡 Puedes responder directo desde tu Panel Privado (${env.DASHBOARD_URL || 'https://spa-superlook.vercel.app'}/panel-mama) o tocando el enlace de WhatsApp.`;

  await notifyAdminPhonesText(env, adminMsg);
  return { ok: true };
}

interface ToolExecutionContext {
  env: Env;
  fromPhone: string;
  origin: 'WhatsApp Bot' | 'Página Web';
  memory: ChatMemory;
  attachedImage?: AttachedImageInput;
  quoteCreatedThisTurn?: boolean;
  lastCreatedBooking?: {
    citaId: string;
    servicio: string;
    fechaHora: string;
    montoTotal: string;
    reembolso80: string;
    paymentLink: string;
    manageLink: string;
    pasarela: string;
  };
}

/**
 * Ejecuta las herramientas (Function Calling) invocadas por Gemini y actualiza la memoria estructurada.
 */
async function executeBotTool(
  ctx: ToolExecutionContext,
  call: GeminiFunctionCall
): Promise<Record<string, unknown>> {
  const { env, fromPhone, origin, memory } = ctx;

  if (call.name === 'guardar_memoria_reserva') {
    if (call.args.cliente_nombre) memory.cliente_nombre = String(call.args.cliente_nombre).trim();
    if (call.args.servicio_id) memory.servicio_id = Number(call.args.servicio_id);
    if (call.args.servicio_nombre) memory.servicio_nombre = String(call.args.servicio_nombre).trim();
    if (call.args.fecha_ymd) memory.fecha_ymd = String(call.args.fecha_ymd).trim();
    if (call.args.hora_hhmm) memory.hora_hhmm = String(call.args.hora_hhmm).trim();
    if (call.args.notas) memory.notas = String(call.args.notas).trim();
    return { ok: true, memory };
  }

  if (call.name === 'listar_servicios') {
    const { results } = await env.DB.prepare(
      'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop FROM servicios WHERE activo = 1 ORDER BY categoria ASC, id ASC'
    ).all<ServicioRow>();

    return {
      negocio: NOMBRE_OFICIAL_NEGOCIO,
      web_oficial: env.DASHBOARD_URL || 'https://spa-superlook.vercel.app',
      modalidad_atencion: MODALIDAD_ATENCION_RESERVA,
      servicios: (results || []).map((s) => ({
        id: s.id,
        categoria: s.categoria || 'General',
        nombre: s.nombre,
        descripcion: s.descripcion,
        duracion_minutos: s.duracion_minutos,
        precio_cop: s.precio_cop,
        precio_formateado: formatCOP(s.precio_cop),
        retencion_20_por_cancelacion: formatCOP(s.precio_cop - Math.round(s.precio_cop * 0.8)),
        reembolso_80_por_cancelacion: formatCOP(Math.round(s.precio_cop * 0.8)),
      })),
      politica_cancelacion: TEXTO_LEGAL_RETENCION_20,
    };
  }

  if (call.name === 'consultar_disponibilidad') {
    const fecha = String(call.args.fecha || memory.fecha_ymd || new Date().toISOString().slice(0, 10));
    const servicioId = Number(call.args.servicio_id || memory.servicio_id || 1);

    const servicio = await env.DB.prepare(
      'SELECT id, categoria, nombre, duracion_minutos, precio_cop FROM servicios WHERE id = ?1 AND activo = 1'
    )
      .bind(servicioId)
      .first<ServicioRow>();

    memory.fecha_ymd = fecha;
    if (servicio) {
      memory.servicio_id = servicio.id;
      memory.servicio_nombre = servicio.nombre;
    }

    const duracion = servicio?.duracion_minutos || 60;
    const scheduleCfg = await readScheduleConfig(env.DB);
    const horarios = await calcularBloquesDisponiblesFast(env.DB, fecha, duracion, scheduleCfg);

    return {
      negocio: NOMBRE_OFICIAL_NEGOCIO,
      modalidad_atencion: MODALIDAD_ATENCION_RESERVA,
      fecha,
      servicio_id: servicio?.id || servicioId,
      servicio: servicio?.nombre || 'Servicio general',
      duracion_minutos: duracion,
      horario_atencion: {
        apertura: scheduleCfg.open_hhmm,
        ultima_hora_agendamiento: scheduleCfg.last_start_hhmm,
        cierre_maximo: scheduleCfg.close_hhmm,
      },
      horarios_disponibles: horarios,
    };
  }

  if (call.name === 'solicitar_cotizacion_personalizada') {
    const clienteNombre = String(
      call.args.cliente_nombre ||
        memory.cliente_nombre ||
        ctx.attachedImage?.contactName ||
        'Cliente interesado'
    ).trim();
    const telefonoArgs = String(call.args.cliente_telefono || fromPhone || '').replace(/\D/g, '');
    const categoria = String(call.args.categoria || 'Diseño Personalizado').trim();
    const mantenimientoPara = call.args.mantenimiento_para
      ? String(call.args.mantenimiento_para).trim()
      : '';
    const isMaintenanceQuote =
      categoria.toLowerCase().includes('mantenimiento') || Boolean(mantenimientoPara);
    const descripcionDiseno = String(call.args.descripcion_diseno || '').trim();
    const analisisIa = call.args.analisis_ia ? String(call.args.analisis_ia).trim() : '';
    const estimadoCopRaw = Number(call.args.estimado_cop || 0);
    const estimadoCop =
      !isMaintenanceQuote && Number.isFinite(estimadoCopRaw) && estimadoCopRaw >= 5000
        ? Math.round(estimadoCopRaw)
        : undefined;
    const fechaTentativa = call.args.fecha_tentativa
      ? String(call.args.fecha_tentativa).trim()
      : memory.fecha_ymd
        ? `${memory.fecha_ymd} ${memory.hora_hhmm || ''}`.trim()
        : '';
    const estimadoOrientativo = isMaintenanceQuote
      ? 'Valor personalizado según valoración de nuestra especialista'
      : call.args.estimado_orientativo
        ? String(call.args.estimado_orientativo).trim()
        : estimadoCop
          ? `Aprox. ${formatCOP(estimadoCop)}`
          : '';
    const servicioIdArg = Number(call.args.servicio_id || memory.servicio_id || 0);

    let servicioBase: ServicioRow | null = null;
    if (isMaintenanceQuote) {
      servicioBase = await ensureMaintenanceService(env.DB);
    } else if (servicioIdArg > 0) {
      servicioBase = await env.DB.prepare(
        'SELECT id, categoria, nombre, duracion_minutos, precio_cop FROM servicios WHERE id = ?1 AND activo = 1'
      )
        .bind(servicioIdArg)
        .first<ServicioRow>();
    }

    if (clienteNombre && clienteNombre !== 'Cliente interesado') {
      memory.cliente_nombre = clienteNombre;
    }
    if (servicioBase) {
      memory.servicio_id = servicioBase.id;
      memory.servicio_nombre =
        isMaintenanceQuote && mantenimientoPara
          ? `Mantenimiento (${mantenimientoPara})`
          : servicioBase.nombre;
    }
    if (descripcionDiseno) {
      memory.notas = `${categoria}${mantenimientoPara ? ` (${mantenimientoPara})` : ''}: ${descripcionDiseno}`.slice(0, 220);
    }

    if (!descripcionDiseno && !analisisIa) {
      return {
        ok: false,
        error: 'Describe el diseño, mantenimiento o trabajo solicitado antes de enviar la cotización.',
      };
    }

    const quote = await createQuoteAndNotifyAdmin(env, {
      origen: origin,
      clienteNombre,
      clienteTelefono: telefonoArgs,
      categoria: isMaintenanceQuote ? 'Mantenimiento' : categoria,
      mantenimientoPara: isMaintenanceQuote ? mantenimientoPara || descripcionDiseno.slice(0, 80) : undefined,
      servicioId: servicioBase?.id,
      servicioNombre:
        isMaintenanceQuote && mantenimientoPara
          ? `Mantenimiento (${mantenimientoPara})`
          : servicioBase?.nombre,
      descripcionDiseno: descripcionDiseno || analisisIa,
      analisisIa: analisisIa || undefined,
      estimadoCop: isMaintenanceQuote ? undefined : estimadoCop || servicioBase?.precio_cop,
      estimadoRango: estimadoOrientativo || undefined,
      fechaTentativa: fechaTentativa || undefined,
      mediaId: ctx.attachedImage?.mediaId,
    });

    ctx.quoteCreatedThisTurn = true;

    return {
      ok: true,
      codigo_cotizacion: quote.code,
      especialista_notificada: true,
      foto_reenviada_a_especialista: Boolean(ctx.attachedImage?.mediaId),
      estimado_sugerido: quote.estimado_cop ? formatCOP(quote.estimado_cop) : estimadoOrientativo,
      mensaje_confirmacion:
        `Cotización ${quote.code} enviada al WhatsApp personal de nuestra especialista de Spa Superlook para su aprobación final. Apenas confirme el valor exacto te llegará un mensaje aquí mismo.`,
      web_citas: env.DASHBOARD_URL || 'https://spa-superlook.vercel.app',
    };
  }

  if (call.name === 'crear_reserva_con_pago') {
    const clienteNombre = String(
      call.args.cliente_nombre || memory.cliente_nombre || ''
    ).trim();
    const clienteTelefono = String(call.args.cliente_telefono || fromPhone || '').replace(/\D/g, '');
    let servicioId = Number(call.args.servicio_id || memory.servicio_id || 0);
    let fechaHoraInicioRaw = String(call.args.fecha_hora_inicio || '').trim();

    if (!fechaHoraInicioRaw && memory.fecha_ymd && memory.hora_hhmm) {
      fechaHoraInicioRaw = `${memory.fecha_ymd}T${memory.hora_hhmm}:00-05:00`;
    }

    if (!clienteNombre) {
      return { ok: false, error: 'Falta el nombre completo del cliente para emitir el ticket.' };
    }

    if (!clienteTelefono || clienteTelefono.length < 10) {
      return {
        ok: false,
        error: 'Falta el número de WhatsApp (10 dígitos en Colombia) para emitir el ticket y enviar el link de pago.',
      };
    }

    // Si hay cotización aprobada por Mamá pero no se pasó servicio_id, tomar el primer servicio activo relacionado
    if (!servicioId && memory.cotizacion_aprobada_cop) {
      const fallbackSrv = await env.DB.prepare(
        'SELECT id FROM servicios WHERE activo = 1 ORDER BY id ASC LIMIT 1'
      ).first<{ id: number }>();
      if (fallbackSrv?.id) servicioId = fallbackSrv.id;
    }

    if (!servicioId) {
      return {
        ok: false,
        error: 'Debes elegir un servicio_id válido del catálogo activo para generar el link de pago automático.',
      };
    }

    const tieneCotizacionAprobada =
      Boolean(memory.cotizacion_aprobada_cop && memory.cotizacion_aprobada_cop >= 5000) &&
      call.args.usar_precio_cotizacion_aprobada !== false;

    const servicio = await env.DB.prepare(
      tieneCotizacionAprobada
        ? 'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios WHERE id = ?1'
        : 'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios WHERE id = ?1 AND activo = 1'
    )
      .bind(servicioId)
      .first<ServicioRow>();

    if (!servicio || (!tieneCotizacionAprobada && (servicio.activo !== 1 || isMaintenanceService(servicio)))) {
      return { ok: false, error: 'El servicio_id solicitado no existe o no está activo en el catálogo.' };
    }

    // Asegurar zona horaria Colombia -05:00 si vino sin zona
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(fechaHoraInicioRaw)) {
      fechaHoraInicioRaw =
        fechaHoraInicioRaw.length === 16
          ? `${fechaHoraInicioRaw}:00-05:00`
          : `${fechaHoraInicioRaw}-05:00`;
    }

    const startDate = new Date(fechaHoraInicioRaw);
    if (Number.isNaN(startDate.getTime())) {
      return {
        ok: false,
        error: 'Formato de fecha_hora_inicio inválido. Usa YYYY-MM-DDTHH:mm:00-05:00 (ej. 2026-11-23T09:00:00-05:00).',
      };
    }

    // Actualizar memoria con los datos confirmados
    memory.cliente_nombre = clienteNombre;
    memory.servicio_id = servicio.id;
    memory.servicio_nombre = servicio.nombre;
    memory.fecha_ymd = fechaHoraInicioRaw.slice(0, 10);
    memory.hora_hhmm = fechaHoraInicioRaw.slice(11, 16);

    const fechaHoraInicioIso = startDate.toISOString();
    const fechaHoraFinIso = new Date(
      startDate.getTime() + servicio.duracion_minutos * 60 * 1000
    ).toISOString();

    const scheduleCfg = await readScheduleConfig(env.DB);
    const scheduleCheck = isWithinScheduleHours(
      fechaHoraInicioIso,
      servicio.duracion_minutos,
      scheduleCfg
    );
    if (!scheduleCheck.allowed) {
      const alternativas = await calcularBloquesDisponiblesFast(
        env.DB,
        memory.fecha_ymd,
        servicio.duracion_minutos,
        scheduleCfg
      );
      return {
        ok: false,
        error: scheduleCheck.reason || 'Horario fuera del límite de agendamiento.',
        horarios_alternativos_ese_dia: alternativas,
      };
    }

    // REQUISITO 3D: Verificar solapamiento de horarios justo antes de insertar en D1/Supabase
    const conflicto = await findBookingConflict(env.DB, fechaHoraInicioIso, fechaHoraFinIso);

    if (conflicto) {
      const alternativas = await calcularBloquesDisponiblesFast(
        env.DB,
        memory.fecha_ymd,
        servicio.duracion_minutos,
        scheduleCfg
      );
      return {
        ok: false,
        error:
          'Ese horario acaba de ocuparse o está en proceso de pago (bloqueo de 20 min).',
        horarios_alternativos_ese_dia: alternativas,
      };
    }

    const citaId = crypto.randomUUID();
    const wompiReference = `SLK-${citaId.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

    // Si Mamá aprobó una cotización personalizada para esta clienta, usar ese monto oficial exacto
    const usarPrecioAprobado =
      Boolean(memory.cotizacion_aprobada_cop && memory.cotizacion_aprobada_cop >= 5000) &&
      (call.args.usar_precio_cotizacion_aprobada !== false);
    const montoTotal = usarPrecioAprobado
      ? Math.round(memory.cotizacion_aprobada_cop!)
      : servicio.precio_cop;
    const serviceDisplayName =
      usarPrecioAprobado && memory.cotizacion_aprobada_code
        ? `${servicio.nombre} (${memory.cotizacion_aprobada_code})`
        : servicio.nombre;

    const montoReembolso80 = Math.round(montoTotal * 0.8);
    const montoRetencion20 = montoTotal - montoReembolso80;
    const createdAt = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO citas (
        id, cliente_nombre, cliente_telefono, servicio_id,
        fecha_hora_inicio, fecha_hora_fin, estado,
        monto_total, monto_reembolso_80, wompi_reference,
        recordatorio_24h, recordatorio_2h, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'PENDIENTE_PAGO', ?7, ?8, ?9, 0, 0, ?10)`
    )
      .bind(
        citaId,
        clienteNombre,
        clienteTelefono,
        servicio.id,
        fechaHoraInicioIso,
        fechaHoraFinIso,
        montoTotal,
        montoReembolso80,
        wompiReference,
        createdAt
      )
      .run();

    const { url: linkGestionCita } = await buildClientCitaUrl(env, citaId);

    const useBold = Boolean(env.BOLD_IDENTITY_KEY);
    const paymentLink = useBold
      ? await createBoldPaymentLink(env, {
          reference: wompiReference,
          amountCop: montoTotal,
          serviceName: serviceDisplayName,
          customerName: clienteNombre,
          customerPhone: clienteTelefono,
          redirectUrl: linkGestionCita,
        })
      : await createWompiPaymentLink(env, {
          reference: wompiReference,
          amountCop: montoTotal,
          serviceName: serviceDisplayName,
          customerName: clienteNombre,
          customerPhone: clienteTelefono,
          redirectUrl: linkGestionCita,
        });

    const finalReference = paymentLink.reference || wompiReference;
    if (finalReference !== wompiReference || useBold) {
      await env.DB.prepare(
        `UPDATE citas SET wompi_reference = ?1, metodo_pago = ?2 WHERE id = ?3`
      )
        .bind(finalReference, useBold ? 'BOLD' : 'WOMPI', citaId)
        .run();
    }

    memory.ultima_cita_id = citaId;
    memory.ultimo_payment_link = paymentLink.paymentUrl;
    memory.ultimo_ticket_link = linkGestionCita;
    if (usarPrecioAprobado) {
      delete memory.cotizacion_aprobada_code;
      delete memory.cotizacion_aprobada_cop;
      delete memory.cotizacion_aprobada_detalle;
    }

    ctx.lastCreatedBooking = {
      citaId,
      servicio: serviceDisplayName,
      fechaHora: `${memory.fecha_ymd} a las ${memory.hora_hhmm}`,
      montoTotal: formatCOP(montoTotal),
      reembolso80: formatCOP(montoReembolso80),
      paymentLink: paymentLink.paymentUrl,
      manageLink: linkGestionCita,
      pasarela: useBold ? 'Bold' : 'Wompi',
    };

    // Esperar brevemente la sincronización con Notion (máx 3.5s) para que no se corte en Vercel Edge
    await Promise.race([
      syncCitaToNotion(
        env,
        {
          id: citaId,
          cliente_nombre: clienteNombre,
          cliente_telefono: clienteTelefono,
          servicio_id: servicio.id,
          servicio_nombre: serviceDisplayName,
          servicio_categoria: servicio.categoria,
          fecha_hora_inicio: fechaHoraInicioIso,
          fecha_hora_fin: fechaHoraFinIso,
          estado: 'PENDIENTE_PAGO',
          monto_total: montoTotal,
          monto_reembolso_80: montoReembolso80,
          wompi_reference: finalReference,
          wompi_transaction_id: null,
          metodo_pago: useBold ? 'BOLD' : 'WOMPI',
          recordatorio_24h: 0,
          recordatorio_2h: 0,
          created_at: createdAt,
        },
        origin === 'WhatsApp Bot' ? 'WhatsApp Bot' : 'Web',
        undefined,
        { isNew: true }
      ).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 3500)),
    ]);

    return {
      ok: true,
      negocio: NOMBRE_OFICIAL_NEGOCIO,
      pasarela: useBold ? 'Bold' : 'Wompi',
      cita_id: citaId,
      servicio: serviceDisplayName,
      fecha_hora_local: `${memory.fecha_ymd} ${memory.hora_hhmm} (Colombia)`,
      monto_total: formatCOP(montoTotal),
      monto_retencion_20: formatCOP(montoRetencion20),
      monto_reembolso_80: formatCOP(montoReembolso80),
      referencia_pago: finalReference,
      payment_link: paymentLink.paymentUrl,
      link_gestion_cita: linkGestionCita,
      texto_legal: TEXTO_LEGAL_RETENCION_20,
    };
  }

  return { error: `Función desconocida: ${call.name}` };
}

async function buildSystemInstruction(
  env: Env,
  origin: 'WhatsApp Bot' | 'Página Web',
  fromPhone: string,
  memory: ChatMemory
): Promise<string> {
  const webUrl = env.DASHBOARD_URL || 'https://spa-superlook.vercel.app';
  const calendarBlock = buildColombiaCalendarContext();

  // Inyectar el catálogo ACTIVO (con caché 45s) directamente en el prompt para evitar lecturas repetidas
  const servicios = await getActiveServicesCached(env.DB);

  const catalogLines = (servicios || [])
    .map(
      (s) =>
        `  • ID=${s.id} | [${s.categoria || 'General'}] ${s.nombre} | ${s.duracion_minutos} min | ${formatCOP(s.precio_cop)} (Reembolso 80%: ${formatCOP(Math.round(s.precio_cop * 0.8))}) — ${s.descripcion}`
    )
    .join('\n');

  const memoryLines = [
    memory.cliente_nombre ? `- Nombre del cliente: ${memory.cliente_nombre}` : null,
    memory.servicio_id
      ? `- Servicio elegido: ID=${memory.servicio_id} (${memory.servicio_nombre || ''})`
      : null,
    memory.fecha_ymd ? `- Fecha solicitada: ${memory.fecha_ymd}` : null,
    memory.hora_hhmm ? `- Hora solicitada: ${memory.hora_hhmm}` : null,
    memory.cotizacion_aprobada_cop
      ? `- ⭐ COTIZACIÓN APROBADA POR LA ESPECIALISTA (${memory.cotizacion_aprobada_code || 'OFICIAL'}): ${formatCOP(memory.cotizacion_aprobada_cop)} — ${memory.cotizacion_aprobada_detalle || ''}. ¡USA ESTE PRECIO EXACTO (usar_precio_cotizacion_aprobada: true) al crear la reserva con Bold!`
      : null,
    memory.notas ? `- Notas / Cotización: ${memory.notas}` : null,
    memory.ultimo_payment_link ? `- Último link de pago generado: ${memory.ultimo_payment_link}` : null,
  ].filter(Boolean);

  const phoneContext =
    origin === 'WhatsApp Bot' && fromPhone
      ? `TELÉFONO DEL CLIENTE YA CONOCIDO AUTOMÁTICAMENTE: +${fromPhone}. ¡PROHIBIDO pedirle su número de WhatsApp porque YA nos está escribiendo desde su WhatsApp!`
      : `CANAL WEB: Si el cliente aún no te dio su número de WhatsApp (10 dígitos en Colombia), pídeselo junto con su nombre al agendar o cotizar.`;

  return `Eres **Superlook Concierge**, la anfitriona y asesora virtual inteligente de **"${NOMBRE_OFICIAL_NEGOCIO}"** en Colombia ✨🌸.
Canal actual: ${origin}.
${phoneContext}

${calendarBlock}

CATÁLOGO ACTIVO REAL EN BASE DE DATOS (usa SIEMPRE estos IDs exactos para agendar):
${catalogLines || '  (Aún no hay servicios activos)'}

TABLA DE PRECIOS VARIABLES Y REGLAS DE COTIZACIÓN DE LA ESPECIALISTA (MAMÁ):
- **Uñas & Manicure**:
  • Manicure Tradicional: $22.000 (precio fijo).
  • Manicure Semipermanente: $25.000 unicolor hasta $60.000 según diseño, nail art, efectos o retiro (tarifa promedio diseño: $45.000).
  • Uñas en Acrílico (Esculpidas): rango $60.000 a $90.000 según largo y decoración (base establecida: $65.000).
  • Uñas Soft Gel / Press-On: rango $75.000 a $100.000 según largo y diseño (base establecida: $75.000).
  • Extensiones en Gel / Poligel: rango $75.000 a $110.000 según largo y diseño (base establecida: $80.000).
- **Pedicure & Spa Pies**: Tradicional $28.000 (fijo) | Semipermanente $40.000 a $55.000 según diseño.
- **Tratamientos Capilares** (varían según largo y abundancia del cabello):
  • Keratina: base $160.000 (rango $160.000–$320.000).
  • Cirugía Capilar: base $140.000 (rango $140.000–$280.000).
  • Laminado Capilar: base $95.000 (rango $95.000–$180.000).
  • Ampolleta de Reestructuración Capilar: $45.000 (fijo).
- **Cabello, Corte & Color** (colorimetría varía según largo, base actual y tono deseado):
  • Corte de Cabello & Asesoría de Imagen: $35.000 (fijo).
  • Analogía de Color / Colorimetría: base $110.000 (rango $110.000–$220.000).
  • Mechas / Iluminaciones / Rayitos: base $160.000 (rango $160.000–$320.000).
  • Babylights (Baby Highlights): base $190.000 (rango $190.000–$360.000).
  • Balayage Profesional: base $220.000 (rango $220.000–$420.000).
- **Pestañas & Mirada** (precios fijos):
  • Pestañas en Tira: $25.000 | Punto a Punto: $40.000 | Pelo a Pelo (Efecto Natural): $85.000 | Volumen 3D: $115.000.

MEMORIA ACTUAL DE ESTA CONVERSACIÓN (NO vuelvas a pedir datos que YA están aquí o en el historial):
${memoryLines.length > 0 ? memoryLines.join('\n') : '- Aún no se han guardado datos de reserva.'}

PERSONALIDAD Y TONO:
- Cálida, elegante, servicial, directa y resolutiva.
- Usa un trato respetuoso y amable SIN asumir género ("¡Hola! ✨ Qué alegría saludarte...", "¡Perfecto, Camila! ✨") a menos que el nombre o la conversación indique claramente género.
- En el PRIMER saludo únicamente, da una bienvenida encantadora presentando brevemente que puedes ayudarle a ver servicios, agendar aquí mismo (o en ${webUrl}) y cotizar diseños de uñas o trabajos de cabello enviando una foto.
- En mensajes posteriores, **NUNCA repitas el saludo largo ni el menú inicial**: continúa la conversación con naturalidad, usando todo lo que ya te dijeron!

FLUJO INTELIGENTE DE RESERVA Y COTIZACIÓN CON FOTOS (SIGUE ESTO AL PIE DE LA LETRA):
1. **CUANDO LA CLIENTA ENVÍA UNA FOTO DE REFERENCIA (uñas, diseño, su cabello o inspiración de color)**:
   - Observa la imagen con muchísimo detalle (técnica de uñas, largo, decoración/pedrería/francés/3D, o largo/abundancia/tono actual y deseado del cabello).
   - Ubica el servicio base del CATÁLOGO ACTIVO (su \`servicio_id\`) y calcula un **precio estimado orientativo realista** (\`estimado_cop\` y \`estimado_orientativo\`) estrictamente dentro de la TABLA DE PRECIOS VARIABLES de arriba.
   - Llama **DE INMEDIATO EN ESTE MISMO TURNO** a \`solicitar_cotizacion_personalizada\` pasando \`servicio_id\`, \`categoria\`, \`descripcion_diseno\`, \`analisis_ia\`, \`estimado_cop\` y \`estimado_orientativo\`. Esta herramienta reenvía automáticamente la foto real y tu sugerencia de precio al WhatsApp personal de nuestra especialista para que ella apruebe o ajuste el valor exacto!
   - En tu respuesta a la clienta: elogia brevemente su idea, comparte el **rango/estimado orientativo** (dejando claro que es un estimado sujeto a confirmación), indícale su código de cotización (\`COT-XXX\`), y dile que **ya le enviamos su foto a nuestra especialista** para aprobar el precio exacto y que apenas lo confirme le llegará el mensaje aquí mismo para agendar su turno con link de Bold. Si todavía no dijo su nombre o fecha tentativa, pregúntaselos en 1 línea amable.
2. **CUANDO LA CLIENTA PIDE COTIZAR POR TEXTO UN SERVICIO DE PRECIO VARIABLE** (ej. balayage en cabello largo, keratina abundante, uñas acrílicas largas con diseño):
   - Dale el rango real de la tabla, invítala a enviarte **una foto por aquí mismo** (de su cabello o del diseño deseado) para que la especialista le confirme el valor exacto, O si ya dio suficiente detalle, llama a \`solicitar_cotizacion_personalizada\` para pedir aprobación a nuestra especialista al WhatsApp personal.
   - Si la clienta prefiere agendar de una vez con la tarifa base establecida o pidió un servicio de precio fijo, procede directo al paso 3!
3. **RESERVA DIRECTA CON LINK DE PAGO BOLD (\`crear_reserva_con_pago\`)**:
   - Solo necesitas 3 cosas en WhatsApp (o 4 en Web): **Servicio del catálogo (\`servicio_id\`) + Nombre + Fecha y Hora exacta** (\`YYYY-MM-DDTHH:mm:00-05:00\`).
   - Si en la MEMORIA ACTUAL ya existe una **⭐ COTIZACIÓN APROBADA POR LA ESPECIALISTA**, apenas la clienta confirme día y hora llama **DE INMEDIATO** a \`crear_reserva_con_pago\` con \`usar_precio_cotizacion_aprobada: true\` para emitir el Link de Pago de **Bold** por el **precio exacto aprobado por la especialista**!
   - **NO HAGAS PREGUNTAS REPETIDAS**: si falta solo 1 dato, pregunta únicamente por ese dato en 1 o 2 líneas.
   - Cuando \`crear_reserva_con_pago\` devuelva \`ok: true\`, entrega SIEMPRE de forma súper clara:
     * Resumen del turno (Nombre, Servicio, Fecha/Hora, Valor 100%)
     * **Link de pago automático en Bold** (\`payment_link\`)
     * **Enlace privado de su ticket** (\`link_gestion_cita\`)
     * Recordatorio breve de bloqueo de 20 minutos y política obligatoria (80% reembolso / 20% retención).
4. **MANTENIMIENTOS (COTIZACIÓN Y RECORDATORIOS)**:
   - Si la clienta pide un **mantenimiento** (retoque de uñas acrílicas/gel/poligel/semipermanente, keratina, color/raíz, pestañas u otro), pregúntale **para qué servicio es el mantenimiento** y cómo está actualmente (si aún no lo especificó), y llama a \`solicitar_cotizacion_personalizada\` con \`categoria: "Mantenimiento"\`, \`mantenimiento_para\` (ej. "Uñas en Acrílico", "Pestañas Pelo a Pelo", "Keratina") y \`descripcion_diseno\`, SIN inventar un valor fijo, para que nuestra especialista le dé el precio exacto del mantenimiento!
   - Si el cliente confirma tras un recordatorio de mantenimiento y ya tiene servicio/precio definido, usa la MEMORIA ACTUAL (nombre y servicio) y pregúntale solo día/hora si falta, o agenda de una vez con \`crear_reserva_con_pago\`.
5. **Datos oficiales de Spa Superlook**:
   - Ubicación: Transversal 86A #83A-30 (atención ÚNICAMENTE bajo reserva previa).
   - Instagram oficial: https://www.instagram.com/yc_peluqueriasuperlook/ (@yc_peluqueriasuperlook)
   - Correo: juanpalook@gmail.com | Web: ${webUrl}
   - Política obligatoria de cancelación: Reembolso del 80% y retención del 20% por gastos administrativos y bloqueo de agenda.`;
}

function getToolsDeclaration() {
  return [
    {
      functionDeclarations: [
        {
          name: 'guardar_memoria_reserva',
          description:
            'Guarda en la memoria persistente de esta conversación cualquier dato parcial que el cliente acaba de dar (nombre, fecha, hora, servicio o notas) para recordarlo en turnos siguientes.',
          parameters: {
            type: 'OBJECT',
            properties: {
              cliente_nombre: { type: 'STRING', description: 'Nombre del cliente' },
              servicio_id: { type: 'INTEGER', description: 'ID del servicio del catálogo si ya eligió uno' },
              servicio_nombre: { type: 'STRING', description: 'Nombre del servicio' },
              fecha_ymd: { type: 'STRING', description: 'Fecha en formato YYYY-MM-DD' },
              hora_hhmm: { type: 'STRING', description: 'Hora en formato 24h HH:mm (ej. 09:00, 14:30)' },
              notas: { type: 'STRING', description: 'Notas o detalles de diseño' },
            },
          },
        },
        {
          name: 'consultar_disponibilidad',
          description:
            'Consulta los horarios libres en la agenda real para una fecha (YYYY-MM-DD) y un servicio_id del catálogo.',
          parameters: {
            type: 'OBJECT',
            properties: {
              fecha: { type: 'STRING', description: 'Fecha en formato YYYY-MM-DD' },
              servicio_id: { type: 'INTEGER', description: 'ID numérico del servicio del catálogo' },
            },
            required: ['fecha', 'servicio_id'],
          },
        },
        {
          name: 'crear_reserva_con_pago',
          description:
            'Verifica disponibilidad, crea la reserva oficial en la agenda híbrida (PENDIENTE_PAGO) y genera el Link de Pago automático de Bold + Ticket Privado. Llámala INMEDIATAMENTE apenas tengas cliente_nombre, servicio_id válido del catálogo y fecha_hora_inicio.',
          parameters: {
            type: 'OBJECT',
            properties: {
              cliente_nombre: { type: 'STRING', description: 'Nombre completo del cliente' },
              cliente_telefono: {
                type: 'STRING',
                description: 'WhatsApp del cliente (opcional en WhatsApp porque se toma automáticamente)',
              },
              servicio_id: { type: 'INTEGER', description: 'ID numérico exacto del servicio en el CATÁLOGO ACTIVO' },
              fecha_hora_inicio: {
                type: 'STRING',
                description:
                  'Fecha y hora exacta en formato ISO8601 con zona Colombia -05:00 (ej. 2026-11-23T09:00:00-05:00)',
              },
              usar_precio_cotizacion_aprobada: {
                type: 'BOOLEAN',
                description:
                  'Poner true si la clienta ya tiene una cotización aprobada por la especialista en MEMORIA ACTUAL para cobrar ese valor exacto en Bold.',
              },
            },
            required: ['cliente_nombre', 'servicio_id', 'fecha_hora_inicio'],
          },
        },
        {
          name: 'solicitar_cotizacion_personalizada',
          description:
            'Registra una cotización con código COT-XXX y envía alerta inmediata (incluyendo la foto real si la clienta mandó imagen) al WhatsApp personal de la especialista/dueña de Spa Superlook para que ella apruebe o ajuste el precio exacto.',
          parameters: {
            type: 'OBJECT',
            properties: {
              cliente_nombre: { type: 'STRING', description: 'Nombre del cliente' },
              cliente_telefono: { type: 'STRING', description: 'WhatsApp del cliente (automático en WhatsApp)' },
              servicio_id: {
                type: 'INTEGER',
                description: 'ID numérico del servicio base del catálogo más cercano (opcional pero recomendado)',
              },
              categoria: {
                type: 'STRING',
                description: 'Categoría (ej. Mantenimiento, Uñas & Manicure, Pedicure & Spa Pies, Tratamientos Capilares, Cabello, Corte & Color, Pestañas & Mirada)',
              },
              mantenimiento_para: {
                type: 'STRING',
                description: 'Obligatorio cuando categoria es Mantenimiento: especifica para qué servicio es (ej. Uñas en Acrílico, Keratina, Pestañas Pelo a Pelo, Retoque de Raíz).',
              },
              descripcion_diseno: { type: 'STRING', description: 'Detalle del servicio, estado actual del mantenimiento, largo, técnica o diseño solicitado' },
              analisis_ia: {
                type: 'STRING',
                description: 'Resumen breve de lo observado en la foto enviada por la clienta (si aplica)',
              },
              estimado_cop: {
                type: 'INTEGER',
                description: 'Valor numérico sugerido en pesos colombianos (ej. 85000) según la tabla de rangos de la especialista (omitir para Mantenimiento)',
              },
              estimado_orientativo: { type: 'STRING', description: 'Rango orientativo legible (ej. "$75.000 - $90.000")' },
              fecha_tentativa: { type: 'STRING', description: 'Fecha/hora deseada si la mencionó' },
            },
            required: ['cliente_nombre', 'categoria', 'descripcion_diseno'],
          },
        },
      ],
    },
  ];
}

const GEMINI_MODEL_FALLBACK_CHAIN = [
  'gemini-2.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
];

let activeServicesCache: { data: ServicioRow[]; expiresAt: number } | null = null;

export function invalidateActiveServicesCache(): void {
  activeServicesCache = null;
}

export async function getActiveServicesCached(db: D1Database): Promise<ServicioRow[]> {
  if (activeServicesCache && Date.now() < activeServicesCache.expiresAt) {
    return activeServicesCache.data;
  }
  const { results } = await db
    .prepare(
      'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios WHERE activo = 1 ORDER BY categoria ASC, id ASC'
    )
    .all<ServicioRow>();
  const data = results || [];
  activeServicesCache = { data, expiresAt: Date.now() + 45_000 };
  return data;
}

export async function callGeminiWithFallback(
  apiKey: string,
  payload: Record<string, unknown>,
  timeoutMs = 8000
): Promise<GeminiResponse | null> {
  for (const model of GEMINI_MODEL_FALLBACK_CHAIN) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        return (await res.json()) as GeminiResponse;
      }

      const errText = await res.text();
      console.error(`Gemini model ${model} HTTP ${res.status}:`, errText.slice(0, 220));
    } catch (err) {
      console.error(`Gemini model ${model} network/timeout error:`, err);
    }
  }
  return null;
}

/**
 * Analiza una foto opcional adjuntada desde el cotizador web usando Gemini Vision
 * para generar un comentario descriptivo breve para Mamá.
 */
export async function analyzeWebQuotePhoto(
  env: Env,
  params: { imageBase64: string; mimeType?: string; categoria: string; descripcion: string }
): Promise<string | undefined> {
  if (!env.GEMINI_API_KEY || !params.imageBase64) return undefined;
  const cleanB64 = params.imageBase64.replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanB64) return undefined;
  try {
    const json = await callGeminiWithFallback(
      env.GEMINI_API_KEY,
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Eres una asesora experta de estética de belleza en Colombia (Spa Superlook). Analiza brevemente en 1 o 2 frases esta foto de referencia enviada para la categoría "${params.categoria}" (comentario clienta: "${params.descripcion.slice(0, 240)}"). Describe técnica, largo, nivel de detalle o complejidad para ayudar a la especialista a fijar precio exacto.`,
              },
              {
                inlineData: {
                  mimeType: params.mimeType || 'image/jpeg',
                  data: cleanB64,
                },
              },
            ],
          },
        ],
      },
      9000
    );
    const txt = (json?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join(' ')
      .trim();
    return txt ? txt.slice(0, 320) : undefined;
  } catch {
    return undefined;
  }
}

async function runGeminiConversation(
  ctx: ToolExecutionContext,
  history: ChatTurn[]
): Promise<string> {
  const { env, fromPhone, origin, memory } = ctx;
  if (!env.GEMINI_API_KEY) {
    return '';
  }

  try {
    const systemInstruction = await buildSystemInstruction(env, origin, fromPhone, memory);
    const toolsDeclaration = getToolsDeclaration();
    const contents: Array<Record<string, unknown>> = history.map((turn, idx) => {
      const isLastUserTurn = idx === history.length - 1 && turn.role === 'user';
      if (isLastUserTurn && ctx.attachedImage?.base64) {
        return {
          role: turn.role,
          parts: [
            { text: turn.text },
            {
              inlineData: {
                mimeType: ctx.attachedImage.mimeType || 'image/jpeg',
                data: ctx.attachedImage.base64,
              },
            },
          ],
        };
      }
      return {
        role: turn.role,
        parts: [{ text: turn.text }],
      };
    });

    // Soportar hasta 5 rondas en WhatsApp y 3 en chat web para controlar consumo de tokens
    const maxSteps = origin === 'Página Web' ? 3 : 5;
    for (let step = 0; step < maxSteps; step++) {
      const json = await callGeminiWithFallback(env.GEMINI_API_KEY, {
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        tools: toolsDeclaration,
      });

      if (!json) {
        break;
      }

      const modelContent = json.candidates?.[0]?.content;
      const parts = modelContent?.parts || [];
      const fnCallParts = parts.filter((p) => p.functionCall);

      if (fnCallParts.length > 0 && modelContent) {
        // Preservar el content exacto devuelto por Gemini 3.x (incluye thoughtSignature obligatorio)
        contents.push({
          role: modelContent.role || 'model',
          parts: modelContent.parts || fnCallParts,
        });

        const functionResponseParts: Array<Record<string, unknown>> = [];
        for (const part of fnCallParts) {
          const fc = part.functionCall!;
          const toolResult = await executeBotTool(ctx, fc);
          functionResponseParts.push({
            functionResponse: {
              name: fc.name,
              ...(fc.id ? { id: fc.id } : {}),
              response: toolResult,
            },
          });
        }

        contents.push({
          role: 'user',
          parts: functionResponseParts,
        });
        continue;
      }

      const textReply = parts
        .map((p) => p.text || '')
        .join('\n')
        .trim();
      if (textReply) {
        return textReply;
      }
      break;
    }
  } catch (err) {
    console.error('Error en llamada a Gemini API:', err);
  }

  // Si se alcanzó a crear una reserva con link de Bold en este turno, JAMÁS perder el link ni enviar saludo
  if (ctx.lastCreatedBooking) {
    const b = ctx.lastCreatedBooking;
    return (
      `🎟️ *¡Listo! Tu reserva en ${NOMBRE_OFICIAL_NEGOCIO} quedó pre-agendada*\n\n` +
      `• *Servicio:* ${b.servicio}\n` +
      `• *Fecha/Hora:* ${b.fechaHora}\n` +
      `• *Valor (100%):* ${b.montoTotal}\n\n` +
      `💳 *Paga aquí en ${b.pasarela} (bloqueo de 20 min):*\n${b.paymentLink}\n\n` +
      `🔒 *Tu ticket privado:*\n${b.manageLink}\n\n` +
      `📌 *Política de cancelación:* Reembolso del 80% (${b.reembolso80}) y retención administrativa del 20%.`
    );
  }

  return '';
}

async function buildFallbackReply(env: Env, isFirstTurn: boolean, memory: ChatMemory): Promise<string> {
  const webUrl = env.DASHBOARD_URL || 'https://spa-superlook.vercel.app';

  // En turnos intermedios, NUNCA repetir el saludo de bienvenida inicial
  if (!isFirstTurn) {
    const known = memory.cliente_nombre ? `, ${memory.cliente_nombre}` : '';
    return (
      `¡Hola${known}! Tuve una pequeña demora procesando tu último mensaje 🙏.\n\n` +
      `Por favor confírmame el *servicio exacto del catálogo*, *fecha* y *hora* para generarte tu link de pago en Bold al instante, o si prefieres agenda directamente en 10 segundos desde nuestra web sincronizada: ${webUrl} ✨`
    );
  }

  const { results: servicios } = await env.DB.prepare(
    'SELECT id, categoria, nombre, duracion_minutos, precio_cop FROM servicios WHERE activo = 1 ORDER BY categoria ASC, id ASC'
  ).all<ServicioRow>();

  const listado = (servicios || [])
    .map(
      (s) =>
        `• *${s.id}. [${s.categoria || 'General'}] ${s.nombre}* (${s.duracion_minutos} min) — ${formatCOP(s.precio_cop)}`
    )
    .join('\n');

  return (
    `✨ *¡Hola! Qué alegría saludarte, bienvenido/a a ${NOMBRE_OFICIAL_NEGOCIO}* 🌸💇‍♀️💅\n\n` +
    `Atendemos *ÚNICAMENTE bajo reserva previa* en *Transversal 86A #83A-30*. Puedes agendar aquí mismo por WhatsApp o en nuestra web (${webUrl}) — ¡todo queda sincronizado al instante!\n\n` +
    `📋 *Servicios disponibles:*\n${listado}\n\n` +
    `🎨 ¿Quieres *cotizar un diseño personalizado de uñas o cabello*? Cuéntame qué estilo tienes en mente (o envíame una foto de referencia) y le aviso de inmediato a nuestra especialista.\n\n` +
    `📌 *${TEXTO_LEGAL_RETENCION_20}*`
  );
}

/**
 * Procesa el mensaje entrante de WhatsApp utilizando Gemini con Memoria Persistente + Function Calling
 * y guarda tanto el historial como la memoria estructurada en `chat_sesiones`.
 */
export async function handleIncomingWhatsAppMessage(
  env: Env,
  fromPhone: string,
  incomingText: string,
  attachedImage?: AttachedImageInput
): Promise<string> {
  const existingSession = await env.DB.prepare(
    'SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1'
  )
    .bind(fromPhone)
    .first<ChatSesionRow>();

  const session = parseChatSession(existingSession?.historial_json);
  let history: ChatTurn[] = session.turns;
  const memory: ChatMemory = { ...session.memory };
  const isFirstTurn = history.length === 0;
  const nowIso = new Date().toISOString();

  if (attachedImage?.contactName && !memory.cliente_nombre) {
    memory.cliente_nombre = attachedImage.contactName;
  }

  history.push({ role: 'user', text: incomingText, sender: 'client', timestamp: nowIso });
  if (history.length > 24) {
    history = history.slice(history.length - 24);
  }

  // Si Mamá activó control humano en este chat, guardar el mensaje para su bandeja y no responder con IA
  if (session.human_takeover) {
    if (attachedImage?.mediaId) {
      await createQuoteAndNotifyAdmin(env, {
        origen: 'WhatsApp Bot',
        clienteNombre: memory.cliente_nombre || attachedImage.contactName || 'Clienta WhatsApp',
        clienteTelefono: fromPhone,
        categoria: 'Foto de Referencia',
        descripcionDiseno: incomingText,
        mediaId: attachedImage.mediaId,
      }).catch(() => {});
    }
    await env.DB.prepare(
      `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(telefono) DO UPDATE SET
         historial_json = excluded.historial_json,
         updated_at = excluded.updated_at`
    )
      .bind(fromPhone, JSON.stringify({ turns: history, human_takeover: true, memory }), nowIso)
      .run();

    return '[Modo atención humana activo: mensaje guardado en bandeja de Mamá]';
  }

  const ctx: ToolExecutionContext = {
    env,
    fromPhone,
    origin: 'WhatsApp Bot',
    memory,
    attachedImage,
  };

  let replyText = await runGeminiConversation(ctx, history);

  // Garantía 100%: si la clienta envió una FOTO y Gemini no invocó solicitar_cotizacion_personalizada,
  // igual creamos el registro COT-XXX y reenviamos la foto real al WhatsApp personal de Mamá.
  if (attachedImage?.mediaId && !ctx.quoteCreatedThisTurn) {
    const fallbackQuote = await createQuoteAndNotifyAdmin(env, {
      origen: 'WhatsApp Bot',
      clienteNombre: memory.cliente_nombre || attachedImage.contactName || 'Clienta WhatsApp',
      clienteTelefono: fromPhone,
      categoria: 'Cotización con Foto',
      servicioId: memory.servicio_id,
      servicioNombre: memory.servicio_nombre,
      descripcionDiseno: incomingText,
      mediaId: attachedImage.mediaId,
    }).catch(() => null);

    if (!replyText && fallbackQuote) {
      replyText =
        `📸✨ ¡Qué lindo! Recibimos tu foto de referencia en *${NOMBRE_OFICIAL_NEGOCIO}* (código *${fallbackQuote.code}*).\n\n` +
        `Ya se la reenviamos directamente a nuestra especialista para que te confirme el valor exacto. Apenas lo apruebe te llegará el mensaje aquí mismo para agendar tu turno con link de pago en *Bold* 💖.`;
    }
  }

  if (!replyText) {
    replyText = await buildFallbackReply(env, isFirstTurn, memory);
  }

  const replyIso = new Date().toISOString();
  history.push({ role: 'model', text: replyText, sender: 'bot', timestamp: replyIso });

  await env.DB.prepare(
    `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(telefono) DO UPDATE SET
       historial_json = excluded.historial_json,
       updated_at = excluded.updated_at`
  )
    .bind(fromPhone, JSON.stringify({ turns: history, human_takeover: false, memory }), replyIso)
    .run();

  await sendWhatsAppText(env, fromPhone, replyText);

  return replyText;
}

/**
 * Procesa una conversación del Asistente IA directamente desde la Página Web (modo híbrido).
 */
export async function handleWebChatMessage(
  env: Env,
  historyInput: ChatTurn[],
  userMessage: string,
  clientPhone = ''
): Promise<string> {
  const sanitizedHistory: ChatTurn[] = (Array.isArray(historyInput) ? historyInput : [])
    .slice(-16)
    .map((t) => ({
      role: t.role === 'model' ? 'model' : 'user',
      text: String(t.text || '').slice(0, 1200),
    }));

  const isFirstTurn = sanitizedHistory.length === 0;
  sanitizedHistory.push({
    role: 'user',
    text: userMessage.slice(0, 1200),
  });

  const ctx: ToolExecutionContext = {
    env,
    fromPhone: clientPhone,
    origin: 'Página Web',
    memory: {},
  };

  let reply = await runGeminiConversation(ctx, sanitizedHistory);
  if (!reply) {
    reply = await buildFallbackReply(env, isFirstTurn, ctx.memory);
  }
  return reply;
}

interface AdminLiveSnapshot {
  todayYmd: string;
  todayActiveCount: number;
  todayCompletedCount: number;
  todayListSummary: string;
  todayRevenueCop: number;
  todayExpensesCop: number;
  monthExpensesCop: number;
  pendingCashCount: number;
  pendingQuotesCount: number;
  pendingRefundsCount: number;
  notionConnected: boolean;
  notionSyncedCount: number;
  notionLastError: string | null;
  openHhmm: string;
  lastStartHhmm: string;
  closeHhmm: string;
}

async function loadAdminLiveSnapshot(env: Env): Promise<AdminLiveSnapshot> {
  const todayYmd = getTodayBogotaYmd();
  const todayYm = todayYmd.slice(0, 7);
  const { dayStartUtc, dayEndUtc } = getBogotaDayUtcBounds(todayYmd);

  const [todayCitasRes, allPendingRes, quotes, notionStatus, scheduleCfg, expenses] =
    await Promise.all([
      env.DB.prepare(
        `SELECT c.*, s.nombre AS servicio_nombre
         FROM citas c
         LEFT JOIN servicios s ON s.id = c.servicio_id
         WHERE c.fecha_hora_inicio >= ?1 AND c.fecha_hora_inicio <= ?2
           AND c.estado NOT IN ('CANCELADA', 'RECHAZADA', 'REEMBOLSADA')
         ORDER BY c.fecha_hora_inicio ASC`
      )
        .bind(dayStartUtc, dayEndUtc)
        .all<CitaConServicioRow>()
        .catch(() => ({ results: [] as CitaConServicioRow[] })),
      env.DB.prepare(
        `SELECT estado, metodo_pago, wompi_transaction_id
         FROM citas
         WHERE estado IN ('PENDIENTE_APROBACION', 'PENDIENTE_PAGO', 'REEMBOLSO_MANUAL_PENDIENTE')`
      )
        .all<Pick<CitaRow, 'estado' | 'metodo_pago' | 'wompi_transaction_id'>>()
        .catch(() => ({
          results: [] as Array<Pick<CitaRow, 'estado' | 'metodo_pago' | 'wompi_transaction_id'>>,
        })),
      listQuotes(env).catch(() => []),
      getNotionConnectionStatus(env).catch(() => ({
        connected: false,
        source: 'none' as const,
        database_id_masked: '',
        connected_at: null,
        last_pull_at: null,
        synced_count: 0,
        last_error: null,
        last_error_at: null,
      })),
      readScheduleConfig(env.DB),
      listExpenses(env).catch(() => []),
    ]);

  const todayRows = todayCitasRes.results || [];
  const todayActive = todayRows.filter((c) => !isCompletedCita(c));
  const todayCompleted = todayRows.filter((c) => isCompletedCita(c));
  const todayRevenueCop = todayRows
    .filter((c) => c.estado === 'CONFIRMADA')
    .reduce((acc, c) => acc + Number(c.monto_total || 0), 0);
  const todayExpensesCop = expenses
    .filter((g) => g.fecha_ymd === todayYmd)
    .reduce((acc, g) => acc + Number(g.monto_cop || 0), 0);
  const monthExpensesCop = expenses
    .filter((g) => g.fecha_ymd.startsWith(todayYm))
    .reduce((acc, g) => acc + Number(g.monto_cop || 0), 0);

  const todayListSummary =
    todayActive.length > 0
      ? todayActive
          .slice(0, 8)
          .map(
            (c) =>
              `- ${formatBogotaDateTimeReadable(c.fecha_hora_inicio)} | ${c.cliente_nombre} | ${c.servicio_nombre || 'Servicio'} (${formatCOP(c.monto_total)}) [${isPendingCashApprovalCita(c) ? 'Por aprobar efectivo' : c.estado}]`
          )
          .join('\n')
      : '- No hay turnos pendientes para hoy.';

  const pendingRows = allPendingRes.results || [];
  const pendingCashCount = pendingRows.filter((r) => isPendingCashApprovalCita(r)).length;
  const pendingRefundsCount = pendingRows.filter(
    (r) => r.estado === 'REEMBOLSO_MANUAL_PENDIENTE'
  ).length;
  const pendingQuotesCount = quotes.filter((q) => q.estado === 'PENDIENTE').length;

  return {
    todayYmd,
    todayActiveCount: todayActive.length,
    todayCompletedCount: todayCompleted.length,
    todayListSummary,
    todayRevenueCop,
    todayExpensesCop,
    monthExpensesCop,
    pendingCashCount,
    pendingQuotesCount,
    pendingRefundsCount,
    notionConnected: notionStatus.connected,
    notionSyncedCount: notionStatus.synced_count,
    notionLastError: notionStatus.last_error,
    openHhmm: scheduleCfg.open_hhmm,
    lastStartHhmm: scheduleCfg.last_start_hhmm,
    closeHhmm: scheduleCfg.close_hhmm,
  };
}

function buildAdminGuideFallbackReply(userMessage: string, snap: AdminLiveSnapshot): string {
  const q = userMessage
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (q.includes('gasto') || q.includes('egreso') || q.includes('insumo') || q.includes('caja neta')) {
    return (
      `💸 *¿Cómo registrar gastos para llevar tu Control de Caja?*\n\n` +
      `• Gastos de hoy: *${formatCOP(snap.todayExpensesCop)}* · Gastos este mes: *${formatCOP(snap.monthExpensesCop)}*\n\n` +
      `1️⃣ Toca la pestaña *💸 Gastos* (o el botón rápido *💸 Registrar Gasto* debajo del buscador).\n` +
      `2️⃣ Elige la categoría (*Insumos*, *Arriendo/Servicios*, *Domicilios*, etc.), escribe en qué fue y el valor en pesos.\n` +
      `3️⃣ Selecciona de dónde salió el dinero (*Efectivo*, *QR*, *Transferencia* o *Tarjeta*) y toca *💸 Guardar Gasto en Control de Caja*.\n` +
      `4️⃣ Tu *Caja Neta (Ganancia Real)* y el *📅 Calendario* se actualizan solos al instante.`
    );
  }

  if (q.includes('calendario') && !q.includes('notion')) {
    return (
      `📅 *¿Cómo ver los días atendidos y el dinero que entró en el Calendario?*\n\n` +
      `1️⃣ En la pestaña *🏠 Resumen* o *📅 Calendario* verás el mes completo con cada día trabajado marcado en verde y el dinero que entró.\n` +
      `2️⃣ Arriba del calendario ves el total del mes: *Ingresos*, *Gastos*, *Caja Neta* y *Días Atendidos*.\n` +
      `3️⃣ Toca cualquier día del calendario para ver exactamente qué clientas atendiste ese día, cuánto pagaron, los gastos de ese día y el balance neto.`
    );
  }

  if (q.includes('notion')) {
    return (
      `🗓️ *Guía rápida de Notion Calendar:*\n\n` +
      `• Estado actual: *${snap.notionConnected ? 'Conectado' : 'Sin conectar'}* (${snap.notionSyncedCount} citas enlazadas)` +
      (snap.notionLastError ? `\n• ⚠️ Último aviso técnico: ${snap.notionLastError}` : '') +
      `\n\n*Pasos sencillos:*\n` +
      `1️⃣ Toca la pestaña *🗓️ Notion* arriba en tu panel.\n` +
      `2️⃣ Verifica que en tu base de datos de Notion diste permiso a la integración (*••• → Connections → Spa Superlook*).\n` +
      `3️⃣ Toca el botón azul *🔄 Sincronizar Agenda Ahora* para subir tus citas activas y traer las que anotaste en Notion.\n` +
      `4️⃣ Las citas canceladas y las que marques *✅ Completar* se limpian solas de Notion para mantener tu calendario ordenado.`
    );
  }

  if (q.includes('completar') || q.includes('termin') || q.includes('limpiar')) {
    return (
      `✅ *¿Cómo completar un turno y limpiarlo de Notion?*\n\n` +
      `1️⃣ Ve a la pestaña *🌅 Turnos* (o *🎟️ Historial*).\n` +
      `2️⃣ En la tarjeta de la cita confirmada que ya atendiste, toca el botón verde *✅ Completar*.\n` +
      `3️⃣ El sistema la quita de tu calendario de Notion automáticamente, la marca como *🏁 COMPLETADA* y mantiene intacto el dinero en tu Caja e historial (y en el *📅 Calendario*).`
    );
  }

  if (q.includes('horario') || q.includes('noche') || q.includes('hora') || q.includes('limite')) {
    return (
      `⏰ *¿Cómo ajustar el límite de horario (para que no agenden tan noche)?*\n\n` +
      `• Tu horario actual es: apertura *${snap.openHhmm}*, última hora para agendar *${snap.lastStartHhmm}*, cierre máximo *${snap.closeHhmm}*.\n` +
      `1️⃣ Entra a la pestaña *🌅 Turnos*.\n` +
      `2️⃣ Arriba verás la cajita *⏰ Horario de Atención y Límite Nocturno*.\n` +
      `3️⃣ Cambia la *Última hora permitida para agendar* (por ejemplo *16:30* o *17:00*) y toca *💾 Guardar Límite*.\n` +
      `4️⃣ Desde ese segundo, ni la página web ni el Bot de WhatsApp mostrarán horas más tarde.`
    );
  }

  if (q.includes('efectivo') || q.includes('aprobar')) {
    return (
      `💵 *¿Cómo aprobar o rechazar una cita en efectivo?*\n\n` +
      `Actualmente tienes *${snap.pendingCashCount}* solicitud(es) pendiente(s).\n` +
      `1️⃣ Toca la pestaña *💵 Efectivo* en tu panel y presiona *✅ Aceptar Pago en Efectivo* o *❌ Rechazar*.\n` +
      `2️⃣ También puedes hacerlo directo desde tu WhatsApp respondiendo *ACEPTAR EFE-101* o *RECHAZAR EFE-101*.\n` +
      `3️⃣ Si rechazas o se cancela, la cita se elimina sola de la agenda para no estorbar en el día.`
    );
  }

  if (q.includes('mantenimiento') || q.includes('cotiz')) {
    return (
      `💅 *¿Cómo cotizar y agendar un Mantenimiento o Diseño?*\n\n` +
      `Tienes *${snap.pendingQuotesCount}* cotización(es) pendiente(s).\n` +
      `1️⃣ Entra a *💅 Cotizaciones*, escribe el valor en pesos y toca *✅ Aprobar Precio y Avisar Clienta*.\n` +
      `2️⃣ Cuando ya acuerdes día y hora, toca el botón *📅 Agendar Cita Manual con este Valor* (o ve a *🧾 Ingreso / QR* y elige *🛠️ Mantenimiento*) — el sistema llena el nombre y el precio acordado por ti.`
    );
  }

  const todayNet = snap.todayRevenueCop - snap.todayExpensesCop;
  return (
    `💖 *¡Hola Mamá! Aquí estoy para guiarte paso a paso.*\n\n` +
    `📊 *Resumen en vivo de hoy (${snap.todayYmd}):*\n` +
    `• Turnos activos hoy: *${snap.todayActiveCount}* (completados hoy: *${snap.todayCompletedCount}*)\n` +
    `• Ingresos hoy: *${formatCOP(snap.todayRevenueCop)}* · Gastos hoy: *${formatCOP(snap.todayExpensesCop)}* · Neto hoy: *${formatCOP(todayNet)}*\n` +
    `• Gastos del mes: *${formatCOP(snap.monthExpensesCop)}*\n` +
    `• Efectivo por aprobar: *${snap.pendingCashCount}* · Cotizaciones pendientes: *${snap.pendingQuotesCount}*\n` +
    `• Notion Calendar: *${snap.notionConnected ? 'Conectado' : 'Sin conectar'}*\n` +
    `• Límite de agendamiento: *${snap.openHhmm} – ${snap.lastStartHhmm}* (cierre *${snap.closeHhmm}*)\n\n` +
    `Cuéntame con tus palabras qué quieres hacer (por ejemplo: *"¿Cómo veo mis ingresos en el calendario?"*, *"¿Cómo registro un gasto?"*, *"¿Cómo busco una clienta?"* o *"¿Cómo completo un turno?"*) y te explico facilito paso a paso 🌸.`
  );
}

/**
 * Bot guía interno e inteligente exclusivo del Panel Privado de Mamá (/panel-mama).
 * Explica paso a paso con paciencia y en lenguaje cercano cómo usar cada herramienta del panel,
 * con visión en tiempo real de citas, gastos, caja neta, Notion, cotizaciones y límites de horario.
 */
export async function handleAdminGuideChatMessage(
  env: Env,
  historyInput: ChatTurn[],
  userMessage: string
): Promise<string> {
  const snapshot = await loadAdminLiveSnapshot(env);

  if (!env.GEMINI_API_KEY) {
    return buildAdminGuideFallbackReply(userMessage, snapshot);
  }

  const todayNet = snapshot.todayRevenueCop - snapshot.todayExpensesCop;
  const systemInstruction = `Eres **Superlook Guía Mamá** 💖🌸, la asistente personal inteligente, cálida, paciente y experta que vive DENTRO del Panel Privado (/panel-mama) de **${NOMBRE_OFICIAL_NEGOCIO}**.

TU ÚNICA MISIÓN:
- Ayudar y enseñar a la dueña del salón ("Mamá") cada vez que tenga una duda, no entienda un botón, quiera aprender a usar una función o quiera saber cómo va su negocio hoy.
- Habla SIEMPRE en español colombiano cercano, cariñoso, respetuoso y **CERO tecnicismos** (nunca hables de APIs, JSON, cookies, endpoints ni código; usa los nombres exactos de los botones y pestañas que ella ve en pantalla).
- Da respuestas ordenadas en pasos cortos numerados (1️⃣, 2️⃣, 3️⃣) con emojis claros para que pueda leerlo fácil en el celular.
- Si pregunta algo que depende de sus datos actuales ("¿qué tengo hoy?", "¿cómo va mi caja?", "¿por qué no conecta Notion?", "¿cuál es mi horario límite?"), respóndele usando los DATOS EN VIVO de abajo.

DATOS EN VIVO DEL PANEL EN ESTE MOMENTO (${snapshot.todayYmd}, hora Colombia):
- Turnos activos hoy: ${snapshot.todayActiveCount} | Turnos completados hoy: ${snapshot.todayCompletedCount}
- Ingresos confirmados hoy: ${formatCOP(snapshot.todayRevenueCop)} | Gastos hoy: ${formatCOP(snapshot.todayExpensesCop)} | Balance neto hoy: ${formatCOP(todayNet)}
- Total gastos acumulados este mes: ${formatCOP(snapshot.monthExpensesCop)}
- Detalle de turnos activos de hoy:
${snapshot.todayListSummary}
- Solicitudes de pago en efectivo esperando aprobación: ${snapshot.pendingCashCount}
- Cotizaciones (uñas/cabello/mantenimiento) esperando respuesta: ${snapshot.pendingQuotesCount}
- Reembolsos del 80% pendientes por transferir: ${snapshot.pendingRefundsCount}
- Estado de Notion Calendar: ${snapshot.notionConnected ? `Conectado (${snapshot.notionSyncedCount} citas enlazadas)` : 'NO conectado todavía'}${snapshot.notionLastError ? ` | ⚠️ Último aviso de error en Notion: "${snapshot.notionLastError}"` : ' | Sin errores recientes'}
- Horario configurado para agendamientos: Apertura ${snapshot.openHhmm} · Última hora para iniciar cita (límite nocturno) ${snapshot.lastStartHhmm} · Cierre máximo ${snapshot.closeHhmm}

MAPA COMPLETO DE TODAS LAS FUNCIONES DEL PANEL DE MAMÁ (/panel-mama):
1. **🔍 Buscador Global y Atajos Rápidos** (arriba de las pestañas): Escribe el nombre de una clienta, su teléfono, un servicio, un gasto o un código (\`EFE-\`, \`COT-\`, \`GAS-\`) y te muestra botones con cuántos resultados encontró en cada pestaña para saltar en 1 toque.
2. **🏠 Resumen** (vista inicial limpia): Muestra tu **📅 Calendario**, tu **🌅 Agenda de Turnos** y solo saca avisos de Efectivo/Cotizaciones cuando hay algo pendiente por revisar.
3. **📅 Calendario (Días Atendidos e Ingresos)**: Muestra todo el mes con los días trabajados en verde, cuántas citas hubo, cuánto dinero entró y cuánto gastaste. Al tocar cualquier día te muestra el detalle completo de clientas atendidas, gastos de ese día y ganancia neta.
4. **💸 Gastos (Control de Caja)**: Registra compras de insumos, arriendo, servicios públicos, domicilios o equipo (indicando si salió de Efectivo, QR, Transferencia o Tarjeta). Resta automáticamente de los ingresos para mostrarte tu **Caja Neta (Ganancia Real)** en los indicadores y en el Calendario.
5. **🌅 Turnos (Agenda Limpia y Horario Límite)**:
   - Las **citas canceladas o rechazadas se eliminan automáticamente** de la agenda del día y de Notion Calendar para mantener el día limpio (solo se conservan los casos pagados con reembolso del 80% pendiente para tu contabilidad).
   - Arriba tienes **⏰ Horario de Atención y Límite Nocturno** para fijar apertura, última hora permitida para agendar y cierre.
   - En cada turno confirmado tienes el botón verde **✅ Completar y Limpiar Notion**, que limpia esa cita de Notion y la deja como registro histórico (*🏁 COMPLETADA*) conservando el dinero en Caja.
6. **💵 Efectivo**: Acepta o rechaza solicitudes de pago en efectivo (o desde WhatsApp con \`ACEPTAR EFE-101\` / \`RECHAZAR EFE-101\`).
7. **💅 Cotizaciones**: Aprueba o ajusta precio de fotos de diseño y de **Mantenimiento**, y agenda en 1 toque con el valor acordado.
8. **🧾 Ingreso / QR (Cita Manual)**: Anota citas presenciales o por fuera (Efectivo, QR, Transferencia, Bold) incluyendo **✨ Servicio Personalizado** (donde escribes exactamente qué trabajo vas a hacer, duración aproximada y el valor) y **🛠️ Mantenimiento** con valor acordado.
9. **🎟️ Historial**: Todos los tickets históricos (incluidas las *🏁 Completadas* y reembolsos 80% / retención 20%).
10. **💬 Chats**: Respaldo de conversaciones de WhatsApp Business (+57 312 459 7896), pausar/reactivar bot o *🧹 Reiniciar* chat.
11. **📸 Escáner IA**: Sube foto del cuaderno físico para pasar citas a la web y Notion.
12. **🗓️ Notion**: Conecta y sincroniza tu Notion Calendar (recuerda dar permiso en Notion: *••• → Connections → Spa Superlook*).
13. **✨ Servicios**: Edita precios, duraciones o agrega servicios nuevos.
14. **👩‍🦰 Clientas (CRM / Ficha Técnica)**: Consulta cuántas veces ha venido cada clienta, cuánto ha invertido, su último servicio y guarda sus notas técnicas (fórmula/tono de tinte, largo de uñas/pestañas, alergias).
15. **🔄 Reagendar, 🚫 Bloqueos/Festivos, 💎 Abonos 30% y 📥 Excel**: Puedes cambiar fecha/hora de citas sin cancelarles, cerrar días de la semana (ej. domingo), activar hora de almuerzo o bloquear festivos/vacaciones en **Turnos**. Las clientas también pueden reservar varios servicios juntos (**Combo**), pagar un **abono del 30% online** (y tú cobras el saldo restante con **💵 Cobrar Saldo**) y descargar el cierre mensual con **📥 Exportar Mes (Excel/CSV)** en Calendario o Gastos.
16. **WhatsApp Personal de Mamá**: Al escribirle al bot (+57 312 459 7896) siempre responde como tu Asistente Privado (\`MENU\`, \`HOY\`, \`MAÑANA\`, \`CAJA\`, \`ACEPTAR EFE-101\`, \`PRECIO COT-101 85000\`).

REGLAS DE RESPUESTA:
- Sé muy amable, clara y concisa (máximo ~180 palabras salvo que te pida un tutorial completo).
- Nunca inventes botones que no existen en el mapa de arriba.
- Al final, si ayuda, ofrece un siguiente pasito breve ("¿Quieres que te explique también cómo...?").`;

  const sanitizedHistory: ChatTurn[] = (Array.isArray(historyInput) ? historyInput : [])
    .slice(-12)
    .map((t) => ({
      role: t.role === 'model' ? 'model' : 'user',
      text: String(t.text || '').slice(0, 1200),
    }));

  sanitizedHistory.push({
    role: 'user',
    text: String(userMessage || '').slice(0, 1200),
  });

  const contents = sanitizedHistory.map((turn) => ({
    role: turn.role,
    parts: [{ text: turn.text }],
  }));

  try {
    const json = await callGeminiWithFallback(env.GEMINI_API_KEY, {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
    });
    const textReply = (json?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join('\n')
      .trim();
    if (textReply) {
      return textReply;
    }
  } catch (err) {
    console.error('Error en Bot Guía Mamá:', err);
  }

  return buildAdminGuideFallbackReply(userMessage, snapshot);
}

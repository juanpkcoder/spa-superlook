import { Hono, Context } from 'hono';
import {
  calculateDepositAmountCop,
  CASH_APPROVAL_HOLD_MINUTES,
  CitaConServicioRow,
  CitaMetaRow,
  COMPLETED_TX_MARKER,
  DEPOSIT_MIN_TOTAL_COP,
  Env,
  FichaClientaRow,
  formatCOP,
  isCompletedCita,
  isCustomService,
  isMaintenanceService,
  isPendingCashApprovalCita,
  isPrepaidCita,
  MAX_CLIENT_RESCHEDULES,
  MIN_CLIENT_CANCEL_NOTICE_HOURS,
  MIN_CLIENT_RESCHEDULE_NOTICE_HOURS,
  MODALIDAD_ATENCION_RESERVA,
  NOMBRE_OFICIAL_NEGOCIO,
  ONLINE_PAYMENT_HOLD_MINUTES,
  ServicioRow,
  TEXTO_LEGAL_RETENCION_20,
  UNPAID_AUTO_CANCEL_HOURS,
  UNPAID_EXPIRED_TX_MARKER,
} from '../types';
import { createWompiPaymentLink } from '../services/wompi';
import { createBoldPaymentLink } from '../services/bold';
import { normalizeWhatsAppPhone, notifyAdminPhonesText, sendWhatsAppText } from '../services/whatsapp';
import {
  analyzeWebQuotePhoto,
  ChatTurn,
  getActiveServicesCached,
  handleAdminGuideChatMessage,
  handleWebChatMessage,
  invalidateActiveServicesCache,
  parseChatSession,
} from '../services/gemini-bot';
import {
  createQuoteAndNotifyAdmin,
  ensureCustomService,
  ensureMaintenanceService,
  listQuotes,
  resolveQuoteAndNotifyClient,
} from '../services/quotes';
import {
  cancelExpiredUnpaidCitas,
  computeAvailableSlotsFromBusy,
  createAgendaBlock,
  deleteAgendaBlock,
  fetchBusyBlocksForDate,
  findBookingConflict,
  formatBogotaDateTimeReadable,
  getTodayBogotaYmd,
  isWithinScheduleHours,
  listAgendaBlocks,
  purgeCancelledCitas,
  readScheduleConfig,
  saveScheduleConfig,
} from '../services/availability';
import {
  createCashApprovalRequest,
  dispatchCashRequestNotifications,
  resolveCashApprovalRequest,
  sendAdminFixedGuideToWhatsApp,
} from '../services/cash-requests';
import {
  archiveCitaFromNotion,
  clearNotionConfigInDb,
  ensureNotionDatabaseSchema,
  extractNotionDatabaseId,
  getNotionConnectionStatus,
  resolveNotionConfig,
  saveNotionConfigInDb,
  syncCitaToNotion,
  syncNotionBidirectional,
} from '../services/notion';
import { parseHandwrittenAgendaPhoto } from '../services/agenda-ocr';
import { createExpense, deleteExpense, listExpenses } from '../services/expenses';
import { ensurePlatformTables } from '../services/db-init';
import {
  buildAdminSessionCookieHeader,
  buildClearAdminSessionCookieHeader,
  buildClientCitaUrl,
  checkRateLimit,
  createAdminSessionToken,
  getClientIp,
  getDashboardSigningSecret,
  isHttpsRequest,
  isValidAdminRequest,
  timingSafeEqualStr,
  verifyAdminActionToken,
  verifyAdminRequestDetailed,
  verifyCitaAccessToken,
} from '../services/security';
import { ChatSesionRow } from '../types';

export const apiRoutes = new Hono<{ Bindings: Env }>();

function runWaitUntilOrAwait(
  c: Context<{ Bindings: Env }>,
  task: Promise<unknown>,
  maxInlineWaitMs = 2800
): Promise<void> {
  try {
    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(task.catch((err) => console.error('Background task error:', err)));
      return Promise.resolve();
    }
  } catch {
    // Vercel Edge / Node fallback sin executionCtx
  }
  return Promise.race([
    task.then(() => undefined).catch((err) => console.error('Inline task error:', err)),
    new Promise<void>((resolve) => setTimeout(resolve, maxInlineWaitMs)),
  ]);
}

function escapeHtmlBasic(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function parseComboServicesJson(raw: string | null | undefined): Array<{ id: number; nombre: string; duracion_minutos: number; precio_cop: number }> {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function buildCitaFinanceView(
  cita: CitaConServicioRow,
  meta?: CitaMetaRow | null
): {
  modalidad_pago: string;
  monto_online_esperado: number;
  monto_pagado_real: number;
  saldo_pendiente_real: number;
  metodo_saldo: string | null;
  combo_servicios: Array<{ id: number; nombre: string; duracion_minutos: number; precio_cop: number }>;
  terminos_aceptados_at: string | null;
  reagendamientos: number;
  is_prepaid: boolean;
} {
  const completed = isCompletedCita(cita);
  const prepaid = isPrepaidCita({
    estado: cita.estado,
    wompi_transaction_id: cita.wompi_transaction_id,
    monto_pagado: meta?.monto_pagado ?? null,
  });

  let montoPagadoReal = 0;
  let saldoPendienteReal = 0;
  const modalidad = meta?.modalidad_pago || (prepaid ? 'TOTAL' : 'EFECTIVO');

  if (cita.estado === 'CONFIRMADA') {
    if (meta && meta.monto_pagado > 0) {
      montoPagadoReal = completed ? Math.max(meta.monto_pagado, cita.monto_total) : meta.monto_pagado;
      saldoPendienteReal = completed ? 0 : Math.max(0, meta.saldo_pendiente);
    } else if (prepaid) {
      montoPagadoReal = cita.monto_total;
      saldoPendienteReal = 0;
    } else {
      // Cita futura aprobada en efectivo aún no cobrada ni completada
      montoPagadoReal = 0;
      saldoPendienteReal = cita.monto_total;
    }
  } else if (cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE' || cita.estado === 'REEMBOLSADA') {
    montoPagadoReal = meta && meta.monto_pagado > 0 ? meta.monto_pagado : cita.monto_total;
    saldoPendienteReal = 0;
  } else {
    montoPagadoReal = 0;
    saldoPendienteReal = meta?.saldo_pendiente ?? cita.monto_total;
  }

  return {
    modalidad_pago: modalidad,
    monto_online_esperado: meta?.monto_online_esperado ?? (modalidad === 'EFECTIVO' ? 0 : cita.monto_total),
    monto_pagado_real: montoPagadoReal,
    saldo_pendiente_real: saldoPendienteReal,
    metodo_saldo: meta?.metodo_saldo || null,
    combo_servicios: parseComboServicesJson(meta?.combo_servicios_json),
    terminos_aceptados_at: meta?.terminos_aceptados_at || null,
    reagendamientos: Number(meta?.reagendamientos || 0),
    is_prepaid: montoPagadoReal > 0,
  };
}

// ============================================================================
// 1. AUTENTICACIÓN ADMINISTRATIVA (PARA MAMÁ / ADMIN)
// ============================================================================

/**
 * POST /api/admin/login
 * Valida la contraseña/PIN administrativa contra ADMIN_DASHBOARD_SECRET y
 * emite un token Bearer firmado con HMAC-SHA256 válido por 24 horas.
 */
apiRoutes.post('/admin/login', async (c) => {
  const ip = getClientIp(c);
  const rl = checkRateLimit(`admin-login:${ip}`, 10, 5 * 60 * 1000);
  if (!rl.allowed) {
    return c.json(
      {
        ok: false,
        error: `Demasiados intentos de acceso. Intenta nuevamente en ${rl.retryAfterSec} segundos.`,
      },
      429
    );
  }

  const secret = getDashboardSigningSecret(c.env);
  if (!secret) {
    return c.json(
      {
        ok: false,
        error:
          'ADMIN_DASHBOARD_SECRET no está configurado en el Worker. Configúralo en .dev.vars o con wrangler secret put ADMIN_DASHBOARD_SECRET.',
      },
      503
    );
  }

  let body: { password?: string; remember_me?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const password = (body.password || '').trim();
  if (!password || !timingSafeEqualStr(password, secret)) {
    return c.json({ ok: false, error: 'Contraseña o PIN administrativo incorrecto.' }, 401);
  }

  const rememberMe = body.remember_me !== false;
  const { token, expiresInHours } = await createAdminSessionToken(c.env, { rememberMe });

  c.header(
    'Set-Cookie',
    buildAdminSessionCookieHeader(token, {
      rememberMe,
      isHttps: isHttpsRequest(c),
    })
  );

  return c.json({
    ok: true,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
    session_mode: 'httponly_cookie',
    remember_me: rememberMe,
    expires_in_hours: expiresInHours,
  });
});

/**
 * GET /api/admin/verify
 * Verifica si la sesión administrativa (cookie HttpOnly o Bearer) sigue siendo válida.
 * Si es una sesión recordada (30 días) con menos de 15 días restantes, la renueva automáticamente.
 */
apiRoutes.get('/admin/verify', async (c) => {
  const auth = await verifyAdminRequestDetailed(c);
  if (!auth.valid) {
    return c.json({ ok: false, error: 'No autorizado' }, 401);
  }

  // Renovación deslizante automática (sliding session) para no pedir contraseña a cada rato
  const fifteenDaysMs = 15 * 24 * 60 * 60 * 1000;
  if (auth.via === 'cookie' && auth.rememberMe && auth.exp - Date.now() < fifteenDaysMs) {
    try {
      const refreshed = await createAdminSessionToken(c.env, { rememberMe: true });
      c.header(
        'Set-Cookie',
        buildAdminSessionCookieHeader(refreshed.token, {
          rememberMe: true,
          isHttps: isHttpsRequest(c),
        })
      );
    } catch {
      // Mantener sesión actual sin fallar verificación
    }
  }

  return c.json({
    ok: true,
    admin: true,
    via: auth.via,
    remember_me: auth.rememberMe,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
  });
});

/**
 * POST /api/admin/logout
 * Cierra la sesión administrativa limpiando la cookie HttpOnly del navegador.
 */
apiRoutes.post('/admin/logout', async (c) => {
  c.header('Set-Cookie', buildClearAdminSessionCookieHeader(isHttpsRequest(c)));
  return c.json({ ok: true });
});

// ============================================================================
// 2. ENDPOINTS PÚBLICOS DE CONSULTA Y RESERVA (CLIENTAS)
// ============================================================================

/**
 * GET /api/servicios
 * Lista los servicios activos configurados (con caché de 45s en memoria).
 */
apiRoutes.get('/servicios', async (c) => {
  const results = await getActiveServicesCached(c.env.DB);

  c.header('Cache-Control', 'public, max-age=30, s-maxage=120, stale-while-revalidate=300');

  return c.json({
    ok: true,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
    modalidad: MODALIDAD_ATENCION_RESERVA,
    politica_cancelacion: TEXTO_LEGAL_RETENCION_20,
    servicios: results || [],
  });
});

/**
 * POST /api/chat-web
 * Asistente IA híbrido en la página web (mismo cerebro Gemini de Spa Superlook):
 * saluda con personalidad, cotiza diseños de uñas/cabello (avisando a Mamá),
 * consulta disponibilidad en vivo y puede emitir links de pago Bold sincronizados.
 */
apiRoutes.post('/chat-web', async (c) => {
  const ip = getClientIp(c);
  const rl = checkRateLimit(`chat-web:${ip}`, 30, 5 * 60 * 1000);
  if (!rl.allowed) {
    return c.json(
      {
        ok: false,
        error: `Demasiados mensajes seguidos. Intenta en ${rl.retryAfterSec} segundos.`,
      },
      429
    );
  }

  let body: { message?: string; history?: ChatTurn[]; cliente_telefono?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const message = (body.message || '').trim();
  if (!message) {
    return c.json({ ok: false, error: 'Escribe un mensaje para conversar con el asistente.' }, 400);
  }

  const reply = await handleWebChatMessage(
    c.env,
    body.history || [],
    message,
    (body.cliente_telefono || '').replace(/\D/g, '')
  );

  return c.json({
    ok: true,
    reply,
  });
});

/**
 * POST /api/cotizaciones
 * Cotizador dedicado en la página web con soporte de foto opcional (análisis Gemini Vision
 * y vista previa en Panel Mamá), consentimiento de Habeas Data y notificación garantizada con waitUntil.
 */
apiRoutes.post('/cotizaciones', async (c) => {
  const ip = getClientIp(c);
  const rl = checkRateLimit(`cotizaciones:${ip}`, 15, 5 * 60 * 1000);
  if (!rl.allowed) {
    return c.json(
      {
        ok: false,
        error: `Has enviado varias cotizaciones seguidas. Intenta en ${rl.retryAfterSec} segundos.`,
      },
      429
    );
  }

  let body: {
    cliente_nombre?: string;
    cliente_telefono?: string;
    categoria?: string;
    mantenimiento_para?: string;
    descripcion_diseno?: string;
    fecha_tentativa?: string;
    image_base64?: string;
    image_mime?: string;
    foto_preview_data_url?: string;
    terminos_aceptados?: boolean;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const clienteNombre = (body.cliente_nombre || '').trim();
  const clienteTelefono = (body.cliente_telefono || '').replace(/\D/g, '');
  const categoria = (body.categoria || 'Diseño Personalizado').trim();
  const mantenimientoPara = (body.mantenimiento_para || '').trim();
  const descripcionDiseno = (body.descripcion_diseno || '').trim();
  const fechaTentativa = (body.fecha_tentativa || '').trim();
  const isMaintenanceQuote = categoria.toLowerCase().includes('mantenimiento');

  if (!clienteNombre || !clienteTelefono || !descripcionDiseno) {
    return c.json(
      {
        ok: false,
        error: 'Nombre, WhatsApp y descripción de tu solicitud son obligatorios.',
      },
      400
    );
  }

  if (body.terminos_aceptados === false) {
    return c.json(
      {
        ok: false,
        error: 'Debes aceptar la política de privacidad (Ley 1581) para enviar tu cotización.',
      },
      400
    );
  }

  if (isMaintenanceQuote && !mantenimientoPara) {
    return c.json(
      {
        ok: false,
        error: 'Por favor especifica para qué servicio es el mantenimiento.',
      },
      400
    );
  }

  let estimadoOrientativo = 'Cotización personalizada según valoración de nuestra especialista';
  let baseServicioId: number | undefined;
  let baseServicioNombre: string | undefined;
  let estimadoCop: number | undefined;

  if (isMaintenanceQuote) {
    const mantSrv = await ensureMaintenanceService(c.env.DB);
    baseServicioId = mantSrv.id;
    baseServicioNombre = `Mantenimiento (${mantenimientoPara})`;
    estimadoCop = undefined;
    estimadoOrientativo =
      'Valor personalizado según valoración de nuestra especialista (te confirmaremos el precio exacto por WhatsApp)';
  } else {
    const srvList = await getActiveServicesCached(c.env.DB);
    const catLower = categoria.toLowerCase();
    const matched = srvList.filter(
      (s) =>
        (s.categoria || '').toLowerCase().includes(catLower.split(' ')[0]) ||
        s.nombre.toLowerCase().includes(catLower.split(' ')[0])
    );
    const refList = [...(matched.length > 0 ? matched : srvList)].sort(
      (a, b) => a.precio_cop - b.precio_cop
    );
    const baseServicio = refList[0];
    baseServicioId = baseServicio?.id;
    baseServicioNombre = baseServicio?.nombre;
    estimadoCop = baseServicio?.precio_cop;
    if (refList.length > 0) {
      const minP = refList[0].precio_cop;
      const maxP = refList[refList.length - 1].precio_cop;
      estimadoOrientativo =
        minP === maxP
          ? `Base referencial desde ${formatCOP(minP)}`
          : `Referencia en catálogo entre ${formatCOP(minP)} y ${formatCOP(maxP)}`;
    }
  }

  // Analizar foto opcional enviada directamente desde la página web con Gemini Vision
  let analisisIa: string | undefined;
  const rawPhotoB64 = typeof body.image_base64 === 'string' ? body.image_base64.trim() : '';
  if (rawPhotoB64 && rawPhotoB64.length < 1_800_000) {
    analisisIa = await analyzeWebQuotePhoto(c.env, {
      imageBase64: rawPhotoB64,
      mimeType: body.image_mime || 'image/jpeg',
      categoria,
      descripcion: descripcionDiseno,
    });
  }

  const quote = await createQuoteAndNotifyAdmin(c.env, {
    origen: 'Página Web',
    clienteNombre,
    clienteTelefono,
    categoria,
    mantenimientoPara: isMaintenanceQuote ? mantenimientoPara : undefined,
    servicioId: baseServicioId,
    servicioNombre: baseServicioNombre,
    descripcionDiseno,
    analisisIa,
    estimadoCop,
    estimadoRango: estimadoOrientativo,
    fechaTentativa,
    fotoPreviewDataUrl: body.foto_preview_data_url,
  });

  // Confirmar por WhatsApp a la clienta garantizando ejecución en Vercel Edge con waitUntil
  await runWaitUntilOrAwait(
    c,
    sendWhatsAppText(
      c.env,
      clienteTelefono,
      `✨ *¡Hola ${clienteNombre}! Recibimos tu solicitud de cotización (${quote.code}) en ${NOMBRE_OFICIAL_NEGOCIO}* 🌸\n\n` +
        `• *Categoría:* ${categoria}\n` +
        (isMaintenanceQuote ? `• *Mantenimiento para:* ${mantenimientoPara}\n` : '') +
        `• *Tu solicitud:* ${descripcionDiseno}\n` +
        (quote.foto_preview_data_url ? `• *Foto:* Adjuntada correctamente ✅\n` : '') +
        `• *Referencia:* ${estimadoOrientativo}\n\n` +
        `Ya le enviamos el aviso a nuestra especialista para confirmarte el valor exacto y ayudarte a agendar tu turno.`
    ),
    2500
  );

  return c.json(
    {
      ok: true,
      codigo_cotizacion: quote.code,
      estimado_orientativo: estimadoOrientativo,
      analisis_ia: analisisIa || null,
      especialista_notificada: Boolean(c.env.ADMIN_PHONE),
      mensaje:
        `¡Listo! Registramos tu cotización ${quote.code}${quote.foto_preview_data_url ? ' con tu foto' : ''}, avisamos directamente al WhatsApp de nuestra especialista y te escribimos por WhatsApp.`,
    },
    201
  );
});

/**
 * GET /api/disponibilidad?fecha=YYYY-MM-DD&servicio_id=1&servicio_ids=1,7
 * Soporta combos multi-servicio, días cerrados, hora de almuerzo y bloqueos de agenda.
 */
apiRoutes.get('/disponibilidad', async (c) => {
  const fecha = (c.req.query('fecha') || getTodayBogotaYmd()).trim();
  const servicioIdParam = c.req.query('servicio_id');
  const servicioIdsParam = (c.req.query('servicio_ids') || '').trim();

  // Sincronización pasiva con Notion (máx. cada 90s) y limpieza de pendientes >6h (máx. cada 10m) en waitUntil
  runWaitUntilOrAwait(
    c,
    Promise.allSettled([
      syncNotionBidirectional(c.env, { minIntervalMs: 90_000, includePush: false }),
      cancelExpiredUnpaidCitas(c.env.DB, { minIntervalMs: 10 * 60 * 1000 }),
    ]),
    200
  ).catch(() => {});

  const requestedIds = servicioIdsParam
    ? Array.from(
        new Set(
          servicioIdsParam
            .split(',')
            .map((v) => Number(v.trim()))
            .filter((n) => Number.isInteger(n) && n > 0)
        )
      ).slice(0, 4)
    : servicioIdParam
      ? [Number(servicioIdParam)].filter((n) => Number.isInteger(n) && n > 0)
      : [];

  const [bloquesOcupados, activeServices, scheduleCfg] = await Promise.all([
    fetchBusyBlocksForDate(c.env.DB, fecha, c.env),
    getActiveServicesCached(c.env.DB),
    readScheduleConfig(c.env.DB),
  ]);

  let duracionMinutos = 60;
  if (requestedIds.length > 0) {
    const sum = activeServices
      .filter((s) => requestedIds.includes(s.id))
      .reduce((acc, s) => acc + Number(s.duracion_minutos || 0), 0);
    if (sum > 0) duracionMinutos = sum;
  }

  const horariosDisponibles = computeAvailableSlotsFromBusy(
    fecha,
    duracionMinutos,
    bloquesOcupados,
    Date.now(),
    scheduleCfg
  );

  // Exponer únicamente intervalos ocupados sin datos personales para cálculo instantáneo en frontend
  const busyClean = bloquesOcupados.map((b) => ({
    fecha_hora_inicio: b.fecha_hora_inicio,
    fecha_hora_fin: b.fecha_hora_fin,
  }));

  return c.json({
    ok: true,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
    modalidad: MODALIDAD_ATENCION_RESERVA,
    fecha,
    duracion_minutos: duracionMinutos,
    horario_config: {
      open_hhmm: scheduleCfg.open_hhmm,
      last_start_hhmm: scheduleCfg.last_start_hhmm,
      close_hhmm: scheduleCfg.close_hhmm,
      closed_weekdays: scheduleCfg.closed_weekdays,
      lunch_enabled: scheduleCfg.lunch_enabled,
      lunch_start_hhmm: scheduleCfg.lunch_start_hhmm,
      lunch_end_hhmm: scheduleCfg.lunch_end_hhmm,
    },
    ventana_bloqueo_pendiente_minutos: ONLINE_PAYMENT_HOLD_MINUTES,
    ventana_bloqueo_efectivo_minutos: CASH_APPROVAL_HOLD_MINUTES,
    bloques_ocupados: busyClean,
    horarios_disponibles: horariosDisponibles,
  });
});

/**
 * POST /api/reservas
 * Soporta combos multi-servicio (1 a 4 servicios), abono del 30% online o pago 100%,
 * solicitud en efectivo, validación de Habeas Data / política 80%-20% y metadatos en `citas_meta`.
 */
apiRoutes.post('/reservas', async (c) => {
  const ip = getClientIp(c);
  const rl = checkRateLimit(`reservas:${ip}`, 20, 5 * 60 * 1000);
  if (!rl.allowed) {
    return c.json(
      {
        ok: false,
        error: `Has realizado demasiadas solicitudes. Intenta de nuevo en ${rl.retryAfterSec} segundos.`,
      },
      429
    );
  }

  let body: {
    cliente_nombre?: string;
    cliente_telefono?: string;
    servicio_id?: number;
    servicio_ids?: number[];
    fecha_hora_inicio?: string;
    metodo_pago?: string;
    modalidad_pago?: string;
    terminos_aceptados?: boolean;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const clienteNombre = (body.cliente_nombre || '').trim();
  const clienteTelefono = (body.cliente_telefono || '').replace(/\D/g, '');
  const rawIds = Array.isArray(body.servicio_ids) && body.servicio_ids.length > 0
    ? body.servicio_ids.map((n) => Number(n))
    : body.servicio_id
      ? [Number(body.servicio_id)]
      : [];
  const selectedIds = Array.from(
    new Set(rawIds.filter((n) => Number.isInteger(n) && n > 0))
  ).slice(0, 4);

  const fechaHoraInicioRaw = (body.fecha_hora_inicio || '').trim();
  const metodoSolicitado = (body.metodo_pago || 'BOLD').trim().toUpperCase();
  const modalidadSolicitada =
    metodoSolicitado === 'EFECTIVO'
      ? 'EFECTIVO'
      : String(body.modalidad_pago || 'TOTAL').trim().toUpperCase() === 'ABONO_30'
        ? 'ABONO_30'
        : 'TOTAL';

  if (!clienteNombre || !clienteTelefono || selectedIds.length === 0 || !fechaHoraInicioRaw) {
    return c.json(
      {
        ok: false,
        error:
          'Los campos cliente_nombre, cliente_telefono, servicio_id y fecha_hora_inicio son obligatorios.',
      },
      400
    );
  }

  if (body.terminos_aceptados === false) {
    return c.json(
      {
        ok: false,
        error: 'Debes aceptar la política de privacidad (Ley 1581) y la política de cancelación 80%/20% para continuar.',
      },
      400
    );
  }

  await ensurePlatformTables(c.env);
  const activeServices = await getActiveServicesCached(c.env.DB);
  const chosenServices = selectedIds
    .map((id) => activeServices.find((s) => s.id === id))
    .filter((s): s is ServicioRow => Boolean(s));

  if (chosenServices.length === 0 || chosenServices.length !== selectedIds.length) {
    return c.json({ ok: false, error: 'Uno o más servicios no están disponibles o están inactivos.' }, 404);
  }

  // Bloquear reserva pública directa de servicios internos ($0: Mantenimiento / Servicio Personalizado)
  const hasInternalZeroService = chosenServices.some(
    (s) => isMaintenanceService(s) || isCustomService(s) || Number(s.precio_cop || 0) < 1000
  );
  if (hasInternalZeroService) {
    return c.json(
      {
        ok: false,
        error: 'Este servicio requiere cotización previa con la especialista. Usa el botón "Cotizar" para recibir tu precio exacto.',
      },
      400
    );
  }

  const primaryService = chosenServices[0];
  const isCombo = chosenServices.length > 1;
  const totalDuracionMin = chosenServices.reduce((acc, s) => acc + Number(s.duracion_minutos || 0), 0);
  const precioTotal = chosenServices.reduce((acc, s) => acc + Math.round(Number(s.precio_cop || 0)), 0);
  const displayServiceName = isCombo
    ? `Combo: ${chosenServices.map((s) => s.nombre).join(' + ')}`
    : primaryService.nombre;

  const startDate = new Date(fechaHoraInicioRaw);
  if (Number.isNaN(startDate.getTime())) {
    return c.json(
      { ok: false, error: 'fecha_hora_inicio debe ser una fecha ISO8601 válida.' },
      400
    );
  }

  if (startDate.getTime() < Date.now() - 5 * 60 * 1000) {
    return c.json(
      { ok: false, error: 'La hora seleccionada ya pasó. Por favor elige un horario futuro.' },
      400
    );
  }

  const endDate = new Date(startDate.getTime() + totalDuracionMin * 60 * 1000);
  const fechaHoraInicio = startDate.toISOString();
  const fechaHoraFin = endDate.toISOString();

  // Respetar horario, días cerrados, almuerzo y límite nocturno configurado por Mamá
  const scheduleCfg = await readScheduleConfig(c.env.DB);
  const scheduleCheck = isWithinScheduleHours(fechaHoraInicio, totalDuracionMin, scheduleCfg);
  if (!scheduleCheck.allowed) {
    return c.json(
      {
        ok: false,
        error:
          scheduleCheck.reason ||
          `El horario seleccionado supera el límite disponible (${scheduleCfg.open_hhmm} - ${scheduleCfg.last_start_hhmm}).`,
      },
      400
    );
  }

  // Verificar solapamiento contra citas activas y bloqueos de agenda
  const conflicto = await findBookingConflict(c.env.DB, fechaHoraInicio, fechaHoraFin, undefined, c.env);
  if (conflicto) {
    return c.json(
      {
        ok: false,
        error: 'El bloque horario seleccionado ya se encuentra ocupado o bloqueado temporalmente.',
      },
      409
    );
  }

  const comboJson = isCombo
    ? JSON.stringify(
        chosenServices.map((s) => ({
          id: s.id,
          nombre: s.nombre,
          duracion_minutos: s.duracion_minutos,
          precio_cop: s.precio_cop,
        }))
      )
    : null;
  const terminosAceptadosAt = body.terminos_aceptados ? new Date().toISOString() : null;

  // --------------------------------------------------------------------------
  // FLUJO A: SOLICITUD DE PAGO EN EFECTIVO (SUJETO A APROBACIÓN DE MAMÁ)
  // --------------------------------------------------------------------------
  if (metodoSolicitado === 'EFECTIVO') {
    const txNoteOverride = isCombo ? `Pers: ${displayServiceName}` : undefined;
    const cashReq = await createCashApprovalRequest(c.env, {
      clienteNombre,
      clienteTelefono,
      servicio: primaryService,
      fechaHoraInicioIso: fechaHoraInicio,
      fechaHoraFinIso: fechaHoraFin,
      montoTotalOverride: precioTotal,
      txNoteOverride,
    });

    await c.env.DB.prepare(
      `INSERT INTO citas_meta (
         cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
         metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
       ) VALUES (?1, 'EFECTIVO', 0, 0, ?2, NULL, ?3, ?4, 0, ?5)
       ON CONFLICT(cita_id) DO UPDATE SET
         modalidad_pago = 'EFECTIVO',
         saldo_pendiente = excluded.saldo_pendiente,
         combo_servicios_json = excluded.combo_servicios_json,
         terminos_aceptados_at = excluded.terminos_aceptados_at,
         updated_at = excluded.updated_at`
    )
      .bind(cashReq.citaId, precioTotal, comboJson, terminosAceptadosAt, cashReq.createdAt)
      .run()
      .catch(() => {});

    const servicioForNotice: ServicioRow = {
      ...primaryService,
      nombre: displayServiceName,
      duracion_minutos: totalDuracionMin,
      precio_cop: precioTotal,
    };

    await runWaitUntilOrAwait(
      c,
      dispatchCashRequestNotifications(c.env, {
        citaId: cashReq.citaId,
        code: cashReq.code,
        clienteNombre,
        clienteTelefono,
        servicio: servicioForNotice,
        fechaHoraInicioIso: fechaHoraInicio,
        fechaHoraFinIso: fechaHoraFin,
        montoTotal: cashReq.montoTotal,
        montoReembolso80: cashReq.montoReembolso80,
        createdAt: cashReq.createdAt,
        citaManageUrl: cashReq.citaManageUrl,
        decisionUrl: cashReq.decisionUrl,
      }),
      4200
    );

    return c.json(
      {
        ok: true,
        negocio: NOMBRE_OFICIAL_NEGOCIO,
        gateway: 'EFECTIVO',
        requiere_aprobacion: true,
        codigo_solicitud: cashReq.code,
        cita: {
          id: cashReq.citaId,
          cliente_nombre: clienteNombre,
          cliente_telefono: clienteTelefono,
          servicio_id: primaryService.id,
          servicio_categoria: isCombo ? 'Combo' : primaryService.categoria || 'General',
          servicio_nombre: displayServiceName,
          fecha_hora_inicio: fechaHoraInicio,
          fecha_hora_fin: fechaHoraFin,
          estado: 'PENDIENTE_APROBACION',
          metodo_pago: 'EFECTIVO',
          modalidad_pago: 'EFECTIVO',
          monto_total: cashReq.montoTotal,
          monto_retencion_20: cashReq.montoRetencion20,
          monto_reembolso_80: cashReq.montoReembolso80,
          wompi_reference: cashReq.code,
          created_at: cashReq.createdAt,
        },
        cita_access_token: cashReq.citaAccessToken,
        cita_manage_url: cashReq.citaManageUrl,
        mensaje:
          `¡Solicitud ${cashReq.code} enviada! Apartamos temporalmente tu turno mientras nuestra especialista revisa y aprueba tu pago en efectivo. Te confirmaremos por WhatsApp en breve.`,
      },
      201
    );
  }

  // --------------------------------------------------------------------------
  // FLUJO B: PAGO EN LÍNEA DIRECTO (BOLD / WOMPI) — TOTAL 100% O ABONO 30%
  // --------------------------------------------------------------------------
  const isDepositAllowed = precioTotal >= DEPOSIT_MIN_TOTAL_COP;
  const isDepositMode = modalidadSolicitada === 'ABONO_30' && isDepositAllowed;
  const onlineAmountCop = isDepositMode ? calculateDepositAmountCop(precioTotal) : precioTotal;
  const saldoRestanteCop = Math.max(0, precioTotal - onlineAmountCop);

  const citaId = crypto.randomUUID();
  const montoReembolso80 = Math.round(onlineAmountCop * 0.80);
  const montoRetencion20 = onlineAmountCop - montoReembolso80;
  const wompiReference = `WMP-${citaId.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
  const createdAt = new Date().toISOString();
  const txInitialNote = isCombo ? `Pers: ${displayServiceName}` : null;

  await c.env.DB.prepare(
    `INSERT INTO citas (
      id,
      cliente_nombre,
      cliente_telefono,
      servicio_id,
      fecha_hora_inicio,
      fecha_hora_fin,
      estado,
      monto_total,
      monto_reembolso_80,
      wompi_reference,
      wompi_transaction_id,
      metodo_pago,
      recordatorio_24h,
      recordatorio_2h,
      created_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'PENDIENTE_PAGO', ?7, ?8, ?9, ?10, ?11, 0, 0, ?12)`
  )
    .bind(
      citaId,
      clienteNombre,
      clienteTelefono,
      primaryService.id,
      fechaHoraInicio,
      fechaHoraFin,
      precioTotal,
      montoReembolso80,
      wompiReference,
      txInitialNote,
      metodoSolicitado === 'WOMPI' ? 'WOMPI' : 'BOLD',
      createdAt
    )
    .run();

  await c.env.DB.prepare(
    `INSERT INTO citas_meta (
       cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
       metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     ) VALUES (?1, ?2, ?3, 0, ?4, NULL, ?5, ?6, 0, ?7)`
  )
    .bind(
      citaId,
      isDepositMode ? 'ABONO_30' : 'TOTAL',
      onlineAmountCop,
      saldoRestanteCop,
      comboJson,
      terminosAceptadosAt,
      createdAt
    )
    .run();

  const { token: citaAccessToken, url: citaManageUrl } = await buildClientCitaUrl(c.env, citaId);

  const preferredGateway =
    metodoSolicitado === 'WOMPI'
      ? Boolean(c.env.WOMPI_PUBLIC_KEY) || !Boolean(c.env.BOLD_IDENTITY_KEY)
        ? 'WOMPI'
        : 'BOLD'
      : Boolean(c.env.BOLD_IDENTITY_KEY) || !Boolean(c.env.WOMPI_PUBLIC_KEY)
        ? 'BOLD'
        : 'WOMPI';

  const paymentLabel = isDepositMode ? `Abono 30% ${displayServiceName}` : displayServiceName;
  const payment =
    preferredGateway === 'BOLD'
      ? await createBoldPaymentLink(c.env, {
          reference: wompiReference,
          amountCop: onlineAmountCop,
          serviceName: paymentLabel,
          customerName: clienteNombre,
          customerPhone: clienteTelefono,
          redirectUrl: citaManageUrl,
        })
      : await createWompiPaymentLink(c.env, {
          reference: wompiReference,
          amountCop: onlineAmountCop,
          serviceName: paymentLabel,
          customerName: clienteNombre,
          customerPhone: clienteTelefono,
          redirectUrl: citaManageUrl,
        });

  const finalReference = payment.reference || wompiReference;

  if (finalReference !== wompiReference || preferredGateway !== metodoSolicitado) {
    await c.env.DB.prepare(
      `UPDATE citas SET wompi_reference = ?1, metodo_pago = ?2 WHERE id = ?3`
    )
      .bind(finalReference, preferredGateway, citaId)
      .run();
  }

  const fechaLegible = formatBogotaDateTimeReadable(fechaHoraInicio);
  const cobroTexto = isDepositMode
    ? `• *Valor total del servicio:* ${formatCOP(precioTotal)}\n• *Abono online para reservar (30%):* ${formatCOP(onlineAmountCop)}\n• *Saldo pendiente al asistir:* ${formatCOP(saldoRestanteCop)}`
    : `• *Total a pagar (100%):* ${formatCOP(precioTotal)}`;

  const pendingMsg =
    `🎟️ *${NOMBRE_OFICIAL_NEGOCIO} - Tu Ticket de Reserva*\n\n` +
    `Hola *${clienteNombre}*, bloqueamos tu turno por *20 minutos*:\n` +
    `• *Servicio:* ${displayServiceName} (${totalDuracionMin} min)\n` +
    `• *Fecha/Hora:* ${fechaLegible}\n` +
    `${cobroTexto}\n\n` +
    `💳 *Enlace de respaldo para pagar en ${preferredGateway} (si saliste de la página):*\n${payment.paymentUrl}\n\n` +
    `🔒 *Consulta, reagenda o gestiona tu ticket privado:*\n${citaManageUrl}\n\n` +
    `📌 ${TEXTO_LEGAL_RETENCION_20} (Reembolso 80% sobre lo pagado: ${formatCOP(montoReembolso80)}).`;

  const citaNotionObj: CitaConServicioRow = {
    id: citaId,
    cliente_nombre: clienteNombre,
    cliente_telefono: clienteTelefono,
    servicio_id: primaryService.id,
    servicio_nombre: displayServiceName,
    servicio_categoria: isCombo ? 'Combo' : primaryService.categoria,
    fecha_hora_inicio: fechaHoraInicio,
    fecha_hora_fin: fechaHoraFin,
    estado: 'PENDIENTE_PAGO',
    monto_total: precioTotal,
    monto_reembolso_80: montoReembolso80,
    wompi_reference: finalReference,
    wompi_transaction_id: txInitialNote,
    metodo_pago: preferredGateway,
    recordatorio_24h: 0,
    recordatorio_2h: 0,
    created_at: createdAt,
  };

  await runWaitUntilOrAwait(
    c,
    Promise.allSettled([
      sendWhatsAppText(c.env, clienteTelefono, pendingMsg),
      syncCitaToNotion(
        c.env,
        citaNotionObj,
        'Web',
        isDepositMode ? `Abono 30%: ${formatCOP(onlineAmountCop)} / Saldo: ${formatCOP(saldoRestanteCop)}` : undefined,
        { isNew: true }
      ),
    ]),
    4200
  );

  return c.json(
    {
      ok: true,
      negocio: NOMBRE_OFICIAL_NEGOCIO,
      gateway: preferredGateway,
      requiere_aprobacion: false,
      modalidad_pago: isDepositMode ? 'ABONO_30' : 'TOTAL',
      monto_online_cop: onlineAmountCop,
      saldo_pendiente_cop: saldoRestanteCop,
      cita: {
        id: citaId,
        cliente_nombre: clienteNombre,
        cliente_telefono: clienteTelefono,
        servicio_id: primaryService.id,
        servicio_categoria: isCombo ? 'Combo' : primaryService.categoria || 'General',
        servicio_nombre: displayServiceName,
        duracion_total_minutos: totalDuracionMin,
        fecha_hora_inicio: fechaHoraInicio,
        fecha_hora_fin: fechaHoraFin,
        estado: 'PENDIENTE_PAGO',
        metodo_pago: preferredGateway,
        modalidad_pago: isDepositMode ? 'ABONO_30' : 'TOTAL',
        monto_total: precioTotal,
        monto_online_esperado: onlineAmountCop,
        saldo_pendiente_real: saldoRestanteCop,
        monto_retencion_20: montoRetencion20,
        monto_reembolso_80: montoReembolso80,
        wompi_reference: finalReference,
        created_at: createdAt,
      },
      payment_link: payment.paymentUrl,
      wompi_reference: finalReference,
      integrity_signature: payment.integritySignature,
      cita_access_token: citaAccessToken,
      cita_manage_url: citaManageUrl,
      texto_legal_retencion_20: TEXTO_LEGAL_RETENCION_20,
    },
    201
  );
});

// ============================================================================
// 2B. DECISIÓN RÁPIDA EN 1 TOQUE PARA MAMÁ (SOLICITUDES DE PAGO EN EFECTIVO)
// ============================================================================

/**
 * GET /api/efectivo/:id/decidir?token=HMAC
 * Muestra una tarjeta limpia con botones POST (protegido contra link previews de WhatsApp)
 * para que Mamá acepte o rechace un pago en efectivo sin abrir el Dashboard.
 */
apiRoutes.get('/efectivo/:id/decidir', async (c) => {
  const citaId = c.req.param('id');
  const token = c.req.query('token') || '';
  const valid = await verifyAdminActionToken(citaId, token, c.env);

  if (!valid) {
    return c.html(
      `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Enlace inválido</title></head><body style="font-family:sans-serif;padding:2rem;text-align:center;background:#f9fafc;"><h2>🔒 Enlace no autorizado o expirado</h2><p>Usa el enlace enviado a tu WhatsApp o entra al Panel de Mamá.</p></body></html>`,
      401
    );
  }

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.html(
      `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>No encontrada</title></head><body style="font-family:sans-serif;padding:2rem;text-align:center;"><h2>Cita no encontrada</h2></body></html>`,
      404
    );
  }

  const isPending = isPendingCashApprovalCita(cita);
  const srv = escapeHtmlBasic(cita.servicio_nombre || `Servicio #${cita.servicio_id}`);
  const fecha = escapeHtmlBasic(formatBogotaDateTimeReadable(cita.fecha_hora_inicio));
  const code = escapeHtmlBasic(cita.wompi_reference || cita.id.slice(0, 8));
  const safeToken = escapeHtmlBasic(token);

  return c.html(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Autorizar Pago en Efectivo · ${NOMBRE_OFICIAL_NEGOCIO}</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#fef5f9;margin:0;padding:1.25rem;color:#181d26;}
    .box{max-width:460px;margin:1.5rem auto;background:#fff;border-radius:20px;padding:1.5rem;box-shadow:0 16px 40px rgba(24,29,38,.1);border-top:4px solid #d85c93;}
    h2{margin:0 0 .4rem;font-size:1.35rem;color:#9e3363;}
    .meta{background:#f9fafc;border:1px solid #e2e7f0;border-radius:12px;padding:.9rem;margin:1rem 0;font-size:.92rem;line-height:1.6;}
    .btn{display:block;width:100%;padding:.9rem;border:none;border-radius:12px;font-size:1rem;font-weight:700;cursor:pointer;margin-top:.65rem;}
    .btn-ok{background:#157347;color:#fff;}
    .btn-no{background:#b42318;color:#fff;}
    input{width:100%;box-sizing:border-box;padding:.75rem;border:1.5px solid #e2e7f0;border-radius:10px;font-size:.95rem;margin-top:.5rem;}
    .status{padding:.75rem;border-radius:10px;background:#e1f4fd;color:#164f6e;font-weight:700;text-align:center;}
  </style>
</head>
<body>
  <div class="box">
    <h2>💵 Solicitud Pago en Efectivo (${code})</h2>
    <p style="margin:0;color:#667085;font-size:.86rem;">Autorización rápida · ${NOMBRE_OFICIAL_NEGOCIO}</p>
    <div class="meta">
      <div><strong>👤 Clienta:</strong> ${escapeHtmlBasic(cita.cliente_nombre)}</div>
      <div><strong>📱 WhatsApp:</strong> ${escapeHtmlBasic(cita.cliente_telefono)}</div>
      <div><strong>💇‍♀️ Servicio:</strong> ${srv}</div>
      <div><strong>🗓️ Fecha/Hora:</strong> ${fecha}</div>
      <div><strong>💵 Valor en efectivo:</strong> ${escapeHtmlBasic(formatCOP(cita.monto_total))}</div>
      <div><strong>📌 Estado actual:</strong> ${escapeHtmlBasic(isPending ? 'Pendiente de tu aprobación' : cita.estado)}</div>
    </div>
    ${
      isPending
        ? `
          <form method="POST" action="/api/efectivo/${encodeURIComponent(cita.id)}/decidir">
            <input type="hidden" name="token" value="${safeToken}" />
            <input type="hidden" name="decision" value="APROBAR" />
            <button type="submit" class="btn btn-ok">✅ Aceptar Pago en Efectivo y Confirmar Cita</button>
          </form>
          <form method="POST" action="/api/efectivo/${encodeURIComponent(cita.id)}/decidir" style="margin-top:.75rem;">
            <input type="hidden" name="token" value="${safeToken}" />
            <input type="hidden" name="decision" value="RECHAZAR" />
            <input type="text" name="motivo" placeholder="Motivo opcional si rechazas (ej: solo con pago anticipado)" />
            <button type="submit" class="btn btn-no">❌ Rechazar y Liberar Horario</button>
          </form>
        `
        : `<div class="status">Esta solicitud ya fue procesada (${escapeHtmlBasic(cita.estado)}).</div>`
    }
  </div>
</body>
</html>`);
});

/**
 * POST /api/efectivo/:id/decidir
 * Ejecuta la aprobación o rechazo desde el enlace rápido firmado de WhatsApp.
 */
apiRoutes.post('/efectivo/:id/decidir', async (c) => {
  const citaId = c.req.param('id');
  const form = await c.req.parseBody();
  const token = String(form.token || c.req.query('token') || '');
  const decisionRaw = String(form.decision || '').toUpperCase();
  const motivo = String(form.motivo || '').trim();

  const valid = await verifyAdminActionToken(citaId, token, c.env);
  if (!valid) {
    return c.html('<h2>🔒 Enlace no autorizado</h2>', 401);
  }

  const decision: 'APROBAR' | 'RECHAZAR' = decisionRaw === 'RECHAZAR' ? 'RECHAZAR' : 'APROBAR';
  const result = await resolveCashApprovalRequest(c.env, {
    citaIdOrCode: citaId,
    decision,
    motivo: motivo || undefined,
    decidedVia: 'LINK_RAPIDO',
  });

  const okTitle =
    decision === 'APROBAR'
      ? '✅ ¡Cita en Efectivo Aceptada y Confirmada!'
      : '❌ Solicitud Rechazada y Horario Liberado';
  const msg = result.ok
    ? decision === 'APROBAR'
      ? `Ya avisamos por WhatsApp a ${result.cita?.cliente_nombre || 'la clienta'} y actualizamos tu agenda en Notion.`
      : `El horario quedó libre nuevamente, avisamos amablemente a ${result.cita?.cliente_nombre || 'la clienta'} y actualizamos Notion.`
    : result.error || 'No se pudo procesar la solicitud.';

  return c.html(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Resultado · ${NOMBRE_OFICIAL_NEGOCIO}</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#fef5f9;margin:0;padding:1.5rem;color:#181d26;}
    .box{max-width:440px;margin:2rem auto;background:#fff;border-radius:20px;padding:1.6rem;text-align:center;box-shadow:0 16px 40px rgba(24,29,38,.1);}
    a{display:inline-block;margin-top:1rem;padding:.7rem 1.2rem;border-radius:10px;background:#9e3363;color:#fff;text-decoration:none;font-weight:700;}
  </style>
</head>
<body>
  <div class="box">
    <h2>${escapeHtmlBasic(result.ok ? okTitle : '⚠️ Atención')}</h2>
    <p style="color:#344054;line-height:1.5;">${escapeHtmlBasic(msg)}</p>
    <a href="/panel-mama">Abrir Panel Privado de Mamá</a>
  </div>
</body>
</html>`);
});

// ============================================================================
// 3. ACCESO SEGURO A UNA CITA ESPECÍFICA (CLIENTA CON TOKEN HMAC O ADMIN)
// ============================================================================

/**
 * GET /api/citas/:id?token=HMAC
 * Permite a una clienta consultar ÚNICAMENTE su propia cita mediante su token firmado HMAC,
 * o a la administradora autenticada con Bearer token.
 */
apiRoutes.get('/citas/:id', async (c) => {
  const citaId = c.req.param('id');
  const queryToken = c.req.query('token') || c.req.header('X-Cita-Token');

  const isAdmin = await isValidAdminRequest(c);
  const isClientAuthorized = await verifyCitaAccessToken(citaId, queryToken, c.env);

  if (!isAdmin && !isClientAuthorized) {
    return c.json(
      {
        ok: false,
        error: 'Acceso no autorizado. Se requiere el enlace firmado de tu cita o sesión de administrador.',
      },
      401
    );
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  const esSolicitudEfectivo = isPendingCashApprovalCita(cita);
  if (!esSolicitudEfectivo && cita.estado === 'PENDIENTE_PAGO') {
    const createdMs = new Date(cita.created_at).getTime();
    const expiredMs = UNPAID_AUTO_CANCEL_HOURS * 60 * 60 * 1000;
    if (Number.isFinite(createdMs) && Date.now() - createdMs >= expiredMs) {
      await c.env.DB.prepare(
        `DELETE FROM citas WHERE id = ?1 AND estado = 'PENDIENTE_PAGO'`
      )
        .bind(cita.id)
        .run();
      await c.env.DB.prepare(`DELETE FROM citas_meta WHERE cita_id = ?1`)
        .bind(cita.id)
        .run()
        .catch(() => {});
      cita.estado = 'CANCELADA';
      cita.wompi_transaction_id = cita.wompi_transaction_id
        ? `${cita.wompi_transaction_id} · ${UNPAID_EXPIRED_TX_MARKER}`
        : UNPAID_EXPIRED_TX_MARKER;
      runWaitUntilOrAwait(c, archiveCitaFromNotion(c.env, cita.id), 1200).catch(() => {});
    }
  }

  const meta = await c.env.DB.prepare(
    `SELECT cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
            metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     FROM citas_meta WHERE cita_id = ?1`
  )
    .bind(cita.id)
    .first<CitaMetaRow>()
    .catch(() => null);

  const finance = buildCitaFinanceView(cita, meta);
  const completed = isCompletedCita(cita);
  const refundBase = finance.monto_pagado_real > 0 ? finance.monto_pagado_real : cita.monto_total;
  const montoReembolso80 = cita.monto_reembolso_80 || Math.round(refundBase * 0.80);
  const montoRetencion20 = Math.max(0, refundBase - montoReembolso80);
  const startMs = new Date(cita.fecha_hora_inicio).getTime();
  const hoursRemaining = Number.isFinite(startMs) ? (startMs - Date.now()) / (60 * 60 * 1000) : -1;
  const terminalState =
    cita.estado === 'CANCELADA' ||
    cita.estado === 'RECHAZADA' ||
    cita.estado === 'REEMBOLSADA' ||
    cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE';

  const canClientCancel =
    !completed && !terminalState && hoursRemaining >= MIN_CLIENT_CANCEL_NOTICE_HOURS;
  const canClientReschedule =
    !completed &&
    !terminalState &&
    hoursRemaining >= MIN_CLIENT_RESCHEDULE_NOTICE_HOURS &&
    finance.reagendamientos < MAX_CLIENT_RESCHEDULES;

  return c.json({
    ok: true,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
    cita: {
      ...cita,
      estado: esSolicitudEfectivo ? 'PENDIENTE_APROBACION' : cita.estado,
      es_solicitud_efectivo: esSolicitudEfectivo,
      completada: completed,
      ...finance,
      monto_retencion_20: montoRetencion20,
      monto_reembolso_80: montoReembolso80,
      can_client_cancel: canClientCancel,
      can_client_reschedule: canClientReschedule,
      min_cancel_notice_hours: MIN_CLIENT_CANCEL_NOTICE_HOURS,
      min_reschedule_notice_hours: MIN_CLIENT_RESCHEDULE_NOTICE_HOURS,
      max_client_reschedules: MAX_CLIENT_RESCHEDULES,
    },
    politica_cancelacion: TEXTO_LEGAL_RETENCION_20,
  });
});

/**
 * POST /api/citas/:id/cancelar
 * Protegido: Solo puede cancelar la administradora (Bearer token) o la clienta dueña
 * de la cita con su token HMAC (?token=HMAC, header X-Cita-Token o body.token).
 * - Bloquea citas completadas y (para clientas) citas pasadas o con menos de 6h de anticipación.
 * - Si hubo pago real (TOTAL o ABONO_30): pasa a REEMBOLSO_MANUAL_PENDIENTE con reembolso 80% / retención 20% sobre lo realmente pagado.
 * - Si NO hubo pago real: se elimina automáticamente de la BD y de Notion para limpiar la agenda del día.
 */
apiRoutes.post('/citas/:id/cancelar', async (c) => {
  const citaId = c.req.param('id');
  let bodyToken: string | undefined;
  try {
    const body = await c.req.json<{ token?: string }>();
    bodyToken = body?.token;
  } catch {
    // Cuerpo opcional
  }

  const clientToken = c.req.query('token') || c.req.header('X-Cita-Token') || bodyToken;
  const isAdmin = await isValidAdminRequest(c);
  const isClientAuthorized = await verifyCitaAccessToken(citaId, clientToken, c.env);

  if (!isAdmin && !isClientAuthorized) {
    return c.json(
      {
        ok: false,
        error: 'No autorizado para cancelar esta cita. Usa el enlace privado de tu reserva o inicia sesión como administrador.',
      },
      401
    );
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  if (isCompletedCita(cita)) {
    return c.json(
      { ok: false, error: 'Esta cita ya fue completada y no puede cancelarse.' },
      400
    );
  }

  if (
    cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE' ||
    cita.estado === 'REEMBOLSADA' ||
    cita.estado === 'CANCELADA' ||
    cita.estado === 'RECHAZADA'
  ) {
    return c.json(
      { ok: false, error: `La cita ya se encuentra en estado ${cita.estado}.` },
      400
    );
  }

  if (!isAdmin) {
    const startMs = new Date(cita.fecha_hora_inicio).getTime();
    const diffMs = startMs - Date.now();
    if (!Number.isFinite(startMs) || diffMs <= 0) {
      return c.json(
        {
          ok: false,
          error: 'Esta cita ya pasó y no puede cancelarse en línea. Escríbenos por WhatsApp al +57 312 459 7896 si necesitas ayuda.',
        },
        400
      );
    }
    if (diffMs < MIN_CLIENT_CANCEL_NOTICE_HOURS * 60 * 60 * 1000) {
      return c.json(
        {
          ok: false,
          error: `Las cancelaciones en línea requieren al menos ${MIN_CLIENT_CANCEL_NOTICE_HOURS} horas de anticipación. Escríbenos por WhatsApp al +57 312 459 7896 para revisar tu caso.`,
        },
        400
      );
    }
  }

  const meta = await c.env.DB.prepare(
    `SELECT cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
            metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     FROM citas_meta WHERE cita_id = ?1`
  )
    .bind(cita.id)
    .first<CitaMetaRow>()
    .catch(() => null);

  const finance = buildCitaFinanceView(cita, meta);
  const paidAmount = finance.monto_pagado_real;
  const requiereReembolso = cita.estado === 'CONFIRMADA' && paidAmount > 0;
  const montoReembolso80 = requiereReembolso ? Math.round(paidAmount * 0.80) : 0;
  const montoRetencion20 = requiereReembolso ? Math.max(0, paidAmount - montoReembolso80) : 0;
  const origenCancelacion = isAdmin ? 'Administración Spa Superlook' : 'Clienta';
  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const fechaLegible = formatBogotaDateTimeReadable(cita.fecha_hora_inicio);
  const nuevoEstado = requiereReembolso ? 'REEMBOLSO_MANUAL_PENDIENTE' : 'CANCELADA';
  const isPartialDeposit = paidAmount > 0 && paidAmount < cita.monto_total;

  if (requiereReembolso) {
    await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'REEMBOLSO_MANUAL_PENDIENTE',
           monto_reembolso_80 = ?1
       WHERE id = ?2`
    )
      .bind(montoReembolso80, citaId)
      .run();
    await c.env.DB.prepare(
      `UPDATE citas_meta SET saldo_pendiente = 0, updated_at = ?1 WHERE cita_id = ?2`
    )
      .bind(new Date().toISOString(), citaId)
      .run()
      .catch(() => {});
  } else {
    // Eliminar automáticamente citas canceladas sin pago real para mantener la agenda del día limpia
    await c.env.DB.prepare('DELETE FROM citas WHERE id = ?1').bind(citaId).run();
    await c.env.DB.prepare('DELETE FROM citas_meta WHERE cita_id = ?1').bind(citaId).run().catch(() => {});
  }

  const adminMessage = requiereReembolso
    ? `⚠️ *[${NOMBRE_OFICIAL_NEGOCIO} - Cancelación de Cita / Reembolso 80% Pendiente]*\n` +
      `• Cancelada por: ${origenCancelacion}\n` +
      `• ID Cita: ${cita.id}\n` +
      `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
      `• Servicio: ${servicioNombre}\n` +
      `• Fecha cita: ${fechaLegible}\n` +
      `• Ref.: ${cita.wompi_reference || 'N/A'}\n` +
      `• Valor total del servicio: ${formatCOP(cita.monto_total)}\n` +
      `• Valor pagado por la clienta${isPartialDeposit ? ' (Abono 30%)' : ''}: ${formatCOP(paidAmount)}\n` +
      `• Retención administrativa (20% sobre lo pagado): ${formatCOP(montoRetencion20)}\n` +
      `• *MONTO EXACTO A REEMBOLSAR (80%): ${formatCOP(montoReembolso80)}*`
    : `ℹ️ *[${NOMBRE_OFICIAL_NEGOCIO} - Reserva Cancelada y Eliminada de Agenda]*\n` +
      `• Cancelada por: ${origenCancelacion}\n` +
      `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
      `• Servicio: ${servicioNombre}\n` +
      `• Fecha cita: ${fechaLegible}\n` +
      `• El bloque horario quedó libre y limpio automáticamente en agenda y Notion.`;

  const clientMessage = requiereReembolso
    ? `Hola *${cita.cliente_nombre}*, tu cita de *${servicioNombre}* (${fechaLegible}) en *${NOMBRE_OFICIAL_NEGOCIO}* ha sido cancelada.\n\n` +
      `De acuerdo con nuestra política obligatoria de cancelación (retención del 20% sobre lo pagado: ${formatCOP(montoRetencion20)} de ${formatCOP(paidAmount)}), hemos registrado tu reembolso del *80%* por un valor de *${formatCOP(montoReembolso80)}*.`
    : `Hola *${cita.cliente_nombre}*, confirmamos que tu solicitud/reserva de *${servicioNombre}* (${fechaLegible}) en *${NOMBRE_OFICIAL_NEGOCIO}* ha sido cancelada y el horario quedó liberado. ¡Esperamos atenderte pronto! 🌸`;

  await Promise.allSettled([
    notifyAdminPhonesText(c.env, adminMessage),
    cita.cliente_telefono && cita.cliente_telefono !== '0000000000'
      ? sendWhatsAppText(c.env, cita.cliente_telefono, clientMessage)
      : Promise.resolve(),
    archiveCitaFromNotion(c.env, cita.id),
  ]);

  return c.json({
    ok: true,
    cita_id: cita.id,
    nuevo_estado: nuevoEstado,
    eliminada_de_agenda: !requiereReembolso,
    requiere_reembolso: requiereReembolso,
    cancelada_por: origenCancelacion,
    monto_total: cita.monto_total,
    monto_pagado_real: paidAmount,
    monto_retencion_20: requiereReembolso ? montoRetencion20 : 0,
    monto_reembolso_80: requiereReembolso ? montoReembolso80 : 0,
    admin_notificado: Boolean(c.env.ADMIN_PHONE || c.env.ADMIN_PHONES),
    texto_legal_retencion_20: TEXTO_LEGAL_RETENCION_20,
  });
});

/**
 * POST /api/citas/:id/reagendar
 * Permite reagendar una cita activa conservando su duración y pago/abono.
 * - Clienta (con token HMAC): requiere >= 12h de anticipación y máximo 2 reagendamientos.
 * - Admin (sesión Panel Mamá): sin límite de anticipación ni tope de reagendamientos.
 */
apiRoutes.post('/citas/:id/reagendar', async (c) => {
  const citaId = c.req.param('id');
  let body: { token?: string; fecha_hora_inicio?: string; allow_overlap?: boolean; motivo?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const clientToken = c.req.query('token') || c.req.header('X-Cita-Token') || body?.token;
  const isAdmin = await isValidAdminRequest(c);
  const isClientAuthorized = await verifyCitaAccessToken(citaId, clientToken, c.env);

  if (!isAdmin && !isClientAuthorized) {
    return c.json(
      { ok: false, error: 'No autorizado para reagendar esta cita.' },
      401
    );
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria, s.duracion_minutos AS servicio_duracion
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow & { servicio_duracion?: number }>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  if (isCompletedCita(cita)) {
    return c.json({ ok: false, error: 'Esta cita ya fue completada y no puede reagendarse.' }, 400);
  }

  if (
    cita.estado === 'CANCELADA' ||
    cita.estado === 'RECHAZADA' ||
    cita.estado === 'REEMBOLSADA' ||
    cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE'
  ) {
    return c.json({ ok: false, error: `No se puede reagendar una cita en estado ${cita.estado}.` }, 400);
  }

  const meta = await c.env.DB.prepare(
    `SELECT cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
            metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     FROM citas_meta WHERE cita_id = ?1`
  )
    .bind(cita.id)
    .first<CitaMetaRow>()
    .catch(() => null);

  const prevReschedules = Number(meta?.reagendamientos || 0);
  if (!isAdmin) {
    const curStartMs = new Date(cita.fecha_hora_inicio).getTime();
    if (
      !Number.isFinite(curStartMs) ||
      curStartMs - Date.now() < MIN_CLIENT_RESCHEDULE_NOTICE_HOURS * 60 * 60 * 1000
    ) {
      return c.json(
        {
          ok: false,
          error: `Para cambiar tu fecha u hora en línea se requieren al menos ${MIN_CLIENT_RESCHEDULE_NOTICE_HOURS} horas de anticipación. Escríbenos por WhatsApp al +57 312 459 7896.`,
        },
        400
      );
    }
    if (prevReschedules >= MAX_CLIENT_RESCHEDULES) {
      return c.json(
        {
          ok: false,
          error: `Ya alcanzaste el máximo de ${MAX_CLIENT_RESCHEDULES} cambios de fecha en línea. Escríbenos por WhatsApp al +57 312 459 7896.`,
        },
        400
      );
    }
  }

  let rawStart = String(body.fecha_hora_inicio || '').trim();
  if (!rawStart) {
    return c.json({ ok: false, error: 'Selecciona la nueva fecha y hora.' }, 400);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(rawStart)) {
    rawStart = `${rawStart}:00-05:00`;
  }
  const newStartDate = new Date(rawStart);
  if (Number.isNaN(newStartDate.getTime())) {
    return c.json({ ok: false, error: 'La nueva fecha y hora no son válidas.' }, 400);
  }
  if (!isAdmin && newStartDate.getTime() <= Date.now() + 15 * 60 * 1000) {
    return c.json({ ok: false, error: 'Debes elegir una fecha y hora futura.' }, 400);
  }

  const origDurationMin = Math.round(
    (new Date(cita.fecha_hora_fin).getTime() - new Date(cita.fecha_hora_inicio).getTime()) / 60000
  );
  const durationMin =
    Number.isFinite(origDurationMin) && origDurationMin >= 15 && origDurationMin <= 480
      ? origDurationMin
      : Number(cita.servicio_duracion) || 60;

  const newStartIso = newStartDate.toISOString();
  const newEndIso = new Date(newStartDate.getTime() + durationMin * 60 * 1000).toISOString();

  if (!isAdmin) {
    const scheduleCfg = await readScheduleConfig(c.env.DB);
    const schedCheck = isWithinScheduleHours(newStartIso, durationMin, scheduleCfg);
    if (!schedCheck.allowed) {
      return c.json({ ok: false, error: schedCheck.reason || 'Horario no disponible.' }, 400);
    }
  }

  const conflict = await findBookingConflict(c.env.DB, newStartIso, newEndIso, cita.id, c.env);
  if (conflict && !(isAdmin && body.allow_overlap === true)) {
    return c.json(
      {
        ok: false,
        overlap_warning: true,
        error: 'Ese nuevo horario se cruza con otra cita activa o bloqueo de agenda.',
      },
      409
    );
  }

  const hoursUntilNew = (newStartDate.getTime() - Date.now()) / (60 * 60 * 1000);
  const nextRem24 = hoursUntilNew > 24 ? 0 : 1;
  const nextRem2 = hoursUntilNew > 2 ? 0 : 1;
  const oldReadable = formatBogotaDateTimeReadable(cita.fecha_hora_inicio);
  const newReadable = formatBogotaDateTimeReadable(newStartIso);
  const nowIso = new Date().toISOString();
  const nextReschedules = prevReschedules + 1;

  await c.env.DB.prepare(
    `UPDATE citas
     SET fecha_hora_inicio = ?1,
         fecha_hora_fin = ?2,
         recordatorio_24h = ?3,
         recordatorio_2h = ?4
     WHERE id = ?5`
  )
    .bind(newStartIso, newEndIso, nextRem24, nextRem2, cita.id)
    .run();

  const finance = buildCitaFinanceView(cita, meta);
  await c.env.DB.prepare(
    `INSERT INTO citas_meta (
      cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
      metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
    ON CONFLICT(cita_id) DO UPDATE SET
      reagendamientos = ?9,
      updated_at = ?10`
  )
    .bind(
      cita.id,
      finance.modalidad_pago,
      finance.monto_online_esperado,
      finance.monto_pagado_real,
      finance.saldo_pendiente_real,
      finance.metodo_saldo,
      meta?.combo_servicios_json || null,
      meta?.terminos_aceptados_at || null,
      nextReschedules,
      nowIso
    )
    .run()
    .catch(() => {});

  const updatedCita: CitaConServicioRow = {
    ...cita,
    fecha_hora_inicio: newStartIso,
    fecha_hora_fin: newEndIso,
    recordatorio_24h: nextRem24,
    recordatorio_2h: nextRem2,
  };
  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const origen = isAdmin ? 'Administración' : 'Clienta';
  const { url: citaManageUrl } = await buildClientCitaUrl(c.env, cita.id);
  const motivoTxt = body.motivo ? `\n• Motivo: ${String(body.motivo).trim()}` : '';

  const tasks: Array<Promise<unknown>> = [
    syncCitaToNotion(c.env, updatedCita),
    notifyAdminPhonesText(
      c.env,
      `🗓️ *[${NOMBRE_OFICIAL_NEGOCIO} - Cita Reagendada (${origen})]*\n` +
        `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
        `• Servicio: ${servicioNombre}\n` +
        `• Antes: ${oldReadable}\n` +
        `• *Ahora: ${newReadable}*${motivoTxt}`
    ),
  ];

  if (cita.cliente_telefono && cita.cliente_telefono !== '0000000000') {
    tasks.push(
      sendWhatsAppText(
        c.env,
        cita.cliente_telefono,
        `🗓️ *${NOMBRE_OFICIAL_NEGOCIO} - Cita Reagendada*\n` +
          `Hola *${cita.cliente_nombre}*, tu cita de *${servicioNombre}* cambió de fecha/hora:\n` +
          `• Antes: ${oldReadable}\n` +
          `• *Nueva fecha/hora: ${newReadable}*\n` +
          `🎟️ Tu ticket privado: ${citaManageUrl}`
      )
    );
  }

  await runWaitUntilOrAwait(c, Promise.allSettled(tasks), 3500);

  return c.json({
    ok: true,
    cita_id: cita.id,
    fecha_hora_inicio: newStartIso,
    fecha_hora_fin: newEndIso,
    reagendamientos: nextReschedules,
    mensaje: `Cita reagendada para el ${newReadable}.`,
  });
});

// ============================================================================
// 4. ENDPOINTS EXCLUSIVOS DE ADMINISTRACIÓN (PROTEGIDOS CON BEARER TOKEN)
// ============================================================================

/**
 * GET /api/citas
 * PROTEGIDO (Solo Admin): Lista todas las citas registradas en el negocio,
 * eliminando automáticamente citas canceladas/rechazadas y pendientes vencidas (>6h).
 */
apiRoutes.get('/citas', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json(
      { ok: false, error: 'Acceso restringido. Inicia sesión en el Dashboard Administrativo.' },
      401
    );
  }

  await ensurePlatformTables(c.env).catch(() => {});

  // Limpiar automáticamente pendientes >6h y citas CANCELADA/RECHAZADA (máx. cada 60s)
  const [unpaidCleanup, cancelledPurge] = await Promise.all([
    cancelExpiredUnpaidCitas(c.env.DB, { minIntervalMs: 60_000 }).catch(() => ({
      cancelledCount: 0,
      cancelledIds: [] as string[],
    })),
    purgeCancelledCitas(c.env.DB, { minIntervalMs: 60_000 }).catch(() => ({
      deletedCount: 0,
      deletedIds: [] as string[],
    })),
  ]);

  const cleanedIds = Array.from(
    new Set([...unpaidCleanup.cancelledIds, ...cancelledPurge.deletedIds])
  );
  if (cleanedIds.length > 0) {
    runWaitUntilOrAwait(
      c,
      Promise.allSettled(
        cleanedIds.slice(0, 20).map((id) => archiveCitaFromNotion(c.env, id))
      ),
      1500
    ).catch(() => {});
  }

  const rawLimit = Number(c.req.query('limit') || 1500);
  const queryLimit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(2500, Math.floor(rawLimit))) : 1500;

  type CitaJoinedMetaRow = CitaConServicioRow & {
    cm_modalidad_pago?: string | null;
    cm_monto_online_esperado?: number | null;
    cm_monto_pagado?: number | null;
    cm_saldo_pendiente?: number | null;
    cm_metodo_saldo?: string | null;
    cm_combo_servicios_json?: string | null;
    cm_terminos_aceptados_at?: string | null;
    cm_reagendamientos?: number | null;
    cm_updated_at?: string | null;
  };

  const { results } = await c.env.DB.prepare(
    `SELECT c.*,
            s.nombre AS servicio_nombre,
            s.categoria AS servicio_categoria,
            cm.modalidad_pago AS cm_modalidad_pago,
            cm.monto_online_esperado AS cm_monto_online_esperado,
            cm.monto_pagado AS cm_monto_pagado,
            cm.saldo_pendiente AS cm_saldo_pendiente,
            cm.metodo_saldo AS cm_metodo_saldo,
            cm.combo_servicios_json AS cm_combo_servicios_json,
            cm.terminos_aceptados_at AS cm_terminos_aceptados_at,
            cm.reagendamientos AS cm_reagendamientos,
            cm.updated_at AS cm_updated_at
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     LEFT JOIN citas_meta cm ON cm.cita_id = c.id
     ORDER BY c.fecha_hora_inicio DESC
     LIMIT ?1`
  )
    .bind(queryLimit)
    .all<CitaJoinedMetaRow>();

  // Incluir la URL firmada y el desglose financiero real (cobrado vs saldo por cobrar)
  const citasConLinks = await Promise.all(
    (results || []).map(async (row) => {
      const {
        cm_modalidad_pago,
        cm_monto_online_esperado,
        cm_monto_pagado,
        cm_saldo_pendiente,
        cm_metodo_saldo,
        cm_combo_servicios_json,
        cm_terminos_aceptados_at,
        cm_reagendamientos,
        cm_updated_at,
        ...cita
      } = row;

      const meta: CitaMetaRow | null =
        cm_modalidad_pago !== null && cm_modalidad_pago !== undefined
          ? {
              cita_id: cita.id,
              modalidad_pago: cm_modalidad_pago,
              monto_online_esperado: Number(cm_monto_online_esperado || 0),
              monto_pagado: Number(cm_monto_pagado || 0),
              saldo_pendiente: Number(cm_saldo_pendiente || 0),
              metodo_saldo: cm_metodo_saldo || null,
              combo_servicios_json: cm_combo_servicios_json || null,
              terminos_aceptados_at: cm_terminos_aceptados_at || null,
              reagendamientos: Number(cm_reagendamientos || 0),
              updated_at: cm_updated_at || cita.created_at,
            }
          : null;

      const finance = buildCitaFinanceView(cita, meta);
      const { url } = await buildClientCitaUrl(c.env, cita.id);
      const esSolicitudEfectivo = isPendingCashApprovalCita(cita);
      const refundBase = finance.monto_pagado_real > 0 ? finance.monto_pagado_real : cita.monto_total;
      const refund80 = cita.monto_reembolso_80 || Math.round(refundBase * 0.8);

      return {
        ...cita,
        estado: esSolicitudEfectivo ? 'PENDIENTE_APROBACION' : cita.estado,
        es_solicitud_efectivo: esSolicitudEfectivo,
        completada: isCompletedCita(cita),
        ...finance,
        monto_reembolso_80: refund80,
        monto_retencion_20: Math.max(0, refundBase - refund80),
        client_manage_url: url,
      };
    })
  );

  return c.json({
    ok: true,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
    citas: citasConLinks,
  });
});

/**
 * POST /api/admin/citas
 * PROTEGIDO (Solo Admin): Permite a Mamá registrar manualmente una cita y/o ingreso
 * agendado por su WhatsApp personal o presencialmente (Efectivo, QR, Transferencia o Bold),
 * bloqueando automáticamente el horario en la agenda para evitar dobles reservas.
 */
apiRoutes.post('/admin/citas', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    cliente_nombre?: string;
    cliente_telefono?: string;
    servicio_id?: number | string;
    fecha_hora_inicio?: string;
    metodo_pago?: string;
    estado?: string;
    monto_total?: number;
    duracion_minutos?: number;
    referencia_pago?: string;
    detalle_servicio?: string;
    cotizacion_code?: string;
    notificar_whatsapp?: boolean;
    allow_overlap?: boolean;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const clienteNombre = (body.cliente_nombre || '').trim();
  const clienteTelefono = (body.cliente_telefono || '').replace(/\D/g, '') || '0000000000';
  const rawServicioId = body.servicio_id;
  const rawServicioToken = typeof rawServicioId === 'string' ? rawServicioId.trim().toUpperCase() : '';
  const isMaintenanceToken = rawServicioToken === 'MANTENIMIENTO';
  const isCustomToken = rawServicioToken === 'PERSONALIZADO';
  const servicioId = isMaintenanceToken || isCustomToken ? -1 : Number(rawServicioId);
  const fechaHoraInicioRaw = (body.fecha_hora_inicio || '').trim();
  const metodoPagoRaw = (body.metodo_pago || 'EFECTIVO').trim().toUpperCase();
  const metodosPermitidos = ['EFECTIVO', 'QR', 'TRANSFERENCIA', 'BOLD', 'WOMPI'];
  const metodoPago = metodosPermitidos.includes(metodoPagoRaw) ? metodoPagoRaw : 'EFECTIVO';
  const estado = body.estado === 'PENDIENTE_PAGO' ? 'PENDIENTE_PAGO' : 'CONFIRMADA';
  const detalleServicio = (body.detalle_servicio || '').trim();
  const cotizacionCode = (body.cotizacion_code || '').trim().toUpperCase();

  if (
    !clienteNombre ||
    (!isMaintenanceToken && !isCustomToken && !servicioId) ||
    !fechaHoraInicioRaw
  ) {
    return c.json(
      {
        ok: false,
        error: 'Nombre de clienta, servicio y fecha/hora de inicio son obligatorios.',
      },
      400
    );
  }

  const servicio = isCustomToken
    ? await ensureCustomService(c.env.DB)
    : isMaintenanceToken
      ? await ensureMaintenanceService(c.env.DB)
      : await c.env.DB.prepare(
          'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios WHERE id = ?1'
        )
          .bind(servicioId)
          .first<ServicioRow>();

  if (!servicio) {
    return c.json({ ok: false, error: 'Servicio no encontrado.' }, 404);
  }

  const startDate = new Date(fechaHoraInicioRaw);
  if (Number.isNaN(startDate.getTime())) {
    return c.json({ ok: false, error: 'Fecha y hora inválidas.' }, 400);
  }

  const customDurRaw = Number(body.duracion_minutos);
  const duracionFinalMin =
    Number.isFinite(customDurRaw) && customDurRaw >= 15 && customDurRaw <= 360
      ? Math.round(customDurRaw)
      : servicio.duracion_minutos;

  const fechaHoraInicio = startDate.toISOString();
  const fechaHoraFin = new Date(
    startDate.getTime() + duracionFinalMin * 60 * 1000
  ).toISOString();

  if (body.allow_overlap !== true) {
    const conflict = await findBookingConflict(
      c.env.DB,
      fechaHoraInicio,
      fechaHoraFin,
      undefined,
      c.env
    );
    if (conflict) {
      return c.json(
        {
          ok: false,
          overlap_warning: true,
          error:
            'Ya existe una cita o bloqueo en ese mismo horario. ¿Deseas registrarla de todos modos?',
        },
        409
      );
    }
  }

  const montoCustom = Number(body.monto_total);
  const isCustomSrv = isCustomToken || isCustomService(servicio);
  const isMaintSrv = isMaintenanceToken || isMaintenanceService(servicio);
  const isFlexiblePriceSrv = isCustomSrv || isMaintSrv || servicio.precio_cop <= 0;

  if (isCustomSrv && !detalleServicio) {
    return c.json(
      {
        ok: false,
        error: 'En Servicio Personalizado escribe qué trabajo vas a realizar (ej: Balayage + corte).',
      },
      400
    );
  }

  if (isFlexiblePriceSrv && (!Number.isFinite(montoCustom) || montoCustom < 1000)) {
    return c.json(
      {
        ok: false,
        error: isCustomSrv
          ? 'Para Servicio Personalizado debes ingresar el valor acordado (mínimo $1.000 COP).'
          : 'Para Mantenimiento debes ingresar el valor acordado en la cotización (mínimo $1.000 COP).',
      },
      400
    );
  }
  const montoTotal =
    Number.isFinite(montoCustom) && montoCustom > 0 ? Math.round(montoCustom) : servicio.precio_cop;
  const montoReembolso80 = Math.round(montoTotal * 0.8);
  const citaId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const refPrefix =
    metodoPago === 'EFECTIVO'
      ? 'EFE'
      : metodoPago === 'QR'
        ? 'QRS'
        : metodoPago === 'TRANSFERENCIA'
          ? 'TRF'
          : 'MAN';
  const wompiReference = `${refPrefix}-${citaId.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

  const servicioDisplayName = detalleServicio
    ? isCustomSrv
      ? detalleServicio
      : `${servicio.nombre} (${detalleServicio})`
    : servicio.nombre;
  const notaParts: string[] = [];
  if (detalleServicio) {
    notaParts.push(isCustomSrv ? `Pers: ${detalleServicio}` : `Mant: ${detalleServicio}`);
  }
  if (cotizacionCode) {
    notaParts.push(`Cot: ${cotizacionCode}`);
  }
  const refInput = (body.referencia_pago || '').trim();
  if (refInput) {
    notaParts.push(refInput);
  }
  const notasCombinadas = notaParts.join(' · ');
  const txId = notasCombinadas || `MANUAL-${metodoPago}`;

  await c.env.DB.prepare(
    `INSERT INTO citas (
      id,
      cliente_nombre,
      cliente_telefono,
      servicio_id,
      fecha_hora_inicio,
      fecha_hora_fin,
      estado,
      monto_total,
      monto_reembolso_80,
      wompi_reference,
      wompi_transaction_id,
      metodo_pago,
      recordatorio_24h,
      recordatorio_2h,
      created_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13)`
  )
    .bind(
      citaId,
      clienteNombre,
      clienteTelefono,
      servicio.id,
      fechaHoraInicio,
      fechaHoraFin,
      estado,
      montoTotal,
      montoReembolso80,
      wompiReference,
      txId,
      metodoPago,
      createdAt
    )
    .run();

  const montoPagado = estado === 'CONFIRMADA' ? montoTotal : 0;
  const saldoPendiente = estado === 'CONFIRMADA' ? 0 : montoTotal;
  await c.env.DB.prepare(
    `INSERT INTO citas_meta (
      cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
      metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
    ) VALUES (?1, ?2, 0, ?3, ?4, ?5, NULL, NULL, 0, ?6)
    ON CONFLICT(cita_id) DO UPDATE SET
      monto_pagado = ?3,
      saldo_pendiente = ?4,
      updated_at = ?6`
  )
    .bind(
      citaId,
      estado === 'CONFIRMADA' ? metodoPago : 'EFECTIVO',
      montoPagado,
      saldoPendiente,
      estado === 'CONFIRMADA' ? metodoPago : null,
      createdAt
    )
    .run()
    .catch(() => {});

  const { url: citaManageUrl } = await buildClientCitaUrl(c.env, citaId);

  const citaNotionManual: CitaConServicioRow = {
    id: citaId,
    cliente_nombre: clienteNombre,
    cliente_telefono: clienteTelefono,
    servicio_id: servicio.id,
    servicio_nombre: servicioDisplayName,
    servicio_categoria: servicio.categoria,
    fecha_hora_inicio: fechaHoraInicio,
    fecha_hora_fin: fechaHoraFin,
    estado,
    monto_total: montoTotal,
    monto_reembolso_80: montoReembolso80,
    wompi_reference: wompiReference,
    wompi_transaction_id: txId,
    metodo_pago: metodoPago,
    recordatorio_24h: 0,
    recordatorio_2h: 0,
    created_at: createdAt,
  };

  let notionSyncRes: { ok: boolean; pageId?: string; skipped?: boolean; error?: string } = {
    ok: false,
    skipped: true,
  };
  const notionTask = syncCitaToNotion(
    c.env,
    citaNotionManual,
    'Panel Mamá',
    notasCombinadas || undefined,
    { isNew: true }
  )
    .then((r) => {
      notionSyncRes = r;
    })
    .catch((err) => {
      notionSyncRes = { ok: false, error: err instanceof Error ? err.message : 'Error en Notion' };
    });

  const manualTasks: Array<Promise<unknown>> = [notionTask];

  if (body.notificar_whatsapp && clienteTelefono !== '0000000000') {
    const labelMetodo =
      metodoPago === 'EFECTIVO'
        ? 'Efectivo'
        : metodoPago === 'QR'
          ? 'Pago con Código QR'
          : metodoPago === 'TRANSFERENCIA'
            ? 'Transferencia'
            : metodoPago;

    const msg =
      `✅ *${NOMBRE_OFICIAL_NEGOCIO} - Reserva ${estado === 'CONFIRMADA' ? 'Confirmada' : 'Agendada'}*\n\n` +
      `Hola *${clienteNombre}*, registramos tu turno:\n` +
      `• *Servicio:* ${servicioDisplayName}\n` +
      `• *Fecha/Hora:* ${formatBogotaDateTimeReadable(fechaHoraInicio)}\n` +
      `• *Valor:* ${formatCOP(montoTotal)} (${labelMetodo})\n` +
      `• *Tu ticket privado:* ${citaManageUrl}\n\n` +
      `📌 ${TEXTO_LEGAL_RETENCION_20} (Reembolso 80%: ${formatCOP(montoReembolso80)}).`;

    manualTasks.push(sendWhatsAppText(c.env, clienteTelefono, msg));
  }

  await runWaitUntilOrAwait(c, Promise.allSettled(manualTasks), 4500);

  return c.json(
    {
      ok: true,
      cita_id: citaId,
      estado,
      metodo_pago: metodoPago,
      servicio_nombre: servicioDisplayName,
      detalle_servicio: detalleServicio || null,
      monto_total: montoTotal,
      monto_reembolso_80: montoReembolso80,
      wompi_reference: wompiReference,
      client_manage_url: citaManageUrl,
      notion_synced: Boolean(notionSyncRes.ok),
      notion_skipped: Boolean(notionSyncRes.skipped),
      notion_error: notionSyncRes.error || null,
    },
    201
  );
});

/**
 * POST /api/citas/:id/confirmar-pago
 * PROTEGIDO (Solo Admin): Confirma manualmente un ticket PENDIENTE_PAGO registrando
 * si la clienta pagó en EFECTIVO, QR o TRANSFERENCIA.
 */
apiRoutes.post('/citas/:id/confirmar-pago', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const citaId = c.req.param('id');
  let body: { metodo_pago?: string; referencia_pago?: string };
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const metodoRaw = (body.metodo_pago || 'EFECTIVO').trim().toUpperCase();
  const metodosPermitidos = ['EFECTIVO', 'QR', 'TRANSFERENCIA', 'BOLD', 'WOMPI'];
  const metodoPago = metodosPermitidos.includes(metodoRaw) ? metodoRaw : 'EFECTIVO';
  const refPago = (body.referencia_pago || '').trim() || `MANUAL-${metodoPago}`;

  await ensurePlatformTables(c.env).catch(() => {});

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE citas
     SET estado = 'CONFIRMADA',
         metodo_pago = ?1,
         wompi_transaction_id = ?2
     WHERE id = ?3`
  )
    .bind(metodoPago, refPago, citaId)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO citas_meta (
      cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
      metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
    ) VALUES (?1, ?2, 0, ?3, 0, ?2, NULL, NULL, 0, ?4)
    ON CONFLICT(cita_id) DO UPDATE SET
      monto_pagado = ?3,
      saldo_pendiente = 0,
      metodo_saldo = ?2,
      updated_at = ?4`
  )
    .bind(citaId, metodoPago, cita.monto_total, nowIso)
    .run()
    .catch(() => {});

  const updatedConfirmCita: CitaConServicioRow = {
    ...cita,
    estado: 'CONFIRMADA',
    metodo_pago: metodoPago,
    wompi_transaction_id: refPago,
  };

  const confirmTasks: Array<Promise<unknown>> = [syncCitaToNotion(c.env, updatedConfirmCita)];

  if (cita.cliente_telefono && cita.cliente_telefono !== '0000000000') {
    const { url: citaManageUrl } = await buildClientCitaUrl(c.env, cita.id);
    const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
    confirmTasks.push(
      sendWhatsAppText(
        c.env,
        cita.cliente_telefono,
        `✅ *${NOMBRE_OFICIAL_NEGOCIO} - Pago Confirmado (${metodoPago})*\n` +
          `Hola *${cita.cliente_nombre}*, tu cita de *${servicioNombre}* (${formatBogotaDateTimeReadable(cita.fecha_hora_inicio)}) por *${formatCOP(cita.monto_total)}* ya quedó confirmada.\n` +
          `🎟️ Tu ticket privado: ${citaManageUrl}`
      )
    );
  }

  await runWaitUntilOrAwait(c, Promise.allSettled(confirmTasks), 2500);

  return c.json({
    ok: true,
    cita_id: citaId,
    nuevo_estado: 'CONFIRMADA',
    metodo_pago: metodoPago,
    monto_pagado_real: cita.monto_total,
    saldo_pendiente_real: 0,
  });
});

/**
 * POST /api/citas/:id/cobrar-saldo
 * PROTEGIDO (Solo Admin): Registra el cobro del saldo pendiente en el salón
 * (ej: el 70% restante de un Abono 30% o una cita aprobada en efectivo).
 */
apiRoutes.post('/citas/:id/cobrar-saldo', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const citaId = c.req.param('id');
  let body: { metodo_pago?: string; referencia?: string };
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const metodoRaw = (body.metodo_pago || 'EFECTIVO').trim().toUpperCase();
  const metodosPermitidos = ['EFECTIVO', 'QR', 'TRANSFERENCIA', 'BOLD', 'WOMPI'];
  const metodoPago = metodosPermitidos.includes(metodoRaw) ? metodoRaw : 'EFECTIVO';
  const refInput = String(body.referencia || '').trim().slice(0, 60);

  await ensurePlatformTables(c.env).catch(() => {});

  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  if (cita.estado !== 'CONFIRMADA') {
    return c.json(
      { ok: false, error: 'Solo se puede cobrar el saldo de una cita confirmada.' },
      400
    );
  }

  const meta = await c.env.DB.prepare(
    `SELECT cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
            metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     FROM citas_meta WHERE cita_id = ?1`
  )
    .bind(cita.id)
    .first<CitaMetaRow>()
    .catch(() => null);

  const finance = buildCitaFinanceView(cita, meta);
  if (finance.saldo_pendiente_real <= 0) {
    return c.json({ ok: false, error: 'Esta cita no tiene saldo pendiente por cobrar.' }, 400);
  }

  const saldoCobrado = finance.saldo_pendiente_real;
  const nowIso = new Date().toISOString();
  const marker = refInput ? `SALDO_${metodoPago}:${refInput}` : `SALDO_${metodoPago}`;
  const prevTx = (cita.wompi_transaction_id || '').trim();
  const nextTx = prevTx ? `${prevTx} · ${marker}` : marker;

  await c.env.DB.prepare(
    `UPDATE citas SET wompi_transaction_id = ?1 WHERE id = ?2`
  )
    .bind(nextTx, cita.id)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO citas_meta (
      cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
      metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
    ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8, ?9)
    ON CONFLICT(cita_id) DO UPDATE SET
      monto_pagado = ?4,
      saldo_pendiente = 0,
      metodo_saldo = ?5,
      updated_at = ?9`
  )
    .bind(
      cita.id,
      finance.modalidad_pago,
      finance.monto_online_esperado,
      cita.monto_total,
      metodoPago,
      meta?.combo_servicios_json || null,
      meta?.terminos_aceptados_at || null,
      finance.reagendamientos,
      nowIso
    )
    .run()
    .catch(() => {});

  const updatedCita: CitaConServicioRow = {
    ...cita,
    wompi_transaction_id: nextTx,
  };
  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const tasks: Array<Promise<unknown>> = [
    syncCitaToNotion(c.env, updatedCita, undefined, `Saldo pagado (${metodoPago}): ${formatCOP(saldoCobrado)}`),
  ];

  if (cita.cliente_telefono && cita.cliente_telefono !== '0000000000') {
    tasks.push(
      sendWhatsAppText(
        c.env,
        cita.cliente_telefono,
        `✅ *${NOMBRE_OFICIAL_NEGOCIO} - Saldo Recibido*\n` +
          `Hola *${cita.cliente_nombre}*, registramos el pago de tu saldo restante de *${formatCOP(saldoCobrado)}* (${metodoPago}) para *${servicioNombre}*. ¡Gracias por visitarnos! 🌸`
      )
    );
  }

  await runWaitUntilOrAwait(c, Promise.allSettled(tasks), 2500);

  return c.json({
    ok: true,
    cita_id: cita.id,
    saldo_cobrado: saldoCobrado,
    metodo_saldo: metodoPago,
    monto_pagado_real: cita.monto_total,
    saldo_pendiente_real: 0,
    mensaje: `Saldo de ${formatCOP(saldoCobrado)} registrado en ${metodoPago}.`,
  });
});

/**
 * POST /api/citas/:id/aprobar-efectivo
 * PROTEGIDO (Solo Admin): Aprueba una solicitud de pago en efectivo, notifica a la clienta y actualiza Notion.
 */
apiRoutes.post('/citas/:id/aprobar-efectivo', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const citaId = c.req.param('id');
  const res = await resolveCashApprovalRequest(c.env, {
    citaIdOrCode: citaId,
    decision: 'APROBAR',
    decidedVia: 'PANEL',
  });

  if (!res.ok) {
    return c.json({ ok: false, error: res.error || 'No se pudo aprobar la solicitud.' }, 400);
  }

  return c.json({
    ok: true,
    cita_id: citaId,
    nuevo_estado: 'CONFIRMADA',
    metodo_pago: 'EFECTIVO',
  });
});

/**
 * POST /api/citas/:id/rechazar-efectivo
 * PROTEGIDO (Solo Admin): Rechaza una solicitud de pago en efectivo, libera el horario y notifica a la clienta.
 */
apiRoutes.post('/citas/:id/rechazar-efectivo', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const citaId = c.req.param('id');
  let motivo = '';
  try {
    const body = await c.req.json<{ motivo?: string }>();
    motivo = (body?.motivo || '').trim();
  } catch {
    // Motivo opcional
  }

  const res = await resolveCashApprovalRequest(c.env, {
    citaIdOrCode: citaId,
    decision: 'RECHAZAR',
    motivo: motivo || undefined,
    decidedVia: 'PANEL',
  });

  if (!res.ok) {
    return c.json({ ok: false, error: res.error || 'No se pudo rechazar la solicitud.' }, 400);
  }

  return c.json({
    ok: true,
    cita_id: citaId,
    nuevo_estado: 'CANCELADA',
  });
});

/**
 * POST /api/citas/:id/reembolsar
 * PROTEGIDO (Solo Admin): Marca una cita en REEMBOLSO_MANUAL_PENDIENTE como REEMBOLSADA
 * cuando la mamá ya realizó la devolución del 80% a la clienta.
 */
apiRoutes.post('/citas/:id/reembolsar', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const citaId = c.req.param('id');
  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  await c.env.DB.prepare(`UPDATE citas SET estado = 'REEMBOLSADA' WHERE id = ?1`)
    .bind(citaId)
    .run();

  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  await Promise.allSettled([
    sendWhatsAppText(
      c.env,
      cita.cliente_telefono,
      `✅ *${NOMBRE_OFICIAL_NEGOCIO} - Reembolso del 80% Procesado*\nHola *${cita.cliente_nombre}*, te confirmamos que hemos completado el reembolso del 80% (*${formatCOP(cita.monto_reembolso_80)}*) correspondiente a la cancelación de tu cita de *${servicioNombre}*.`
    ),
    syncCitaToNotion(c.env, { ...cita, estado: 'REEMBOLSADA' }),
  ]);

  return c.json({
    ok: true,
    cita_id: citaId,
    nuevo_estado: 'REEMBOLSADA',
    monto_reembolso_80: cita.monto_reembolso_80,
  });
});

/**
 * POST /api/citas/:id/completar
 * PROTEGIDO (Solo Admin): Marca una cita como COMPLETADA (manteniendo estado CONFIRMADA
 * en BD para preservar ingresos y compatibilidad con CHECK constraint, más marcador COMPLETADA)
 * y la archiva/limpia automáticamente de Notion Calendar para que quede únicamente como registro histórico.
 */
apiRoutes.post('/citas/:id/completar', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const citaId = c.req.param('id');
  const cita = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     WHERE c.id = ?1`
  )
    .bind(citaId)
    .first<CitaConServicioRow>();

  if (!cita) {
    return c.json({ ok: false, error: 'Cita no encontrada.' }, 404);
  }

  if (
    cita.estado === 'CANCELADA' ||
    cita.estado === 'RECHAZADA' ||
    cita.estado === 'REEMBOLSADA' ||
    cita.estado === 'REEMBOLSO_MANUAL_PENDIENTE'
  ) {
    return c.json(
      { ok: false, error: `No se puede completar una cita en estado ${cita.estado}.` },
      400
    );
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const alreadyCompleted = isCompletedCita(cita);
  if (!alreadyCompleted) {
    const prevTx = (cita.wompi_transaction_id || '').trim();
    const nextTx = prevTx
      ? `${prevTx} · ${COMPLETED_TX_MARKER}`
      : COMPLETED_TX_MARKER;

    await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'CONFIRMADA',
           wompi_transaction_id = ?1
       WHERE id = ?2`
    )
      .bind(nextTx, citaId)
      .run();
  }

  const meta = await c.env.DB.prepare(
    `SELECT cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
            metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
     FROM citas_meta WHERE cita_id = ?1`
  )
    .bind(citaId)
    .first<CitaMetaRow>()
    .catch(() => null);

  const paidOnComplete = Math.max(Number(meta?.monto_pagado || 0), cita.monto_total);
  await c.env.DB.prepare(
    `INSERT INTO citas_meta (
      cita_id, modalidad_pago, monto_online_esperado, monto_pagado, saldo_pendiente,
      metodo_saldo, combo_servicios_json, terminos_aceptados_at, reagendamientos, updated_at
    ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8, ?9)
    ON CONFLICT(cita_id) DO UPDATE SET
      monto_pagado = ?4,
      saldo_pendiente = 0,
      updated_at = ?9`
  )
    .bind(
      citaId,
      meta?.modalidad_pago || cita.metodo_pago || 'EFECTIVO',
      Number(meta?.monto_online_esperado || 0),
      paidOnComplete,
      meta?.metodo_saldo || cita.metodo_pago || 'EFECTIVO',
      meta?.combo_servicios_json || null,
      meta?.terminos_aceptados_at || null,
      Number(meta?.reagendamientos || 0),
      new Date().toISOString()
    )
    .run()
    .catch(() => {});

  const notionArchiveRes = await archiveCitaFromNotion(c.env, citaId);

  return c.json({
    ok: true,
    cita_id: citaId,
    estado: 'CONFIRMADA',
    completada: true,
    monto_pagado_real: paidOnComplete,
    saldo_pendiente_real: 0,
    already_completed: alreadyCompleted,
    notion_archived: notionArchiveRes.archived,
    notion_skipped: Boolean(notionArchiveRes.skipped),
    notion_error: notionArchiveRes.error || null,
    mensaje: notionArchiveRes.archived
      ? 'Turno completado, limpiado de Notion Calendar y guardado en tu historial.'
      : 'Turno completado y guardado en tu historial.',
  });
});

/**
 * GET /api/admin/servicios
 * PROTEGIDO (Solo Admin): Lista todos los servicios (activos e inactivos) para gestión del catálogo.
 */
apiRoutes.get('/admin/servicios', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const { results } = await c.env.DB.prepare(
    'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios ORDER BY categoria ASC, id ASC'
  ).all<ServicioRow>();

  const servicios = [...(results || [])];
  if (!servicios.some((s) => isMaintenanceService(s))) {
    try {
      const mant = await ensureMaintenanceService(c.env.DB);
      servicios.push(mant);
    } catch {
      // Continuar sin bloquear el panel si la BD aún no permite escritura
    }
  }
  if (!servicios.some((s) => isCustomService(s))) {
    try {
      const custom = await ensureCustomService(c.env.DB);
      servicios.push(custom);
    } catch {
      // Continuar sin bloquear el panel si la BD aún no permite escritura
    }
  }

  return c.json({
    ok: true,
    servicios,
  });
});

/**
 * POST /api/servicios
 * PROTEGIDO (Solo Admin): Crea un nuevo servicio en el catálogo de Spa Superlook.
 */
apiRoutes.post('/servicios', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    categoria?: string;
    nombre?: string;
    descripcion?: string;
    duracion_minutos?: number;
    precio_cop?: number;
    activo?: number;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const categoria = (body.categoria || 'General').trim();
  const nombre = (body.nombre || '').trim();
  const descripcion = (body.descripcion || '').trim();
  const duracionMinutos = Number(body.duracion_minutos);
  const precioCop = Number(body.precio_cop);
  const activo = body.activo === undefined ? 1 : body.activo ? 1 : 0;

  if (
    !nombre ||
    !descripcion ||
    !Number.isFinite(duracionMinutos) ||
    duracionMinutos < (activo ? 15 : 1) ||
    !Number.isFinite(precioCop) ||
    precioCop < (activo ? 1000 : 1)
  ) {
    return c.json(
      {
        ok: false,
        error:
          'Nombre, descripción, duración mínima (15 min) y precio en COP (mínimo $1.000) son obligatorios.',
      },
      400
    );
  }

  const res = await c.env.DB.prepare(
    `INSERT INTO servicios (categoria, nombre, descripcion, duracion_minutos, precio_cop, activo)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
  )
    .bind(categoria, nombre, descripcion, Math.round(duracionMinutos), Math.round(precioCop), activo)
    .run();

  invalidateActiveServicesCache();

  return c.json(
    {
      ok: true,
      servicio: {
        id: res.meta.last_row_id,
        categoria,
        nombre,
        descripcion,
        duracion_minutos: Math.round(duracionMinutos),
        precio_cop: Math.round(precioCop),
        activo,
      },
    },
    201
  );
});

/**
 * PUT /api/servicios/:id
 * PROTEGIDO (Solo Admin): Actualiza un servicio existente (categoría, nombre, precio, duración, estado activo).
 */
apiRoutes.put('/servicios/:id', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const servicioId = Number(c.req.param('id'));
  const existing = await c.env.DB.prepare('SELECT * FROM servicios WHERE id = ?1')
    .bind(servicioId)
    .first<ServicioRow>();

  if (!existing) {
    return c.json({ ok: false, error: 'Servicio no encontrado.' }, 404);
  }

  let body: Partial<ServicioRow>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const categoria = body.categoria !== undefined ? String(body.categoria).trim() : existing.categoria || 'General';
  const nombre = body.nombre !== undefined ? String(body.nombre).trim() : existing.nombre;
  const descripcion = body.descripcion !== undefined ? String(body.descripcion).trim() : existing.descripcion;
  const duracionMinutos =
    body.duracion_minutos !== undefined ? Number(body.duracion_minutos) : existing.duracion_minutos;
  const precioCop = body.precio_cop !== undefined ? Number(body.precio_cop) : existing.precio_cop;
  const activo = body.activo !== undefined ? (body.activo ? 1 : 0) : existing.activo;

  if (activo === 1) {
    if (isMaintenanceService(existing) || isCustomService(existing)) {
      return c.json(
        {
          ok: false,
          error:
            'Este servicio interno ($0) no se puede publicar en el catálogo público. Úsalo únicamente desde Panel Mamá.',
        },
        400
      );
    }
    if (!Number.isFinite(precioCop) || precioCop < 1000) {
      return c.json(
        { ok: false, error: 'Para activar un servicio en la web su precio debe ser mínimo $1.000 COP.' },
        400
      );
    }
    if (!Number.isFinite(duracionMinutos) || duracionMinutos < 15) {
      return c.json(
        { ok: false, error: 'Para activar un servicio su duración debe ser mínimo 15 minutos.' },
        400
      );
    }
  }

  await c.env.DB.prepare(
    `UPDATE servicios
     SET categoria = ?1,
         nombre = ?2,
         descripcion = ?3,
         duracion_minutos = ?4,
         precio_cop = ?5,
         activo = ?6
     WHERE id = ?7`
  )
    .bind(categoria, nombre, descripcion, duracionMinutos, precioCop, activo, servicioId)
    .run();

  invalidateActiveServicesCache();

  return c.json({
    ok: true,
    servicio: {
      id: servicioId,
      categoria,
      nombre,
      descripcion,
      duracion_minutos: duracionMinutos,
      precio_cop: precioCop,
      activo,
    },
  });
});

/**
 * DELETE /api/servicios/:id
 * PROTEGIDO (Solo Admin): Desactiva (soft-delete) un servicio del catálogo para no romper integridad de citas históricas.
 */
apiRoutes.delete('/servicios/:id', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const servicioId = Number(c.req.param('id'));
  await c.env.DB.prepare('UPDATE servicios SET activo = 0 WHERE id = ?1').bind(servicioId).run();
  invalidateActiveServicesCache();

  return c.json({
    ok: true,
    servicio_id: servicioId,
    activo: 0,
  });
});

// ============================================================================
// 5. BANDEJA DE CHATS EN VIVO DE WHATSAPP BUSINESS (+57 312 4597896) PARA MAMÁ
// ============================================================================

/**
 * GET /api/admin/chats
 * PROTEGIDO (Solo Admin): Devuelve todas las conversaciones de WhatsApp Business guardadas.
 * Soporta ?since=<ISO> para polling ultraligero sin transferir historiales sin cambios.
 */
apiRoutes.get('/admin/chats', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const since = (c.req.query('since') || '').trim();
  const latestRow = await c.env.DB.prepare(
    "SELECT MAX(updated_at) AS latest FROM chat_sesiones WHERE telefono NOT LIKE '__%'"
  ).first<{ latest: string | null }>();
  const latestUpdatedAt = latestRow?.latest || null;

  if (since && latestUpdatedAt && latestUpdatedAt <= since) {
    return c.json({
      ok: true,
      unchanged: true,
      latest_updated_at: latestUpdatedAt,
    });
  }

  const { results } = await c.env.DB.prepare(
    "SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono NOT LIKE '__%' ORDER BY updated_at DESC LIMIT 50"
  ).all<ChatSesionRow>();

  const chats = (results || []).map((row) => {
    const parsed = parseChatSession(row.historial_json);
    const lastTurn = parsed.turns[parsed.turns.length - 1] || null;
    return {
      telefono: row.telefono,
      updated_at: row.updated_at,
      human_takeover: parsed.human_takeover,
      last_message: lastTurn?.text || '',
      turns: parsed.turns,
    };
  });

  return c.json({
    ok: true,
    unchanged: false,
    latest_updated_at: latestUpdatedAt,
    chats,
  });
});

/**
 * POST /api/admin/chats/:telefono/responder
 * PROTEGIDO (Solo Admin): Envía un mensaje directo a la clienta DESDE el número oficial
 * de WhatsApp Business de Spa Superlook (+57 312 4597896) y pausa el Bot en ese chat.
 */
apiRoutes.post('/admin/chats/:telefono/responder', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const telefono = c.req.param('telefono').replace(/\D/g, '');
  let body: { message?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const message = (body.message || '').trim();
  if (!telefono || !message) {
    return c.json({ ok: false, error: 'El teléfono y el mensaje son obligatorios.' }, 400);
  }

  const sendRes = await sendWhatsAppText(c.env, telefono, message);
  if (!sendRes.ok) {
    return c.json(
      { ok: false, error: `Error enviando WhatsApp: ${sendRes.error || 'desconocido'}` },
      502
    );
  }

  const existing = await c.env.DB.prepare(
    'SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1'
  )
    .bind(telefono)
    .first<ChatSesionRow>();

  const session = parseChatSession(existing?.historial_json);
  const nowIso = new Date().toISOString();
  session.turns.push({ role: 'model', text: message, sender: 'admin', timestamp: nowIso });
  if (session.turns.length > 25) {
    session.turns = session.turns.slice(session.turns.length - 25);
  }
  session.human_takeover = true;

  await c.env.DB.prepare(
    `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(telefono) DO UPDATE SET
       historial_json = excluded.historial_json,
       updated_at = excluded.updated_at`
  )
    .bind(telefono, JSON.stringify(session), nowIso)
    .run();

  return c.json({
    ok: true,
    telefono,
    messageId: sendRes.messageId,
    human_takeover: true,
  });
});

/**
 * POST /api/admin/chats/:telefono/bot-mode
 * PROTEGIDO (Solo Admin): Pausa o reactiva el Bot de IA para una clienta específica.
 */
apiRoutes.post('/admin/chats/:telefono/bot-mode', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const telefono = c.req.param('telefono').replace(/\D/g, '');
  let body: { human_takeover?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const existing = await c.env.DB.prepare(
    'SELECT telefono, historial_json, updated_at FROM chat_sesiones WHERE telefono = ?1'
  )
    .bind(telefono)
    .first<ChatSesionRow>();

  const session = parseChatSession(existing?.historial_json);
  session.human_takeover = Boolean(body.human_takeover);
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO chat_sesiones (telefono, historial_json, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(telefono) DO UPDATE SET
       historial_json = excluded.historial_json,
       updated_at = excluded.updated_at`
  )
    .bind(telefono, JSON.stringify(session), nowIso)
    .run();

  return c.json({
    ok: true,
    telefono,
    human_takeover: session.human_takeover,
  });
});

/**
 * DELETE /api/admin/chats/:telefono
 * PROTEGIDO (Solo Admin): Borra el historial y memoria de un chat para empezar desde cero.
 */
apiRoutes.delete('/admin/chats/:telefono', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const telefono = c.req.param('telefono').replace(/\D/g, '');
  if (!telefono || telefono.length < 10) {
    return c.json({ ok: false, error: 'Número de teléfono inválido.' }, 400);
  }

  await c.env.DB.prepare('DELETE FROM chat_sesiones WHERE telefono = ?1')
    .bind(telefono)
    .run();

  return c.json({
    ok: true,
    telefono,
    mensaje: `Historial del chat +${telefono} reiniciado desde cero.`,
  });
});

// ============================================================================
// 6. GESTIÓN Y APROBACIÓN DE COTIZACIONES (PANEL PRIVADO DE MAMÁ)
// ============================================================================

/**
 * GET /api/admin/cotizaciones
 * PROTEGIDO (Solo Admin): Lista cotizaciones (fotos/diseños) recibidas por WhatsApp o Web.
 */
apiRoutes.get('/admin/cotizaciones', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const cotizaciones = await listQuotes(c.env);
  return c.json({
    ok: true,
    cotizaciones,
  });
});

/**
 * POST /api/admin/cotizaciones/:code/resolver
 * PROTEGIDO (Solo Admin): Aprueba, ajusta precio exacto o rechaza una cotización
 * y notifica automáticamente a la clienta por WhatsApp oficial (+57 312 459 7896).
 */
apiRoutes.post('/admin/cotizaciones/:code/resolver', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const code = c.req.param('code').toUpperCase();
  let body: { action?: string; precio_aprobado_cop?: number; nota_mama?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const actionRaw = (body.action || 'PRECIO').toUpperCase();
  const action: 'APROBAR' | 'PRECIO' | 'RECHAZAR' =
    actionRaw === 'RECHAZAR' ? 'RECHAZAR' : actionRaw === 'APROBAR' ? 'APROBAR' : 'PRECIO';

  const result = await resolveQuoteAndNotifyClient(c.env, {
    code,
    action,
    customPriceCop: body.precio_aprobado_cop ? Number(body.precio_aprobado_cop) : undefined,
    notaMama: body.nota_mama,
  });

  if (!result.ok) {
    return c.json({ ok: false, error: result.error || 'No se pudo actualizar la cotización.' }, 400);
  }

  return c.json({
    ok: true,
    cotizacion: result.quote,
  });
});

// ============================================================================
// 7. INTEGRACIÓN BIDIRECCIONAL CON NOTION / NOTION CALENDAR (PANEL MAMÁ)
// ============================================================================

/**
 * GET /api/admin/notion/status
 * PROTEGIDO (Solo Admin): Devuelve el estado actual de conexión y sincronización con Notion.
 */
apiRoutes.get('/admin/notion/status', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const status = await getNotionConnectionStatus(c.env);
  return c.json({
    ok: true,
    ...status,
  });
});

/**
 * POST /api/admin/notion/connect
 * PROTEGIDO (Solo Admin): Conecta directamente una cuenta/base de datos de Notion
 * desde el Panel de Mamá (acepta URL completa o ID), crea automáticamente todas las columnas
 * para Notion Calendar, guarda la conexión segura en Supabase y sincroniza de inmediato.
 */
apiRoutes.post('/admin/notion/connect', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: { token?: string; database_input?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const currentCfg = await resolveNotionConfig(c.env);
  const token = (body.token || '').trim() || currentCfg.token;
  const rawDbInput = (body.database_input || '').trim();
  const databaseId = rawDbInput ? extractNotionDatabaseId(rawDbInput) : currentCfg.databaseId;

  if (!token) {
    return c.json(
      { ok: false, error: 'Ingresa el Token de Integración de Notion (empieza por ntn_ o secret_).' },
      400
    );
  }

  if (!databaseId || databaseId.replace(/-/g, '').length < 32) {
    return c.json(
      {
        ok: false,
        error:
          'Pega el enlace completo o ID de 32 caracteres de tu base de datos de Notion ("Agenda Spa Superlook").',
      },
      400
    );
  }

  // Validar conexión contra Notion API y crear automáticamente todas las columnas necesarias
  const setup = await ensureNotionDatabaseSchema(c.env, { token, databaseId });
  if (!setup.ok) {
    return c.json(
      { ok: false, error: setup.error || 'No se pudo conectar con esa base de datos de Notion.' },
      502
    );
  }

  await saveNotionConfigInDb(c.env.DB, token, databaseId, getDashboardSigningSecret(c.env));

  const summary = await syncNotionBidirectional(c.env, {
    minIntervalMs: 0,
    includePush: true,
  });

  const status = await getNotionConnectionStatus(c.env);

  return c.json({
    ok: true,
    database_title: setup.databaseTitle || 'Agenda Spa Superlook',
    title_property: setup.titlePropName,
    status,
    summary,
    mensaje:
      '¡Notion conectado y configurado con éxito! Todas las columnas para Notion Calendar quedaron listas y tu agenda sincronizada.',
  });
});

/**
 * DELETE /api/admin/notion/connect
 * PROTEGIDO (Solo Admin): Desconecta las credenciales de Notion guardadas desde el Panel de Mamá.
 */
apiRoutes.delete('/admin/notion/connect', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  await clearNotionConfigInDb(c.env.DB);
  const status = await getNotionConnectionStatus(c.env);
  return c.json({
    ok: true,
    status,
    mensaje: 'Conexión de Notion eliminada del panel.',
  });
});

/**
 * POST /api/admin/notion/setup
 * PROTEGIDO (Solo Admin): Verifica y crea automáticamente las columnas necesarias
 * en la base de datos de Notion de Mamá para que funcione con Notion Calendar.
 */
apiRoutes.post('/admin/notion/setup', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const cfg = await resolveNotionConfig(c.env);
  if (cfg.source === 'none') {
    return c.json(
      {
        ok: false,
        error:
          'Notion aún no está conectado. Pega tu token y enlace de Notion en la sección "Notion" del Panel de Mamá.',
      },
      400
    );
  }

  const setup = await ensureNotionDatabaseSchema(c.env, cfg);
  if (!setup.ok) {
    return c.json({ ok: false, error: setup.error || 'No se pudo configurar Notion.' }, 502);
  }

  return c.json({
    ok: true,
    title_property: setup.titlePropName,
    mensaje: 'Base de datos de Notion verificada y lista para Notion Calendar.',
  });
});

/**
 * POST /api/admin/notion/sync
 * PROTEGIDO (Solo Admin): Sincronización bidireccional completa:
 * - Trae citas que Mamá agregó o editó manualmente en Notion hacia Supabase (bloquea horarios).
 * - Envía a Notion todas las citas recientes/futuras de Superlook.
 */
apiRoutes.post('/admin/notion/sync', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const cfg = await resolveNotionConfig(c.env);
  if (cfg.source === 'none') {
    return c.json(
      {
        ok: false,
        error:
          'Notion aún no está conectado. Conéctalo primero desde la pestaña "🗓️ Notion" aquí mismo en el Panel de Mamá.',
      },
      400
    );
  }

  const summary = await syncNotionBidirectional(c.env, {
    minIntervalMs: 0,
    includePush: true,
  });

  if (summary.error) {
    return c.json({ ok: false, error: summary.error, summary }, 502);
  }

  const status = await getNotionConnectionStatus(c.env);

  return c.json({
    ok: true,
    status,
    summary,
  });
});

// ============================================================================
// 8. ESCÁNER DE AGENDA FÍSICA CON GEMINI VISION + IMPORTACIÓN MASIVA A NOTION
// ============================================================================

/**
 * POST /api/admin/agenda-ocr
 * PROTEGIDO (Solo Admin): Recibe la foto de una hoja de agenda escrita a mano
 * (comprimida desde el celular/tablet) y devuelve las citas detectadas listas para revisar.
 */
apiRoutes.post('/admin/agenda-ocr', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    image_base64?: string;
    mime_type?: string;
    reference_month?: string;
    reference_today?: string;
    hint?: string;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido o imagen demasiado pesada.' }, 400);
  }

  if (!body.image_base64) {
    return c.json({ ok: false, error: 'Debes enviar una foto válida de la agenda.' }, 400);
  }

  const ocrRes = await parseHandwrittenAgendaPhoto(c.env, {
    imageBase64: body.image_base64,
    mimeType: body.mime_type || 'image/jpeg',
    referenceMonth: body.reference_month,
    referenceTodayYmd: body.reference_today,
    hint: body.hint,
  });

  if (!ocrRes.ok) {
    return c.json({ ok: false, error: ocrRes.error || 'No se pudo leer la foto.' }, 502);
  }

  return c.json({
    ok: true,
    resumen_pagina: ocrRes.resumen_pagina,
    model_used: ocrRes.model_used,
    citas: ocrRes.citas,
  });
});

/**
 * POST /api/admin/citas/importar-lote
 * PROTEGIDO (Solo Admin): Guarda en bloque las citas escaneadas/revisadas desde
 * la agenda física en Supabase y las sube automáticamente al Notion Calendar de Mamá.
 */
apiRoutes.post('/admin/citas/importar-lote', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    citas?: Array<{
      cliente_nombre?: string;
      cliente_telefono?: string;
      servicio_id?: number | string;
      fecha_ymd?: string;
      hora_hhmm?: string;
      monto_cop?: number;
      metodo_pago?: string;
      estado?: string;
      notas?: string;
    }>;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const items = Array.isArray(body.citas) ? body.citas.slice(0, 60) : [];
  if (items.length === 0) {
    return c.json({ ok: false, error: 'No enviaste ninguna cita para importar.' }, 400);
  }

  const { results: srvRows } = await c.env.DB.prepare(
    'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios ORDER BY activo DESC, id ASC'
  ).all<ServicioRow>();
  const srvList = [...(srvRows || [])];
  if (!srvList.some((s) => isMaintenanceService(s))) {
    try {
      const mant = await ensureMaintenanceService(c.env.DB);
      srvList.push(mant);
    } catch {
      // ignore
    }
  }
  const fallbackSrv = srvList[0];

  if (!fallbackSrv) {
    return c.json({ ok: false, error: 'No hay servicios registrados en la base de datos.' }, 400);
  }

  let created = 0;
  let skippedDuplicates = 0;
  let syncedNotion = 0;
  const errors: string[] = [];
  const metodosPermitidos = ['EFECTIVO', 'QR', 'TRANSFERENCIA', 'BOLD', 'WOMPI'];

  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    try {
      const clienteNombre = String(raw.cliente_nombre || '').trim();
      const fechaYmd = String(raw.fecha_ymd || '').trim();
      const horaHhmm = String(raw.hora_hhmm || '10:00').trim();

      if (!clienteNombre || !/^\d{4}-\d{2}-\d{2}$/.test(fechaYmd) || !/^\d{2}:\d{2}$/.test(horaHhmm)) {
        errors.push(`Fila #${i + 1} (${clienteNombre || 'sin nombre'}): fecha u hora inválida.`);
        continue;
      }

      const isMaintToken =
        typeof raw.servicio_id === 'string' &&
        raw.servicio_id.trim().toUpperCase() === 'MANTENIMIENTO';
      const srv = isMaintToken
        ? srvList.find((s) => isMaintenanceService(s)) || fallbackSrv
        : srvList.find((s) => s.id === Number(raw.servicio_id)) || fallbackSrv;
      const startDate = new Date(`${fechaYmd}T${horaHhmm}:00-05:00`);
      if (Number.isNaN(startDate.getTime())) {
        errors.push(`Fila #${i + 1} (${clienteNombre}): fecha inválida.`);
        continue;
      }

      const startIso = startDate.toISOString();
      const endIso = new Date(startDate.getTime() + srv.duracion_minutos * 60 * 1000).toISOString();

      // Evitar duplicados si se re-escanea la misma página (misma clienta y misma fecha/hora)
      const duplicate = await c.env.DB.prepare(
        `SELECT id FROM citas
         WHERE LOWER(cliente_nombre) = LOWER(?1)
           AND fecha_hora_inicio = ?2
           AND estado != 'CANCELADA'
         LIMIT 1`
      )
        .bind(clienteNombre, startIso)
        .first<{ id: string }>();

      if (duplicate) {
        skippedDuplicates++;
        continue;
      }

      const montoNum = Number(raw.monto_cop);
      if ((isMaintenanceService(srv) || srv.precio_cop <= 0) && (!Number.isFinite(montoNum) || montoNum < 1000)) {
        errors.push(`Fila #${i + 1} (${clienteNombre}): ingresa el valor acordado para Mantenimiento.`);
        continue;
      }
      const montoTotal =
        Number.isFinite(montoNum) && montoNum >= 1000 ? Math.round(montoNum) : srv.precio_cop;
      const montoReembolso80 = Math.round(montoTotal * 0.8);
      const metodoRaw = String(raw.metodo_pago || 'EFECTIVO').trim().toUpperCase();
      const metodoPago = metodosPermitidos.includes(metodoRaw) ? metodoRaw : 'EFECTIVO';
      const estado = raw.estado === 'PENDIENTE_PAGO' ? 'PENDIENTE_PAGO' : 'CONFIRMADA';
      const cleanPhone = String(raw.cliente_telefono || '').replace(/\D/g, '') || '0000000000';
      const citaId = crypto.randomUUID();
      const refCode = `OCR-${citaId.slice(0, 8).toUpperCase()}`;
      const createdAt = new Date().toISOString();
      const notas = String(raw.notas || '').trim();

      await c.env.DB.prepare(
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
          srv.id,
          startIso,
          endIso,
          estado,
          montoTotal,
          montoReembolso80,
          refCode,
          notas ? `OCR:${notas.slice(0, 80)}` : 'OCR-AGENDA',
          metodoPago,
          createdAt
        )
        .run();

      created++;

      const notionRes = await syncCitaToNotion(
        c.env,
        {
          id: citaId,
          cliente_nombre: clienteNombre,
          cliente_telefono: cleanPhone,
          servicio_id: srv.id,
          servicio_nombre: srv.nombre,
          servicio_categoria: srv.categoria,
          fecha_hora_inicio: startIso,
          fecha_hora_fin: endIso,
          estado,
          monto_total: montoTotal,
          monto_reembolso_80: montoReembolso80,
          wompi_reference: refCode,
          wompi_transaction_id: 'OCR-AGENDA',
          metodo_pago: metodoPago,
          recordatorio_24h: 0,
          recordatorio_2h: 0,
          created_at: createdAt,
        },
        'Panel Mamá',
        notas || undefined,
        { isNew: true }
      );

      if (notionRes.ok) {
        syncedNotion++;
      }
    } catch (err) {
      errors.push(
        `Fila #${i + 1}: ${err instanceof Error ? err.message : 'Error guardando cita'}`
      );
    }
  }

  return c.json(
    {
      ok: true,
      created,
      skipped_duplicates: skippedDuplicates,
      synced_notion: syncedNotion,
      errors,
    },
    201
  );
});

/**
 * POST /api/admin/whatsapp/enviar-guia
 * PROTEGIDO (Solo Admin): Envía directamente al WhatsApp de Mamá (ADMIN_PHONE / ADMIN_PHONES)
 * el mensaje fijo (pinneable) del Bot de Autorización y Consulta con comandos rápidos y resumen en vivo.
 */
apiRoutes.post('/admin/whatsapp/enviar-guia', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const result = await sendAdminFixedGuideToWhatsApp(c.env);
  if (!result.ok) {
    return c.json(
      {
        ok: false,
        error:
          result.phones_failed[0]?.error ||
          'No se pudo entregar el mensaje por WhatsApp Cloud API. Abre el chat del bot y envía MENU para activar la ventana de 24h.',
        phones_sent: result.phones_sent,
        phones_failed: result.phones_failed,
        whatsapp_bot_link: result.whatsapp_bot_link,
        message_preview: result.message_preview,
      },
      502
    );
  }

  return c.json({
    ok: true,
    phones_sent: result.phones_sent,
    phones_failed: result.phones_failed,
    whatsapp_bot_link: result.whatsapp_bot_link,
    message_preview: result.message_preview,
    mensaje: `Guía fija del Bot enviada por WhatsApp a ${result.phones_sent.map((p) => `+${p}`).join(', ')}.`,
  });
});

// ============================================================================
// 9. CONFIGURACIÓN DE HORARIO Y LÍMITE NOCTURNO DE AGENDAMIENTO (PANEL MAMÁ)
// ============================================================================

/**
 * GET /api/admin/horario
 * PROTEGIDO (Solo Admin): Consulta el horario configurado (apertura, última hora de agendamiento, cierre).
 */
apiRoutes.get('/admin/horario', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const config = await readScheduleConfig(c.env.DB);
  return c.json({
    ok: true,
    horario: {
      open_hhmm: config.open_hhmm,
      last_start_hhmm: config.last_start_hhmm,
      close_hhmm: config.close_hhmm,
      closed_weekdays: config.closed_weekdays,
      lunch_enabled: config.lunch_enabled,
      lunch_start_hhmm: config.lunch_start_hhmm,
      lunch_end_hhmm: config.lunch_end_hhmm,
      updated_at: config.updated_at || null,
    },
  });
});

/**
 * PUT /api/admin/horario
 * PROTEGIDO (Solo Admin): Actualiza la hora de apertura, la hora límite nocturna de agendamiento,
 * cierre, días cerrados de la semana y bloque de almuerzo. Aplica de inmediato en la web y en WhatsApp.
 */
apiRoutes.put('/admin/horario', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    open_hhmm?: string;
    last_start_hhmm?: string;
    close_hhmm?: string;
    closed_weekdays?: number[];
    lunch_enabled?: boolean;
    lunch_start_hhmm?: string;
    lunch_end_hhmm?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const saved = await saveScheduleConfig(c.env.DB, body);
  if (!saved.ok || !saved.config) {
    return c.json({ ok: false, error: saved.error || 'No se pudo guardar el horario.' }, 400);
  }

  return c.json({
    ok: true,
    horario: {
      open_hhmm: saved.config.open_hhmm,
      last_start_hhmm: saved.config.last_start_hhmm,
      close_hhmm: saved.config.close_hhmm,
      closed_weekdays: saved.config.closed_weekdays,
      lunch_enabled: saved.config.lunch_enabled,
      lunch_start_hhmm: saved.config.lunch_start_hhmm,
      lunch_end_hhmm: saved.config.lunch_end_hhmm,
      updated_at: saved.config.updated_at || null,
    },
    mensaje: `Horario actualizado: apertura ${saved.config.open_hhmm}, última cita permitida ${saved.config.last_start_hhmm}, cierre ${saved.config.close_hhmm}${saved.config.lunch_enabled ? `, almuerzo ${saved.config.lunch_start_hhmm}-${saved.config.lunch_end_hhmm}` : ''}.`,
  });
});

// ============================================================================
// 9B. BLOQUEOS MANUALES DE AGENDA (FESTIVOS, VACACIONES, TARDES LIBRES)
// ============================================================================

apiRoutes.get('/admin/bloqueos', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  try {
    const bloqueos = await listAgendaBlocks(c.env);
    return c.json({ ok: true, bloqueos });
  } catch (err) {
    console.error('[Bloqueos] Error listando bloqueos:', err);
    return c.json({ ok: false, error: 'No se pudieron cargar los bloqueos.' }, 500);
  }
});

apiRoutes.post('/admin/bloqueos', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    fecha_inicio_ymd?: string;
    fecha_fin_ymd?: string;
    hora_inicio?: string;
    hora_fin?: string;
    todo_el_dia?: boolean;
    motivo?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const res = await createAgendaBlock(c.env, body);
  if (!res.ok || !res.bloqueo) {
    return c.json({ ok: false, error: res.error || 'No se pudo crear el bloqueo.' }, 400);
  }

  return c.json(
    {
      ok: true,
      bloqueo: res.bloqueo,
      mensaje: `Bloqueo "${res.bloqueo.motivo}" guardado en la agenda.`,
    },
    201
  );
});

apiRoutes.delete('/admin/bloqueos/:id', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const blockId = c.req.param('id');
  const res = await deleteAgendaBlock(c.env, blockId);
  if (!res.ok) {
    return c.json({ ok: false, error: res.error || 'No se pudo eliminar el bloqueo.' }, 404);
  }

  return c.json({ ok: true, id: blockId, deleted: true });
});

// ============================================================================
// 9C. CRM Y FICHA TÉCNICA DE CLIENTAS (HISTORIAL, TINTES, ALERGIAS, NOTAS)
// ============================================================================

apiRoutes.get('/admin/clientas', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const [citasRes, fichasRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT c.id, c.cliente_nombre, c.cliente_telefono, c.fecha_hora_inicio, c.estado,
              c.monto_total, c.wompi_transaction_id,
              s.nombre AS servicio_nombre,
              cm.monto_pagado AS cm_monto_pagado,
              cm.saldo_pendiente AS cm_saldo_pendiente,
              cm.modalidad_pago AS cm_modalidad_pago,
              cm.metodo_saldo AS cm_metodo_saldo,
              cm.combo_servicios_json AS cm_combo_servicios_json,
              cm.terminos_aceptados_at AS cm_terminos_aceptados_at,
              cm.reagendamientos AS cm_reagendamientos,
              cm.monto_online_esperado AS cm_monto_online_esperado,
              cm.updated_at AS cm_updated_at
       FROM citas c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       LEFT JOIN citas_meta cm ON cm.cita_id = c.id
       ORDER BY c.fecha_hora_inicio DESC
       LIMIT 2500`
    ).all<
      CitaConServicioRow & {
        cm_modalidad_pago?: string | null;
        cm_monto_online_esperado?: number | null;
        cm_monto_pagado?: number | null;
        cm_saldo_pendiente?: number | null;
        cm_metodo_saldo?: string | null;
        cm_combo_servicios_json?: string | null;
        cm_terminos_aceptados_at?: string | null;
        cm_reagendamientos?: number | null;
        cm_updated_at?: string | null;
      }
    >(),
    c.env.DB.prepare(
      `SELECT telefono, nombre, notas_tecnicas, alergias, tono_formula, preferencias, updated_at
       FROM fichas_clientas`
    )
      .all<FichaClientaRow>()
      .catch(() => ({ results: [] as FichaClientaRow[] })),
  ]);

  const fichasMap = new Map<string, FichaClientaRow>();
  for (const f of fichasRes.results || []) {
    const cleanPhone = normalizeWhatsAppPhone(f.telefono);
    if (cleanPhone) fichasMap.set(cleanPhone, f);
  }

  interface ClientAggregate {
    telefono: string;
    nombre: string;
    visitas_total: number;
    visitas_completadas: number;
    total_invertido: number;
    saldo_pendiente: number;
    ultima_fecha: string | null;
    ultimo_servicio: string | null;
    notas_tecnicas: string;
    alergias: string;
    tono_formula: string;
    preferencias: string;
    ficha_updated_at: string | null;
  }

  const map = new Map<string, ClientAggregate>();

  for (const row of citasRes.results || []) {
    const rawDigits = String(row.cliente_telefono || '').replace(/\D/g, '');
    if (!rawDigits || rawDigits === '0000000000') continue;
    const phoneKey = normalizeWhatsAppPhone(rawDigits) || rawDigits;

    let entry = map.get(phoneKey);
    if (!entry) {
      const ficha = fichasMap.get(phoneKey);
      entry = {
        telefono: phoneKey,
        nombre: (ficha?.nombre || row.cliente_nombre || 'Clienta').trim(),
        visitas_total: 0,
        visitas_completadas: 0,
        total_invertido: 0,
        saldo_pendiente: 0,
        ultima_fecha: null,
        ultimo_servicio: null,
        notas_tecnicas: ficha?.notas_tecnicas || '',
        alergias: ficha?.alergias || '',
        tono_formula: ficha?.tono_formula || '',
        preferencias: ficha?.preferencias || '',
        ficha_updated_at: ficha?.updated_at || null,
      };
      map.set(phoneKey, entry);
    }

    if (row.estado === 'CANCELADA' || row.estado === 'RECHAZADA') continue;

    const meta: CitaMetaRow | null =
      row.cm_modalidad_pago !== null && row.cm_modalidad_pago !== undefined
        ? {
            cita_id: row.id,
            modalidad_pago: row.cm_modalidad_pago,
            monto_online_esperado: Number(row.cm_monto_online_esperado || 0),
            monto_pagado: Number(row.cm_monto_pagado || 0),
            saldo_pendiente: Number(row.cm_saldo_pendiente || 0),
            metodo_saldo: row.cm_metodo_saldo || null,
            combo_servicios_json: row.cm_combo_servicios_json || null,
            terminos_aceptados_at: row.cm_terminos_aceptados_at || null,
            reagendamientos: Number(row.cm_reagendamientos || 0),
            updated_at: row.cm_updated_at || row.fecha_hora_inicio,
          }
        : null;

    const finance = buildCitaFinanceView(row, meta);
    if (row.estado === 'CONFIRMADA') {
      entry.visitas_total += 1;
      if (isCompletedCita(row)) entry.visitas_completadas += 1;
      entry.total_invertido += finance.monto_pagado_real;
      entry.saldo_pendiente += finance.saldo_pendiente_real;
      if (!entry.ultima_fecha || row.fecha_hora_inicio > entry.ultima_fecha) {
        entry.ultima_fecha = row.fecha_hora_inicio;
        entry.ultimo_servicio = row.servicio_nombre || 'Servicio';
      }
    }
  }

  for (const [phoneKey, ficha] of fichasMap.entries()) {
    if (!map.has(phoneKey)) {
      map.set(phoneKey, {
        telefono: phoneKey,
        nombre: ficha.nombre || 'Clienta',
        visitas_total: 0,
        visitas_completadas: 0,
        total_invertido: 0,
        saldo_pendiente: 0,
        ultima_fecha: null,
        ultimo_servicio: null,
        notas_tecnicas: ficha.notas_tecnicas || '',
        alergias: ficha.alergias || '',
        tono_formula: ficha.tono_formula || '',
        preferencias: ficha.preferencias || '',
        ficha_updated_at: ficha.updated_at || null,
      });
    }
  }

  const clientas = Array.from(map.values()).sort((a, b) => {
    if (b.ultima_fecha && a.ultima_fecha) return b.ultima_fecha.localeCompare(a.ultima_fecha);
    if (b.ultima_fecha) return 1;
    if (a.ultima_fecha) return -1;
    return b.total_invertido - a.total_invertido;
  });

  return c.json({ ok: true, clientas });
});

apiRoutes.put('/admin/clientas/:telefono', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const rawPhone = c.req.param('telefono').replace(/\D/g, '');
  const telefono = normalizeWhatsAppPhone(rawPhone) || rawPhone;
  if (!telefono || telefono.length < 10) {
    return c.json({ ok: false, error: 'Número de teléfono inválido.' }, 400);
  }

  let body: {
    nombre?: string;
    notas_tecnicas?: string;
    alergias?: string;
    tono_formula?: string;
    preferencias?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  await ensurePlatformTables(c.env).catch(() => {});

  const nombre = String(body.nombre || '').trim().slice(0, 120) || 'Clienta';
  const notasTecnicas = String(body.notas_tecnicas || '').trim().slice(0, 2000);
  const alergias = String(body.alergias || '').trim().slice(0, 500);
  const tonoFormula = String(body.tono_formula || '').trim().slice(0, 500);
  const preferencias = String(body.preferencias || '').trim().slice(0, 1000);
  const updatedAt = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO fichas_clientas (telefono, nombre, notas_tecnicas, alergias, tono_formula, preferencias, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(telefono) DO UPDATE SET
       nombre = ?2,
       notas_tecnicas = ?3,
       alergias = ?4,
       tono_formula = ?5,
       preferencias = ?6,
       updated_at = ?7`
  )
    .bind(telefono, nombre, notasTecnicas, alergias, tonoFormula, preferencias, updatedAt)
    .run();

  return c.json({
    ok: true,
    ficha: {
      telefono,
      nombre,
      notas_tecnicas: notasTecnicas,
      alergias,
      tono_formula: tonoFormula,
      preferencias,
      updated_at: updatedAt,
    },
    mensaje: `Ficha técnica de ${nombre} guardada.`,
  });
});

// ============================================================================
// 10. BOT GUÍA INTERNO INTELIGENTE PARA MAMÁ (/panel-mama)
// ============================================================================

/**
 * POST /api/admin/asistente-mama
 * PROTEGIDO (Solo Admin): Asistente IA privado para enseñar y guiar a Mamá paso a paso
 * sobre cualquier herramienta del panel, Notion, horarios, turnos o comandos de WhatsApp.
 */
apiRoutes.post('/admin/asistente-mama', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const ip = getClientIp(c);
  const rl = checkRateLimit(`admin-guide:${ip}`, 35, 5 * 60 * 1000);
  if (!rl.allowed) {
    return c.json(
      {
        ok: false,
        error: `Demasiadas preguntas seguidas. Intenta de nuevo en ${rl.retryAfterSec} segundos.`,
      },
      429
    );
  }

  let body: { message?: string; history?: ChatTurn[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const message = String(body.message || '').trim();
  if (!message) {
    return c.json({ ok: false, error: 'Escribe tu pregunta para que pueda ayudarte.' }, 400);
  }

  const reply = await handleAdminGuideChatMessage(c.env, body.history || [], message);
  return c.json({
    ok: true,
    reply,
  });
});

// ============================================================================
// 11. CONTROL DE GASTOS Y CAJA NETA (PANEL MAMÁ)
// ============================================================================

/**
 * GET /api/admin/gastos
 * PROTEGIDO (Solo Admin): Lista los gastos registrados del salón ordenados por fecha descendente.
 */
apiRoutes.get('/admin/gastos', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  try {
    const gastos = await listExpenses(c.env);
    return c.json({
      ok: true,
      gastos,
    });
  } catch (err) {
    console.error('[Gastos] Error listando gastos:', err);
    return c.json({ ok: false, error: 'No se pudieron cargar los gastos en este momento.' }, 500);
  }
});

/**
 * POST /api/admin/gastos
 * PROTEGIDO (Solo Admin): Registra un nuevo gasto (insumos, arriendo, domicilios, equipo, etc.)
 * para calcular automáticamente la Caja Neta y el balance por día/mes en el Calendario.
 */
apiRoutes.post('/admin/gastos', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: {
    fecha_ymd?: string;
    categoria?: string;
    concepto?: string;
    monto_cop?: number | string;
    metodo_pago?: string;
    nota?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  try {
    const result = await createExpense(c.env, body);
    if (!result.ok || !result.gasto) {
      return c.json({ ok: false, error: result.error || 'No se pudo registrar el gasto.' }, 400);
    }

    return c.json(
      {
        ok: true,
        gasto: result.gasto,
        mensaje: `Gasto ${result.gasto.id} registrado (${formatCOP(result.gasto.monto_cop)}).`,
      },
      201
    );
  } catch (err) {
    console.error('[Gastos] Error guardando gasto:', err);
    return c.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Error interno guardando el gasto.',
      },
      500
    );
  }
});

/**
 * DELETE /api/admin/gastos/:id
 * PROTEGIDO (Solo Admin): Elimina un gasto registrado por su código (ej. GAS-101).
 */
apiRoutes.delete('/admin/gastos/:id', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  const id = c.req.param('id');
  try {
    const res = await deleteExpense(c.env, id);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error || 'No se pudo eliminar el gasto.' }, 404);
    }

    return c.json({
      ok: true,
      id,
      deleted: true,
    });
  } catch (err) {
    console.error('[Gastos] Error eliminando gasto:', err);
    return c.json({ ok: false, error: 'Error interno eliminando el gasto.' }, 500);
  }
});

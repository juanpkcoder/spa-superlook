import { Hono, Context } from 'hono';
import {
  CASH_APPROVAL_HOLD_MINUTES,
  CitaConServicioRow,
  COMPLETED_TX_MARKER,
  Env,
  formatCOP,
  isCompletedCita,
  isCustomService,
  isMaintenanceService,
  isPendingCashApprovalCita,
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
import { notifyAdminPhonesText, sendWhatsAppText } from '../services/whatsapp';
import {
  ChatTurn,
  handleAdminGuideChatMessage,
  handleWebChatMessage,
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
  fetchBusyBlocksForDate,
  findBookingConflict,
  formatBogotaDateTimeReadable,
  getTodayBogotaYmd,
  isWithinScheduleHours,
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
    .replace(/"/g, '&quot;');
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
    token,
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
 * Lista los servicios activos configurados en Cloudflare D1 para las clientas.
 */
apiRoutes.get('/servicios', async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios WHERE activo = 1 ORDER BY categoria ASC, id ASC'
  ).all<ServicioRow>();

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
 * Cotizador dedicado en la página web para diseños personalizados de uñas, colorimetría,
 * cabello, keratina, maquillaje, etc. Envía alerta inmediata al WhatsApp de Mamá (ADMIN_PHONE)
 * y confirmación a la clienta desde el WhatsApp oficial (+57 312 459 7896).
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
    // Buscar rango orientativo en el catálogo activo según la categoría
    const { results: srvList } = await c.env.DB.prepare(
      'SELECT id, categoria, nombre, precio_cop FROM servicios WHERE activo = 1 ORDER BY precio_cop ASC'
    ).all<Pick<ServicioRow, 'id' | 'categoria' | 'nombre' | 'precio_cop'>>();

    const catLower = categoria.toLowerCase();
    const matched = (srvList || []).filter(
      (s) =>
        (s.categoria || '').toLowerCase().includes(catLower.split(' ')[0]) ||
        s.nombre.toLowerCase().includes(catLower.split(' ')[0])
    );
    const refList = matched.length > 0 ? matched : srvList || [];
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

  const quote = await createQuoteAndNotifyAdmin(c.env, {
    origen: 'Página Web',
    clienteNombre,
    clienteTelefono,
    categoria,
    mantenimientoPara: isMaintenanceQuote ? mantenimientoPara : undefined,
    servicioId: baseServicioId,
    servicioNombre: baseServicioNombre,
    descripcionDiseno,
    estimadoCop,
    estimadoRango: estimadoOrientativo,
    fechaTentativa,
  });

  // Confirmar también por WhatsApp a la clienta desde +57 312 459 7896
  sendWhatsAppText(
    c.env,
    clienteTelefono,
    `✨ *¡Hola ${clienteNombre}! Recibimos tu solicitud de cotización (${quote.code}) en ${NOMBRE_OFICIAL_NEGOCIO}* 🌸\n\n` +
      `• *Categoría:* ${categoria}\n` +
      (isMaintenanceQuote ? `• *Mantenimiento para:* ${mantenimientoPara}\n` : '') +
      `• *Tu solicitud:* ${descripcionDiseno}\n` +
      `• *Referencia:* ${estimadoOrientativo}\n\n` +
      `Ya le enviamos el aviso a nuestra especialista para confirmarte el valor exacto y ayudarte a agendar tu turno. Si tienes una foto actual o de inspiración, ¡envíala aquí mismo por este chat y la revisamos al instante! 📸💅💇‍♀️`
  ).catch(() => {});

  return c.json(
    {
      ok: true,
      codigo_cotizacion: quote.code,
      estimado_orientativo: estimadoOrientativo,
      especialista_notificada: Boolean(c.env.ADMIN_PHONE),
      mensaje:
        `¡Listo! Registramos tu cotización ${quote.code}, avisamos directamente al WhatsApp de nuestra especialista y te escribimos por WhatsApp.`,
    },
    201
  );
});

/**
 * GET /api/disponibilidad?fecha=YYYY-MM-DD&servicio_id=1
 * Optimizado: realiza como máximo 1 consulta paralela a `citas` (sin duplicados),
 * filtra horas pasadas de hoy en Colombia, respeta bloqueos de 20m (online) y 2h (efectivo),
 * y sincroniza en segundo plano citas manuales agregadas en Notion.
 */
apiRoutes.get('/disponibilidad', async (c) => {
  const fecha = (c.req.query('fecha') || getTodayBogotaYmd()).trim();
  const servicioIdParam = c.req.query('servicio_id');

  // Sincronización pasiva con Notion (máx. cada 90s) y limpieza de pendientes >6h (máx. cada 10m) sin frenar la respuesta
  runWaitUntilOrAwait(
    c,
    Promise.allSettled([
      syncNotionBidirectional(c.env, { minIntervalMs: 90_000, includePush: false }),
      cancelExpiredUnpaidCitas(c.env.DB, { minIntervalMs: 10 * 60 * 1000 }),
    ]),
    450
  ).catch(() => {});

  const [bloquesOcupados, srv, scheduleCfg] = await Promise.all([
    fetchBusyBlocksForDate(c.env.DB, fecha),
    servicioIdParam
      ? c.env.DB.prepare('SELECT duracion_minutos FROM servicios WHERE id = ?1 AND activo = 1')
          .bind(Number(servicioIdParam))
          .first<Pick<ServicioRow, 'duracion_minutos'>>()
      : Promise.resolve(null),
    readScheduleConfig(c.env.DB),
  ]);

  const duracionMinutos = srv?.duracion_minutos || 60;
  const horariosDisponibles = computeAvailableSlotsFromBusy(
    fecha,
    duracionMinutos,
    bloquesOcupados,
    Date.now(),
    scheduleCfg
  );

  // Exponer únicamente intervalos ocupados sin datos personales para permitir cálculo instantáneo en frontend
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
    },
    ventana_bloqueo_pendiente_minutos: ONLINE_PAYMENT_HOLD_MINUTES,
    ventana_bloqueo_efectivo_minutos: CASH_APPROVAL_HOLD_MINUTES,
    bloques_ocupados: busyClean,
    horarios_disponibles: horariosDisponibles,
  });
});

/**
 * POST /api/reservas
 * Soporta dos flujos directos desde la página web:
 * 1. Pago en línea (BOLD / WOMPI): genera link oficial inmediato para redirigir directo desde la web.
 * 2. Solicitud de pago en EFECTIVO: aparta temporalmente 2h en estado PENDIENTE_APROBACION y avisa
 *    a Mamá por WhatsApp (personal + corporativo) y Notion para que acepte o rechace.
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
    fecha_hora_inicio?: string;
    metodo_pago?: string;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

  const clienteNombre = (body.cliente_nombre || '').trim();
  const clienteTelefono = (body.cliente_telefono || '').replace(/\D/g, '');
  const servicioId = Number(body.servicio_id);
  const fechaHoraInicioRaw = (body.fecha_hora_inicio || '').trim();
  const metodoSolicitado = (body.metodo_pago || 'BOLD').trim().toUpperCase();

  if (!clienteNombre || !clienteTelefono || !servicioId || !fechaHoraInicioRaw) {
    return c.json(
      {
        ok: false,
        error:
          'Los campos cliente_nombre, cliente_telefono, servicio_id y fecha_hora_inicio son obligatorios.',
      },
      400
    );
  }

  const servicio = await c.env.DB.prepare(
    'SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo FROM servicios WHERE id = ?1 AND activo = 1'
  )
    .bind(servicioId)
    .first<ServicioRow>();

  if (!servicio) {
    return c.json({ ok: false, error: 'Servicio no encontrado o inactivo.' }, 404);
  }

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

  const endDate = new Date(startDate.getTime() + servicio.duracion_minutos * 60 * 1000);
  const fechaHoraInicio = startDate.toISOString();
  const fechaHoraFin = endDate.toISOString();

  // Respetar el horario de apertura, límite nocturno y cierre configurado por Mamá
  const scheduleCfg = await readScheduleConfig(c.env.DB);
  const scheduleCheck = isWithinScheduleHours(
    fechaHoraInicio,
    servicio.duracion_minutos,
    scheduleCfg
  );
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

  // Verificar solapamiento de horarios contra citas confirmadas, pagos en curso (20m) y efectivo por aprobar (2h)
  const conflicto = await findBookingConflict(c.env.DB, fechaHoraInicio, fechaHoraFin);

  if (conflicto) {
    return c.json(
      {
        ok: false,
        error: 'El bloque horario seleccionado ya se encuentra ocupado o reservado temporalmente.',
      },
      409
    );
  }

  // --------------------------------------------------------------------------
  // FLUJO A: SOLICITUD DE PAGO EN EFECTIVO (SUJETO A APROBACIÓN DE MAMÁ)
  // --------------------------------------------------------------------------
  if (metodoSolicitado === 'EFECTIVO') {
    const cashReq = await createCashApprovalRequest(c.env, {
      clienteNombre,
      clienteTelefono,
      servicio,
      fechaHoraInicioIso: fechaHoraInicio,
      fechaHoraFinIso: fechaHoraFin,
    });

    await runWaitUntilOrAwait(
      c,
      dispatchCashRequestNotifications(c.env, {
        citaId: cashReq.citaId,
        code: cashReq.code,
        clienteNombre,
        clienteTelefono,
        servicio,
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
          servicio_id: servicio.id,
          servicio_categoria: servicio.categoria || 'General',
          servicio_nombre: servicio.nombre,
          fecha_hora_inicio: fechaHoraInicio,
          fecha_hora_fin: fechaHoraFin,
          estado: 'PENDIENTE_APROBACION',
          metodo_pago: 'EFECTIVO',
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
  // FLUJO B: PAGO EN LÍNEA DIRECTO (BOLD / WOMPI) CON REDIRECCIÓN INMEDIATA
  // --------------------------------------------------------------------------
  const citaId = crypto.randomUUID();
  const precio = servicio.precio_cop;
  const montoReembolso80 = Math.round(precio * 0.80);
  const montoRetencion20 = precio - montoReembolso80;
  const wompiReference = `WMP-${citaId.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
  const createdAt = new Date().toISOString();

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
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'PENDIENTE_PAGO', ?7, ?8, ?9, NULL, ?10, 0, 0, ?11)`
  )
    .bind(
      citaId,
      clienteNombre,
      clienteTelefono,
      servicio.id,
      fechaHoraInicio,
      fechaHoraFin,
      precio,
      montoReembolso80,
      wompiReference,
      metodoSolicitado === 'WOMPI' ? 'WOMPI' : 'BOLD',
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

  const payment =
    preferredGateway === 'BOLD'
      ? await createBoldPaymentLink(c.env, {
          reference: wompiReference,
          amountCop: precio,
          serviceName: servicio.nombre,
          customerName: clienteNombre,
          customerPhone: clienteTelefono,
          redirectUrl: citaManageUrl,
        })
      : await createWompiPaymentLink(c.env, {
          reference: wompiReference,
          amountCop: precio,
          serviceName: servicio.nombre,
          customerName: clienteNombre,
          customerPhone: clienteTelefono,
          redirectUrl: citaManageUrl,
        });

  const finalReference = payment.reference || wompiReference;

  // Si Bold generó su propio ID de link (LNK_...), sincronizarlo en la cita para que el Webhook haga match exacto
  if (finalReference !== wompiReference || preferredGateway !== metodoSolicitado) {
    await c.env.DB.prepare(
      `UPDATE citas SET wompi_reference = ?1, metodo_pago = ?2 WHERE id = ?3`
    )
      .bind(finalReference, preferredGateway, citaId)
      .run();
  }

  // Enviar respaldo del ticket por WhatsApp y reflejar en Notion sin retrasar la redirección web a la pasarela
  const fechaLegible = formatBogotaDateTimeReadable(fechaHoraInicio);
  const pendingMsg =
    `🎟️ *${NOMBRE_OFICIAL_NEGOCIO} - Tu Ticket de Reserva*\n\n` +
    `Hola *${clienteNombre}*, bloqueamos tu turno por *20 minutos*:\n` +
    `• *Servicio:* ${servicio.nombre}\n` +
    `• *Fecha/Hora:* ${fechaLegible}\n` +
    `• *Total a pagar (100%):* ${formatCOP(precio)}\n\n` +
    `💳 *Enlace de respaldo para pagar en ${preferredGateway} (si saliste de la página):*\n${payment.paymentUrl}\n\n` +
    `🔒 *Consulta o gestiona tu ticket privado:*\n${citaManageUrl}\n\n` +
    `📌 ${TEXTO_LEGAL_RETENCION_20} (Reembolso 80%: ${formatCOP(montoReembolso80)}).`;

  const citaNotionObj: CitaConServicioRow = {
    id: citaId,
    cliente_nombre: clienteNombre,
    cliente_telefono: clienteTelefono,
    servicio_id: servicio.id,
    servicio_nombre: servicio.nombre,
    servicio_categoria: servicio.categoria,
    fecha_hora_inicio: fechaHoraInicio,
    fecha_hora_fin: fechaHoraFin,
    estado: 'PENDIENTE_PAGO',
    monto_total: precio,
    monto_reembolso_80: montoReembolso80,
    wompi_reference: finalReference,
    wompi_transaction_id: null,
    metodo_pago: preferredGateway,
    recordatorio_24h: 0,
    recordatorio_2h: 0,
    created_at: createdAt,
  };

  await runWaitUntilOrAwait(
    c,
    Promise.allSettled([
      sendWhatsAppText(c.env, clienteTelefono, pendingMsg),
      syncCitaToNotion(c.env, citaNotionObj, 'Web', undefined, { isNew: true }),
    ]),
    4200
  );

  return c.json(
    {
      ok: true,
      negocio: NOMBRE_OFICIAL_NEGOCIO,
      gateway: preferredGateway,
      requiere_aprobacion: false,
      cita: {
        id: citaId,
        cliente_nombre: clienteNombre,
        cliente_telefono: clienteTelefono,
        servicio_id: servicio.id,
        servicio_categoria: servicio.categoria || 'General',
        servicio_nombre: servicio.nombre,
        fecha_hora_inicio: fechaHoraInicio,
        fecha_hora_fin: fechaHoraFin,
        estado: 'PENDIENTE_PAGO',
        metodo_pago: preferredGateway,
        monto_total: precio,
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
      cita.estado = 'CANCELADA';
      cita.wompi_transaction_id = cita.wompi_transaction_id
        ? `${cita.wompi_transaction_id} · ${UNPAID_EXPIRED_TX_MARKER}`
        : UNPAID_EXPIRED_TX_MARKER;
      runWaitUntilOrAwait(c, archiveCitaFromNotion(c.env, cita.id), 1200).catch(() => {});
    }
  }

  const montoReembolso80 = cita.monto_reembolso_80 || Math.round(cita.monto_total * 0.80);
  const montoRetencion20 = cita.monto_total - montoReembolso80;

  return c.json({
    ok: true,
    negocio: NOMBRE_OFICIAL_NEGOCIO,
    cita: {
      ...cita,
      estado: esSolicitudEfectivo ? 'PENDIENTE_APROBACION' : cita.estado,
      es_solicitud_efectivo: esSolicitudEfectivo,
      completada: isCompletedCita(cita),
      monto_retencion_20: montoRetencion20,
      monto_reembolso_80: montoReembolso80,
    },
    politica_cancelacion: TEXTO_LEGAL_RETENCION_20,
  });
});

/**
 * POST /api/citas/:id/cancelar
 * Protegido: Solo puede cancelar la administradora (Bearer token) o la clienta dueña
 * de la cita con su token HMAC (?token=HMAC, header X-Cita-Token o body.token).
 * - Si estaba pagada (CONFIRMADA online/manual pagada): pasa a REEMBOLSO_MANUAL_PENDIENTE
 *   para control del reembolso 80% / retención 20% y se limpia de Notion Calendar.
 * - Si NO requiere reembolso: se elimina automáticamente de la BD y de Notion para limpiar la agenda del día.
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

  const montoReembolso80 = cita.monto_reembolso_80 || Math.round(cita.monto_total * 0.80);
  const montoRetencion20 = cita.monto_total - montoReembolso80;
  const origenCancelacion = isAdmin ? 'Administración Spa Superlook' : 'Clienta';
  const servicioNombre = cita.servicio_nombre || `Servicio #${cita.servicio_id}`;
  const fechaLegible = formatBogotaDateTimeReadable(cita.fecha_hora_inicio);

  // Solo pasar a REEMBOLSO_MANUAL_PENDIENTE si la cita YA fue pagada (CONFIRMADA y no efectivo pendiente de cobro al asistir)
  const isCashUnpaidAtSalon =
    String(cita.wompi_transaction_id || '').startsWith('EFECTIVO_APROBADO') ||
    String(cita.wompi_transaction_id || '') === 'NOTION-MANUAL';
  const requiereReembolso = cita.estado === 'CONFIRMADA' && !isCashUnpaidAtSalon;
  const nuevoEstado = requiereReembolso ? 'REEMBOLSO_MANUAL_PENDIENTE' : 'CANCELADA';

  if (requiereReembolso) {
    await c.env.DB.prepare(
      `UPDATE citas
       SET estado = 'REEMBOLSO_MANUAL_PENDIENTE',
           monto_reembolso_80 = ?1
       WHERE id = ?2`
    )
      .bind(montoReembolso80, citaId)
      .run();
  } else {
    // Eliminar automáticamente citas canceladas sin reembolso para mantener la agenda del día limpia
    await c.env.DB.prepare('DELETE FROM citas WHERE id = ?1').bind(citaId).run();
  }

  const adminMessage = requiereReembolso
    ? `⚠️ *[${NOMBRE_OFICIAL_NEGOCIO} - Cancelación de Cita / Reembolso 80% Pendiente]*\n` +
      `• Cancelada por: ${origenCancelacion}\n` +
      `• ID Cita: ${cita.id}\n` +
      `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
      `• Servicio: ${servicioNombre}\n` +
      `• Fecha cita: ${fechaLegible}\n` +
      `• Ref.: ${cita.wompi_reference || 'N/A'}\n` +
      `• Valor del servicio (100%): ${formatCOP(cita.monto_total)}\n` +
      `• Retención administrativa (20%): ${formatCOP(montoRetencion20)}\n` +
      `• *MONTO EXACTO A REEMBOLSAR (80%): ${formatCOP(montoReembolso80)}*`
    : `ℹ️ *[${NOMBRE_OFICIAL_NEGOCIO} - Reserva Cancelada y Eliminada de Agenda]*\n` +
      `• Cancelada por: ${origenCancelacion}\n` +
      `• Clienta: ${cita.cliente_nombre} (${cita.cliente_telefono})\n` +
      `• Servicio: ${servicioNombre}\n` +
      `• Fecha cita: ${fechaLegible}\n` +
      `• El bloque horario quedó libre y limpio automáticamente en agenda y Notion.`;

  const clientMessage = requiereReembolso
    ? `Hola *${cita.cliente_nombre}*, tu cita de *${servicioNombre}* (${fechaLegible}) en *${NOMBRE_OFICIAL_NEGOCIO}* ha sido cancelada.\n\n` +
      `De acuerdo con nuestra política obligatoria de cancelación (retención del 20% equivalentes a ${formatCOP(montoRetencion20)} por gastos administrativos y reserva de agenda), hemos registrado tu reembolso del *80%* por un valor de *${formatCOP(montoReembolso80)}*.`
    : `Hola *${cita.cliente_nombre}*, confirmamos que tu solicitud/reserva de *${servicioNombre}* (${fechaLegible}) en *${NOMBRE_OFICIAL_NEGOCIO}* ha sido cancelada y el horario quedó liberado. ¡Esperamos atenderte pronto! 🌸`;

  await Promise.allSettled([
    notifyAdminPhonesText(c.env, adminMessage),
    cita.cliente_telefono && cita.cliente_telefono !== '0000000000'
      ? sendWhatsAppText(c.env, cita.cliente_telefono, clientMessage)
      : Promise.resolve(),
    // Siempre archivar/limpiar de Notion Calendar cuando se cancela para que no ocupe el día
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
    monto_retencion_20: requiereReembolso ? montoRetencion20 : 0,
    monto_reembolso_80: requiereReembolso ? montoReembolso80 : 0,
    admin_notificado: Boolean(c.env.ADMIN_PHONE || c.env.ADMIN_PHONES),
    texto_legal_retencion_20: TEXTO_LEGAL_RETENCION_20,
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

  const { results } = await c.env.DB.prepare(
    `SELECT c.*, s.nombre AS servicio_nombre, s.categoria AS servicio_categoria
     FROM citas c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     ORDER BY c.fecha_hora_inicio DESC`
  ).all<CitaConServicioRow>();

  // Incluir la URL firmada de cada cita para que la mamá pueda compartirla si lo necesita
  const citasConLinks = await Promise.all(
    (results || []).map(async (cita) => {
      const { url } = await buildClientCitaUrl(c.env, cita.id);
      const esSolicitudEfectivo = isPendingCashApprovalCita(cita);
      return {
        ...cita,
        estado: esSolicitudEfectivo ? 'PENDIENTE_APROBACION' : cita.estado,
        es_solicitud_efectivo: esSolicitudEfectivo,
        completada: isCompletedCita(cita),
        monto_retencion_20: cita.monto_total - cita.monto_reembolso_80,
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
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Cuerpo JSON inválido' }, 400);
  }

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

  await c.env.DB.prepare(
    `UPDATE citas
     SET estado = 'CONFIRMADA',
         metodo_pago = ?1,
         wompi_transaction_id = ?2
     WHERE id = ?3`
  )
    .bind(metodoPago, refPago, citaId)
    .run();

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

  const notionArchiveRes = await archiveCitaFromNotion(c.env, citaId);

  return c.json({
    ok: true,
    cita_id: citaId,
    estado: 'CONFIRMADA',
    completada: true,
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

  if (!nombre || !descripcion || !duracionMinutos || duracionMinutos <= 0 || !precioCop || precioCop <= 0) {
    return c.json(
      {
        ok: false,
        error: 'Nombre, descripción, duración en minutos (>0) y precio en COP (>0) son obligatorios.',
      },
      400
    );
  }

  const res = await c.env.DB.prepare(
    `INSERT INTO servicios (categoria, nombre, descripcion, duracion_minutos, precio_cop, activo)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
  )
    .bind(categoria, nombre, descripcion, duracionMinutos, precioCop, activo)
    .run();

  return c.json(
    {
      ok: true,
      servicio: {
        id: res.meta.last_row_id,
        categoria,
        nombre,
        descripcion,
        duracion_minutos: duracionMinutos,
        precio_cop: precioCop,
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
 */
apiRoutes.get('/admin/chats', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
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

  await saveNotionConfigInDb(c.env.DB, token, databaseId);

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
      updated_at: config.updated_at || null,
    },
  });
});

/**
 * PUT /api/admin/horario
 * PROTEGIDO (Solo Admin): Actualiza la hora de apertura, la hora límite nocturna de agendamiento
 * y la hora máxima de cierre. Aplica de inmediato en la web y en el Bot de WhatsApp.
 */
apiRoutes.put('/admin/horario', async (c) => {
  const isAdmin = await isValidAdminRequest(c);
  if (!isAdmin) {
    return c.json({ ok: false, error: 'No autorizado.' }, 401);
  }

  let body: { open_hhmm?: string; last_start_hhmm?: string; close_hhmm?: string };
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
      updated_at: saved.config.updated_at || null,
    },
    mensaje: `Horario actualizado: apertura ${saved.config.open_hhmm}, última cita permitida ${saved.config.last_start_hhmm}, cierre ${saved.config.close_hhmm}.`,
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

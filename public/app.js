// ============================================================================
// SPA SUPERLOOK - Frontend Dashboard (Clientas + Vista Privada HMAC + Admin Mamá)
// ============================================================================

const API_BASE = window.SUPERLOOK_API_BASE || '';

const state = {
  servicios: [],
  selectedCategoria: 'Todas',
  searchQuery: '',
  selectedServicioId: null,
  selectedFecha: '',
  selectedHora: '',
  selectedPaymentMethod: 'BOLD',
  scheduleConfig: { open_hhmm: '08:00', last_start_hhmm: '17:00', close_hhmm: '18:00' },
  availabilityCache: new Map(), // fechaYmd -> { fetchedAt, busyBlocks, scheduleConfig }
  slotsAbortController: null,
  notionConfigured: false,
  adminToken: sessionStorage.getItem('superlook_admin_token') || '',
  adminCitas: [],
  adminServicios: [],
  adminExpenses: [],
  adminChats: [],
  adminQuotes: [],
  ocrDrafts: [],
  lastAdminChatsHash: '',
  chatPollingTimer: null,
  webChatHistory: [],
  adminGuideHistory: [],
  adminSearchQuery: '',
  adminCalendarYearMonth: '',
  adminCalendarSelectedDay: '',
  adminActiveSection: 'inicio',
};

function getAdminAuthHeaders(extraHeaders = {}) {
  if (state.adminToken && state.adminToken !== 'COOKIE_SESSION') {
    return { ...extraHeaders, Authorization: `Bearer ${state.adminToken}` };
  }
  return { ...extraHeaders };
}

function parseCopAmountInput(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw ?? '').trim();
  if (!str) return NaN;
  const cleaned = str.replace(/[^\d.,-]/g, '');
  if (!cleaned) return NaN;
  // Formato colombiano con separadores de miles (ej: 45.000, 1.250.000, 45,000)
  if (/^\d{1,3}([.,]\d{3})+$/.test(cleaned)) {
    return Number(cleaned.replace(/[.,]/g, ''));
  }
  return Number(cleaned.replace(/,/g, ''));
}

function parseHhmmToMinLocal(hhmm, fallbackMin) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallbackMin;
  }
  return hh * 60 + mm;
}

const AVAILABILITY_CACHE_TTL_MS = 45000;

function normalizeSearchText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

async function fetchJsonSafe(url, options = {}, timeoutMs = 9500) {
  const controller = new AbortController();
  const externalSignal = options.signal;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = { ok: false, error: `Respuesta inesperada del servidor (HTTP ${res.status}).` };
    }
    return { res, data };
  } finally {
    clearTimeout(timer);
  }
}

function formatCOP(valor) {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(Number(valor || 0));
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getTodayBogotaYmd() {
  const bogotaNow = new Date(Date.now() - 5 * 60 * 60 * 1000);
  return bogotaNow.toISOString().slice(0, 10);
}

function formatDateTimeLocal(isoString) {
  if (!isoString) return 'N/A';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return isoString;
  return d.toLocaleString('es-CO', {
    timeZone: 'America/Bogota',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function isAdminStandalonePage() {
  return document.body?.dataset?.page === 'admin';
}

// Cambia entre vistas en la página pública ('reservar', 'micita') o redirige al portal privado
function switchView(view) {
  if (view === 'admin' && !isAdminStandalonePage()) {
    window.location.href = '/panel-mama';
    return;
  }

  const views = {
    reservar: document.getElementById('viewReservar'),
    micita: document.getElementById('viewMiCita'),
    admin: document.getElementById('viewAdmin'),
  };
  const tabs = {
    reservar: document.getElementById('tabBtnReservar'),
    micita: document.getElementById('tabBtnMiCita'),
    admin: document.getElementById('tabBtnAdmin'),
  };

  Object.keys(views).forEach((k) => {
    if (!views[k]) return;
    if (k === view) {
      views[k].classList.remove('hidden');
      tabs[k]?.classList.add('active');
    } else {
      views[k].classList.add('hidden');
      tabs[k]?.classList.remove('active');
    }
  });

  const fab = document.getElementById('fabConciergeBtn');
  if (fab) {
    fab.classList.toggle('hidden', view === 'admin');
  }

  const mobileBar = document.getElementById('mobileSelectedBar');
  if (mobileBar && view !== 'reservar') {
    mobileBar.classList.add('hidden');
  } else if (view === 'reservar') {
    updateMobileSelectedBar();
  }

  if (view === 'admin') {
    checkAndLoadAdminPanel();
  }
}

function initMobileBookingObserver() {
  const bookingCard = document.getElementById('bookingCard');
  const mobileBar = document.getElementById('mobileSelectedBar');
  if (!bookingCard || !mobileBar || typeof IntersectionObserver === 'undefined') return;

  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[0];
      const reservarVisible = !document.getElementById('viewReservar')?.classList.contains('hidden');
      const shouldShow =
        reservarVisible &&
        window.innerWidth <= 960 &&
        Boolean(state.selectedServicioId) &&
        !entry.isIntersecting;
      mobileBar.classList.toggle('hidden', !shouldShow);
    },
    { threshold: 0.12 }
  );
  observer.observe(bookingCard);
}

function scrollToBookingForm() {
  const bookingCard = document.getElementById('bookingCard');
  if (!bookingCard) return;
  bookingCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const banner = document.getElementById('selectedServiceSummary');
  if (banner) {
    banner.classList.remove('pulse-highlight');
    void banner.offsetWidth;
    banner.classList.add('pulse-highlight');
  }
}

// ============================================================================
// 1. INICIALIZACIÓN Y DETECCIÓN DE PORTAL PRIVADO (/panel-mama) O TICKET HMAC
// ============================================================================
async function initApp() {
  // Puerta de enlace privada exclusiva de Mamá (/panel-mama)
  if (isAdminStandalonePage()) {
    await checkAndLoadAdminPanel();
    return;
  }

  const params = new URLSearchParams(window.location.search);
  const citaParam = params.get('cita');
  const tokenParam = params.get('token');
  const adminParam = params.get('admin');

  // Compatibilidad con enlaces antiguos /?admin=1 o #admin -> redirigir a puerta propia /panel-mama
  if (adminParam === '1' || window.location.hash === '#admin') {
    window.location.replace('/panel-mama');
    return;
  }

  const today = getTodayBogotaYmd();
  state.selectedFecha = today;
  const dateInput = document.getElementById('inputFecha');
  if (dateInput) {
    dateInput.value = today;
    dateInput.min = today;
  }

  await loadPublicServices();
  initCookieBanner();
  initMobileBookingObserver();

  if (citaParam && tokenParam) {
    document.getElementById('inputLookupCitaId').value = citaParam;
    document.getElementById('inputLookupToken').value = tokenParam;
    switchView('micita');
    await fetchAndRenderPrivateCita(citaParam, tokenParam);
  } else if (window.location.hash === '#micita') {
    switchView('micita');
  }
}

function initCookieBanner() {
  const banner = document.getElementById('cookieBanner');
  if (!banner) return;
  if (!localStorage.getItem('superlook_cookies_accepted')) {
    banner.classList.remove('hidden');
  }
}

function acceptCookies() {
  localStorage.setItem('superlook_cookies_accepted', new Date().toISOString());
  const banner = document.getElementById('cookieBanner');
  if (banner) banner.classList.add('hidden');
}

// ============================================================================
// 2. CATÁLOGO PÚBLICO Y AGENDAMIENTO DIRECTO (OPTIMIZADO SIN CUELGUES)
// ============================================================================
async function loadPublicServices() {
  const catalogEl = document.getElementById('servicesCatalogList');
  try {
    const { res, data } = await fetchJsonSafe(`${API_BASE}/api/servicios`, {}, 9000);
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Error del servidor (HTTP ${res.status})`);
    }
    state.servicios = data.servicios || [];

    if (state.servicios.length > 0 && !state.selectedServicioId) {
      state.selectedServicioId = state.servicios[0].id;
    }

    renderCategories();
    renderServicesCatalog();
    renderServiceSelect();
    updateSelectedServiceIndicators();
    updateFinancialBreakdown();
    await loadAvailableSlots();
  } catch (err) {
    if (catalogEl) {
      catalogEl.innerHTML = `
        <div class="alert-error">
          No se pudieron cargar los servicios (${escapeHtml(err.message)}).
          <div style="margin-top:0.55rem;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="loadPublicServices()">🔄 Reintentar</button>
          </div>
        </div>
      `;
    }
  }
}

function renderCategories() {
  const container = document.getElementById('categoryFilters');
  if (!container) return;
  const categorias = ['Todas', ...new Set(state.servicios.map((s) => s.categoria || 'General'))];

  container.innerHTML = categorias
    .map(
      (cat) => `
      <button type="button" class="chip ${state.selectedCategoria === cat ? 'active' : ''}"
        data-category="${escapeHtml(cat)}">
        ${escapeHtml(cat)}
      </button>
    `
    )
    .join('');

  container.querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectCategory(btn.getAttribute('data-category') || 'Todas');
    });
  });
}

function selectCategory(cat) {
  state.selectedCategoria = cat;
  renderCategories();
  renderServicesCatalog();
}

function onServiceSearchInput(val) {
  state.searchQuery = String(val || '');
  renderServicesCatalog();
}

function renderServicesCatalog() {
  const container = document.getElementById('servicesCatalogList');
  if (!container) return;
  const queryNorm = normalizeSearchText(state.searchQuery);

  const filtered = state.servicios.filter((s) => {
    const matchesCat =
      state.selectedCategoria === 'Todas' ||
      (s.categoria || 'General') === state.selectedCategoria;
    if (!matchesCat) return false;
    if (!queryNorm) return true;
    const hay = normalizeSearchText(`${s.categoria || ''} ${s.nombre} ${s.descripcion}`);
    return hay.includes(queryNorm);
  });

  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state">No encontramos servicios con ese filtro. Prueba otra categoría o palabra.</div>`;
    return;
  }

  container.innerHTML = filtered
    .map((srv) => {
      const reembolso80 = Math.round(srv.precio_cop * 0.8);
      const retencion20 = srv.precio_cop - reembolso80;
      const isSelected = Number(srv.id) === Number(state.selectedServicioId);
      return `
        <div class="service-item ${isSelected ? 'selected' : ''}" data-service-id="${srv.id}" onclick="chooseService(${srv.id}, { scrollToForm: true })">
          <span class="service-cat-tag">${escapeHtml(srv.categoria || 'General')}</span>
          <div class="service-top">
            <div class="service-name">${escapeHtml(srv.nombre)}</div>
            <div class="service-price">${formatCOP(srv.precio_cop)}</div>
          </div>
          <div class="service-desc">${escapeHtml(srv.descripcion)}</div>
          <div class="service-meta">
            <span>⏱️ ${srv.duracion_minutos} min</span>
            <span>•</span>
            <span>🔄 Reembolso 80%: <strong>${formatCOP(reembolso80)}</strong> (Ret. 20%: ${formatCOP(retencion20)})</span>
          </div>
          <div class="service-cta-row">
            <span class="service-cta-pill">${isSelected ? '✅ Seleccionado · Elegir hora' : 'Elegir y Agendar →'}</span>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderServiceSelect() {
  const select = document.getElementById('selectServicio');
  if (!select) return;
  select.innerHTML = state.servicios
    .map(
      (srv) => `
      <option value="${srv.id}" ${Number(srv.id) === Number(state.selectedServicioId) ? 'selected' : ''}>
        [${escapeHtml(srv.categoria || 'General')}] ${escapeHtml(srv.nombre)} — ${formatCOP(srv.precio_cop)} (${srv.duracion_minutos} min)
      </option>
    `
    )
    .join('');
}

function updateSelectedServiceIndicators() {
  const srv = state.servicios.find((s) => Number(s.id) === Number(state.selectedServicioId));
  const banner = document.getElementById('selectedServiceSummary');
  if (banner && srv) {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div>
        <div style="font-size:0.68rem; text-transform:uppercase; font-weight:800; color:var(--neutral-500);">Tratamiento listo para agendar</div>
        <strong>${escapeHtml(srv.nombre)}</strong> · ⏱️ ${srv.duracion_minutos} min
      </div>
      <strong style="font-size:1rem; white-space:nowrap;">${formatCOP(srv.precio_cop)}</strong>
    `;
  }
  updateMobileSelectedBar();
}

function updateMobileSelectedBar() {
  const srv = state.servicios.find((s) => Number(s.id) === Number(state.selectedServicioId));
  const nameEl = document.getElementById('msbServiceName');
  if (nameEl && srv) {
    nameEl.textContent = `${srv.nombre} · ${formatCOP(srv.precio_cop)}`;
  }
}

function syncSelectedCardClassesInDom(selectedId) {
  const cards = document.querySelectorAll('#servicesCatalogList .service-item');
  cards.forEach((card) => {
    const isSel = Number(card.getAttribute('data-service-id')) === Number(selectedId);
    card.classList.toggle('selected', isSel);
    const pill = card.querySelector('.service-cta-pill');
    if (pill) {
      pill.textContent = isSel ? '✅ Seleccionado · Elegir hora' : 'Elegir y Agendar →';
    }
  });
}

async function chooseService(id, options = {}) {
  state.selectedServicioId = Number(id);
  const selectEl = document.getElementById('selectServicio');
  if (selectEl) selectEl.value = String(id);

  // Actualizar solo clases en el DOM (SIN destruir ni re-animar las 21 tarjetas)
  syncSelectedCardClassesInDom(state.selectedServicioId);
  updateSelectedServiceIndicators();
  updateFinancialBreakdown();

  const banner = document.getElementById('selectedServiceSummary');
  if (banner) {
    banner.classList.remove('pulse-highlight');
    void banner.offsetWidth;
    banner.classList.add('pulse-highlight');
  }

  // En móvil/tablet llevar directo al formulario de fecha y turno al tocar un servicio
  if (options.scrollToForm && window.innerWidth <= 960) {
    scrollToBookingForm();
  }

  // Recalcular horarios al instante desde caché (0 ms) o consultar si la fecha no está en caché
  await loadAvailableSlots({ forceRefresh: false });
}

async function onServiceSelectChange() {
  const val = Number(document.getElementById('selectServicio').value);
  await chooseService(val, { scrollToForm: false });
}

function selectBookingPaymentMethod(method) {
  const normalized = String(method || 'BOLD').toUpperCase();
  state.selectedPaymentMethod = normalized;
  const hidden = document.getElementById('selectPasarela');
  if (hidden) hidden.value = normalized;

  document.querySelectorAll('#paymentModeGrid .payment-mode-card').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.method === normalized);
  });

  const isCash = normalized === 'EFECTIVO';
  document.getElementById('breakdownOnlineSection')?.classList.toggle('hidden', isCash);
  document.getElementById('breakdownCashSection')?.classList.toggle('hidden', !isCash);

  const submitBtn = document.getElementById('btnSubmitBooking');
  if (submitBtn && !submitBtn.disabled) {
    submitBtn.innerHTML = isCash
      ? '<span>💵 Solicitar Reserva con Pago en Efectivo</span>'
      : '<span>💳 Confirmar Turno e Ir Directo al Pago</span>';
  }
}

function updateFinancialBreakdown() {
  const srv = state.servicios.find((s) => Number(s.id) === Number(state.selectedServicioId));
  const precio = srv ? srv.precio_cop : 0;
  const reembolso80 = Math.round(precio * 0.8);
  const retencion20 = precio - reembolso80;

  const elTotal = document.getElementById('lblTotal100');
  const elRet = document.getElementById('lblRetencion20');
  const elReemb = document.getElementById('lblReembolso80');
  const elCash = document.getElementById('lblCashTotal');

  if (elTotal) elTotal.textContent = formatCOP(precio);
  if (elRet) elRet.textContent = formatCOP(retencion20);
  if (elReemb) elReemb.textContent = formatCOP(reembolso80);
  if (elCash) elCash.textContent = formatCOP(precio);
}

function computeSlotsLocally(fechaYmd, duracionMinutos, busyBlocks, scheduleCfg) {
  const todayBogota = getTodayBogotaYmd();
  if (fechaYmd < todayBogota) return [];
  const safeDur = Math.max(15, Number(duracionMinutos) || 60);
  const nowMs = Date.now();
  const minStartMs = fechaYmd === todayBogota ? nowMs + 15 * 60 * 1000 : 0;

  const cfg = scheduleCfg || state.scheduleConfig || {};
  const openMin = parseHhmmToMinLocal(cfg.open_hhmm, 8 * 60);
  const closeMin = parseHhmmToMinLocal(cfg.close_hhmm, 18 * 60);
  const lastStartMin = Math.min(closeMin, parseHhmmToMinLocal(cfg.last_start_hhmm, 17 * 60));

  const intervals = (busyBlocks || [])
    .map((b) => ({
      start: new Date(b.fecha_hora_inicio).getTime(),
      end: new Date(b.fecha_hora_fin).getTime(),
    }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end));

  const slots = [];
  for (let mins = openMin; mins <= lastStartMin && mins + safeDur <= closeMin; mins += 30) {
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    const slotStartMs = new Date(`${fechaYmd}T${hh}:${mm}:00-05:00`).getTime();
    if (!Number.isFinite(slotStartMs)) continue;
    if (minStartMs && slotStartMs < minStartMs) continue;
    const slotEndMs = slotStartMs + safeDur * 60 * 1000;
    const clash = intervals.some((b) => slotStartMs < b.end && b.start < slotEndMs);
    if (!clash) slots.push(`${hh}:${mm}`);
  }
  return slots;
}

function renderTimeSlots(horarios) {
  const slotsContainer = document.getElementById('slotsContainer');
  if (!slotsContainer) return;

  if (!horarios || horarios.length === 0) {
    slotsContainer.innerHTML = `<div class="empty-state">No hay turnos libres para esta fecha con esta duración. Prueba seleccionando otro día.</div>`;
    return;
  }

  slotsContainer.innerHTML = horarios
    .map(
      (hhmm) => `
      <button type="button" class="slot-btn ${state.selectedHora === hhmm ? 'selected' : ''}"
        onclick="selectTimeSlot('${escapeHtml(hhmm)}')">
        ${escapeHtml(hhmm)}
      </button>
    `
    )
    .join('');
}

async function loadAvailableSlots(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const fecha = document.getElementById('inputFecha')?.value || state.selectedFecha;
  state.selectedFecha = fecha;
  state.selectedHora = '';
  const hiddenHora = document.getElementById('inputHoraSeleccionada');
  if (hiddenHora) hiddenHora.value = '';

  const slotsContainer = document.getElementById('slotsContainer');
  if (!slotsContainer) return;

  if (!fecha || !state.selectedServicioId) {
    slotsContainer.innerHTML = `<div class="empty-state">Selecciona un servicio y una fecha.</div>`;
    return;
  }

  const srv = state.servicios.find((s) => Number(s.id) === Number(state.selectedServicioId));
  const duracionMin = srv?.duracion_minutos || 60;

  // Caché instantánea (0 ms) al cambiar de servicio en la misma fecha
  const cached = state.availabilityCache.get(fecha);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < AVAILABILITY_CACHE_TTL_MS) {
    const localSlots = computeSlotsLocally(fecha, duracionMin, cached.busyBlocks, cached.scheduleConfig);
    renderTimeSlots(localSlots);
    return;
  }

  // Cancelar cualquier consulta anterior en vuelo para evitar cuelgues o respuestas cruzadas
  if (state.slotsAbortController) {
    state.slotsAbortController.abort();
  }
  const controller = new AbortController();
  state.slotsAbortController = controller;

  slotsContainer.innerHTML = `<div class="loading-box">Consultando horarios disponibles...</div>`;

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/disponibilidad?fecha=${encodeURIComponent(fecha)}&servicio_id=${encodeURIComponent(state.selectedServicioId)}`,
      { signal: controller.signal },
      8500
    );

    if (controller.signal.aborted) return;

    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Error consultando agenda (HTTP ${res.status})`);
    }

    if (data.horario_config) {
      state.scheduleConfig = data.horario_config;
    }

    state.availabilityCache.set(fecha, {
      fetchedAt: Date.now(),
      busyBlocks: Array.isArray(data.bloques_ocupados) ? data.bloques_ocupados : [],
      scheduleConfig: data.horario_config || state.scheduleConfig,
    });

    renderTimeSlots(data.horarios_disponibles || []);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    slotsContainer.innerHTML = `
      <div class="alert-error" style="grid-column: 1 / -1;">
        No pudimos consultar los horarios (${escapeHtml(err.message)}).
        <div style="margin-top:0.5rem;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="loadAvailableSlots({ forceRefresh: true })">🔄 Reintentar</button>
        </div>
      </div>
    `;
  }
}

function selectTimeSlot(hhmm) {
  state.selectedHora = hhmm;
  document.getElementById('inputHoraSeleccionada').value = hhmm;
  document.querySelectorAll('#slotsContainer .slot-btn').forEach((btn) => {
    btn.classList.toggle('selected', btn.textContent.trim() === hhmm);
  });
  const stepHorario = document.getElementById('stepPillHorario');
  if (stepHorario) stepHorario.classList.add('active');
}

async function handleBookingSubmit(event) {
  event.preventDefault();
  const resultBox = document.getElementById('bookingResultBox');
  const submitBtn = document.getElementById('btnSubmitBooking');

  if (!state.selectedHora) {
    alert('Por favor selecciona un horario disponible para tu reserva.');
    return;
  }

  const nombre = document.getElementById('inputNombre').value.trim();
  const telefono = document.getElementById('inputTelefono').value.trim();
  const fecha = document.getElementById('inputFecha').value;
  const metodoPago = (document.getElementById('selectPasarela')?.value || state.selectedPaymentMethod || 'BOLD').toUpperCase();
  const isCash = metodoPago === 'EFECTIVO';
  const fechaHoraInicio = `${fecha}T${state.selectedHora}:00-05:00`;

  submitBtn.disabled = true;
  submitBtn.textContent = isCash
    ? 'Enviando solicitud de efectivo a nuestra especialista...'
    : 'Conectando con la pasarela de pago...';
  resultBox.classList.add('hidden');

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/reservas`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cliente_nombre: nombre,
          cliente_telefono: telefono,
          servicio_id: Number(state.selectedServicioId),
          fecha_hora_inicio: fechaHoraInicio,
          metodo_pago: metodoPago,
        }),
      },
      12000
    );

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo crear la reserva.');
    }

    // Invalidar caché del día para futuras consultas
    state.availabilityCache.delete(fecha);

    const cita = data.cita;
    const manageUrl = data.cita_manage_url;
    const token = data.cita_access_token;
    const stepPago = document.getElementById('stepPillPago');
    if (stepPago) stepPago.classList.add('active');

    try {
      localStorage.setItem('superlook_last_ticket_url', manageUrl);
    } catch {}

    // FLUJO 1: SOLICITUD DE PAGO EN EFECTIVO (ESPERA APROBACIÓN DE MAMÁ)
    if (data.requiere_aprobacion || data.gateway === 'EFECTIVO') {
      resultBox.classList.remove('hidden');
      resultBox.innerHTML = `
        <h3 style="margin-bottom:0.4rem">💵 ¡Solicitud de Pago en Efectivo Enviada! (${escapeHtml(data.codigo_solicitud || cita.wompi_reference)})</h3>
        <p style="margin-bottom:0.65rem">${escapeHtml(data.mensaje || 'Tu solicitud fue enviada a nuestra especialista. Apenas la acepte te confirmaremos por WhatsApp.')}</p>
        <div style="margin-bottom:0.75rem; font-size:0.83rem;">
          <div>• <strong>Servicio:</strong> ${escapeHtml(cita.servicio_nombre)}</div>
          <div>• <strong>Fecha/Hora:</strong> ${escapeHtml(formatDateTimeLocal(cita.fecha_hora_inicio))}</div>
          <div>• <strong>Valor a pagar en efectivo:</strong> ${formatCOP(cita.monto_total)}</div>
          <div>• <strong>Estado:</strong> <span class="status-badge status-PENDIENTE_APROBACION">⏳ Pendiente de aprobación</span></div>
        </div>
        <div style="display:flex; gap:0.6rem; flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" onclick="openPrivateCitaView('${escapeHtml(cita.id)}', '${escapeHtml(token)}')">
            🎟️ Ver Estado de Mi Solicitud
          </button>
        </div>
      `;
      resultBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      loadAvailableSlots({ forceRefresh: true }).catch(() => {});
      return;
    }

    // FLUJO 2: PAGO EN LÍNEA DIRECTO DESDE LA WEB (REDIRECCIÓN INMEDIATA SIN ESPERAR NADA)
    const gatewayLabel = data.gateway === 'WOMPI' ? 'Wompi' : 'Bold';
    const hasPaymentLink = Boolean(data.payment_link && data.payment_link.startsWith('https://'));

    resultBox.classList.remove('hidden');
    resultBox.innerHTML = `
      <h3 style="margin-bottom:0.4rem">🚀 Redirigiendo directo a ${escapeHtml(gatewayLabel)}...</h3>
      <p style="margin-bottom:0.65rem">Tu turno ha sido bloqueado por <strong>20 minutos</strong>. Si no abre automáticamente en 1 segundo, toca el botón de abajo:</p>
      <div style="margin-bottom:0.75rem; font-size:0.83rem;">
        <div>• <strong>Servicio:</strong> ${escapeHtml(cita.servicio_nombre)}</div>
        <div>• <strong>Fecha/Hora:</strong> ${escapeHtml(formatDateTimeLocal(cita.fecha_hora_inicio))}</div>
        <div>• <strong>Total a pagar (100%):</strong> ${formatCOP(cita.monto_total)}</div>
      </div>
      <div style="display:flex; gap:0.6rem; flex-wrap:wrap;">
        <a href="${escapeHtml(data.payment_link)}" class="btn btn-primary btn-animated">
          💳 Pagar Ahora en ${escapeHtml(gatewayLabel)} (${formatCOP(cita.monto_total)})
        </a>
        <button type="button" class="btn btn-secondary" onclick="openPrivateCitaView('${escapeHtml(cita.id)}', '${escapeHtml(token)}')">
          🎟️ Ver Mi Ticket
        </button>
      </div>
    `;
    resultBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    if (hasPaymentLink) {
      setTimeout(() => {
        window.location.assign(data.payment_link);
      }, 150);
    }
  } catch (err) {
    resultBox.classList.remove('hidden');
    resultBox.innerHTML = `<div class="alert-error">${escapeHtml(err.message)}</div>`;
  } finally {
    submitBtn.disabled = false;
    selectBookingPaymentMethod(state.selectedPaymentMethod);
  }
}

async function openPrivateCitaView(citaId, token) {
  document.getElementById('inputLookupCitaId').value = citaId;
  document.getElementById('inputLookupToken').value = token;
  switchView('micita');
  await fetchAndRenderPrivateCita(citaId, token);
}

// ============================================================================
// 3. VISTA PRIVADA DE CITA PARA CLIENTA (CON TOKEN HMAC)
// ============================================================================
async function handleManualCitaLookup(event) {
  event.preventDefault();
  const citaId = document.getElementById('inputLookupCitaId').value.trim();
  const token = document.getElementById('inputLookupToken').value.trim();
  await fetchAndRenderPrivateCita(citaId, token);
}

async function fetchAndRenderPrivateCita(citaId, token) {
  const container = document.getElementById('clientCitaDetailBox');
  container.innerHTML = `<div class="loading-box">Verificando token de seguridad y cargando tu reserva...</div>`;

  try {
    const res = await fetch(
      `${API_BASE}/api/citas/${encodeURIComponent(citaId)}?token=${encodeURIComponent(token)}`
    );
    const data = await res.json();

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo consultar la cita.');
    }

    const c = data.cita;
    const isPendingCash = c.estado === 'PENDIENTE_APROBACION' || Boolean(c.es_solicitud_efectivo);
    const canCancel =
      c.estado === 'CONFIRMADA' || c.estado === 'PENDIENTE_PAGO' || isPendingCash;
    const isPaidConfirmed =
      c.estado === 'CONFIRMADA' &&
      !String(c.wompi_transaction_id || '').startsWith('EFECTIVO_APROBADO') &&
      String(c.wompi_transaction_id || '') !== 'NOTION-MANUAL';

    const statusDisplay = isPendingCash ? '⏳ POR APROBAR (EFECTIVO)' : c.estado;

    container.innerHTML = `
      <div class="cita-card">
        <div class="admin-item-header">
          <div>
            <strong>Reserva #${escapeHtml(c.wompi_reference || c.id.slice(0, 8).toUpperCase())}</strong>
            <div style="font-size:0.78rem; color:#687082;">ID completo: <code>${escapeHtml(c.id)}</code></div>
          </div>
          <span class="status-badge status-${escapeHtml(isPendingCash ? 'PENDIENTE_APROBACION' : c.estado)}">${escapeHtml(statusDisplay)}</span>
        </div>

        <div style="margin: 0.75rem 0; font-size:0.88rem; display:grid; gap:0.35rem;">
          <div>👤 <strong>Clienta:</strong> ${escapeHtml(c.cliente_nombre)} (${escapeHtml(c.cliente_telefono)})</div>
          <div>💇‍♀️ <strong>Servicio:</strong> ${escapeHtml(c.servicio_nombre || 'Servicio')}</div>
          <div>🗓️ <strong>Fecha y Hora:</strong> ${escapeHtml(formatDateTimeLocal(c.fecha_hora_inicio))}</div>
          <div>💳 <strong>Medio de Pago:</strong> ${escapeHtml(c.metodo_pago || 'ONLINE')} · Ref: <code>${escapeHtml(c.wompi_reference || 'N/A')}</code></div>
        </div>

        ${
          isPendingCash
            ? `<div class="financial-breakdown">
                 <div class="breakdown-row">
                   <span>Valor a pagar en efectivo en tu cita:</span>
                   <strong>${formatCOP(c.monto_total)}</strong>
                 </div>
                 <div class="policy-micro-note">
                   ⏳ Tu solicitud de pago en efectivo está siendo revisada por nuestra especialista. Apenas la apruebe o responda te llegará confirmación por WhatsApp.
                 </div>
               </div>`
            : `<div class="financial-breakdown">
                 <div class="breakdown-row">
                   <span>Valor total del servicio (100%):</span>
                   <strong>${formatCOP(c.monto_total)}</strong>
                 </div>
                 <div class="breakdown-row">
                   <span>Retención administrativa del 20% por cancelación:</span>
                   <strong>${formatCOP(c.monto_retencion_20)}</strong>
                 </div>
                 <div class="breakdown-row highlight-refund">
                   <span>Monto exacto de reembolso del 80% por cancelación:</span>
                   <strong>${formatCOP(c.monto_reembolso_80)}</strong>
                 </div>
               </div>`
        }

        <p style="font-size:0.79rem; color:#687082; margin-bottom:0.85rem;">
          📌 ${escapeHtml(data.politica_cancelacion)}
        </p>

        ${
          canCancel
            ? `<button type="button" class="btn btn-danger btn-block" onclick="handleClientCancelCita('${escapeHtml(c.id)}', '${escapeHtml(token)}', ${c.monto_reembolso_80}, ${c.monto_retencion_20}, ${isPaidConfirmed ? 'true' : 'false'})">
                 ${
                   isPaidConfirmed
                     ? `⚠️ Cancelar Mi Reserva (Solicitar Reembolso del 80%: ${formatCOP(c.monto_reembolso_80)})`
                     : `⚠️ Cancelar Mi Solicitud / Reserva`
                 }
               </button>`
            : `<div class="empty-state">Esta reserva ya se encuentra en estado <strong>${escapeHtml(c.estado)}</strong>.</div>`
        }
      </div>
    `;
  } catch (err) {
    container.innerHTML = `<div class="alert-error">${escapeHtml(err.message)}</div>`;
  }
}

async function handleClientCancelCita(citaId, token, reembolso80, retencion20, isPaidConfirmed = true) {
  const promptText = isPaidConfirmed
    ? `¿Confirmas la cancelación de tu cita en Spa Superlook?\n\n` +
      `De acuerdo con nuestra política obligatoria:\n` +
      `• Se retiene el 20% (${formatCOP(retencion20)}) por gastos administrativos y reserva de agenda.\n` +
      `• Se registrará tu reembolso del 80% por valor de ${formatCOP(reembolso80)} y se notificará de inmediato a la administración.`
    : `¿Confirmas que deseas cancelar esta solicitud/reserva? El horario quedará liberado de inmediato.`;

  if (!confirm(promptText)) return;

  try {
    const res = await fetch(
      `${API_BASE}/api/citas/${encodeURIComponent(citaId)}/cancelar?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }
    );
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Error al cancelar la cita.');
    }

    alert(
      data.requiere_reembolso
        ? `Cita cancelada correctamente.\nEstado: ${data.nuevo_estado}\nMonto a reembolsar (80%): ${formatCOP(data.monto_reembolso_80)}`
        : `Solicitud/reserva cancelada correctamente. El horario quedó libre y limpio en la agenda.`
    );
    if (data.eliminada_de_agenda) {
      const container = document.getElementById('clientCitaDetailBox');
      if (container) {
        container.innerHTML = `
          <div class="cita-card">
            <div class="admin-item-header">
              <strong>Reserva Cancelada</strong>
              <span class="status-badge status-CANCELADA">CANCELADA</span>
            </div>
            <p style="margin-top:0.6rem; color:var(--neutral-700); font-size:0.9rem;">
              Tu solicitud/reserva fue cancelada y eliminada de la agenda para liberar el horario. Puedes agendar una nueva fecha cuando gustes 🌸.
            </p>
          </div>
        `;
      }
      return;
    }
    await fetchAndRenderPrivateCita(citaId, token);
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

// ============================================================================
// 4. PANEL ADMINISTRATIVO PROTEGIDO (MAMÁ)
// ============================================================================
async function checkAndLoadAdminPanel() {
  const loginCard = document.getElementById('adminLoginCard');
  const dashboardContent = document.getElementById('adminDashboardContent');

  try {
    const headers =
      state.adminToken && state.adminToken !== 'COOKIE_SESSION'
        ? { Authorization: `Bearer ${state.adminToken}` }
        : {};
    const res = await fetch(`${API_BASE}/api/admin/verify`, {
      credentials: 'same-origin',
      headers,
    });
    if (!res.ok) {
      throw new Error('Sesión expirada');
    }

    if (!state.adminToken) {
      state.adminToken = 'COOKIE_SESSION';
    }

    loginCard.classList.add('hidden');
    dashboardContent.classList.remove('hidden');
    if (window.innerWidth <= 768) {
      switchAdminSection('turnos');
    }
    await loadAdminData();
    startAdminChatPolling();
  } catch {
    stopAdminChatPolling();
    state.adminToken = '';
    sessionStorage.removeItem('superlook_admin_token');
    loginCard.classList.remove('hidden');
    dashboardContent.classList.add('hidden');
  }
}

function startAdminChatPolling() {
  stopAdminChatPolling();
  let tick = 0;
  state.chatPollingTimer = setInterval(() => {
    tick += 1;
    if (document.hidden || !state.adminToken) return;
    const adminVisible = !document.getElementById('viewAdmin')?.classList.contains('hidden');
    if (!adminVisible) return;
    const activeEl = document.activeElement;
    const isTypingInForm =
      activeEl &&
      (activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT');
    if (isTypingInForm) return;
    const isOnChatsTab =
      state.adminActiveSection === 'chats' || state.adminActiveSection === 'all';
    // En Chats refresca cada 10s; en otras pestañas cada 30s para ahorrar recursos
    if (isOnChatsTab || tick % 3 === 0) {
      loadAdminChats();
    }
  }, 10000);
}

function stopAdminChatPolling() {
  if (state.chatPollingTimer) {
    clearInterval(state.chatPollingTimer);
    state.chatPollingTimer = null;
  }
}

async function handleAdminLogin(event) {
  event.preventDefault();
  const pwd = document.getElementById('inputAdminPassword').value.trim();
  const rememberMe = Boolean(document.getElementById('inputAdminRemember')?.checked ?? true);
  const errBox = document.getElementById('adminLoginError');
  errBox.classList.add('hidden');

  try {
    const res = await fetch(`${API_BASE}/api/admin/login`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd, remember_me: rememberMe }),
    });
    const data = await res.json();

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Clave incorrecta');
    }

    state.adminToken = data.token || 'COOKIE_SESSION';
    if (data.token) {
      sessionStorage.setItem('superlook_admin_token', data.token);
    }
    document.getElementById('inputAdminPassword').value = '';
    await checkAndLoadAdminPanel();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
}

async function handleAdminLogout() {
  stopAdminChatPolling();
  try {
    await fetch(`${API_BASE}/api/admin/logout`, {
      method: 'POST',
      credentials: 'same-origin',
    });
  } catch {
    // Continuar cerrando sesión localmente
  }
  state.adminToken = '';
  state.lastAdminChatsHash = '';
  sessionStorage.removeItem('superlook_admin_token');
  const loginCard = document.getElementById('adminLoginCard');
  const dashboardContent = document.getElementById('adminDashboardContent');
  if (loginCard) loginCard.classList.remove('hidden');
  if (dashboardContent) dashboardContent.classList.add('hidden');
}

async function handleSendAdminWhatsAppGuide() {
  if (!state.adminToken) return;
  const btn = document.getElementById('btnSendAdminWppGuide');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Enviando a WhatsApp...';
  }

  try {
    const headers =
      state.adminToken && state.adminToken !== 'COOKIE_SESSION'
        ? { Authorization: `Bearer ${state.adminToken}` }
        : {};
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/whatsapp/enviar-guia`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers,
      },
      12000
    );

    if (!res.ok || !data.ok) {
      const botUrl = data.whatsapp_bot_link || 'https://wa.me/573124597896?text=MENU';
      const openNow = confirm(
        `⚠️ WhatsApp no entregó el mensaje automático (${data.error || 'ventana de 24h cerrada'}).\n\n` +
          `Esto pasa si Mamá no le ha escrito al bot (+57 312 459 7896) en las últimas 24 horas.\n\n` +
          `¿Quieres abrir el chat del Bot ahora mismo con la palabra "MENU" lista para enviar y recibir la guía fija al instante?`
      );
      if (openNow) {
        window.open(botUrl, '_blank', 'noopener');
      }
      return;
    }

    alert(
      `✅ ¡Listo! ${data.mensaje || 'Guía fija enviada al WhatsApp de Mamá.'}\n\n` +
        `📌 Dile a Mamá que mantenga presionado ese mensaje en WhatsApp y toque "Fijar" (y fije el chat arriba) para tener el Bot de Autorización y Consulta siempre presente.`
    );
  } catch (err) {
    alert(`Error enviando guía por WhatsApp: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '📲 Enviar Guía a mi WhatsApp';
    }
  }
}

async function loadAdminData() {
  if (!state.adminToken) return;

  try {
    const reqOpts = {
      credentials: 'same-origin',
      headers: getAdminAuthHeaders(),
    };
    const [citasRes, srvRes, gastosRes] = await Promise.all([
      fetch(`${API_BASE}/api/citas`, reqOpts),
      fetch(`${API_BASE}/api/admin/servicios`, reqOpts),
      fetch(`${API_BASE}/api/admin/gastos`, reqOpts).catch(() => null),
    ]);

    if (citasRes.status === 401 || srvRes.status === 401) {
      handleAdminLogout();
      return;
    }

    const citasData = await citasRes.json();
    const srvData = await srvRes.json();
    const gastosData = gastosRes && gastosRes.ok ? await gastosRes.json().catch(() => ({})) : {};

    state.adminCitas = citasData.citas || [];
    state.adminServicios = srvData.servicios || [];
    state.adminExpenses = Array.isArray(gastosData.gastos) ? gastosData.gastos : [];

    initAdminCalendarDefaults();
    initExpenseFormDefaults();

    renderAdminKpis();
    renderAdminPaymentBreakdown();
    renderAdminCalendar();
    renderAdminExpenses();
    renderAdminCashRequests();
    populateManualServiceDropdown();
    initOcrMonthDefault();
    renderAdminTurnosPorJornada();
    renderAdminCitas();
    renderAdminServices();
    updateAdminSearchMatchesBar();

    const secondaryTasks = [
      loadAdminNotionStatus(),
      loadAdminScheduleConfig(),
      loadAdminChats(),
      loadAdminQuotes(),
    ];
    if (!isAdminStandalonePage()) {
      secondaryTasks.push(loadPublicServices());
    }
    await Promise.all(secondaryTasks);

    // Re-aplicar sección organizada (Resumen muestra Calendario + Turnos + alertas pendientes si existen)
    switchAdminSection(state.adminActiveSection || 'inicio');
    updateAdminSearchMatchesBar();
  } catch (err) {
    console.error('Error cargando datos admin:', err);
  }
}

function updateNotionButtonState() {
  const btn = document.getElementById('btnSyncNotion');
  if (btn) {
    btn.title = state.notionConfigured
      ? 'Notion conectado: sincroniza citas manuales de Mamá y agenda Superlook'
      : 'Conecta tu cuenta de Notion en la pestaña Notion del panel';
  }
}

async function loadAdminNotionStatus() {
  if (!state.adminToken) return;
  const badge = document.getElementById('notionConnectionBadge');
  const summaryEl = document.getElementById('notionStatusSummary');
  const dotEl = document.getElementById('adminNotionStatusDot');
  const disconnectBtn = document.getElementById('btnDisconnectNotion');

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/notion/status`,
      {
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      },
      7000
    );
    if (!res.ok || !data.ok) return;

    state.notionConfigured = Boolean(data.connected);
    updateNotionButtonState();

    if (badge) {
      badge.className = `status-badge ${data.connected ? (data.last_error ? 'status-PENDIENTE_PAGO' : 'status-CONFIRMADA') : 'status-PENDIENTE_PAGO'}`;
      badge.textContent = data.connected
        ? data.last_error
          ? '⚠️ Conectado con aviso'
          : '✅ Conectado'
        : '⚠️ Sin conectar';
    }
    if (dotEl) {
      dotEl.textContent = data.connected ? (data.last_error ? '⚠️' : '✅') : '⚠️';
    }
    if (disconnectBtn) {
      disconnectBtn.classList.toggle('hidden', data.source !== 'db');
    }
    if (summaryEl) {
      if (data.connected) {
        const lastSyncStr = data.last_pull_at
          ? formatDateTimeLocal(new Date(data.last_pull_at).toISOString())
          : 'Aún sin sincronización manual';
        const errHtml = data.last_error
          ? `<div class="alert-error" style="margin-top:0.45rem; font-size:0.78rem;">⚠️ <strong>Último aviso de Notion:</strong> ${escapeHtml(data.last_error)}<br/>Revisa que la integración tenga permiso en tu base de datos (<code>••• → Connections</code>) y toca <strong>🔄 Sincronizar Agenda Ahora</strong>.</div>`
          : '';
        summaryEl.innerHTML = `
          <div>✅ <strong>Agenda conectada a Notion</strong> (ID: <code>${escapeHtml(data.database_id_masked || 'Configurado')}</code> · Origen: ${data.source === 'db' ? 'Panel Mamá' : 'Vercel Env'})</div>
          <div style="font-size:0.78rem; color:var(--neutral-500); margin-top:0.2rem;">
            Citas activas enlazadas: <strong>${Number(data.synced_count || 0)}</strong> · Última sincronización: <strong>${escapeHtml(lastSyncStr)}</strong>
          </div>
          ${errHtml}
        `;
      } else {
        summaryEl.innerHTML = `
          <div>⚠️ <strong>Aún no has conectado la cuenta de Notion de Mamá.</strong></div>
          <div style="font-size:0.79rem; color:var(--neutral-500); margin-top:0.2rem;">
            Pega abajo el Token de Integración y el enlace de tu base de datos <code>Agenda Spa Superlook</code> para activarla al instante (sin tocar Vercel).
          </div>
        `;
      }
    }
  } catch (err) {
    console.error('Error consultando estado de Notion:', err);
  }
}

async function handleAdminNotionConnect(event) {
  event.preventDefault();
  if (!state.adminToken) return;
  const tokenInput = document.getElementById('inputNotionToken');
  const dbInput = document.getElementById('inputNotionDatabase');
  const btn = document.getElementById('btnConnectNotion');

  const token = (tokenInput?.value || '').trim();
  const database_input = (dbInput?.value || '').trim();

  if (!token && !state.notionConfigured) {
    alert('Ingresa el Token de Integración de Notion (empieza por ntn_ o secret_).');
    tokenInput?.focus();
    return;
  }
  if (!database_input && !state.notionConfigured) {
    alert('Pega el enlace completo o ID de tu base de datos de Notion.');
    dbInput?.focus();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Conectando, creando columnas y sincronizando...';
  }

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/notion/connect`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ token, database_input }),
      },
      18000
    );

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo conectar con Notion.');
    }

    if (tokenInput) tokenInput.value = '';
    if (dbInput) dbInput.value = '';
    state.notionConfigured = true;
    const s = data.summary || {};
    alert(
      `✅ ¡Notion conectado con éxito (${data.database_title || 'Agenda Spa Superlook'})!\n\n` +
        `• Columnas para Notion Calendar verificadas automáticamente\n` +
        `• Citas enviadas a Notion: ${s.pushed || 0}\n` +
        `• Citas manuales traídas desde Notion: ${s.pulledCreated || 0}`
    );
    await loadAdminData();
  } catch (err) {
    alert(`Error conectando Notion: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔗 Conectar, Crear Columnas y Sincronizar Notion';
    }
  }
}

async function handleAdminNotionDisconnect() {
  if (!state.adminToken) return;
  if (!confirm('¿Deseas desconectar la cuenta de Notion guardada en el Panel de Mamá?')) return;
  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/notion/connect`,
      {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      },
      8000
    );
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo desconectar Notion.');
    }
    alert('Notion desconectado correctamente.');
    await loadAdminNotionStatus();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

async function handleAdminNotionSync() {
  if (!state.adminToken) return;
  if (!state.notionConfigured) {
    switchAdminSection('notion');
    document.getElementById('adminSecNotion')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    document.getElementById('inputNotionToken')?.focus();
    alert('Primero pega tu Token y enlace de la base de datos de Notion aquí abajo para conectarla.');
    return;
  }

  const btn = document.getElementById('btnSyncNotion');
  const btnCard = document.getElementById('btnSyncNotionCard');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Sincronizando...';
  }
  if (btnCard) {
    btnCard.disabled = true;
    btnCard.textContent = '⏳ Sincronizando...';
  }

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/notion/sync`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      },
      18000
    );

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo sincronizar con Notion.');
    }
    const s = data.summary || {};
    state.notionConfigured = true;
    alert(
      `✅ Sincronización con Notion completada:\n` +
        `• Citas enviadas/actualizadas en Notion: ${s.pushed || 0}\n` +
        `• Citas manuales traídas desde Notion: ${s.pulledCreated || 0}\n` +
        `• Cambios/reagendamientos sincronizados: ${s.pulledUpdated || 0}\n` +
        `• Efectivo aprobado desde Notion: ${s.pulledApprovedCash || 0}`
    );
    await loadAdminData();
  } catch (err) {
    alert(`Notion: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🗓️ Sincronizar Notion';
    }
    if (btnCard) {
      btnCard.disabled = false;
      btnCard.textContent = '🔄 Sincronizar Agenda Ahora';
    }
  }
}

function renderAdminCashRequests() {
  const container = document.getElementById('adminCashRequestsContainer');
  const badge = document.getElementById('adminCashPendingBadge');
  if (!container) return;

  const allPendingCash = state.adminCitas.filter(
    (c) => c.estado === 'PENDIENTE_APROBACION' || Boolean(c.es_solicitud_efectivo)
  );
  if (badge) {
    badge.textContent = allPendingCash.length > 0 ? `(${allPendingCash.length})` : '';
  }

  const pendingCash = allPendingCash.filter((c) => matchesCitaSearch(c));

  if (pendingCash.length === 0) {
    container.innerHTML = `<div class="empty-state">${
      state.adminSearchQuery
        ? 'No hay solicitudes en efectivo que coincidan con tu búsqueda.'
        : 'No hay solicitudes de pago en efectivo pendientes por aprobar.'
    }</div>`;
    return;
  }

  container.innerHTML = pendingCash
    .map((c) => {
      const code = escapeHtml(c.wompi_reference || c.id.slice(0, 8).toUpperCase());
      const waPhone = String(c.cliente_telefono || '').replace(/\D/g, '');
      const waLink =
        waPhone && waPhone !== '0000000000'
          ? `https://wa.me/${waPhone.startsWith('57') ? waPhone : '57' + waPhone}`
          : '';
      return `
        <div class="admin-item">
          <div class="admin-item-header">
            <div>
              <strong>${code} · ${escapeHtml(c.cliente_nombre)}</strong>
              ${waLink ? ` <a href="${escapeHtml(waLink)}" target="_blank" rel="noopener" style="color:#157347;font-weight:700;text-decoration:none;">(📲 ${escapeHtml(c.cliente_telefono)})</a>` : ''}
            </div>
            <span class="status-badge status-PENDIENTE_APROBACION">⏳ POR APROBAR (EFECTIVO)</span>
          </div>
          <div>💇‍♀️ <strong>${escapeHtml(c.servicio_nombre || 'Servicio')}</strong> · 🗓️ ${escapeHtml(formatDateTimeLocal(c.fecha_hora_inicio))}</div>
          <div style="margin-top:0.2rem;">💵 Valor a cobrar en efectivo: <strong>${formatCOP(c.monto_total)}</strong></div>
          <div class="admin-item-actions">
            <button type="button" class="btn btn-success btn-sm" onclick="handleAdminCashDecision('${escapeHtml(c.id)}', 'APROBAR')">✅ Aceptar Pago en Efectivo</button>
            <button type="button" class="btn btn-danger-outline btn-sm" onclick="handleAdminCashDecision('${escapeHtml(c.id)}', 'RECHAZAR')">❌ Rechazar y Liberar Turno</button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function handleAdminCashDecision(citaId, decision) {
  let motivo = '';
  if (decision === 'RECHAZAR') {
    const input = prompt('¿Motivo opcional para avisar a la clienta? (Déjalo vacío para mensaje estándar):', '');
    if (input === null) return;
    motivo = input.trim();
  } else {
    if (!confirm('¿Aceptar esta reserva con pago en efectivo? Se confirmará el turno, se avisará a la clienta por WhatsApp y se actualizará Notion.')) {
      return;
    }
  }

  const endpoint =
    decision === 'APROBAR'
      ? `${API_BASE}/api/citas/${encodeURIComponent(citaId)}/aprobar-efectivo`
      : `${API_BASE}/api/citas/${encodeURIComponent(citaId)}/rechazar-efectivo`;

  try {
    const { res, data } = await fetchJsonSafe(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(decision === 'RECHAZAR' ? { motivo } : {}),
    });
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo procesar la solicitud.');
    }
    alert(
      decision === 'APROBAR'
        ? '✅ Solicitud en efectivo aceptada. Ya avisamos a la clienta y actualizamos Notion.'
        : '❌ Solicitud rechazada y horario liberado.'
    );
    await loadAdminData();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

// ============================================================================
// 4A. COTIZACIONES DE FOTOS / DISEÑOS PARA APROBAR O AJUSTAR PRECIO (MAMÁ)
// ============================================================================
async function loadAdminQuotes() {
  if (!state.adminToken) return;
  try {
    const res = await fetch(`${API_BASE}/api/admin/cotizaciones`, {
      credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
    });
    if (!res.ok) return;
    const data = await res.json();
    state.adminQuotes = data.cotizaciones || [];
    renderAdminQuotes();
  } catch (err) {
    console.error('Error cargando cotizaciones:', err);
  }
}

function renderAdminQuotes() {
  const container = document.getElementById('adminQuotesContainer');
  const badge = document.getElementById('adminQuotesPendingBadge');
  if (!container) return;

  const pendingCount = state.adminQuotes.filter((q) => q.estado === 'PENDIENTE').length;
  if (badge) {
    badge.textContent = pendingCount > 0 ? `(${pendingCount})` : '';
  }

  populateManualApprovedQuotesDropdown();

  const qNorm = normalizeSearchText(state.adminSearchQuery);
  const filteredQuotes = state.adminQuotes.filter((qt) =>
    matchesTextQuery(qNorm, [
      qt.code,
      qt.cliente_nombre,
      qt.cliente_telefono,
      qt.categoria,
      qt.mantenimiento_para,
      qt.descripcion_diseno,
      qt.servicio_nombre,
    ])
  );

  if (filteredQuotes.length === 0) {
    container.innerHTML = `<div class="empty-state">${
      state.adminSearchQuery
        ? 'No hay cotizaciones que coincidan con tu búsqueda.'
        : 'Aún no hay cotizaciones registradas. Cuando una clienta envíe una foto o pida cotizar un diseño o mantenimiento, aparecerá aquí y en tu WhatsApp personal.'
    }</div>`;
    return;
  }

  container.innerHTML = filteredQuotes
    .slice(0, 20)
    .map((q) => {
      const safeCode = escapeHtml(q.code);
      const isPending = q.estado === 'PENDIENTE';
      const isApproved = q.estado === 'APROBADA';
      const isMaint =
        Boolean(q.mantenimiento_para) ||
        String(q.categoria || '').toLowerCase().includes('mantenimiento');
      const defaultPrice = q.precio_aprobado_cop || q.estimado_cop || '';
      const statusBadgeCls =
        q.estado === 'APROBADA'
          ? 'status-CONFIRMADA'
          : q.estado === 'RECHAZADA'
            ? 'status-CANCELADA'
            : 'status-PENDIENTE_PAGO';

      const showServiceSuffix =
        q.servicio_nombre &&
        q.servicio_nombre.toLowerCase() !== String(q.categoria || '').toLowerCase();

      return `
        <div class="admin-item">
          <div class="admin-item-header">
            <div>
              <strong>${safeCode} · ${escapeHtml(q.cliente_nombre)}</strong>
              <span style="font-size:0.78rem; color:#667085;"> (+${escapeHtml(q.cliente_telefono || 'Sin tel')})</span>
            </div>
            <span class="status-badge ${statusBadgeCls}">${escapeHtml(q.estado)}</span>
          </div>
          <div style="font-size:0.84rem; margin-top:0.25rem;">
            <strong>${isMaint ? '🛠️ ' : ''}${escapeHtml(q.categoria)}</strong>${showServiceSuffix ? ` · ${escapeHtml(q.servicio_nombre)}` : ''} ${q.media_id ? '· 📸 Con foto en WhatsApp' : ''}
          </div>
          ${
            q.mantenimiento_para
              ? `<div style="font-size:0.82rem; color:var(--pink-700); font-weight:700; margin-top:0.2rem;">🔧 Mantenimiento para: ${escapeHtml(q.mantenimiento_para)}</div>`
              : ''
          }
          <div style="font-size:0.82rem; color:#383e4c; margin-top:0.2rem;">${escapeHtml(q.descripcion_diseno)}</div>
          ${q.analisis_ia ? `<div style="font-size:0.78rem; color:#667085; margin-top:0.15rem;">🤖 IA: ${escapeHtml(q.analisis_ia)}</div>` : ''}
          <div style="font-size:0.78rem; margin-top:0.25rem; color:#505868;">
            ${
              q.estimado_cop
                ? `Sugerido Bot: <strong>${formatCOP(q.estimado_cop)}</strong>`
                : `Valoración: <strong>${escapeHtml(isMaint ? 'Valor del mantenimiento a definir por Mamá' : q.estimado_rango || 'A valorar')}</strong>`
            }
            ${q.precio_aprobado_cop ? ` · Aprobado Mamá: <strong style="color:#16794b;">${formatCOP(q.precio_aprobado_cop)}</strong>` : ''}
            ${q.fecha_tentativa ? ` · 🗓️ ${escapeHtml(q.fecha_tentativa)}` : ''}
          </div>
          ${
            isPending
              ? `
                <div class="form-row" style="margin-top:0.55rem; gap:0.5rem;">
                  <input type="number" id="quotePrice_${safeCode}" class="form-control" min="5000" step="1000" value="${escapeHtml(defaultPrice)}" placeholder="${isMaint ? 'Valor del mantenimiento COP (ej: 50000)' : 'Precio exacto COP (ej: 85000)'}" />
                  <input type="text" id="quoteNote_${safeCode}" class="form-control" placeholder="Nota opcional (ej: incluye retiro)" />
                </div>
                <div class="admin-item-actions" style="margin-top:0.5rem;">
                  <button type="button" class="btn btn-success btn-sm" onclick="handleResolveQuote('${safeCode}', 'PRECIO')">✅ Aprobar Precio y Avisar Clienta</button>
                  <button type="button" class="btn btn-danger-outline btn-sm" onclick="handleResolveQuote('${safeCode}', 'RECHAZAR')">❌ Rechazar</button>
                </div>
              `
              : `
                ${q.nota_mama ? `<div style="font-size:0.77rem; color:#667085; margin-top:0.25rem;">💬 Nota: ${escapeHtml(q.nota_mama)}</div>` : ''}
                ${
                  isApproved && q.precio_aprobado_cop
                    ? `
                      <div class="admin-item-actions" style="margin-top:0.45rem;">
                        <button type="button" class="btn btn-primary btn-sm" onclick="prefillManualBookingFromQuote('${safeCode}')">
                          📅 Agendar Cita Manual con este Valor (${formatCOP(q.precio_aprobado_cop)})
                        </button>
                      </div>
                    `
                    : ''
                }
              `
          }
        </div>
      `;
    })
    .join('');
}

async function handleResolveQuote(code, action) {
  const priceInput = document.getElementById(`quotePrice_${code}`);
  const noteInput = document.getElementById(`quoteNote_${code}`);
  const precio = priceInput ? Number(priceInput.value) : 0;
  const nota = noteInput ? noteInput.value.trim() : '';

  if (action !== 'RECHAZAR' && (!precio || precio < 5000)) {
    alert('Ingresa un valor válido en pesos colombianos (ej. 85000).');
    return;
  }

  const confirmMsg =
    action === 'RECHAZAR'
      ? `¿Rechazar la cotización ${code} y avisar amablemente a la clienta?`
      : `¿Aprobar ${code} por ${formatCOP(precio)} y enviarle el precio oficial a la clienta por WhatsApp?`;
  if (!confirm(confirmMsg)) return;

  try {
    const res = await fetch(`${API_BASE}/api/admin/cotizaciones/${encodeURIComponent(code)}/resolver`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action,
        precio_aprobado_cop: action === 'RECHAZAR' ? undefined : precio,
        nota_mama: nota || undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo procesar la cotización.');
    }
    alert(
      action === 'RECHAZAR'
        ? `Cotización ${code} rechazada y clienta notificada.`
        : `✅ Cotización ${code} aprobada por ${formatCOP(precio)}. Ya avisamos a la clienta por WhatsApp!`
    );
    await Promise.all([loadAdminQuotes(), loadAdminChats(true)]);
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

// ============================================================================
// 4B. BANDEJA DE CHATS EN VIVO WHATSAPP BUSINESS (+57 312 4597896)
// ============================================================================
async function loadAdminChats(forceRender = false) {
  if (!state.adminToken) return;
  try {
    const res = await fetch(`${API_BASE}/api/admin/chats`, {
      credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
    });
    if (!res.ok) return;
    const data = await res.json();
    const incomingChats = data.chats || [];
    const nextHash = JSON.stringify(incomingChats);

    // Evitar re-renderizar si no hay mensajes nuevos (así el scroll nunca brinca mientras lees)
    if (!forceRender && nextHash === state.lastAdminChatsHash) {
      return;
    }

    state.lastAdminChatsHash = nextHash;
    state.adminChats = incomingChats;
    renderAdminChats();
  } catch (err) {
    console.error('Error cargando chats WhatsApp:', err);
  }
}

function renderAdminChats() {
  const container = document.getElementById('adminChatsContainer');
  if (!container) return;

  // Guardar posición de scroll y borradores escritos antes de actualizar el DOM
  const scrollStateByPhone = new Map();
  const draftsByPhone = new Map();

  container.querySelectorAll('.chat-messages-box[data-chat-phone]').forEach((box) => {
    const phone = box.getAttribute('data-chat-phone');
    if (!phone) return;
    const distanceFromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
    scrollStateByPhone.set(phone, {
      scrollTop: box.scrollTop,
      wasNearBottom: distanceFromBottom < 48,
    });
  });

  container.querySelectorAll('input[id^="replyInput_"]').forEach((inp) => {
    const phone = inp.id.replace('replyInput_', '');
    if (inp.value) draftsByPhone.set(phone, inp.value);
  });

  const qNorm = normalizeSearchText(state.adminSearchQuery);
  const filteredChats = state.adminChats.filter((chat) =>
    matchesTextQuery(qNorm, [
      chat.telefono,
      chat.last_message,
      ...(chat.turns || []).map((t) => t.text || ''),
    ])
  );

  if (filteredChats.length === 0) {
    container.innerHTML = `<div class="empty-state">${
      state.adminSearchQuery
        ? 'No hay chats de WhatsApp que coincidan con tu búsqueda.'
        : 'Aún no hay conversaciones recibidas en el WhatsApp Business (+57 312 4597896). Apenas una clienta escriba, aparecerá aquí en tiempo real.'
    }</div>`;
    return;
  }

  container.innerHTML = filteredChats
    .map((chat) => {
      const safePhone = escapeHtml(chat.telefono);
      const messagesHtml = (chat.turns || [])
        .map((t) => {
          const cls =
            t.role === 'user'
              ? 'chat-bubble-client'
              : t.sender === 'admin'
                ? 'chat-bubble-admin'
                : 'chat-bubble-bot';
          const label =
            t.role === 'user'
              ? 'Clienta'
              : t.sender === 'admin'
                ? 'Mamá (Spa Superlook)'
                : 'Bot IA';
          return `
            <div class="chat-bubble ${cls}">
              <div style="font-size:0.68rem; font-weight:800; opacity:0.75; margin-bottom:0.15rem;">${label}</div>
              <div>${linkifySafeText(t.text)}</div>
            </div>
          `;
        })
        .join('');

      return `
        <div class="chat-thread-card">
          <div class="admin-item-header">
            <div>
              <strong>📱 +${safePhone}</strong>
              <div style="font-size:0.72rem; color:#667085;">Último msg: ${escapeHtml(formatDateTimeLocal(chat.updated_at))}</div>
            </div>
            <div style="display:flex; gap:0.35rem; flex-wrap:wrap; align-items:center;">
              <button type="button" class="btn btn-sm ${chat.human_takeover ? 'btn-success' : 'btn-secondary'}"
                onclick="toggleChatBotMode('${safePhone}', ${!chat.human_takeover})">
                ${chat.human_takeover ? '✋ Atendiendo Mamá (Reactivar Bot)' : '🤖 Bot Activo (Pausar Bot)'}
              </button>
              <button type="button" class="btn btn-sm btn-danger-outline"
                onclick="resetAdminChat('${safePhone}')" title="Borrar historial y empezar desde cero">
                🧹 Reiniciar
              </button>
            </div>
          </div>
          <div class="chat-messages-box" data-chat-phone="${safePhone}">${messagesHtml || '<div class="empty-state">Sin mensajes</div>'}</div>
          <form class="chat-reply-row" onsubmit="sendAdminChatReply(event, '${safePhone}')">
            <input type="text" id="replyInput_${safePhone}" class="form-control" placeholder="Escribe como Spa Superlook (+57 312 4597896)..." required />
            <button type="submit" class="btn btn-primary btn-sm">Enviar</button>
          </form>
        </div>
      `;
    })
    .join('');

  // Restaurar scroll exacto (o bajar al último mensaje solo si es carga inicial / estaba al final)
  container.querySelectorAll('.chat-messages-box[data-chat-phone]').forEach((box) => {
    const phone = box.getAttribute('data-chat-phone');
    if (!phone) return;
    const prev = scrollStateByPhone.get(phone);
    if (!prev || prev.wasNearBottom) {
      box.scrollTop = box.scrollHeight;
    } else {
      box.scrollTop = prev.scrollTop;
    }
  });

  draftsByPhone.forEach((val, phone) => {
    const inp = document.getElementById(`replyInput_${phone}`);
    if (inp) inp.value = val;
  });
}

async function sendAdminChatReply(event, telefono) {
  event.preventDefault();
  const input = document.getElementById(`replyInput_${telefono}`);
  if (!input) return;
  const message = input.value.trim();
  if (!message) return;

  input.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/api/admin/chats/${encodeURIComponent(telefono)}/responder`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ message }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo enviar el mensaje de WhatsApp');
    }
    input.value = '';
    await loadAdminChats();
  } catch (err) {
    alert(`Error enviando mensaje: ${err.message}`);
  } finally {
    input.disabled = false;
  }
}

async function toggleChatBotMode(telefono, pauseBot) {
  try {
    const res = await fetch(`${API_BASE}/api/admin/chats/${encodeURIComponent(telefono)}/bot-mode`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ human_takeover: pauseBot }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo cambiar el modo del Bot');
    }
    await loadAdminChats();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

async function resetAdminChat(telefono) {
  if (!confirm(`¿Borrar la memoria e historial del chat +${telefono} para que empiece desde cero?`)) {
    return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/admin/chats/${encodeURIComponent(telefono)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers:
        state.adminToken && state.adminToken !== 'COOKIE_SESSION'
          ? { Authorization: `Bearer ${state.adminToken}` }
          : {},
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo reiniciar el chat');
    }
    await loadAdminChats(true);
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

function classifyPaymentMethod(rawMetodo) {
  const m = String(rawMetodo || 'ONLINE').toUpperCase();
  if (m === 'EFECTIVO') return { group: 'EFECTIVO', label: '💵 Efectivo', cls: 'method-EFECTIVO' };
  if (m === 'QR' || m === 'QR_BOLD') return { group: 'QR', label: '📲 Código QR', cls: 'method-QR' };
  if (m === 'TRANSFERENCIA') {
    return { group: 'TRANSFERENCIA', label: '🏦 Transferencia', cls: 'method-TRANSFERENCIA' };
  }
  return {
    group: 'ONLINE',
    label: `💳 ${m === 'WOMPI' ? 'Wompi' : m === 'BOLD' ? 'Bold' : m}`,
    cls: 'method-ONLINE',
  };
}

function renderAdminPaymentBreakdown() {
  const container = document.getElementById('adminPaymentBreakdown');
  if (!container) return;

  const confirmadas = state.adminCitas.filter((c) => c.estado === 'CONFIRMADA');
  const buckets = {
    EFECTIVO: { total: 0, count: 0 },
    QR: { total: 0, count: 0 },
    TRANSFERENCIA: { total: 0, count: 0 },
    ONLINE: { total: 0, count: 0 },
  };

  confirmadas.forEach((c) => {
    const info = classifyPaymentMethod(c.metodo_pago);
    buckets[info.group].total += Number(c.monto_total || 0);
    buckets[info.group].count += 1;
  });

  container.innerHTML = `
    <div class="pay-summary-card pay-efectivo">
      <div class="pay-summary-title">💵 Ingresos Efectivo</div>
      <div class="pay-summary-amount">${formatCOP(buckets.EFECTIVO.total)}</div>
      <div class="pay-summary-count">${buckets.EFECTIVO.count} pago(s)</div>
    </div>
    <div class="pay-summary-card pay-qr">
      <div class="pay-summary-title">📲 Ingresos Código QR</div>
      <div class="pay-summary-amount">${formatCOP(buckets.QR.total)}</div>
      <div class="pay-summary-count">${buckets.QR.count} pago(s)</div>
    </div>
    <div class="pay-summary-card pay-transferencia">
      <div class="pay-summary-title">🏦 Transferencias</div>
      <div class="pay-summary-amount">${formatCOP(buckets.TRANSFERENCIA.total)}</div>
      <div class="pay-summary-count">${buckets.TRANSFERENCIA.count} pago(s)</div>
    </div>
    <div class="pay-summary-card pay-online">
      <div class="pay-summary-title">💳 Pasarela Online</div>
      <div class="pay-summary-amount">${formatCOP(buckets.ONLINE.total)}</div>
      <div class="pay-summary-count">${buckets.ONLINE.count} pago(s) (Bold/Wompi)</div>
    </div>
  `;
}

function isMaintenanceServiceObj(srv) {
  if (!srv) return false;
  const cat = String(srv.categoria || '').trim().toLowerCase();
  const nom = String(srv.nombre || '').trim().toLowerCase();
  return cat === 'mantenimiento' || nom === 'mantenimiento';
}

function isCustomServiceObj(srv) {
  if (!srv) return false;
  const cat = String(srv.categoria || '').trim().toLowerCase();
  const nom = String(srv.nombre || '').trim().toLowerCase();
  return cat === 'personalizado' || nom === 'servicio personalizado' || nom === 'personalizado';
}

function getMaintenanceServiceFromAdmin() {
  return state.adminServicios.find((s) => isMaintenanceServiceObj(s)) || null;
}

function getCustomServiceFromAdmin() {
  return state.adminServicios.find((s) => isCustomServiceObj(s)) || null;
}

function getManualMaintenanceSelectValue() {
  const mantSrv = getMaintenanceServiceFromAdmin();
  return mantSrv ? String(mantSrv.id) : 'MANTENIMIENTO';
}

function getManualCustomSelectValue() {
  const customSrv = getCustomServiceFromAdmin();
  return customSrv ? String(customSrv.id) : 'PERSONALIZADO';
}

function populateManualServiceDropdown() {
  const select = document.getElementById('manServicio');
  const fechaInput = document.getElementById('manFecha');
  if (fechaInput && !fechaInput.value) {
    fechaInput.value = getTodayBogotaYmd();
  }
  if (!select) return;

  const customVal = getManualCustomSelectValue();
  const mantVal = getManualMaintenanceSelectValue();
  const isSpecial = (s) => isMaintenanceServiceObj(s) || isCustomServiceObj(s);
  const activos = state.adminServicios.filter((s) => s.activo === 1 && !isSpecial(s));
  const normales =
    activos.length > 0
      ? activos
      : state.adminServicios.filter((s) => !isSpecial(s));
  const currentVal = select.value;

  const customOptionHtml = `
    <option value="${escapeHtml(customVal)}" data-price="0" data-custom="1" data-maintenance="0">
      ✨ [Personalizado] Servicio Personalizado — Escribir qué realizarás y valor
    </option>
  `;

  const mantOptionHtml = `
    <option value="${escapeHtml(mantVal)}" data-price="0" data-custom="0" data-maintenance="1">
      🛠️ [Mantenimiento] Mantenimiento — Valor acordado en cotización
    </option>
  `;

  const normalOptionsHtml = normales
    .map(
      (s, idx) => `
      <option value="${s.id}" data-price="${s.precio_cop}" data-custom="0" data-maintenance="0" ${idx === 0 ? 'selected' : ''}>
        [${escapeHtml(s.categoria || 'General')}] ${escapeHtml(s.nombre)} — ${formatCOP(s.precio_cop)}
      </option>
    `
    )
    .join('');

  select.innerHTML = customOptionHtml + mantOptionHtml + normalOptionsHtml;

  const validValues = new Set(Array.from(select.options).map((o) => o.value));
  if (currentVal && validValues.has(currentVal)) {
    select.value = currentVal;
    onManualServiceChange({ preserveMonto: true });
  } else if (normales.length > 0) {
    select.value = String(normales[0].id);
    onManualServiceChange();
  } else {
    select.value = customVal;
    onManualServiceChange();
  }

  populateManualApprovedQuotesDropdown();
}

function populateManualApprovedQuotesDropdown() {
  const select = document.getElementById('manCotizacionSelect');
  if (!select) return;

  const currentVal = select.value;
  const approved = (state.adminQuotes || []).filter(
    (q) => q.estado === 'APROBADA' && Number(q.precio_aprobado_cop || 0) >= 1000
  );

  // Priorizar cotizaciones de mantenimiento arriba para acceso rápido
  approved.sort((a, b) => {
    const aMaint =
      Boolean(a.mantenimiento_para) ||
      String(a.categoria || '').toLowerCase().includes('mantenimiento')
        ? 0
        : 1;
    const bMaint =
      Boolean(b.mantenimiento_para) ||
      String(b.categoria || '').toLowerCase().includes('mantenimiento')
        ? 0
        : 1;
    return aMaint - bMaint;
  });

  if (approved.length === 0) {
    select.innerHTML = `<option value="">— Sin cotizaciones aprobadas aún (ingresa el valor manual) —</option>`;
    return;
  }

  select.innerHTML =
    `<option value="">— Ingresar datos y valor manualmente —</option>` +
    approved
      .map((q) => {
        const detalle = q.mantenimiento_para
          ? `Mantenimiento: ${q.mantenimiento_para}`
          : q.servicio_nombre || q.categoria;
        return `<option value="${escapeHtml(q.code)}">${escapeHtml(q.code)} · ${escapeHtml(q.cliente_nombre)} · ${escapeHtml(detalle)} · ${formatCOP(q.precio_aprobado_cop)}</option>`;
      })
      .join('');

  if (currentVal && approved.some((q) => q.code === currentVal)) {
    select.value = currentVal;
  }
}

function onManualServiceChange(options = {}) {
  const select = document.getElementById('manServicio');
  const montoInput = document.getElementById('manMonto');
  const montoLabel = document.getElementById('manMontoLabel');
  const montoHint = document.getElementById('manMontoHint');
  const maintBox = document.getElementById('manMantenimientoBox');
  const boxTitle = document.getElementById('manHelperBoxTitle');
  const detalleLabel = document.getElementById('manDetalleLabel');
  const detalleInput = document.getElementById('manDetalleMantenimiento');
  const durGroup = document.getElementById('manDuracionCustomGroup');
  if (!select || !montoInput) return;

  const opt = select.options[select.selectedIndex];
  const isCustom = Boolean(opt && opt.dataset.custom === '1');
  const isMaint = Boolean(opt && opt.dataset.maintenance === '1');
  const isFlexible = isCustom || isMaint;
  const price = opt ? Number(opt.dataset.price || 0) : 0;

  if (maintBox) {
    maintBox.classList.toggle('hidden', !isFlexible);
  }
  if (montoHint) {
    montoHint.classList.toggle('hidden', !isFlexible);
    montoHint.textContent = isCustom
      ? '💡 Escribe abajo qué servicio vas a hacer y pon aquí el valor acordado con la clienta.'
      : '💡 Ingresa el valor acordado en la cotización con la clienta (o cárgala abajo en 1 toque).';
  }
  if (durGroup) {
    durGroup.classList.toggle('hidden', !isFlexible);
  }

  if (isCustom) {
    if (boxTitle) boxTitle.textContent = '✨ Servicio Personalizado · Escribe qué realizarás y su valor';
    if (detalleLabel) detalleLabel.textContent = '¿Qué servicio o trabajo vas a hacer? (Obligatorio)';
    if (detalleInput) {
      detalleInput.required = true;
      detalleInput.placeholder = 'Ej: Balayage cabello largo + corte + ondas, Diseño uñas 3D...';
    }
    if (montoLabel) montoLabel.textContent = 'Valor Acordado del Servicio (COP)';
    montoInput.placeholder = 'Ej: 180000 (valor acordado)';
    if (!options.preserveMonto) {
      montoInput.value = '';
    }
    populateManualApprovedQuotesDropdown();
  } else if (isMaint) {
    if (boxTitle) boxTitle.textContent = '🛠️ Detalles de Mantenimiento & Valor Cotizado';
    if (detalleLabel) detalleLabel.textContent = '¿Para qué es el mantenimiento? (Opcional)';
    if (detalleInput) {
      detalleInput.required = false;
      detalleInput.placeholder = 'Ej: Uñas acrílicas, Retoque keratina, Pestañas...';
    }
    if (montoLabel) montoLabel.textContent = 'Valor Acordado en Cotización (COP)';
    montoInput.placeholder = 'Ej: 50000 (valor acordado en cotización)';
    if (!options.preserveMonto) {
      montoInput.value = '';
    }
    populateManualApprovedQuotesDropdown();
  } else {
    if (detalleInput) detalleInput.required = false;
    if (montoLabel) montoLabel.textContent = 'Valor Recibido (COP)';
    montoInput.placeholder = 'Ej: 120000';
    if (!options.preserveMonto && price > 0) {
      montoInput.value = String(price);
    }
    const cotCodeInput = document.getElementById('manCotizacionCode');
    const cotSelect = document.getElementById('manCotizacionSelect');
    if (!options.preserveMonto) {
      if (detalleInput) detalleInput.value = '';
      if (cotCodeInput) cotCodeInput.value = '';
      if (cotSelect) cotSelect.value = '';
    }
  }
}

function setManualMaintenanceDetail(text) {
  const input = document.getElementById('manDetalleMantenimiento');
  if (!input) return;
  input.value = text;
  document.querySelectorAll('#manMantenimientoBox .quick-tag-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.textContent.toLowerCase().includes(text.toLowerCase()));
  });
  const montoInput = document.getElementById('manMonto');
  if (montoInput && !montoInput.value) {
    montoInput.focus();
  }
}

function onManualApprovedQuoteSelect() {
  const select = document.getElementById('manCotizacionSelect');
  const code = select ? select.value : '';
  const cotCodeInput = document.getElementById('manCotizacionCode');
  if (cotCodeInput) cotCodeInput.value = code;
  if (!code) return;

  const quote = (state.adminQuotes || []).find((q) => q.code === code);
  if (!quote) return;

  const nombreEl = document.getElementById('manNombre');
  const telEl = document.getElementById('manTelefono');
  const montoEl = document.getElementById('manMonto');
  const detalleEl = document.getElementById('manDetalleMantenimiento');
  const refEl = document.getElementById('manReferencia');

  if (nombreEl && quote.cliente_nombre) nombreEl.value = quote.cliente_nombre;
  if (telEl && quote.cliente_telefono) telEl.value = quote.cliente_telefono;
  if (montoEl && quote.precio_aprobado_cop) montoEl.value = String(quote.precio_aprobado_cop);
  if (detalleEl) {
    detalleEl.value =
      quote.mantenimiento_para ||
      quote.servicio_nombre ||
      quote.descripcion_diseno.slice(0, 80);
  }
  if (refEl && !refEl.value.trim()) {
    refEl.value = `Cotización ${quote.code}`;
  }
}

function prefillManualBookingFromQuote(code) {
  const quote = (state.adminQuotes || []).find((q) => q.code === code);
  if (!quote) return;

  const isAllTab = document
    .querySelector('.admin-subtab.active')
    ?.dataset?.section === 'all';
  if (!isAllTab) {
    switchAdminSection('caja');
  }

  const srvSelect = document.getElementById('manServicio');
  const isMaintQuote =
    Boolean(quote.mantenimiento_para) ||
    String(quote.categoria || '').toLowerCase().includes('mantenimiento');

  if (srvSelect) {
    const targetVal = isMaintQuote
      ? getManualMaintenanceSelectValue()
      : quote.servicio_id &&
          Array.from(srvSelect.options).some((o) => o.value === String(quote.servicio_id))
        ? String(quote.servicio_id)
        : getManualMaintenanceSelectValue();
    srvSelect.value = targetVal;
    onManualServiceChange({ preserveMonto: true });
  }

  const nombreEl = document.getElementById('manNombre');
  const telEl = document.getElementById('manTelefono');
  const montoEl = document.getElementById('manMonto');
  const detalleEl = document.getElementById('manDetalleMantenimiento');
  const cotCodeEl = document.getElementById('manCotizacionCode');
  const cotSelEl = document.getElementById('manCotizacionSelect');
  const refEl = document.getElementById('manReferencia');

  if (nombreEl) nombreEl.value = quote.cliente_nombre || '';
  if (telEl) telEl.value = quote.cliente_telefono || '';
  if (montoEl && quote.precio_aprobado_cop) {
    montoEl.value = String(quote.precio_aprobado_cop);
  }
  if (detalleEl) {
    detalleEl.value = quote.mantenimiento_para || (isMaintQuote ? quote.descripcion_diseno.slice(0, 80) : '');
  }
  if (cotCodeEl) cotCodeEl.value = quote.code;
  if (cotSelEl) cotSelEl.value = quote.code;
  if (refEl) {
    refEl.value = `Cotización ${quote.code}`;
  }

  const secCaja = document.getElementById('adminSecCaja');
  if (secCaja) {
    secCaja.scrollIntoView({ behavior: 'smooth', block: 'start' });
    secCaja.classList.remove('pulse-highlight');
    void secCaja.offsetWidth;
    secCaja.classList.add('pulse-highlight');
  }
  document.getElementById('manFecha')?.focus();
}

function selectManualPaymentMethod(method) {
  const hidden = document.getElementById('manMetodoPago');
  if (hidden) hidden.value = method;
  document.querySelectorAll('#manMetodoPills .pay-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.method === method);
  });
}

async function handleAdminManualBooking(event) {
  event.preventDefault();
  const btn = document.getElementById('btnSaveManualBooking');
  const nombre = document.getElementById('manNombre').value.trim();
  const telefono = document.getElementById('manTelefono').value.trim();
  const srvSelect = document.getElementById('manServicio');
  const rawServicioVal = srvSelect ? srvSelect.value : '';
  const selectedOpt = srvSelect ? srvSelect.options[srvSelect.selectedIndex] : null;
  const isCustom = Boolean(selectedOpt && selectedOpt.dataset.custom === '1');
  const isMaint = Boolean(selectedOpt && selectedOpt.dataset.maintenance === '1');
  const isFlexible = isCustom || isMaint;
  const servicioIdPayload =
    rawServicioVal === 'PERSONALIZADO' || rawServicioVal === 'MANTENIMIENTO'
      ? rawServicioVal
      : Number(rawServicioVal);
  const montoTotal = parseCopAmountInput(document.getElementById('manMonto').value);
  const fecha = document.getElementById('manFecha').value;
  const hora = document.getElementById('manHora').value || '10:00';
  const metodoPago = document.getElementById('manMetodoPago').value || 'EFECTIVO';
  const estado = document.getElementById('manEstado').value || 'CONFIRMADA';
  const referenciaPago = document.getElementById('manReferencia').value.trim();
  const detalleServicio = isFlexible
    ? (document.getElementById('manDetalleMantenimiento')?.value || '').trim()
    : '';
  const duracionMinutos = isFlexible
    ? Number(document.getElementById('manDuracionCustom')?.value || 60)
    : undefined;
  const cotizacionCode = (document.getElementById('manCotizacionCode')?.value || '').trim();
  const notificarWpp = Boolean(document.getElementById('manNotificarWpp')?.checked);

  if (!nombre || !rawServicioVal || !fecha || !hora) {
    alert('Completa el nombre, servicio, fecha y hora.');
    return;
  }

  if (isCustom && !detalleServicio) {
    alert('Escribe qué servicio o trabajo vas a realizar en el Servicio Personalizado.');
    document.getElementById('manDetalleMantenimiento')?.focus();
    return;
  }

  if (isFlexible && (!Number.isFinite(montoTotal) || montoTotal < 1000)) {
    alert(
      isCustom
        ? 'Ingresa el valor acordado para este Servicio Personalizado (mínimo $1.000 COP).'
        : 'Ingresa el valor acordado en la cotización para el mantenimiento (mínimo $1.000 COP).'
    );
    document.getElementById('manMonto')?.focus();
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Guardando ingreso y bloqueando turno...';

  try {
    const res = await fetch(`${API_BASE}/api/admin/citas`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        cliente_nombre: nombre,
        cliente_telefono: telefono,
        servicio_id: servicioIdPayload,
        monto_total: montoTotal,
        duracion_minutos: duracionMinutos,
        fecha_hora_inicio: `${fecha}T${hora}:00-05:00`,
        metodo_pago: metodoPago,
        estado,
        referencia_pago: referenciaPago,
        detalle_servicio: detalleServicio || undefined,
        cotizacion_code: cotizacionCode || undefined,
        notificar_whatsapp: notificarWpp,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo registrar el ingreso manual.');
    }

    document.getElementById('adminManualBookingForm').reset();
    document.getElementById('manFecha').value = fecha;
    document.getElementById('manHora').value = '10:00';
    const durCustomEl = document.getElementById('manDuracionCustom');
    if (durCustomEl) durCustomEl.value = '60';
    const cotCodeEl = document.getElementById('manCotizacionCode');
    if (cotCodeEl) cotCodeEl.value = '';
    document
      .querySelectorAll('#manMantenimientoBox .quick-tag-pill')
      .forEach((p) => p.classList.remove('active'));
    onManualServiceChange();
    selectManualPaymentMethod(metodoPago);
    const notionNote = data.notion_error
      ? `\n\n⚠️ Aviso de Notion: ${data.notion_error}`
      : data.notion_synced
        ? '\n🗓️ Sincronizada en Notion Calendar.'
        : '';
    alert(
      `✅ Ingreso registrado correctamente (${metodoPago} · ${formatCOP(data.monto_total)}).${notionNote}`
    );
    await loadAdminData();
    if (window.innerWidth <= 768) {
      switchAdminSection('turnos');
    }
  } catch (err) {
    alert(`Error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '💾 Guardar Ingreso y Bloquear Turno en Agenda';
  }
}

async function handleAdminConfirmManualPayment(citaId, metodoPago) {
  if (
    !confirm(
      `¿Confirmar que recibiste el pago de este ticket por ${metodoPago}?\nPasará a CONFIRMADA, sumará en tu caja de ${metodoPago} y avisará a la clienta por WhatsApp.`
    )
  ) {
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/citas/${encodeURIComponent(citaId)}/confirmar-pago`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ metodo_pago: metodoPago }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo confirmar el pago.');
    }
    await loadAdminData();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

async function handleAdminCompleteCita(citaId) {
  const cita = (state.adminCitas || []).find((c) => c.id === citaId);
  const label = cita ? `${cita.cliente_nombre} (${cita.servicio_nombre || 'Servicio'})` : 'este turno';

  if (
    !confirm(
      `¿Marcar como COMPLETADO el turno de ${label}?\n\n` +
        `• Se limpiará automáticamente de tu calendario de Notion.\n` +
        `• Quedará guardado únicamente como registro histórico (🏁 COMPLETADA) sin perder el ingreso en Caja.`
    )
  ) {
    return;
  }

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/citas/${encodeURIComponent(citaId)}/completar`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      },
      12000
    );
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo completar el turno.');
    }
    const extraNotion = data.notion_error
      ? `\n\n⚠️ Aviso de Notion: ${data.notion_error}`
      : data.notion_archived
        ? '\n🗓️ Limpiado de tu Notion Calendar correctamente.'
        : '';
    alert(`✅ ${data.mensaje || 'Turno completado y guardado en tu historial.'}${extraNotion}`);
    await loadAdminData();
  } catch (err) {
    alert(`Error completando turno: ${err.message}`);
  }
}

async function loadAdminScheduleConfig() {
  if (!state.adminToken) return;
  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/horario`,
      {
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      },
      7000
    );
    if (!res.ok || !data.ok || !data.horario) return;
    state.scheduleConfig = data.horario;
    const openEl = document.getElementById('schedOpen');
    const lastEl = document.getElementById('schedLastStart');
    const closeEl = document.getElementById('schedClose');
    const msgEl = document.getElementById('schedStatusMsg');
    if (openEl) openEl.value = data.horario.open_hhmm || '08:00';
    if (lastEl) lastEl.value = data.horario.last_start_hhmm || '17:00';
    if (closeEl) closeEl.value = data.horario.close_hhmm || '18:00';
    if (msgEl) {
      msgEl.innerHTML = `Horario activo ahora: apertura <strong>${escapeHtml(data.horario.open_hhmm)}</strong> · última cita permitida <strong>${escapeHtml(data.horario.last_start_hhmm)}</strong> · cierre máximo <strong>${escapeHtml(data.horario.close_hhmm)}</strong>.`;
    }
  } catch (err) {
    console.error('Error cargando límite horario:', err);
  }
}

function applySchedulePreset(openHhmm, lastStartHhmm, closeHhmm) {
  const openEl = document.getElementById('schedOpen');
  const lastEl = document.getElementById('schedLastStart');
  const closeEl = document.getElementById('schedClose');
  if (openEl) openEl.value = openHhmm;
  if (lastEl) lastEl.value = lastStartHhmm;
  if (closeEl) closeEl.value = closeHhmm;
}

async function handleSaveScheduleConfig(event) {
  event.preventDefault();
  if (!state.adminToken) return;
  const open_hhmm = document.getElementById('schedOpen')?.value || '08:00';
  const last_start_hhmm = document.getElementById('schedLastStart')?.value || '17:00';
  const close_hhmm = document.getElementById('schedClose')?.value || '18:00';
  const btn = document.getElementById('btnSaveScheduleConfig');

  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Guardando...';
  }

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/horario`,
      {
        method: 'PUT',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ open_hhmm, last_start_hhmm, close_hhmm }),
      },
      9000
    );
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo guardar el límite de horario.');
    }
    state.scheduleConfig = data.horario;
    state.availabilityCache.clear();
    const msgEl = document.getElementById('schedStatusMsg');
    if (msgEl) {
      msgEl.innerHTML = `✅ Guardado: apertura <strong>${escapeHtml(data.horario.open_hhmm)}</strong> · última cita permitida <strong>${escapeHtml(data.horario.last_start_hhmm)}</strong> · cierre máximo <strong>${escapeHtml(data.horario.close_hhmm)}</strong>.`;
    }
    alert(`✅ ${data.mensaje || 'Límite de horario guardado. Ya aplica en la página y el Bot.'}`);
  } catch (err) {
    alert(`Error: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '💾 Guardar Límite';
    }
  }
}

function openAdminGuideModal() {
  const modal = document.getElementById('adminGuideModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  document.getElementById('inputAdminGuideMsg')?.focus();
}

function closeAdminGuideModal() {
  document.getElementById('adminGuideModal')?.classList.add('hidden');
}

function closeAdminGuideIfBackdrop(event) {
  if (event.target && event.target.id === 'adminGuideModal') {
    closeAdminGuideModal();
  }
}

function formatGuideReplyHtml(rawText) {
  const escaped = escapeHtml(rawText || '');
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br/>');
}

function appendAdminGuideBubble(role, text) {
  const box = document.getElementById('adminGuideMessages');
  if (!box) return;
  const div = document.createElement('div');
  div.className = `chat-bubble ${role === 'user' ? 'chat-bubble-admin' : 'chat-bubble-bot'}`;
  div.innerHTML =
    role === 'user'
      ? `<div style="font-size:0.68rem; font-weight:800; opacity:0.75; margin-bottom:0.12rem;">Tú (Mamá)</div><div>${escapeHtml(text)}</div>`
      : `<div style="font-size:0.68rem; font-weight:800; opacity:0.75; margin-bottom:0.12rem;">💡 Bot Guía IA</div><div>${formatGuideReplyHtml(text)}</div>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function askAdminGuideQuick(questionText) {
  const input = document.getElementById('inputAdminGuideMsg');
  if (!input) return;
  input.value = questionText;
  const form = document.getElementById('adminGuideForm');
  if (form) {
    form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  }
}

async function handleAdminGuideSubmit(event) {
  event.preventDefault();
  const input = document.getElementById('inputAdminGuideMsg');
  const btn = document.getElementById('btnSendAdminGuide');
  const box = document.getElementById('adminGuideMessages');
  if (!input || !box) return;

  const message = input.value.trim();
  if (!message) return;

  input.value = '';
  input.disabled = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '...';
  }

  appendAdminGuideBubble('user', message);

  const typingDiv = document.createElement('div');
  typingDiv.className = 'chat-bubble chat-bubble-bot';
  typingDiv.textContent = '💭 Pensando la explicación más fácil para ti...';
  box.appendChild(typingDiv);
  box.scrollTop = box.scrollHeight;

  try {
    const historyToSend = state.adminGuideHistory.slice(-10);
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/asistente-mama`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ message, history: historyToSend }),
      },
      18000
    );
    typingDiv.remove();

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No pude responder en este momento.');
    }

    const reply = data.reply || 'Aquí estoy para ayudarte, ¿me repites tu pregunta? 🌸';
    state.adminGuideHistory.push({ role: 'user', text: message });
    state.adminGuideHistory.push({ role: 'model', text: reply });
    if (state.adminGuideHistory.length > 20) {
      state.adminGuideHistory = state.adminGuideHistory.slice(-20);
    }
    appendAdminGuideBubble('model', reply);
  } catch (err) {
    typingDiv.remove();
    appendAdminGuideBubble(
      'model',
      `Tuve una pequeña pausa (${err.message}). Intenta preguntarme de nuevo en unos segundos 🙏.`
    );
  } finally {
    input.disabled = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Enviar';
    }
    input.focus();
  }
}

// ============================================================================
// 4C. BUSCADOR GLOBAL INTELIGENTE, CALENDARIO DE INGRESOS Y CONTROL DE GASTOS
// ============================================================================

function formatCompactCop(amount) {
  const val = Math.round(Number(amount || 0));
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    const m = abs / 1_000_000;
    return `${sign}$${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}$${Math.round(abs / 1_000)}k`;
  }
  return `${sign}$${abs}`;
}

function getBogotaDateOffsetYmd(daysOffset = 0) {
  const bogotaMs = Date.now() - 5 * 60 * 60 * 1000 + daysOffset * 24 * 60 * 60 * 1000;
  return new Date(bogotaMs).toISOString().slice(0, 10);
}

function matchesTextQuery(needleNorm, fields) {
  if (!needleNorm) return true;
  const hay = normalizeSearchText(fields.filter(Boolean).join(' '));
  return hay.includes(needleNorm);
}

function matchesCitaSearch(cita) {
  const q = normalizeSearchText(state.adminSearchQuery);
  if (!q) return true;
  const { ymd, hhmm } = getBogotaHourAndYmd(cita.fecha_hora_inicio);
  return matchesTextQuery(q, [
    cita.cliente_nombre,
    cita.cliente_telefono,
    cita.servicio_nombre,
    cita.servicio_categoria,
    cita.wompi_reference,
    cita.wompi_transaction_id,
    cita.metodo_pago,
    cita.estado,
    cita.completada ? 'completada historial' : '',
    ymd,
    hhmm,
  ]);
}

function matchesExpenseSearch(gasto) {
  const q = normalizeSearchText(state.adminSearchQuery);
  if (!q) return true;
  return matchesTextQuery(q, [
    gasto.id,
    gasto.concepto,
    gasto.categoria,
    gasto.nota,
    gasto.metodo_pago,
    gasto.fecha_ymd,
    String(gasto.monto_cop || ''),
  ]);
}

function handleAdminGlobalSearchInput(rawValue) {
  state.adminSearchQuery = String(rawValue || '').trim();
  const clearBtn = document.getElementById('btnClearAdminSearch');
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', !state.adminSearchQuery);
  }
  renderAdminTurnosPorJornada();
  renderAdminCitas();
  renderAdminExpenses();
  renderAdminCashRequests();
  renderAdminQuotes();
  renderAdminChats();
  renderAdminServices();
  updateAdminSearchMatchesBar();
}

function clearAdminGlobalSearch() {
  const input = document.getElementById('adminGlobalSearch');
  if (input) input.value = '';
  handleAdminGlobalSearchInput('');
}

function updateAdminSearchMatchesBar() {
  const strip = document.getElementById('adminSearchMatchesStrip');
  if (!strip) return;
  const q = normalizeSearchText(state.adminSearchQuery);
  if (!q) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }

  const turnosCount = state.adminCitas.filter(
    (c) => matchesAdminStatusFilter(c, 'TODOS', true) && matchesCitaSearch(c)
  ).length;
  const ticketsCount = state.adminCitas.filter((c) => matchesCitaSearch(c)).length;
  const gastosCount = state.adminExpenses.filter((g) => matchesExpenseSearch(g)).length;
  const quotesCount = state.adminQuotes.filter((qt) =>
    matchesTextQuery(q, [
      qt.code,
      qt.cliente_nombre,
      qt.cliente_telefono,
      qt.categoria,
      qt.mantenimiento_para,
      qt.descripcion_diseno,
      qt.servicio_nombre,
    ])
  ).length;
  const chatsCount = state.adminChats.filter((ch) =>
    matchesTextQuery(q, [ch.telefono, ch.last_message])
  ).length;
  const total = turnosCount + ticketsCount + gastosCount + quotesCount + chatsCount;

  const chips = [
    turnosCount > 0
      ? `<button type="button" class="quick-tag-pill active" onclick="switchAdminSection('turnos')">🌅 ${turnosCount} turno(s)</button>`
      : '',
    ticketsCount > 0
      ? `<button type="button" class="quick-tag-pill active" onclick="switchAdminSection('tickets')">🎟️ ${ticketsCount} en historial</button>`
      : '',
    gastosCount > 0
      ? `<button type="button" class="quick-tag-pill active" onclick="switchAdminSection('gastos')">💸 ${gastosCount} gasto(s)</button>`
      : '',
    quotesCount > 0
      ? `<button type="button" class="quick-tag-pill active" onclick="switchAdminSection('cotizaciones')">💅 ${quotesCount} cotización(es)</button>`
      : '',
    chatsCount > 0
      ? `<button type="button" class="quick-tag-pill active" onclick="switchAdminSection('chats')">💬 ${chatsCount} chat(s)</button>`
      : '',
  ].filter(Boolean);

  strip.classList.remove('hidden');
  strip.innerHTML =
    total > 0
      ? `<span class="search-matches-label">Resultados para "${escapeHtml(state.adminSearchQuery)}":</span> ${chips.join('')}`
      : `<span class="search-matches-label">No encontramos coincidencias para "${escapeHtml(state.adminSearchQuery)}".</span>`;
}

function quickFilterAdminDay(which) {
  const ymd = which === 'tomorrow' ? getBogotaDateOffsetYmd(1) : getBogotaDateOffsetYmd(0);
  const dateFilter = document.getElementById('adminFilterFecha');
  const estadoFilter = document.getElementById('adminFilterEstado');
  if (dateFilter) dateFilter.value = ymd;
  if (estadoFilter) estadoFilter.value = 'TODOS';
  switchAdminSection('turnos');
  renderAdminTurnosPorJornada();
  document.getElementById('adminSecTurnos')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function quickFilterAdminCompleted() {
  const estadoFilter = document.getElementById('adminFilterEstado');
  const dateFilter = document.getElementById('adminFilterFecha');
  if (estadoFilter) estadoFilter.value = 'COMPLETADA';
  if (dateFilter) dateFilter.value = '';
  switchAdminSection('tickets');
  renderAdminTurnosPorJornada();
  renderAdminCitas();
  document.getElementById('adminSecTickets')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function openExpenseTabForDate(ymd) {
  switchAdminSection('gastos');
  const fechaEl = document.getElementById('gasFecha');
  if (fechaEl) fechaEl.value = ymd || getTodayBogotaYmd();
  document.getElementById('adminSecGastos')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('gasConcepto')?.focus();
}

function openTurnosForDate(ymd) {
  const dateFilter = document.getElementById('adminFilterFecha');
  const estadoFilter = document.getElementById('adminFilterEstado');
  if (dateFilter) dateFilter.value = ymd;
  if (estadoFilter) estadoFilter.value = 'TODOS';
  switchAdminSection('turnos');
  renderAdminTurnosPorJornada();
  document.getElementById('adminSecTurnos')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function openManualBookingForDate(ymd) {
  switchAdminSection('caja');
  const fechaEl = document.getElementById('manFecha');
  if (fechaEl) fechaEl.value = ymd;
  document.getElementById('adminSecCaja')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('manNombre')?.focus();
}

// ============================================================================
// 4D. CALENDARIO INTERACTIVO DE DÍAS ATENDIDOS, INGRESOS Y BALANCE DE CAJA
// ============================================================================

function initAdminCalendarDefaults() {
  const today = getTodayBogotaYmd();
  if (!state.adminCalendarYearMonth) {
    state.adminCalendarYearMonth = today.slice(0, 7);
  }
  if (!state.adminCalendarSelectedDay) {
    state.adminCalendarSelectedDay = today;
  }
}

function changeAdminCalendarMonth(delta) {
  initAdminCalendarDefaults();
  const [yStr, mStr] = state.adminCalendarYearMonth.split('-');
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1 + delta, 1));
  const nextYm = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  state.adminCalendarYearMonth = nextYm;
  const today = getTodayBogotaYmd();
  state.adminCalendarSelectedDay = today.startsWith(nextYm) ? today : `${nextYm}-01`;
  renderAdminCalendar();
}

function jumpAdminCalendarToday() {
  const today = getTodayBogotaYmd();
  state.adminCalendarYearMonth = today.slice(0, 7);
  state.adminCalendarSelectedDay = today;
  renderAdminCalendar();
}

function selectAdminCalendarDay(ymd) {
  state.adminCalendarSelectedDay = ymd;
  renderAdminCalendar();
}

function formatReadableBogotaDay(ymd) {
  if (!ymd) return '';
  const d = new Date(`${ymd}T12:00:00-05:00`);
  if (Number.isNaN(d.getTime())) return ymd;
  const str = d.toLocaleDateString('es-CO', {
    timeZone: 'America/Bogota',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function renderAdminCalendar() {
  const gridEl = document.getElementById('adminCalGrid');
  const monthLabelEl = document.getElementById('adminCalMonthLabel');
  const statsEl = document.getElementById('adminCalMonthStats');
  const detailEl = document.getElementById('adminCalDayDetail');
  if (!gridEl) return;

  initAdminCalendarDefaults();
  const ym = state.adminCalendarYearMonth;
  const [yearNum, monthNum] = ym.split('-').map(Number);
  const todayYmd = getTodayBogotaYmd();

  const monthNames = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
  ];
  if (monthLabelEl) {
    monthLabelEl.textContent = `${monthNames[(monthNum - 1) % 12]} ${yearNum}`;
  }

  // Agrupar citas (confirmadas/completadas + retenciones 20% por cancelación pagada) y gastos por YYYY-MM-DD
  const byDay = new Map();
  const ensureDay = (ymd) => {
    if (!byDay.has(ymd)) {
      byDay.set(ymd, {
        revenue: 0,
        expenses: 0,
        confirmedCount: 0,
        completedCount: 0,
        citas: [],
        gastos: [],
        methods: { EFECTIVO: 0, QR: 0, TRANSFERENCIA: 0, ONLINE: 0 },
      });
    }
    return byDay.get(ymd);
  };

  let monthRevenue = 0;
  let monthExpenses = 0;
  let monthConfirmedCount = 0;
  let monthCompletedCount = 0;
  const monthMethods = { EFECTIVO: 0, QR: 0, TRANSFERENCIA: 0, ONLINE: 0 };

  (state.adminCitas || []).forEach((c) => {
    const { ymd } = getBogotaHourAndYmd(c.fecha_hora_inicio);
    if (!ymd || !ymd.startsWith(ym)) return;
    if (c.estado === 'CANCELADA' || c.estado === 'RECHAZADA') return;

    const entry = ensureDay(ymd);
    if (c.estado === 'CONFIRMADA') {
      const amount = Number(c.monto_total || 0);
      entry.revenue += amount;
      entry.confirmedCount += 1;
      if (c.completada) entry.completedCount += 1;
      entry.citas.push(c);

      const mGroup = classifyPaymentMethod(c.metodo_pago).group;
      entry.methods[mGroup] = (entry.methods[mGroup] || 0) + amount;
      monthMethods[mGroup] = (monthMethods[mGroup] || 0) + amount;

      monthRevenue += amount;
      monthConfirmedCount += 1;
      if (c.completada) monthCompletedCount += 1;
    } else if (c.estado === 'REEMBOLSO_MANUAL_PENDIENTE' || c.estado === 'REEMBOLSADA') {
      const ret20 = Math.max(0, Number(c.monto_total || 0) - Number(c.monto_reembolso_80 || 0));
      entry.revenue += ret20;
      entry.citas.push(c);
      monthRevenue += ret20;
    }
  });

  (state.adminExpenses || []).forEach((g) => {
    if (!g.fecha_ymd || !g.fecha_ymd.startsWith(ym)) return;
    const entry = ensureDay(g.fecha_ymd);
    const amount = Number(g.monto_cop || 0);
    entry.expenses += amount;
    entry.gastos.push(g);
    monthExpenses += amount;
  });

  const attendedDaysCount = Array.from(byDay.entries()).filter(
    ([ymd, d]) => d.completedCount > 0 || (d.confirmedCount > 0 && ymd <= todayYmd)
  ).length;
  const monthNet = monthRevenue - monthExpenses;

  if (statsEl) {
    statsEl.innerHTML = `
      <div class="cal-stat-box cal-stat-income">
        <div class="cal-stat-label">💰 Ingresos del Mes</div>
        <div class="cal-stat-val">${formatCOP(monthRevenue)}</div>
        <div class="cal-stat-sub">💵 ${formatCompactCop(monthMethods.EFECTIVO)} · 📲 ${formatCompactCop(monthMethods.QR)} · 🏦 ${formatCompactCop(monthMethods.TRANSFERENCIA)} · 💳 ${formatCompactCop(monthMethods.ONLINE)}</div>
      </div>
      <div class="cal-stat-box cal-stat-expense">
        <div class="cal-stat-label">💸 Gastos del Mes</div>
        <div class="cal-stat-val">${formatCOP(monthExpenses)}</div>
        <div class="cal-stat-sub">${(state.adminExpenses || []).filter((g) => g.fecha_ymd?.startsWith(ym)).length} gasto(s) registrado(s)</div>
      </div>
      <div class="cal-stat-box cal-stat-net">
        <div class="cal-stat-label">✨ Caja Neta del Mes</div>
        <div class="cal-stat-val" style="color:${monthNet >= 0 ? '#137333' : '#b42318'};">${formatCOP(monthNet)}</div>
        <div class="cal-stat-sub">Ingresos menos gastos</div>
      </div>
      <div class="cal-stat-box cal-stat-days">
        <div class="cal-stat-label">✅ Días Atendidos</div>
        <div class="cal-stat-val">${attendedDaysCount} día(s)</div>
        <div class="cal-stat-sub">${monthConfirmedCount} cita(s) · 🏁 ${monthCompletedCount} completada(s)</div>
      </div>
    `;
  }

  // Calcular celdas del mes (lunes = 0 ... domingo = 6)
  const firstDayDate = new Date(Date.UTC(yearNum, monthNum - 1, 1));
  const startOffset = (firstDayDate.getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();

  let cellsHtml = '';
  for (let i = 0; i < startOffset; i++) {
    cellsHtml += `<div class="cal-day-cell cal-day-empty" aria-hidden="true"></div>`;
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const ymd = `${ym}-${String(day).padStart(2, '0')}`;
    const info = byDay.get(ymd);
    const isToday = ymd === todayYmd;
    const isSelected = ymd === state.adminCalendarSelectedDay;
    const hasAttended = Boolean(info && (info.completedCount > 0 || (info.confirmedCount > 0 && ymd <= todayYmd)));
    const hasUpcoming = Boolean(info && info.confirmedCount > 0 && ymd > todayYmd);
    const hasExpensesOnly = Boolean(info && info.confirmedCount === 0 && info.expenses > 0);

    const classes = ['cal-day-cell'];
    if (hasAttended) classes.push('cal-day-attended');
    else if (hasUpcoming) classes.push('cal-day-scheduled');
    else if (hasExpensesOnly) classes.push('cal-day-expense-only');
    if (isToday) classes.push('cal-day-today');
    if (isSelected) classes.push('cal-day-selected');

    cellsHtml += `
      <button type="button" class="${classes.join(' ')}" onclick="selectAdminCalendarDay('${ymd}')">
        <div class="cal-day-top">
          <span class="cal-day-num">${day}</span>
          ${info && info.confirmedCount > 0 ? `<span class="cal-day-count">${info.confirmedCount}</span>` : ''}
        </div>
        <div class="cal-day-metrics">
          ${info && info.revenue > 0 ? `<span class="cal-day-rev">+${formatCompactCop(info.revenue)}</span>` : ''}
          ${info && info.expenses > 0 ? `<span class="cal-day-exp">-${formatCompactCop(info.expenses)}</span>` : ''}
        </div>
      </button>
    `;
  }

  gridEl.innerHTML = cellsHtml;

  // Panel de detalle del día seleccionado
  if (detailEl) {
    const selYmd = state.adminCalendarSelectedDay || todayYmd;
    const dayInfo = byDay.get(selYmd) || {
      revenue: 0,
      expenses: 0,
      confirmedCount: 0,
      completedCount: 0,
      citas: [],
      gastos: [],
      methods: { EFECTIVO: 0, QR: 0, TRANSFERENCIA: 0, ONLINE: 0 },
    };
    const dayNet = dayInfo.revenue - dayInfo.expenses;

    const sortedCitas = [...dayInfo.citas].sort(
      (a, b) => new Date(a.fecha_hora_inicio).getTime() - new Date(b.fecha_hora_inicio).getTime()
    );

    const citasHtml =
      sortedCitas.length === 0
        ? `<div class="empty-state" style="padding:0.75rem;">No hubo citas confirmadas en este día.</div>`
        : sortedCitas
            .map((c) => {
              const { hhmm } = getBogotaHourAndYmd(c.fecha_hora_inicio);
              const payInfo = classifyPaymentMethod(c.metodo_pago);
              const srvDisplay = formatAdminCitaServiceDisplay(c);
              const isComp = Boolean(c.completada);
              const isRet = c.estado === 'REEMBOLSO_MANUAL_PENDIENTE' || c.estado === 'REEMBOLSADA';
              const shownAmt = isRet
                ? Math.max(0, Number(c.monto_total || 0) - Number(c.monto_reembolso_80 || 0))
                : Number(c.monto_total || 0);
              return `
                <div class="cal-detail-item ${isComp ? 'ticket-completed-card' : ''}">
                  <div class="admin-item-header">
                    <div>
                      <strong>⏰ ${escapeHtml(hhmm)} · ${escapeHtml(c.cliente_nombre)}</strong>
                      <div style="font-size:0.8rem; color:var(--neutral-700);">${srvDisplay.icon} ${escapeHtml(srvDisplay.label)}</div>
                    </div>
                    <div style="text-align:right;">
                      <div style="font-weight:800; color:#137333;">+${formatCOP(shownAmt)}</div>
                      <span class="method-badge ${payInfo.cls}">${isRet ? 'Retención 20%' : payInfo.label}</span>
                    </div>
                  </div>
                  <div class="admin-item-actions" style="margin-top:0.35rem;">
                    <span class="status-badge ${isComp ? 'status-COMPLETADA' : `status-${escapeHtml(c.estado)}`}">${isComp ? '🏁 COMPLETADA' : escapeHtml(c.estado)}</span>
                    ${
                      c.estado === 'CONFIRMADA' && !isComp
                        ? `<button type="button" class="btn btn-success btn-sm" onclick="handleAdminCompleteCita('${escapeHtml(c.id)}')">✅ Completar</button>`
                        : ''
                    }
                  </div>
                </div>
              `;
            })
            .join('');

    const gastosHtml =
      dayInfo.gastos.length === 0
        ? ''
        : `
          <div style="margin-top:0.85rem;">
            <strong style="font-size:0.84rem; color:#b42318;">💸 Gastos registrados este día (${formatCOP(dayInfo.expenses)})</strong>
            <div class="admin-list" style="margin-top:0.4rem;">
              ${dayInfo.gastos
                .map(
                  (g) => `
                  <div class="cal-detail-item cal-detail-expense">
                    <div class="admin-item-header">
                      <div>
                        <strong>${escapeHtml(g.concepto)}</strong>
                        <div style="font-size:0.76rem; color:var(--neutral-500);">${escapeHtml(g.categoria)} · ${escapeHtml(g.metodo_pago)}${g.nota ? ` · ${escapeHtml(g.nota)}` : ''}</div>
                      </div>
                      <div style="display:flex; align-items:center; gap:0.45rem;">
                        <strong style="color:#b42318;">-${formatCOP(g.monto_cop)}</strong>
                        <button type="button" class="btn btn-danger-outline btn-sm" onclick="handleDeleteAdminExpense('${escapeHtml(g.id)}')" title="Eliminar gasto">🗑️</button>
                      </div>
                    </div>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        `;

    detailEl.innerHTML = `
      <div class="cal-day-detail-header">
        <div>
          <h4 style="margin:0; font-size:0.98rem; color:var(--pink-700);">📆 ${escapeHtml(formatReadableBogotaDay(selYmd))}</h4>
          <div style="font-size:0.8rem; color:var(--neutral-500); margin-top:0.15rem;">
            Ingresos: <strong style="color:#137333;">${formatCOP(dayInfo.revenue)}</strong> ·
            Gastos: <strong style="color:#b42318;">${formatCOP(dayInfo.expenses)}</strong> ·
            Neto del día: <strong style="color:${dayNet >= 0 ? '#137333' : '#b42318'};">${formatCOP(dayNet)}</strong>
          </div>
        </div>
        <div class="admin-item-actions" style="margin-top:0;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="openTurnosForDate('${selYmd}')">🌅 Ver en Turnos</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="openManualBookingForDate('${selYmd}')">➕ Agendar</button>
          <button type="button" class="btn btn-danger-outline btn-sm" onclick="openExpenseTabForDate('${selYmd}')">💸 + Gasto</button>
        </div>
      </div>
      <div class="admin-list" style="margin-top:0.65rem;">${citasHtml}</div>
      ${gastosHtml}
    `;
  }
}

// ============================================================================
// 4E. CONTROL DE GASTOS DEL SALÓN (PANEL MAMÁ)
// ============================================================================

function initExpenseFormDefaults() {
  const fechaEl = document.getElementById('gasFecha');
  if (fechaEl && !fechaEl.value) {
    fechaEl.value = getTodayBogotaYmd();
  }
}

function selectExpenseCategory(cat) {
  const hidden = document.getElementById('gasCategoria');
  if (hidden) hidden.value = cat;
  document.querySelectorAll('#gasCategoryPills .quick-tag-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cat === cat);
  });
}

function selectExpensePaymentMethod(method) {
  const hidden = document.getElementById('gasMetodoPago');
  if (hidden) hidden.value = method;
  document.querySelectorAll('#gasMetodoPills .pay-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.method === method);
  });
}

function clearExpenseMonthFilter() {
  const el = document.getElementById('gasFilterMes');
  if (el) el.value = '';
  renderAdminExpenses();
}

function renderAdminExpenses() {
  const container = document.getElementById('adminExpensesList');
  const summaryEl = document.getElementById('adminExpensesSummary');
  const badgeEl = document.getElementById('adminExpensesCountBadge');
  if (!container) return;

  const filterMes = document.getElementById('gasFilterMes')?.value || '';
  const allExpenses = state.adminExpenses || [];
  const todayYm = getTodayBogotaYmd().slice(0, 7);

  if (badgeEl) {
    const thisMonthCount = allExpenses.filter((g) => g.fecha_ymd?.startsWith(todayYm)).length;
    badgeEl.textContent = thisMonthCount > 0 ? `(${thisMonthCount})` : '';
  }

  const filtrados = allExpenses
    .filter((g) => (!filterMes ? true : String(g.fecha_ymd || '').startsWith(filterMes)))
    .filter((g) => matchesExpenseSearch(g));

  const totalMostrado = filtrados.reduce((acc, g) => acc + Number(g.monto_cop || 0), 0);
  const totalMesActual = allExpenses
    .filter((g) => String(g.fecha_ymd || '').startsWith(todayYm))
    .reduce((acc, g) => acc + Number(g.monto_cop || 0), 0);
  const totalEfectivoGastos = filtrados
    .filter((g) => g.metodo_pago === 'EFECTIVO')
    .reduce((acc, g) => acc + Number(g.monto_cop || 0), 0);
  const totalDigitalGastos = totalMostrado - totalEfectivoGastos;

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div class="cal-stat-box cal-stat-expense">
        <div class="cal-stat-label">💸 ${filterMes ? `Gastos (${escapeHtml(filterMes)})` : 'Total Gastos Mostrados'}</div>
        <div class="cal-stat-val">${formatCOP(totalMostrado)}</div>
        <div class="cal-stat-sub">${filtrados.length} registro(s)</div>
      </div>
      <div class="cal-stat-box">
        <div class="cal-stat-label">🗓️ Gastos Este Mes (${escapeHtml(todayYm)})</div>
        <div class="cal-stat-val">${formatCOP(totalMesActual)}</div>
        <div class="cal-stat-sub">Salidas acumuladas del mes</div>
      </div>
      <div class="cal-stat-box">
        <div class="cal-stat-label">💵 Pagados en Efectivo</div>
        <div class="cal-stat-val">${formatCOP(totalEfectivoGastos)}</div>
        <div class="cal-stat-sub">Salida de caja física</div>
      </div>
      <div class="cal-stat-box">
        <div class="cal-stat-label">📲 QR / Transf. / Tarjeta</div>
        <div class="cal-stat-val">${formatCOP(totalDigitalGastos)}</div>
        <div class="cal-stat-sub">Salidas digitales</div>
      </div>
    `;
  }

  if (filtrados.length === 0) {
    container.innerHTML = `<div class="empty-state">No hay gastos registrados para este filtro.</div>`;
    return;
  }

  container.innerHTML = filtrados
    .map((g) => {
      const payInfo = classifyPaymentMethod(g.metodo_pago === 'TARJETA' ? 'BOLD' : g.metodo_pago);
      return `
        <div class="admin-item expense-item-card">
          <div class="admin-item-header">
            <div>
              <strong>${escapeHtml(g.concepto)}</strong>
              <span style="font-size:0.76rem; color:var(--neutral-500);"> · <code>${escapeHtml(g.id)}</code></span>
            </div>
            <div style="display:flex; align-items:center; gap:0.4rem;">
              <span class="method-badge ${payInfo.cls}">${escapeHtml(g.metodo_pago)}</span>
              <strong style="color:#b42318; font-size:0.95rem;">-${formatCOP(g.monto_cop)}</strong>
            </div>
          </div>
          <div style="font-size:0.82rem; color:var(--neutral-700); margin-top:0.2rem;">
            🏷️ <strong>${escapeHtml(g.categoria)}</strong> · 🗓️ ${escapeHtml(g.fecha_ymd)}
            ${g.nota ? ` · 📝 ${escapeHtml(g.nota)}` : ''}
          </div>
          <div class="admin-item-actions" style="margin-top:0.4rem;">
            <button type="button" class="btn btn-danger-outline btn-sm" onclick="handleDeleteAdminExpense('${escapeHtml(g.id)}')">🗑️ Eliminar Gasto</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function showExpenseFormFeedback(type, message) {
  const el = document.getElementById('gasFormFeedback');
  if (!el) return;
  el.className = `inline-feedback ${type === 'error' ? 'error' : 'ok'}`;
  el.textContent = message;
  el.classList.remove('hidden');
  if (type === 'ok') {
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 5500);
  }
}

function refreshExpenseDependentViews() {
  renderAdminExpenses();
  renderAdminKpis();
  renderAdminCalendar();
  updateAdminSearchMatchesBar();
}

async function handleAdminExpenseSubmit(event) {
  event.preventDefault();
  const btn = document.getElementById('btnSaveExpense');
  const categoria = document.getElementById('gasCategoria')?.value || 'Insumos / Productos';
  const concepto = (document.getElementById('gasConcepto')?.value || '').trim();
  const monto_cop = parseCopAmountInput(document.getElementById('gasMonto')?.value || '');
  const fecha_ymd = document.getElementById('gasFecha')?.value || getTodayBogotaYmd();
  const metodo_pago = document.getElementById('gasMetodoPago')?.value || 'EFECTIVO';
  const nota = (document.getElementById('gasNota')?.value || '').trim();

  if (!concepto) {
    showExpenseFormFeedback('error', '⚠️ Escribe en qué fue el gasto (ej: Esmaltes, Tinte, Arriendo).');
    document.getElementById('gasConcepto')?.focus();
    return;
  }
  if (!Number.isFinite(monto_cop) || monto_cop < 100) {
    showExpenseFormFeedback('error', '⚠️ Ingresa un valor válido en pesos colombianos (mínimo $100, ej: 45000 o 45.000).');
    document.getElementById('gasMonto')?.focus();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Guardando gasto...';
  }

  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/gastos`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ categoria, concepto, monto_cop: Math.round(monto_cop), fecha_ymd, metodo_pago, nota }),
      },
      10000
    );
    if (res.status === 401) {
      showExpenseFormFeedback('error', '⚠️ Tu sesión expiró. Vuelve a iniciar sesión para guardar el gasto.');
      handleAdminLogout();
      return;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo guardar el gasto.');
    }

    if (data.gasto) {
      state.adminExpenses = [
        data.gasto,
        ...(state.adminExpenses || []).filter((g) => g.id !== data.gasto.id),
      ].sort((a, b) => {
        if (a.fecha_ymd !== b.fecha_ymd) return b.fecha_ymd.localeCompare(a.fecha_ymd);
        return String(b.created_at || '').localeCompare(String(a.created_at || ''));
      });
    }

    document.getElementById('adminExpenseForm')?.reset();
    const fechaInput = document.getElementById('gasFecha');
    if (fechaInput) fechaInput.value = fecha_ymd;
    selectExpenseCategory(categoria);
    selectExpensePaymentMethod(metodo_pago);
    refreshExpenseDependentViews();
    showExpenseFormFeedback('ok', `✅ ${data.mensaje || 'Gasto registrado correctamente en tu Control de Caja.'}`);
  } catch (err) {
    showExpenseFormFeedback('error', `❌ Error: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '💸 Guardar Gasto en Control de Caja';
    }
  }
}

async function handleDeleteAdminExpense(expenseId) {
  if (!confirm(`¿Eliminar el gasto ${expenseId}? Se recalculará tu Caja Neta automáticamente.`)) {
    return;
  }
  try {
    const { res, data } = await fetchJsonSafe(
      `${API_BASE}/api/admin/gastos/${encodeURIComponent(expenseId)}`,
      {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      },
      9000
    );
    if (res.status === 401) {
      handleAdminLogout();
      return;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo eliminar el gasto.');
    }
    state.adminExpenses = (state.adminExpenses || []).filter((g) => g.id !== expenseId);
    refreshExpenseDependentViews();
    showExpenseFormFeedback('ok', `🗑️ Gasto ${expenseId} eliminado y Caja Neta actualizada.`);
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

function switchAdminSection(section) {
  state.adminActiveSection = section || 'inicio';
  if (state.adminActiveSection === 'gastos') {
    initExpenseFormDefaults();
  }
  document.querySelectorAll('.admin-subtab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.section === state.adminActiveSection);
  });

  const map = {
    calendario: document.getElementById('adminSecCalendario'),
    gastos: document.getElementById('adminSecGastos'),
    escaner: document.getElementById('adminSecEscaner'),
    notion: document.getElementById('adminSecNotion'),
    efectivo: document.getElementById('adminSecEfectivo'),
    cotizaciones: document.getElementById('adminSecCotizaciones'),
    caja: document.getElementById('adminSecCaja'),
    turnos: document.getElementById('adminSecTurnos'),
    chats: document.getElementById('adminSecChats'),
    tickets: document.getElementById('adminSecTickets'),
    servicios: document.getElementById('adminSecServicios'),
  };
  const bottomGrid = document.getElementById('adminSecBottomGrid');

  if (state.adminActiveSection === 'all') {
    Object.values(map).forEach((el) => el && el.classList.remove('hidden'));
    if (bottomGrid) bottomGrid.classList.remove('hidden');
    return;
  }

  // Vista Resumen (por defecto): súper limpia y organizada -> Calendario + Turnos + alertas pendientes SOLO si existen
  if (state.adminActiveSection === 'inicio') {
    const hasPendingCash = state.adminCitas.some(
      (c) => c.estado === 'PENDIENTE_APROBACION' || Boolean(c.es_solicitud_efectivo)
    );
    const hasPendingQuotes = state.adminQuotes.some((q) => q.estado === 'PENDIENTE');
    const visibleInHome = new Set(['calendario', 'turnos']);
    if (hasPendingCash) visibleInHome.add('efectivo');
    if (hasPendingQuotes) visibleInHome.add('cotizaciones');

    Object.entries(map).forEach(([key, el]) => {
      if (!el) return;
      el.classList.toggle('hidden', !visibleInHome.has(key));
    });
    if (bottomGrid) bottomGrid.classList.add('hidden');
    return;
  }

  Object.entries(map).forEach(([key, el]) => {
    if (!el) return;
    el.classList.toggle('hidden', key !== state.adminActiveSection);
  });

  if (bottomGrid) {
    bottomGrid.classList.toggle(
      'hidden',
      state.adminActiveSection !== 'tickets' && state.adminActiveSection !== 'servicios'
    );
  }
}

function renderAdminKpis() {
  const confirmadas = state.adminCitas.filter((c) => c.estado === 'CONFIRMADA');
  const completadasCount = confirmadas.filter((c) => Boolean(c.completada)).length;
  const pendientesEfectivo = state.adminCitas.filter(
    (c) => c.estado === 'PENDIENTE_APROBACION' || Boolean(c.es_solicitud_efectivo)
  );
  const pendientesReembolso = state.adminCitas.filter(
    (c) => c.estado === 'REEMBOLSO_MANUAL_PENDIENTE'
  );
  const reembolsadas = state.adminCitas.filter((c) => c.estado === 'REEMBOLSADA');

  const ingresosConfirmados = confirmadas.reduce((acc, c) => acc + Number(c.monto_total || 0), 0);
  const totalPorDevolver80 = pendientesReembolso.reduce(
    (acc, c) => acc + Number(c.monto_reembolso_80 || 0),
    0
  );
  const retenciones20Ganadas = [...pendientesReembolso, ...reembolsadas].reduce(
    (acc, c) => acc + (Number(c.monto_total || 0) - Number(c.monto_reembolso_80 || 0)),
    0
  );
  const totalGastos = (state.adminExpenses || []).reduce(
    (acc, g) => acc + Number(g.monto_cop || 0),
    0
  );
  const cajaNeta = ingresosConfirmados + retenciones20Ganadas - totalGastos;

  document.getElementById('adminKpiGrid').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Ingresos Confirmados</div>
      <div class="kpi-value" style="color:#16794b;">${formatCOP(ingresosConfirmados)}</div>
      <div style="font-size:0.78rem; color:#16794b;">${confirmadas.length} cita(s) · 🏁 ${completadasCount} completada(s)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Caja Neta (Ganancia Real)</div>
      <div class="kpi-value" style="color:${cajaNeta >= 0 ? '#137333' : '#b42318'};">${formatCOP(cajaNeta)}</div>
      <div style="font-size:0.78rem; color:#b42318;">💸 Gastos totales: -${formatCOP(totalGastos)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Efectivo por Aprobar</div>
      <div class="kpi-value" style="color:#92400e;">${pendientesEfectivo.length}</div>
      <div style="font-size:0.78rem; color:#92400e;">Esperando decisión de Mamá</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Reembolsos 80% / Retención 20%</div>
      <div class="kpi-value">${formatCOP(retenciones20Ganadas)}</div>
      <div style="font-size:0.78rem; color:${pendientesReembolso.length > 0 ? '#b42318' : '#687082'};">
        ${pendientesReembolso.length > 0 ? `⚠️ ${pendientesReembolso.length} pendiente(s): ${formatCOP(totalPorDevolver80)}` : 'Sin reembolsos pendientes'}
      </div>
    </div>
  `;
}

function clearAdminDateFilter() {
  const dateFilter = document.getElementById('adminFilterFecha');
  if (dateFilter) dateFilter.value = '';
  renderAdminTurnosPorJornada();
}

function getBogotaHourAndYmd(isoString) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return { hour: 9, ymd: '', hhmm: '' };
  const bogotaMs = d.getTime() - 5 * 60 * 60 * 1000;
  const bogotaDate = new Date(bogotaMs);
  const ymd = bogotaDate.toISOString().slice(0, 10);
  const hhmm = bogotaDate.toISOString().slice(11, 16);
  const hour = bogotaDate.getUTCHours();
  return { hour, ymd, hhmm };
}

function extractMaintenanceNoteFromCita(cita) {
  const tx = String(cita?.wompi_transaction_id || '').trim();
  const match = tx.match(/(?:^|·\s*)(?:Pers|Mant):\s*([^·]+)/i);
  return match ? match[1].trim() : '';
}

function formatAdminCitaServiceDisplay(cita) {
  const tx = String(cita?.wompi_transaction_id || '').trim();
  const customMatch = tx.match(/(?:^|·\s*)Pers:\s*([^·]+)/i);
  if (customMatch && customMatch[1].trim()) {
    const detail = customMatch[1].trim();
    return {
      icon: '✨',
      label: detail,
      detail,
      kind: 'custom',
    };
  }
  const mantMatch = tx.match(/(?:^|·\s*)Mant:\s*([^·]+)/i);
  if (mantMatch && mantMatch[1].trim()) {
    const detail = mantMatch[1].trim();
    return {
      icon: '🛠️',
      label: `${cita?.servicio_nombre || 'Mantenimiento'} (${detail})`,
      detail,
      kind: 'maintenance',
    };
  }
  return {
    icon: '💇‍♀️',
    label: cita?.servicio_nombre || 'Servicio',
    detail: '',
    kind: 'standard',
  };
}

function matchesAdminStatusFilter(cita, filtroEstado, hideInactiveInAll) {
  const isComp = Boolean(cita.completada);
  const isCancelledOrDead =
    cita.estado === 'CANCELADA' || cita.estado === 'RECHAZADA' || cita.estado === 'REEMBOLSADA';
  if (filtroEstado === 'COMPLETADA') return isComp;
  if (filtroEstado === 'CONFIRMADA') return cita.estado === 'CONFIRMADA' && !isComp;
  if (filtroEstado === 'TODOS') return hideInactiveInAll ? !isComp && !isCancelledOrDead : true;
  return cita.estado === filtroEstado;
}

function renderAdminTurnosPorJornada() {
  const board = document.getElementById('adminShiftsBoard');
  if (!board) return;

  const filtroEstado = document.getElementById('adminFilterEstado')?.value || 'TODOS';
  const filtroMetodo = document.getElementById('adminFilterMetodo')?.value || 'TODOS';
  const filtroFecha = document.getElementById('adminFilterFecha')?.value || '';

  const activeTurnosTotal = state.adminCitas.filter((c) =>
    matchesAdminStatusFilter(c, 'TODOS', true)
  ).length;
  const activeBadge = document.getElementById('adminActiveTurnosBadge');
  if (activeBadge) {
    activeBadge.textContent = activeTurnosTotal > 0 ? `(${activeTurnosTotal})` : '';
  }

  const filtradas = state.adminCitas
    .filter((c) => matchesAdminStatusFilter(c, filtroEstado, true))
    .filter((c) =>
      filtroMetodo === 'TODOS' ? true : classifyPaymentMethod(c.metodo_pago).group === filtroMetodo
    )
    .filter((c) => {
      if (!filtroFecha) return true;
      const { ymd } = getBogotaHourAndYmd(c.fecha_hora_inicio);
      return ymd === filtroFecha;
    })
    .filter((c) => matchesCitaSearch(c))
    .sort((a, b) => new Date(a.fecha_hora_inicio).getTime() - new Date(b.fecha_hora_inicio).getTime());

  const turnos = {
    manana: { titulo: '🌅 Turno Mañana (08:00 - 11:59)', items: [] },
    mediodia: { titulo: '☀️ Turno Mediodía (12:00 - 14:59)', items: [] },
    tarde: { titulo: '🌇 Turno Tarde (15:00+)', items: [] },
  };

  filtradas.forEach((cita) => {
    const { hour, ymd, hhmm } = getBogotaHourAndYmd(cita.fecha_hora_inicio);
    const enriched = { ...cita, _ymd: ymd, _hhmm: hhmm };
    if (hour < 12) {
      turnos.manana.items.push(enriched);
    } else if (hour < 15) {
      turnos.mediodia.items.push(enriched);
    } else {
      turnos.tarde.items.push(enriched);
    }
  });

  board.innerHTML = Object.values(turnos)
    .map((grupo) => {
      const cardsHtml =
        grupo.items.length === 0
          ? `<div class="empty-state" style="padding:0.85rem;">Sin turnos en esta jornada</div>`
          : grupo.items
              .map((c) => {
                const reembolso80 = c.monto_reembolso_80 || Math.round(c.monto_total * 0.8);
                const payInfo = classifyPaymentMethod(c.metodo_pago);
                const srvDisplay = formatAdminCitaServiceDisplay(c);
                const waPhone = String(c.cliente_telefono || '').replace(/\D/g, '');
                const waUrl =
                  waPhone && waPhone !== '0000000000'
                    ? `https://wa.me/${waPhone.startsWith('57') ? waPhone : '57' + waPhone}`
                    : '#';
                const isComp = Boolean(c.completada);
                const canComplete = c.estado === 'CONFIRMADA' && !isComp;
                const badgeCls = isComp ? 'status-COMPLETADA' : `status-${escapeHtml(c.estado)}`;
                const badgeText = isComp ? '🏁 COMPLETADA' : c.estado;
                return `
                  <div class="ticket-mini-card ${isComp ? 'ticket-completed-card' : ''}">
                    <div class="admin-item-header">
                      <span class="ticket-time-pill">🗓️ ${escapeHtml(c._ymd)} · ⏰ ${escapeHtml(c._hhmm)}</span>
                      <span class="status-badge ${badgeCls}">${escapeHtml(badgeText)}</span>
                    </div>
                    <div style="font-weight:700; margin-top:0.25rem;">${srvDisplay.icon} ${escapeHtml(srvDisplay.label)}</div>
                    <div>👤 ${escapeHtml(c.cliente_nombre)} ${
                      waUrl !== '#'
                        ? `· <a href="${escapeHtml(waUrl)}" target="_blank" rel="noopener" style="color:#157347; font-weight:700; text-decoration:none;">📲 ${escapeHtml(c.cliente_telefono)}</a>`
                        : ''
                    }</div>
                    <div style="font-size:0.77rem; color:#667085; margin-top:0.3rem; display:flex; align-items:center; gap:0.4rem; flex-wrap:wrap;">
                      <span class="method-badge ${payInfo.cls}">${payInfo.label}</span>
                      <span><strong>${formatCOP(c.monto_total)}</strong> (80%: ${formatCOP(reembolso80)})</span>
                    </div>
                    ${
                      canComplete
                        ? `<div class="admin-item-actions" style="margin-top:0.45rem;">
                             <button type="button" class="btn btn-success btn-sm" onclick="handleAdminCompleteCita('${escapeHtml(c.id)}')" title="Marcar turno atendido y limpiar de Notion Calendar">
                               ✅ Completar y Limpiar Notion
                             </button>
                           </div>`
                        : ''
                    }
                  </div>
                `;
              })
              .join('');

      return `
        <div class="shift-column">
          <div class="shift-column-header">
            <span>${grupo.titulo}</span>
            <span class="shift-count-badge">${grupo.items.length}</span>
          </div>
          ${cardsHtml}
        </div>
      `;
    })
    .join('');
}

function renderAdminCitas() {
  const container = document.getElementById('adminCitasList');
  const filtro = document.getElementById('adminFilterEstado').value;
  const filtroMetodo = document.getElementById('adminFilterMetodo')?.value || 'TODOS';

  const lista = state.adminCitas
    .filter((c) => matchesAdminStatusFilter(c, filtro, false))
    .filter((c) =>
      filtroMetodo === 'TODOS' ? true : classifyPaymentMethod(c.metodo_pago).group === filtroMetodo
    )
    .filter((c) => matchesCitaSearch(c));

  if (lista.length === 0) {
    container.innerHTML = `<div class="empty-state">No hay citas registradas para este filtro.</div>`;
    return;
  }

  container.innerHTML = lista
    .map((c) => {
      const reembolso80 = c.monto_reembolso_80 || Math.round(c.monto_total * 0.8);
      const retencion20 = c.monto_total - reembolso80;
      const payInfo = classifyPaymentMethod(c.metodo_pago);
      const srvDisplay = formatAdminCitaServiceDisplay(c);
      const isComp = Boolean(c.completada);
      const isPendingCash = c.estado === 'PENDIENTE_APROBACION' || Boolean(c.es_solicitud_efectivo);
      const canComplete = c.estado === 'CONFIRMADA' && !isComp;
      const canCancel = !isComp && (c.estado === 'CONFIRMADA' || c.estado === 'PENDIENTE_PAGO');
      const canConfirmManual = c.estado === 'PENDIENTE_PAGO' && !isPendingCash;
      const canMarkRefunded = c.estado === 'REEMBOLSO_MANUAL_PENDIENTE';
      const badgeCls = isComp
        ? 'status-COMPLETADA'
        : `status-${escapeHtml(isPendingCash ? 'PENDIENTE_APROBACION' : c.estado)}`;
      const badgeLabel = isComp
        ? '🏁 COMPLETADA (REGISTRO)'
        : isPendingCash
          ? 'POR APROBAR'
          : c.estado;

      return `
        <div class="admin-item ${isComp ? 'ticket-completed-card' : ''}">
          <div class="admin-item-header">
            <strong>${escapeHtml(c.cliente_nombre)} (${escapeHtml(c.cliente_telefono)})</strong>
            <div style="display:flex; gap:0.35rem; align-items:center; flex-wrap:wrap;">
              <span class="method-badge ${payInfo.cls}">${payInfo.label}</span>
              <span class="status-badge ${badgeCls}">${escapeHtml(badgeLabel)}</span>
            </div>
          </div>
          <div>${srvDisplay.icon} <strong>${escapeHtml(srvDisplay.label)}</strong> · 🗓️ ${escapeHtml(formatDateTimeLocal(c.fecha_hora_inicio))}</div>
          <div>💳 Total (100%): <strong>${formatCOP(c.monto_total)}</strong> | Retención (20%): <strong>${formatCOP(retencion20)}</strong> | Reembolso (80%): <strong style="color:#185170;">${formatCOP(reembolso80)}</strong></div>
          <div style="font-size:0.76rem; color:#687082;">Ref: <code>${escapeHtml(c.wompi_reference || 'N/A')}</code> · Nota/Tx: <code>${escapeHtml(c.wompi_transaction_id || 'Pendiente')}</code></div>
          <div class="admin-item-actions">
            ${
              canComplete
                ? `<button type="button" class="btn btn-success btn-sm" onclick="handleAdminCompleteCita('${escapeHtml(c.id)}')">✅ Completar (Limpiar Notion)</button>`
                : ''
            }
            ${
              isPendingCash
                ? `<button type="button" class="btn btn-success btn-sm" onclick="handleAdminCashDecision('${escapeHtml(c.id)}', 'APROBAR')">✅ Aceptar Efectivo</button>
                   <button type="button" class="btn btn-danger-outline btn-sm" onclick="handleAdminCashDecision('${escapeHtml(c.id)}', 'RECHAZAR')">❌ Rechazar</button>`
                : ''
            }
            ${
              canConfirmManual
                ? `<button type="button" class="btn btn-success btn-sm" onclick="handleAdminConfirmManualPayment('${escapeHtml(c.id)}', 'EFECTIVO')">💵 Cobré Efectivo</button>
                   <button type="button" class="btn btn-primary btn-sm" onclick="handleAdminConfirmManualPayment('${escapeHtml(c.id)}', 'QR')">📲 Cobré QR</button>
                   <button type="button" class="btn btn-secondary btn-sm" onclick="handleAdminConfirmManualPayment('${escapeHtml(c.id)}', 'TRANSFERENCIA')">🏦 Cobré Transf.</button>`
                : ''
            }
            ${
              c.client_manage_url
                ? `<button type="button" class="btn btn-secondary btn-sm" onclick="copyTextToClipboard('${escapeHtml(c.client_manage_url)}')">🔗 Copiar Ticket</button>`
                : ''
            }
            ${
              canCancel
                ? `<button type="button" class="btn btn-danger btn-sm" onclick="handleAdminCancelCita('${escapeHtml(c.id)}', ${reembolso80})">⚠️ Cancelar (80%: ${formatCOP(reembolso80)})</button>`
                : ''
            }
            ${
              canMarkRefunded
                ? `<button type="button" class="btn btn-success btn-sm" onclick="handleAdminMarkRefunded('${escapeHtml(c.id)}', ${reembolso80})">✅ Marcar 80% (${formatCOP(reembolso80)}) Reembolsado</button>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    alert('Enlace privado de la clienta copiado al portapapeles.');
  } catch {
    prompt('Copia el enlace privado de la clienta:', text);
  }
}

async function handleAdminCancelCita(citaId, reembolso80) {
  if (
    !confirm(
      `¿Cancelar esta cita como Administradora?\nSe notificará por WhatsApp a la clienta y quedará pendiente el reembolso del 80% (${formatCOP(reembolso80)}).`
    )
  ) {
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/citas/${encodeURIComponent(citaId)}/cancelar`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo cancelar la cita');
    }
    await loadAdminData();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

async function handleAdminMarkRefunded(citaId, reembolso80) {
  if (
    !confirm(
      `¿Confirmas que ya transferiste el reembolso del 80% (${formatCOP(reembolso80)}) a la clienta?\nSe actualizará el estado a REEMBOLSADA y se enviará confirmación por WhatsApp.`
    )
  ) {
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/citas/${encodeURIComponent(citaId)}/reembolsar`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo actualizar el reembolso');
    }
    await loadAdminData();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

// ============================================================================
// 5. GESTIÓN DEL CATÁLOGO DE SERVICIOS DESDE EL PANEL DE MAMÁ
// ============================================================================
function renderAdminServices() {
  const container = document.getElementById('adminServicesList');
  if (state.adminServicios.length === 0) {
    container.innerHTML = `<div class="empty-state">No hay servicios en el catálogo.</div>`;
    return;
  }

  container.innerHTML = state.adminServicios
    .map((s) => {
      const isMaint = isMaintenanceServiceObj(s);
      const reembolso80 = Math.round(s.precio_cop * 0.8);
      return `
        <div class="admin-item" style="opacity:${isMaint || s.activo ? '1' : '0.6'}">
          <div class="admin-item-header">
            <div>
              <span class="service-cat-tag">${escapeHtml(s.categoria || 'General')}</span>
              <strong>${isMaint ? '🛠️ ' : ''}${escapeHtml(s.nombre)}</strong>
            </div>
            <strong>${isMaint && s.precio_cop <= 0 ? 'Valor según cotización' : formatCOP(s.precio_cop)} (${s.duracion_minutos} min)</strong>
          </div>
          <div style="font-size:0.8rem; color:#687082;">${escapeHtml(s.descripcion)}</div>
          <div style="font-size:0.76rem; margin-top:0.25rem;">
            ${
              isMaint && s.precio_cop <= 0
                ? 'Estado: <strong>🛠️ Servicio Interno (Citas manuales & Cotizador)</strong>'
                : `Estado: <strong>${s.activo ? 'Activo' : 'Inactivo'}</strong> · Reembolso 80%: ${formatCOP(reembolso80)}`
            }
          </div>
          ${
            isMaint && s.precio_cop <= 0
              ? ''
              : `
                <div class="admin-item-actions">
                  <button type="button" class="btn btn-secondary btn-sm" onclick="startEditService(${s.id})">✏️ Editar</button>
                  <button type="button" class="btn btn-danger-outline btn-sm" onclick="toggleServiceActive(${s.id}, ${s.activo ? 0 : 1})">
                    ${s.activo ? 'Desactivar' : 'Activar'}
                  </button>
                </div>
              `
          }
        </div>
      `;
    })
    .join('');
}

function startEditService(id) {
  const srv = state.adminServicios.find((s) => Number(s.id) === Number(id));
  if (!srv) return;

  document.getElementById('srvEditId').value = String(srv.id);
  document.getElementById('srvCategoria').value = srv.categoria || 'General';
  document.getElementById('srvNombre').value = srv.nombre;
  document.getElementById('srvDescripcion').value = srv.descripcion;
  document.getElementById('srvDuracion').value = String(srv.duracion_minutos);
  document.getElementById('srvPrecio').value = String(srv.precio_cop);

  document.getElementById('btnSaveService').textContent = '💾 Actualizar Servicio';
  document.getElementById('btnCancelEditService').classList.remove('hidden');
}

function resetServiceForm() {
  document.getElementById('srvEditId').value = '';
  document.getElementById('adminServiceForm').reset();
  document.getElementById('srvDuracion').value = '60';
  document.getElementById('btnSaveService').textContent = '➕ Guardar Servicio';
  document.getElementById('btnCancelEditService').classList.add('hidden');
}

async function handleSaveService(event) {
  event.preventDefault();
  const editId = document.getElementById('srvEditId').value.trim();
  const payload = {
    categoria: document.getElementById('srvCategoria').value.trim(),
    nombre: document.getElementById('srvNombre').value.trim(),
    descripcion: document.getElementById('srvDescripcion').value.trim(),
    duracion_minutos: Number(document.getElementById('srvDuracion').value),
    precio_cop: Math.round(parseCopAmountInput(document.getElementById('srvPrecio').value)),
    activo: 1,
  };
  if (!Number.isFinite(payload.precio_cop) || payload.precio_cop < 1000) {
    alert('Ingresa un precio válido en pesos colombianos (mínimo $1.000 COP).');
    document.getElementById('srvPrecio')?.focus();
    return;
  }

  const url = editId
    ? `${API_BASE}/api/servicios/${encodeURIComponent(editId)}`
    : `${API_BASE}/api/servicios`;
  const method = editId ? 'PUT' : 'POST';

  try {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Error guardando el servicio');
    }

    resetServiceForm();
    await loadAdminData();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

async function toggleServiceActive(id, nuevoActivo) {
  try {
    const res = await fetch(`${API_BASE}/api/servicios/${encodeURIComponent(id)}`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ activo: nuevoActivo }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo cambiar el estado del servicio');
    }
    await loadAdminData();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

// ============================================================================
// 5B. ESCÁNER DE AGENDA FÍSICA CON GEMINI VISION -> SUPABASE + NOTION CALENDAR
// ============================================================================
function getDeviceLocalYmd() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function initOcrMonthDefault() {
  const monthInput = document.getElementById('ocrMonthRef');
  if (monthInput && !monthInput.value) {
    monthInput.value = getDeviceLocalYmd().slice(0, 7);
  }
}

function triggerOcrPhotoPicker() {
  const input = document.getElementById('ocrPhotoInput');
  if (input) {
    input.value = '';
    input.click();
  }
}

function compressImageForOcr(file, maxWidth = 1600, quality = 0.86) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer el archivo de imagen.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de imagen no soportado.'));
      img.onload = () => {
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (w > maxWidth) {
          h = Math.round((h * maxWidth) / w);
          w = maxWidth;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('No se pudo procesar la imagen en el navegador.'));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({
          base64: dataUrl.split(',')[1] || '',
          mimeType: 'image/jpeg',
          previewUrl: dataUrl,
        });
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

async function handleOcrPhotosSelected(event) {
  const files = Array.from(event.target?.files || []);
  if (!files.length || !state.adminToken) return;

  const statusBox = document.getElementById('ocrStatusBox');
  const btn = document.getElementById('btnOcrSelectPhotos');
  const monthRef = document.getElementById('ocrMonthRef')?.value || getDeviceLocalYmd().slice(0, 7);
  const hint = (document.getElementById('ocrHint')?.value || '').trim();
  const todayLocal = getDeviceLocalYmd();

  if (btn) {
    btn.disabled = true;
    btn.textContent = `🔍 Analizando ${files.length} foto(s) con Gemini Vision...`;
  }
  if (statusBox) {
    statusBox.classList.remove('hidden');
  }

  let totalAdded = 0;
  const summaries = [];

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (statusBox) {
        statusBox.innerHTML = `<div class="loading-box">📸 Optimizando y leyendo foto ${i + 1} de ${files.length} (${escapeHtml(file.name)}) con Gemini Vision...</div>`;
      }

      const compressed = await compressImageForOcr(file);
      const { res, data } = await fetchJsonSafe(
        `${API_BASE}/api/admin/agenda-ocr`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            image_base64: compressed.base64,
            mime_type: compressed.mimeType,
            reference_month: monthRef,
            reference_today: todayLocal,
            hint,
          }),
        },
        32000
      );

      if (!res.ok || !data.ok) {
        summaries.push(`⚠️ Foto ${i + 1}: ${data.error || 'No se pudo leer'}`);
        continue;
      }

      const detected = Array.isArray(data.citas) ? data.citas : [];
      detected.forEach((item) => {
        state.ocrDrafts.push({
          _uid: `ocr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          selected: true,
          cliente_nombre: item.cliente_nombre || '',
          cliente_telefono: item.cliente_telefono || '',
          fecha_ymd: item.fecha_ymd || todayLocal,
          hora_hhmm: item.hora_hhmm || '10:00',
          servicio_id: Number(item.servicio_id || state.adminServicios[0]?.id || 1),
          monto_cop: Number(item.monto_cop || 25000),
          metodo_pago: item.metodo_pago || 'EFECTIVO',
          estado: item.estado || 'CONFIRMADA',
          notas: item.notas || '',
          confianza: item.confianza || 'media',
          texto_original: item.texto_original || '',
        });
      });

      totalAdded += detected.length;
      summaries.push(`✅ Foto ${i + 1}: ${data.resumen_pagina || `${detected.length} cita(s)`}`);
    }

    if (statusBox) {
      statusBox.innerHTML = `
        <div class="result-box" style="margin-top:0;">
          <strong>🤖 Lectura completada (${totalAdded} cita/s nueva/s detectada/s)</strong>
          <div style="margin-top:0.35rem; font-size:0.8rem;">${summaries.map((s) => `<div>${escapeHtml(s)}</div>`).join('')}</div>
        </div>
      `;
    }
    renderOcrDrafts();
  } catch (err) {
    if (statusBox) {
      statusBox.innerHTML = `<div class="alert-error">Error leyendo fotos: ${escapeHtml(err.message)}</div>`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '📷 Tomar Foto o Subir Más Hojas de la Agenda';
    }
  }
}

function renderOcrDrafts() {
  const container = document.getElementById('ocrResultsContainer');
  const actionsBar = document.getElementById('ocrActionsBar');
  const importBtn = document.getElementById('btnOcrImportAll');
  if (!container) return;

  if (state.ocrDrafts.length === 0) {
    container.innerHTML = '';
    actionsBar?.classList.add('hidden');
    return;
  }

  actionsBar?.classList.remove('hidden');
  const selectedCount = state.ocrDrafts.filter((d) => d.selected).length;
  if (importBtn && !importBtn.disabled) {
    importBtn.textContent = `✅ Guardar ${selectedCount} Cita(s) en Agenda y Subir a Notion`;
  }

  const mantSrv = getMaintenanceServiceFromAdmin();
  const mantVal = mantSrv ? String(mantSrv.id) : 'MANTENIMIENTO';
  const activos = state.adminServicios.filter((s) => s.activo === 1 && !isMaintenanceServiceObj(s));
  const srvLista =
    activos.length > 0
      ? activos
      : state.adminServicios.filter((s) => !isMaintenanceServiceObj(s));

  container.innerHTML = state.ocrDrafts
    .map((draft, idx) => {
      const confBadge =
        draft.confianza === 'alta'
          ? '<span class="status-badge status-CONFIRMADA">🟢 Clara</span>'
          : draft.confianza === 'baja'
            ? '<span class="status-badge status-REEMBOLSO_MANUAL_PENDIENTE">🔴 Revisar</span>'
            : '<span class="status-badge status-PENDIENTE_APROBACION">🟡 Verificar</span>';

      const isDraftMaint =
        String(draft.servicio_id) === mantVal ||
        String(draft.servicio_id).toUpperCase() === 'MANTENIMIENTO';
      const mantOption = `<option value="${escapeHtml(mantVal)}" ${isDraftMaint ? 'selected' : ''}>🛠️ [Mantenimiento] Mantenimiento (Valor acordado)</option>`;
      const srvOptions =
        mantOption +
        srvLista
          .map(
            (s) =>
              `<option value="${s.id}" ${!isDraftMaint && Number(s.id) === Number(draft.servicio_id) ? 'selected' : ''}>[${escapeHtml(s.categoria || 'General')}] ${escapeHtml(s.nombre)} (${formatCOP(s.precio_cop)})</option>`
          )
          .join('');

      return `
        <div class="ocr-draft-card ${draft.selected ? '' : 'ocr-draft-dimmed'}">
          <div class="admin-item-header">
            <label class="checkbox-inline" style="margin:0;">
              <input type="checkbox" ${draft.selected ? 'checked' : ''} onchange="updateOcrDraftField(${idx}, 'selected', this.checked)" />
              <strong>Cita #${idx + 1}</strong>
            </label>
            <div style="display:flex; gap:0.4rem; align-items:center;">
              ${confBadge}
              <button type="button" class="btn btn-danger-outline btn-sm" onclick="removeOcrDraft(${idx})">🗑️</button>
            </div>
          </div>
          ${
            draft.texto_original
              ? `<div class="ocr-original-line">📝 Cuaderno: <em>"${escapeHtml(draft.texto_original)}"</em></div>`
              : ''
          }
          <div class="form-row" style="margin-top:0.5rem;">
            <div class="form-group" style="margin-bottom:0.55rem;">
              <label>Nombre Clienta</label>
              <input type="text" class="form-control" value="${escapeHtml(draft.cliente_nombre)}" onchange="updateOcrDraftField(${idx}, 'cliente_nombre', this.value)" />
            </div>
            <div class="form-group" style="margin-bottom:0.55rem;">
              <label>WhatsApp (Opcional)</label>
              <input type="tel" class="form-control" value="${escapeHtml(draft.cliente_telefono)}" placeholder="Ej: 3105551234" onchange="updateOcrDraftField(${idx}, 'cliente_telefono', this.value)" />
            </div>
          </div>
          <div class="form-row">
            <div class="form-group" style="margin-bottom:0.55rem;">
              <label>Fecha</label>
              <input type="date" class="form-control" value="${escapeHtml(draft.fecha_ymd)}" onchange="updateOcrDraftField(${idx}, 'fecha_ymd', this.value)" />
            </div>
            <div class="form-group" style="margin-bottom:0.55rem;">
              <label>Hora</label>
              <input type="time" class="form-control" value="${escapeHtml(draft.hora_hhmm)}" onchange="updateOcrDraftField(${idx}, 'hora_hhmm', this.value)" />
            </div>
          </div>
          <div class="form-row">
            <div class="form-group" style="margin-bottom:0.55rem;">
              <label>Servicio</label>
              <select class="form-control" onchange="updateOcrDraftService(${idx}, this.value)">${srvOptions}</select>
            </div>
            <div class="form-group" style="margin-bottom:0.55rem;">
              <label>${isDraftMaint ? 'Valor Acordado (COP)' : 'Valor (COP)'}</label>
              <input type="number" class="form-control" min="1000" step="1000" value="${Number(draft.monto_cop || 0) || ''}" placeholder="${isDraftMaint ? 'Valor cotizado' : 'Ej: 45000'}" onchange="updateOcrDraftField(${idx}, 'monto_cop', Number(this.value))" />
            </div>
          </div>
          <div class="form-row">
            <div class="form-group" style="margin-bottom:0.2rem;">
              <label>Medio de Pago</label>
              <select class="form-control" onchange="updateOcrDraftField(${idx}, 'metodo_pago', this.value)">
                <option value="EFECTIVO" ${draft.metodo_pago === 'EFECTIVO' ? 'selected' : ''}>💵 Efectivo</option>
                <option value="QR" ${draft.metodo_pago === 'QR' ? 'selected' : ''}>📲 Código QR</option>
                <option value="TRANSFERENCIA" ${draft.metodo_pago === 'TRANSFERENCIA' ? 'selected' : ''}>🏦 Transferencia</option>
                <option value="BOLD" ${draft.metodo_pago === 'BOLD' ? 'selected' : ''}>💳 Bold / Tarjeta</option>
              </select>
            </div>
            <div class="form-group" style="margin-bottom:0.2rem;">
              <label>Notas (se guardan en Notion)</label>
              <input type="text" class="form-control" value="${escapeHtml(draft.notas)}" placeholder="${isDraftMaint ? 'Ej: Mant. uñas acrílicas / Cotización' : 'Ej: Abonó $20.000 / Diseño francés'}" onchange="updateOcrDraftField(${idx}, 'notas', this.value)" />
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function updateOcrDraftField(idx, field, value) {
  if (!state.ocrDrafts[idx]) return;
  state.ocrDrafts[idx][field] = value;
  if (field === 'selected') {
    renderOcrDrafts();
  }
}

function updateOcrDraftService(idx, newSrvId) {
  if (!state.ocrDrafts[idx]) return;
  const isMaintVal =
    String(newSrvId).toUpperCase() === 'MANTENIMIENTO' ||
    String(newSrvId) === getManualMaintenanceSelectValue();
  state.ocrDrafts[idx].servicio_id =
    String(newSrvId).toUpperCase() === 'MANTENIMIENTO' ? 'MANTENIMIENTO' : Number(newSrvId);
  if (!isMaintVal) {
    const srv = state.adminServicios.find((s) => Number(s.id) === Number(newSrvId));
    if (srv && srv.precio_cop >= 1000 && (!state.ocrDrafts[idx].monto_cop || state.ocrDrafts[idx].monto_cop < 1000)) {
      state.ocrDrafts[idx].monto_cop = srv.precio_cop;
    }
  }
  renderOcrDrafts();
}

function removeOcrDraft(idx) {
  state.ocrDrafts.splice(idx, 1);
  renderOcrDrafts();
}

function addEmptyOcrRow() {
  const firstSrv =
    state.adminServicios.find((s) => s.activo === 1 && !isMaintenanceServiceObj(s)) ||
    state.adminServicios[0];
  state.ocrDrafts.push({
    _uid: `manual_${Date.now()}`,
    selected: true,
    cliente_nombre: '',
    cliente_telefono: '',
    fecha_ymd: getDeviceLocalYmd(),
    hora_hhmm: '10:00',
    servicio_id: firstSrv?.id || 1,
    monto_cop: firstSrv?.precio_cop || 25000,
    metodo_pago: 'EFECTIVO',
    estado: 'CONFIRMADA',
    notas: '',
    confianza: 'alta',
    texto_original: '',
  });
  renderOcrDrafts();
}

function clearOcrDrafts() {
  if (state.ocrDrafts.length > 0 && !confirm('¿Limpiar la lista de citas escaneadas?')) return;
  state.ocrDrafts = [];
  document.getElementById('ocrStatusBox')?.classList.add('hidden');
  renderOcrDrafts();
}

async function handleOcrBulkImport() {
  if (!state.adminToken) return;
  const chosen = state.ocrDrafts.filter((d) => d.selected && d.cliente_nombre.trim());
  if (chosen.length === 0) {
    alert('Marca al menos una cita con nombre de clienta para guardar.');
    return;
  }

  const btn = document.getElementById('btnOcrImportAll');
  const BATCH_SIZE = 10;
  let totalCreated = 0;
  let totalSyncedNotion = 0;
  let totalSkipped = 0;
  const allErrors = [];

  try {
    for (let offset = 0; offset < chosen.length; offset += BATCH_SIZE) {
      const slice = chosen.slice(offset, offset + BATCH_SIZE);
      if (btn) {
        btn.disabled = true;
        btn.textContent = `⏳ Guardando ${offset + 1}-${Math.min(offset + BATCH_SIZE, chosen.length)} de ${chosen.length} en Agenda y Notion...`;
      }

      const { res, data } = await fetchJsonSafe(
        `${API_BASE}/api/admin/citas/importar-lote`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ citas: slice }),
        },
        30000
      );

      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'No se pudieron importar las citas.');
      }

      totalCreated += Number(data.created || 0);
      totalSyncedNotion += Number(data.synced_notion || 0);
      totalSkipped += Number(data.skipped_duplicates || 0);
      if (Array.isArray(data.errors)) {
        allErrors.push(...data.errors);
      }
    }

    const errNote =
      allErrors.length > 0
        ? `\n\n⚠️ Avisos:\n${allErrors.slice(0, 5).join('\n')}`
        : '';

    alert(
      `✅ ¡Importación completada!\n\n` +
        `• Citas guardadas en agenda web: ${totalCreated}\n` +
        `• Citas subidas a Notion Calendar: ${totalSyncedNotion}\n` +
        `• Duplicadas omitidas: ${totalSkipped}${errNote}`
    );

    state.ocrDrafts = [];
    renderOcrDrafts();
    document.getElementById('ocrStatusBox')?.classList.add('hidden');
    await loadAdminData();
  } catch (err) {
    alert(`Error importando citas: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      renderOcrDrafts();
    }
  }
}

// ============================================================================
// 6. ASISTENTE IA HÍBRIDO EN LA WEB & COTIZADOR DE UÑAS / CABELLO (AVISO A MAMÁ)
// ============================================================================
function openConciergeModal(initialTab = 'cotizar', preselectCategory = '') {
  const modal = document.getElementById('conciergeModal');
  if (modal) {
    modal.classList.remove('hidden');
    switchConciergeTab(initialTab);
    if (preselectCategory) {
      const catEl = document.getElementById('quoteCategoria');
      if (catEl) {
        catEl.value = preselectCategory;
        onQuoteCategoryChange();
      }
    }
  }
}

function closeConciergeModal() {
  const modal = document.getElementById('conciergeModal');
  if (modal) modal.classList.add('hidden');
}

function switchConciergeTab(tab) {
  const isQuote = tab === 'cotizar';
  document.getElementById('cTabCotizar')?.classList.toggle('active', isQuote);
  document.getElementById('cTabChat')?.classList.toggle('active', !isQuote);
  document.getElementById('conciergePaneCotizar')?.classList.toggle('hidden', !isQuote);
  document.getElementById('conciergePaneChat')?.classList.toggle('hidden', isQuote);
}

function onQuoteCategoryChange() {
  const catEl = document.getElementById('quoteCategoria');
  const maintGroup = document.getElementById('quoteMantenimientoGroup');
  const maintTipo = document.getElementById('quoteMantenimientoTipo');
  const descLabel = document.getElementById('quoteDescripcionLabel');
  const descInput = document.getElementById('quoteDescripcion');
  if (!catEl) return;

  const isMaint = String(catEl.value || '').toLowerCase().includes('mantenimiento');
  if (maintGroup) maintGroup.classList.toggle('hidden', !isMaint);
  if (maintTipo) {
    maintTipo.required = isMaint;
    if (!isMaint) maintTipo.value = '';
  }

  onQuoteMaintenanceTypeChange();

  if (descLabel) {
    descLabel.textContent = isMaint
      ? 'Cuéntanos cómo está actualmente para darte el valor exacto'
      : 'Describe tu diseño o cabello';
  }
  if (descInput) {
    descInput.placeholder = isMaint
      ? 'Ej: Me hice uñas acrílicas hace 25 días, se me partió 1 uña y quiero cambiar el tono a francés... o retoque de keratina en raíz'
      : 'Ej: Cabello a media espalda castaño oscuro, quiero balayage tono caramelo... o uñas acrílicas #3 con diseño francés y brillos';
  }
}

function onQuoteMaintenanceTypeChange() {
  const catEl = document.getElementById('quoteCategoria');
  const maintTipo = document.getElementById('quoteMantenimientoTipo');
  const otroWrap = document.getElementById('quoteMantenimientoOtroWrap');
  const otroInput = document.getElementById('quoteMantenimientoOtro');
  const isMaint = Boolean(catEl && String(catEl.value || '').toLowerCase().includes('mantenimiento'));
  const isOtro = isMaint && maintTipo?.value === 'Otro';

  if (otroWrap) otroWrap.classList.toggle('hidden', !isOtro);
  if (otroInput) {
    otroInput.required = isOtro;
    if (!isOtro) otroInput.value = '';
  }
}

async function handleQuoteSubmit(event) {
  event.preventDefault();
  const btn = document.getElementById('btnQuoteSubmit');
  const box = document.getElementById('quoteResultBox');

  const categoria = document.getElementById('quoteCategoria').value;
  const isMaint = String(categoria || '').toLowerCase().includes('mantenimiento');
  let mantenimientoPara = '';
  if (isMaint) {
    const tipo = (document.getElementById('quoteMantenimientoTipo')?.value || '').trim();
    const otro = (document.getElementById('quoteMantenimientoOtro')?.value || '').trim();
    mantenimientoPara = tipo === 'Otro' ? otro : tipo;
    if (!mantenimientoPara) {
      box.classList.remove('hidden');
      box.innerHTML = `<div class="alert-error">Por favor especifica para qué servicio es el mantenimiento.</div>`;
      return;
    }
  }

  const payload = {
    categoria,
    mantenimiento_para: isMaint ? mantenimientoPara : undefined,
    cliente_nombre: document.getElementById('quoteNombre').value.trim(),
    cliente_telefono: document.getElementById('quoteTelefono').value.trim(),
    descripcion_diseno: document.getElementById('quoteDescripcion').value.trim(),
    fecha_tentativa: document.getElementById('quoteFecha').value.trim(),
  };

  btn.disabled = true;
  btn.textContent = 'Enviando cotización y avisando a nuestra especialista...';
  box.classList.add('hidden');

  try {
    const res = await fetch(`${API_BASE}/api/cotizaciones`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudo enviar la cotización.');
    }

    document.getElementById('quoteForm').reset();
    onQuoteCategoryChange();
    box.classList.remove('hidden');
    box.innerHTML = `
      <strong>✨ ¡Cotización enviada con éxito!</strong>
      <p style="margin-top:0.35rem;">${escapeHtml(data.mensaje)}</p>
      <p style="margin-top:0.3rem; font-size:0.8rem;">💰 <strong>${escapeHtml(data.estimado_orientativo)}</strong></p>
      <p style="margin-top:0.35rem; font-size:0.78rem;">¿Tienes foto actual o de inspiración? Puedes enviarla directo a nuestro WhatsApp: <a href="https://wa.me/573124597896" target="_blank" rel="noopener" style="color:var(--pink-700); font-weight:700;">+57 312 459 7896</a></p>
    `;
  } catch (err) {
    box.classList.remove('hidden');
    box.innerHTML = `<div class="alert-error">${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '📲 Enviar Cotización y Avisar a la Especialista';
  }
}

function linkifySafeText(rawText) {
  const escaped = escapeHtml(rawText).replace(/\n/g, '<br />');
  return escaped.replace(
    /(https:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener" style="color:var(--pink-700); font-weight:700; text-decoration:underline;">$1</a>'
  );
}

async function handleWebChatSubmit(event) {
  event.preventDefault();
  const input = document.getElementById('webChatInput');
  const btn = document.getElementById('btnWebChatSend');
  const box = document.getElementById('webChatMessages');
  if (!input || !box) return;

  const text = input.value.trim();
  if (!text) return;

  box.innerHTML += `
    <div class="chat-bubble chat-bubble-client">
      <div style="font-size:0.68rem; font-weight:800; opacity:0.75; margin-bottom:0.15rem;">Tú</div>
      <div>${escapeHtml(text)}</div>
    </div>
  `;
  box.scrollTop = box.scrollHeight;
  input.value = '';
  input.disabled = true;
  btn.disabled = true;

  const typingId = `typing_${Date.now()}`;
  box.innerHTML += `
    <div id="${typingId}" class="chat-bubble chat-bubble-bot">
      <em>Escribiendo... ✨</em>
    </div>
  `;
  box.scrollTop = box.scrollHeight;

  try {
    const res = await fetch(`${API_BASE}/api/chat-web`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: text,
        history: state.webChatHistory,
      }),
    });
    const data = await res.json();
    document.getElementById(typingId)?.remove();

    const reply = data.reply || data.error || 'Ocurrió un error, intenta de nuevo.';
    state.webChatHistory.push({ role: 'user', text });
    state.webChatHistory.push({ role: 'model', text: reply });
    if (state.webChatHistory.length > 12) {
      state.webChatHistory = state.webChatHistory.slice(state.webChatHistory.length - 12);
    }

    const checkoutMatch = reply.match(/https:\/\/checkout\.(?:bold|wompi)\.co\/[^\s<)]+/i);
    const payCtaHtml = checkoutMatch
      ? `<div><a href="${escapeHtml(checkoutMatch[0])}" class="web-chat-pay-btn">💳 Ir Directo a Pagar Ahora</a></div>`
      : '';

    box.innerHTML += `
      <div class="chat-bubble chat-bubble-bot">
        <div style="font-size:0.68rem; font-weight:800; opacity:0.75; margin-bottom:0.15rem;">Spa Superlook Concierge ✨</div>
        <div>${linkifySafeText(reply)}</div>
        ${payCtaHtml}
      </div>
    `;
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    document.getElementById(typingId)?.remove();
    box.innerHTML += `<div class="alert-error">${escapeHtml(err.message)}</div>`;
  } finally {
    input.disabled = false;
    btn.disabled = false;
    input.focus();
  }
}

window.addEventListener('DOMContentLoaded', initApp);

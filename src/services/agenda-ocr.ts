import { Env, formatCOP, ServicioRow } from '../types';

export interface DetectedAgendaAppointment {
  cliente_nombre: string;
  cliente_telefono?: string;
  fecha_ymd: string;
  hora_hhmm: string;
  servicio_id: number;
  servicio_texto?: string;
  monto_cop: number;
  metodo_pago: 'EFECTIVO' | 'QR' | 'TRANSFERENCIA' | 'BOLD';
  estado: 'CONFIRMADA' | 'PENDIENTE_PAGO';
  notas?: string;
  confianza: 'alta' | 'media' | 'baja';
  texto_original?: string;
}

export interface AgendaOcrResult {
  ok: boolean;
  citas: DetectedAgendaAppointment[];
  resumen_pagina?: string;
  model_used?: string;
  error?: string;
}

const OCR_GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite',
];

function buildMonthCalendarGuide(referenceMonthYm: string): string {
  const match = referenceMonthYm.match(/^(\d{4})-(\d{2})$/);
  const nowBogota = new Date(Date.now() - 5 * 60 * 60 * 1000);
  const year = match ? Number(match[1]) : nowBogota.getUTCFullYear();
  const monthIdx = match ? Number(match[2]) - 1 : nowBogota.getUTCMonth();

  const dias = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const meses = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
  ];

  const blocks: string[] = [];
  for (let offset = 0; offset <= 1; offset++) {
    const start = new Date(Date.UTC(year, monthIdx + offset, 1));
    const y = start.getUTCFullYear();
    const m = start.getUTCMonth();
    const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const items: string[] = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(Date.UTC(y, m, day));
      const ymd = `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      items.push(`${dias[d.getUTCDay()]} ${day} = ${ymd}`);
    }
    blocks.push(`${meses[m]} ${y}:\n${items.join(' | ')}`);
  }

  return blocks.join('\n\n');
}

function normalizeTimeHhmm(raw: string): string {
  const s = String(raw || '').trim().toLowerCase();
  const match = s.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
  if (!match) return '10:00';
  let h = Number(match[1]);
  const m = match[2] ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  const meridiem = match[3] || '';

  if (meridiem.startsWith('p') && h < 12) h += 12;
  else if (meridiem.startsWith('a') && h === 12) h = 0;
  else if (!meridiem && h >= 1 && h <= 6) {
    // En salón de belleza en Colombia (08:00 a 19:00), horas 1..6 sin AM/PM son de la tarde (13:00..18:00)
    h += 12;
  }

  h = Math.min(21, Math.max(7, h));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function normalizeDateYmd(raw: string, fallbackYmd: string): string {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmy) {
    const day = String(Number(dmy[1])).padStart(2, '0');
    const month = String(Number(dmy[2])).padStart(2, '0');
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${year}-${month}-${day}`;
  }
  return fallbackYmd;
}

function stripJsonFences(text: string): string {
  const trimmed = (text || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Analiza una foto de agenda física escrita a mano usando Gemini Vision
 * y devuelve todas las citas detectadas estructuradas y mapeadas al catálogo de Spa Superlook.
 */
export async function parseHandwrittenAgendaPhoto(
  env: Env,
  params: {
    imageBase64: string;
    mimeType?: string;
    referenceMonth?: string; // YYYY-MM
    referenceTodayYmd?: string; // YYYY-MM-DD (fecha real del cel/tablet)
    hint?: string;
  }
): Promise<AgendaOcrResult> {
  if (!env.GEMINI_API_KEY) {
    return { ok: false, citas: [], error: 'GEMINI_API_KEY no está configurada en el servidor.' };
  }

  const cleanBase64 = (params.imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    return { ok: false, citas: [], error: 'No se recibió ninguna imagen válida.' };
  }

  const { results: servicios } = await env.DB.prepare(
    `SELECT id, categoria, nombre, descripcion, duracion_minutos, precio_cop, activo
     FROM servicios
     WHERE activo = 1 OR LOWER(categoria) = 'mantenimiento' OR LOWER(nombre) = 'mantenimiento'
     ORDER BY categoria ASC, id ASC`
  ).all<ServicioRow>();

  const srvList = servicios || [];
  const defaultSrv = srvList[0];

  const todayFallback =
    params.referenceTodayYmd && /^\d{4}-\d{2}-\d{2}$/.test(params.referenceTodayYmd)
      ? params.referenceTodayYmd
      : new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const refMonth =
    params.referenceMonth && /^\d{4}-\d{2}$/.test(params.referenceMonth)
      ? params.referenceMonth
      : todayFallback.slice(0, 7);

  const calendarGuide = buildMonthCalendarGuide(refMonth);
  const catalogGuide = srvList
    .map(
      (s) =>
        `ID=${s.id} | [${s.categoria || 'General'}] ${s.nombre} | ${s.duracion_minutos} min | ${
          s.precio_cop > 0 ? `Base ${formatCOP(s.precio_cop)}` : 'Valor acordado en cotización'
        }`
    )
    .join('\n');

  const prompt = `Eres un experto leyendo agendas físicas y cuadernos escritos a mano en español de Colombia para una estética / peluquería llamada "Spa Superlook".

TAREA:
Lee CUIDADOSAMENTE cada línea, fecha, hora, nombre, servicio, teléfono, valor y nota escrita a mano en esta foto de agenda y extrae TODAS las citas que encuentres.

FECHA DE REFERENCIA ACTUAL: ${todayFallback} (Mes/Año principal de la agenda: ${refMonth})
${params.hint ? `PISTA ADICIONAL DEL USUARIO: ${params.hint}` : ''}

CALENDARIO EXACTO DE REFERENCIA (úsalo para convertir "Lunes 21", "Miércoles 23", etc. a YYYY-MM-DD exacto):
${calendarGuide}

CATÁLOGO OFICIAL DE SERVICIOS DE SPA SUPERLOOK (asigna SIEMPRE el servicio_id más cercano):
${catalogGuide}

REGLAS CRÍTICAS DE LECTURA DE LETRA A MANO:
1. Horario típico del salón: 08:00 a 19:00. Si dice "2", "2:30", "3", "4", "5" sin AM/PM, es de la tarde ("14:00", "14:30", "15:00", "16:00", "17:00"). Si dice "8", "9", "10", "11", es de la mañana ("08:00".."11:00"). Si no tiene hora escrita, usa "10:00" y marca confianza "baja".
2. Abreviaturas comunes en Colombia:
   - "mant" / "mantenimiento" / "retoque" -> Mantenimiento (anota en "notas" para qué es el mantenimiento, ej. "Uñas acrílicas" o "Pestañas")
   - "mani" / "manic" / "uñas trad" -> Manicure Tradicional
   - "semi" / "semiperm" -> Manicure Semipermanente Unicolor (o con Diseño si dice diseño/decor/nail art)
   - "acril" / "acrílicas" -> Uñas en Acrílico
   - "press" / "soft" -> Uñas Soft Gel / Press-On
   - "poligel" / "gel" -> Extensiones en Gel / Poligel
   - "pedi" / "pies" -> Pedicure Tradicional o Semipermanente
   - "kera" / "alisado" -> Keratina
   - "cirugia" -> Cirugía Capilar
   - "laminado" -> Laminado Capilar
   - "tinte" / "color" / "raiz" -> Analogía de Color / Colorimetría
   - "balay" -> Balayage Profesional
   - "baby" -> Babylights
   - "mechas" / "rayitos" / "ilum" -> Mechas / Iluminaciones / Rayitos
   - "corte" / "cepillado" -> Corte de Cabello & Asesoría de Imagen
   - "pestañas" / "pelo a pelo" / "3D" / "punto" -> servicio correspondiente en Pestañas & Mirada
3. Valores en pesos colombianos: si dice "45", "45k", "45 mil", "$45.000", significa 45000. Si NO hay valor escrito en el cuaderno, usa el precio base del servicio_id del catálogo.
4. Si una cita está CLARAMENTE TACHADA o dice "CANCELADA" / "NO VINO", NO la incluyas (o menciónalo en resumen_pagina).
5. Si en una misma línea/hora una clienta tiene 2 servicios (ej. "Mani + Pedi"), puedes crear 1 registro combinado usando el servicio principal, sumar el precio si está escrito, y anotar ambos servicios en "notas" y "servicio_texto".
6. En "texto_original" copia literalmente lo que interpretaste de la línea manuscrita para que el usuario pueda verificar fácil.
7. En "confianza" pon: "alta" (muy clara), "media" (algún dato dudoso o inferido), "baja" (letra muy difícil o falta hora/fecha).

DEVUELVE EXCLUSIVAMENTE JSON VÁLIDO con esta estructura exacta (sin texto extra fuera del JSON):
{
  "resumen_pagina": "Breve resumen (ej: Hoja del lunes 21 al miércoles 23 de diciembre, 6 citas detectadas)",
  "citas": [
    {
      "cliente_nombre": "Nombre completo o como aparezca",
      "cliente_telefono": "Solo dígitos si aparece teléfono, o cadena vacía",
      "fecha_ymd": "YYYY-MM-DD",
      "hora_hhmm": "HH:mm en formato 24h",
      "servicio_id": 1,
      "servicio_texto": "Nombre del servicio escrito en el cuaderno",
      "monto_cop": 25000,
      "metodo_pago": "EFECTIVO",
      "estado": "CONFIRMADA",
      "notas": "Abonos, detalles de diseño, color o aclaraciones",
      "confianza": "alta",
      "texto_original": "Texto manuscrito tal cual aparece"
    }
  ]
}`;

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          {
            inlineData: {
              mimeType: params.mimeType || 'image/jpeg',
              data: cleanBase64,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.15,
      responseMimeType: 'application/json',
    },
  };

  let lastErr = 'No se pudo contactar a Gemini Vision.';

  for (const model of OCR_GEMINI_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(22000),
      });

      if (!res.ok) {
        const errText = await res.text();
        lastErr = `Gemini (${model}) HTTP ${res.status}: ${errText.slice(0, 180)}`;
        console.error(lastErr);
        continue;
      }

      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };

      const rawText = (json.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join('\n')
        .trim();

      if (!rawText) {
        lastErr = `Gemini (${model}) devolvió una respuesta vacía.`;
        continue;
      }

      const parsed = JSON.parse(stripJsonFences(rawText)) as {
        resumen_pagina?: string;
        citas?: Array<Record<string, unknown>>;
      };

      const rawCitas = Array.isArray(parsed.citas) ? parsed.citas : [];
      const sanitized: DetectedAgendaAppointment[] = rawCitas
        .map((item) => {
          const reqSrvId = Number(item.servicio_id || 0);
          const matchedSrv =
            srvList.find((s) => s.id === reqSrvId) || defaultSrv || { id: 1, precio_cop: 25000 };

          const rawAmount = Number(String(item.monto_cop || '').replace(/[^\d]/g, ''));
          const montoCop =
            Number.isFinite(rawAmount) && rawAmount >= 1000
              ? Math.round(rawAmount)
              : matchedSrv.precio_cop;

          const metodoRaw = String(item.metodo_pago || 'EFECTIVO').toUpperCase();
          const metodoPago: DetectedAgendaAppointment['metodo_pago'] =
            metodoRaw === 'QR' || metodoRaw === 'TRANSFERENCIA' || metodoRaw === 'BOLD'
              ? metodoRaw
              : 'EFECTIVO';

          const estadoRaw = String(item.estado || 'CONFIRMADA').toUpperCase();
          const estado: DetectedAgendaAppointment['estado'] =
            estadoRaw === 'PENDIENTE_PAGO' ? 'PENDIENTE_PAGO' : 'CONFIRMADA';

          const confRaw = String(item.confianza || 'media').toLowerCase();
          const confianza: DetectedAgendaAppointment['confianza'] =
            confRaw === 'alta' || confRaw === 'baja' ? confRaw : 'media';

          return {
            cliente_nombre: String(item.cliente_nombre || 'Clienta Agenda').trim().slice(0, 120),
            cliente_telefono: String(item.cliente_telefono || '').replace(/\D/g, '').slice(0, 15),
            fecha_ymd: normalizeDateYmd(String(item.fecha_ymd || ''), todayFallback),
            hora_hhmm: normalizeTimeHhmm(String(item.hora_hhmm || '10:00')),
            servicio_id: matchedSrv.id,
            servicio_texto: String(item.servicio_texto || '').trim().slice(0, 140),
            monto_cop: montoCop,
            metodo_pago: metodoPago,
            estado,
            notas: String(item.notas || '').trim().slice(0, 240),
            confianza,
            texto_original: String(item.texto_original || '').trim().slice(0, 200),
          };
        })
        .filter((c) => Boolean(c.cliente_nombre));

      return {
        ok: true,
        citas: sanitized,
        resumen_pagina: String(parsed.resumen_pagina || `${sanitized.length} cita(s) detectada(s).`),
        model_used: model,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : 'Error analizando foto con Gemini Vision';
      console.error(`OCR error (${model}):`, lastErr);
    }
  }

  return {
    ok: false,
    citas: [],
    error: `No se pudo leer la foto en este momento (${lastErr}). Intenta con mejor luz o recorta la página.`,
  };
}

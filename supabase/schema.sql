-- ============================================================================
-- MIGRACIÓN SUPABASE (PostgreSQL) - SPA SUPERLOOK (COLOMBIA)
-- Compatible 100% con el esquema de Cloudflare D1 y el adaptador RPC d1_exec
-- ============================================================================

DROP TABLE IF EXISTS public.citas CASCADE;
DROP TABLE IF EXISTS public.servicios CASCADE;
DROP TABLE IF EXISTS public.chat_sesiones CASCADE;

-- 1. Tabla de servicios de Spa Superlook (organizados por categoría)
CREATE TABLE public.servicios (
  id SERIAL PRIMARY KEY,
  categoria TEXT NOT NULL DEFAULT 'General',
  nombre TEXT NOT NULL,
  descripcion TEXT NOT NULL,
  duracion_minutos INTEGER NOT NULL,
  precio_cop INTEGER NOT NULL,
  activo INTEGER DEFAULT 1
);

-- 2. Tabla de citas y estado de pagos / reembolsos (80% devolución / 20% retención)
CREATE TABLE public.citas (
  id TEXT PRIMARY KEY,
  cliente_nombre TEXT NOT NULL,
  cliente_telefono TEXT NOT NULL,
  servicio_id INTEGER NOT NULL REFERENCES public.servicios(id),
  fecha_hora_inicio TEXT NOT NULL,
  fecha_hora_fin TEXT NOT NULL,
  estado TEXT NOT NULL CHECK (
    estado IN (
      'PENDIENTE_APROBACION',
      'PENDIENTE_PAGO',
      'CONFIRMADA',
      'CANCELADA',
      'RECHAZADA',
      'REEMBOLSO_MANUAL_PENDIENTE',
      'REEMBOLSADA'
    )
  ),
  monto_total INTEGER NOT NULL,
  monto_reembolso_80 INTEGER NOT NULL,
  wompi_reference TEXT UNIQUE,
  wompi_transaction_id TEXT,
  metodo_pago TEXT,
  recordatorio_24h INTEGER DEFAULT 0,
  recordatorio_2h INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_citas_fechas ON public.citas(fecha_hora_inicio, fecha_hora_fin);
CREATE INDEX idx_citas_estado ON public.citas(estado);
CREATE INDEX idx_citas_wompi_reference ON public.citas(wompi_reference);

-- 3. Tabla de sesiones de conversación del Bot de WhatsApp (Gemini)
CREATE TABLE public.chat_sesiones (
  telefono TEXT PRIMARY KEY,
  historial_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 4. Tablas relacionales V3 (cotizaciones, gastos, bloqueos, deduplicación webhooks, CRM y metadatos de citas)
CREATE TABLE IF NOT EXISTS public.cotizaciones (
  code TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  estado TEXT NOT NULL,
  cliente_telefono TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.gastos_caja (
  id TEXT PRIMARY KEY,
  fecha_ymd TEXT NOT NULL,
  categoria TEXT NOT NULL,
  concepto TEXT NOT NULL,
  monto_cop INTEGER NOT NULL,
  metodo_pago TEXT NOT NULL,
  nota TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gastos_caja_fecha ON public.gastos_caja(fecha_ymd);

CREATE TABLE IF NOT EXISTS public.bloqueos_agenda (
  id TEXT PRIMARY KEY,
  fecha_inicio_iso TEXT NOT NULL,
  fecha_fin_iso TEXT NOT NULL,
  motivo TEXT NOT NULL,
  todo_el_dia INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bloqueos_agenda_fechas ON public.bloqueos_agenda(fecha_inicio_iso, fecha_fin_iso);

CREATE TABLE IF NOT EXISTS public.webhook_eventos (
  event_id TEXT PRIMARY KEY,
  canal TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.fichas_clientas (
  telefono TEXT PRIMARY KEY,
  nombre TEXT NOT NULL,
  notas_tecnicas TEXT NOT NULL DEFAULT '',
  alergias TEXT NOT NULL DEFAULT '',
  tono_formula TEXT NOT NULL DEFAULT '',
  preferencias TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.citas_meta (
  cita_id TEXT PRIMARY KEY,
  modalidad_pago TEXT NOT NULL DEFAULT 'TOTAL',
  monto_online_esperado INTEGER NOT NULL DEFAULT 0,
  monto_pagado INTEGER NOT NULL DEFAULT 0,
  saldo_pendiente INTEGER NOT NULL DEFAULT 0,
  metodo_saldo TEXT,
  combo_servicios_json TEXT,
  terminos_aceptados_at TEXT,
  reagendamientos INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Activar Row Level Security (RLS) para que solo el backend (service_role) acceda
ALTER TABLE public.servicios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.citas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_sesiones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cotizaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gastos_caja ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bloqueos_agenda ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_eventos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fichas_clientas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.citas_meta ENABLE ROW LEVEL SECURITY;

-- 5. Función RPC segura de UNA SOLA PASADA (solo accesible por service_role) para el adaptador D1 en Vercel
CREATE OR REPLACE FUNCTION public.d1_exec(
  sql_query text,
  sql_params jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  final_sql text := '';
  param_count int := COALESCE(jsonb_array_length(sql_params), 0);
  len int := char_length(COALESCE(sql_query, ''));
  pos int := 1;
  pos_cursor int := 0;
  ch text;
  nxt text;
  j int;
  num_str text;
  idx int;
  elem jsonb;
  elem_type text;
  replacement text;
  trimmed_upper text;
  res_rows jsonb := '[]'::jsonb;
  affected int := 0;
  inserted_id int := 0;
BEGIN
  IF param_count = 0 THEN
    final_sql := sql_query;
  ELSE
    WHILE pos <= len LOOP
      ch := substr(sql_query, pos, 1);
      nxt := CASE WHEN pos < len THEN substr(sql_query, pos + 1, 1) ELSE '' END;

      IF ch = '-' AND nxt = '-' THEN
        j := pos + 2;
        WHILE j <= len AND substr(sql_query, j, 1) <> E'\n' LOOP
          j := j + 1;
        END LOOP;
        IF j <= len THEN j := j + 1; END IF;
        final_sql := final_sql || substr(sql_query, pos, j - pos);
        pos := j;
      ELSIF ch = '/' AND nxt = '*' THEN
        j := pos + 2;
        WHILE j < len AND NOT (substr(sql_query, j, 1) = '*' AND substr(sql_query, j + 1, 1) = '/') LOOP
          j := j + 1;
        END LOOP;
        j := LEAST(len + 1, j + 2);
        final_sql := final_sql || substr(sql_query, pos, j - pos);
        pos := j;
      ELSIF ch = '''' THEN
        j := pos + 1;
        WHILE j <= len LOOP
          IF substr(sql_query, j, 1) = '''' THEN
            IF j < len AND substr(sql_query, j + 1, 1) = '''' THEN
              j := j + 2;
            ELSE
              j := j + 1;
              EXIT;
            END IF;
          ELSE
            j := j + 1;
          END IF;
        END LOOP;
        final_sql := final_sql || substr(sql_query, pos, j - pos);
        pos := j;
      ELSIF ch = '"' THEN
        j := pos + 1;
        WHILE j <= len LOOP
          IF substr(sql_query, j, 1) = '"' THEN
            IF j < len AND substr(sql_query, j + 1, 1) = '"' THEN
              j := j + 2;
            ELSE
              j := j + 1;
              EXIT;
            END IF;
          ELSE
            j := j + 1;
          END IF;
        END LOOP;
        final_sql := final_sql || substr(sql_query, pos, j - pos);
        pos := j;
      ELSIF ch = '?' THEN
        j := pos + 1;
        WHILE j <= len AND substr(sql_query, j, 1) ~ '[0-9]' LOOP
          j := j + 1;
        END LOOP;
        IF j > pos + 1 THEN
          num_str := substr(sql_query, pos + 1, j - pos - 1);
          idx := num_str::int - 1;
          pos := j;
        ELSE
          idx := pos_cursor;
          pos_cursor := pos_cursor + 1;
          pos := pos + 1;
        END IF;

        IF idx >= 0 AND idx < param_count THEN
          elem := sql_params -> idx;
          elem_type := jsonb_typeof(elem);
          IF elem_type = 'null' THEN
            replacement := 'NULL';
          ELSIF elem_type = 'number' THEN
            replacement := elem #>> '{}';
          ELSIF elem_type = 'boolean' THEN
            replacement := CASE WHEN (elem::boolean) THEN '1' ELSE '0' END;
          ELSE
            replacement := quote_literal(replace(elem #>> '{}', chr(0), ''));
          END IF;
        ELSE
          replacement := 'NULL';
        END IF;
        final_sql := final_sql || replacement;
      ELSE
        final_sql := final_sql || ch;
        pos := pos + 1;
      END IF;
    END LOOP;
  END IF;

  trimmed_upper := upper(btrim(final_sql));

  IF trimmed_upper LIKE 'SELECT%' THEN
    EXECUTE 'SELECT COALESCE(jsonb_agg(row_to_json(t)), ''[]''::jsonb) FROM (' || final_sql || ') t'
      INTO res_rows;
    RETURN jsonb_build_object(
      'results', COALESCE(res_rows, '[]'::jsonb),
      'changes', jsonb_array_length(COALESCE(res_rows, '[]'::jsonb)),
      'last_row_id', 0
    );
  ELSIF trimmed_upper LIKE 'INSERT INTO SERVICIOS%' THEN
    EXECUTE final_sql || ' RETURNING id' INTO inserted_id;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN jsonb_build_object(
      'results', '[]'::jsonb,
      'changes', affected,
      'last_row_id', COALESCE(inserted_id, 0)
    );
  ELSE
    EXECUTE final_sql;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN jsonb_build_object(
      'results', '[]'::jsonb,
      'changes', affected,
      'last_row_id', 0
    );
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.d1_exec(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.d1_exec(text, jsonb) TO service_role;

-- 5. Catálogo oficial real de servicios de Spa Superlook
INSERT INTO public.servicios (categoria, nombre, descripcion, duracion_minutos, precio_cop, activo) VALUES
  ('Uñas & Manicure', 'Manicure Tradicional', 'Limpieza profunda de cutícula, limado, exfoliación suave, hidratación y esmaltado tradicional. Mantenimiento sugerido cada 25 días.', 45, 22000, 1),
  ('Uñas & Manicure', 'Manicure Semipermanente Unicolor', 'Manicure detallado y esmaltado semipermanente en tono plano de larga duración (21–25 días). Tarifa base sin decoración.', 60, 25000, 1),
  ('Uñas & Manicure', 'Manicure Semipermanente con Diseño', 'Esmaltado semipermanente con decoración personalizada o nail art. Tarifa establecida promedio (rango $25.000–$60.000 según diseño o retiro; cotizable con foto).', 75, 45000, 1),
  ('Uñas & Manicure', 'Uñas en Acrílico (Esculpidas)', 'Extensión y estructura resistente en acrílico con acabado profesional. Tarifa base (rango $60.000–$90.000 según largo y diseño; envíanos foto para cotización exacta).', 120, 65000, 1),
  ('Uñas & Manicure', 'Uñas Soft Gel / Press-On', 'Sistema Soft Gel / Press-On liviano, elegante y de acabado natural. Tarifa base (rango $75.000–$100.000 según largo y decoración; cotizable con foto).', 90, 75000, 1),
  ('Uñas & Manicure', 'Extensiones en Gel / Poligel', 'Extensión y refuerzo en gel o poligel de alta durabilidad y ligereza. Tarifa base (rango $75.000–$110.000 según largo y diseño; cotizable con foto).', 120, 80000, 1),
  ('Pedicure & Spa Pies', 'Pedicure Esmaltado Tradicional', 'Limpieza profunda de pies, exfoliación, retiro de durezas, hidratación y esmaltado tradicional.', 50, 28000, 1),
  ('Pedicure & Spa Pies', 'Pedicure Esmaltado Semipermanente', 'Pedicure spa completo con esmaltado semipermanente de larga duración (rango $40.000–$55.000 según diseño; cotizable con foto).', 65, 40000, 1),
  ('Tratamientos Capilares', 'Keratina (Alisado Profesional)', 'Alisado profesional y control profundo de frizz con brillo espejo. Tarifa base cabello corto/medio ($160.000–$320.000 según largo y volumen; cotizable con foto).', 180, 160000, 1),
  ('Tratamientos Capilares', 'Cirugía Capilar', 'Reconstrucción intensiva, sellado de cutícula y reducción de volumen y frizz. Tarifa base ($140.000–$280.000 según largo y abundancia; cotizable con foto).', 150, 140000, 1),
  ('Tratamientos Capilares', 'Laminado Capilar', 'Sellado térmico efecto espejo para suavidad extrema, hidratación y brillo seda. Tarifa base ($95.000–$180.000 según largo del cabello; cotizable con foto).', 90, 95000, 1),
  ('Tratamientos Capilares', 'Ampolleta de Reestructuración Capilar', 'Terapia intensiva de nutrición y reparación profunda de la fibra capilar maltratada o procesada.', 45, 45000, 1),
  ('Cabello, Corte & Color', 'Corte de Cabello & Asesoría de Imagen', 'Diagnóstico capilar, asesoría de imagen personalizada según tu rostro y corte profesional con lavado y secado.', 45, 35000, 1),
  ('Cabello, Corte & Color', 'Analogía de Color / Colorimetría', 'Asesoría cromática personalizada, tintura global o retoque de color profesional. Tarifa base ($110.000–$220.000 según largo y cantidad de tinte; cotizable con foto).', 120, 110000, 1),
  ('Cabello, Corte & Color', 'Balayage Profesional', 'Técnica degradada de iluminación a mano alzada con matización y protección capilar. Tarifa base ($220.000–$420.000 según largo, base actual y tono; cotizable con foto).', 210, 220000, 1),
  ('Cabello, Corte & Color', 'Babylights (Baby Highlights)', 'Micro-reflejos ultrafinos de efecto natural y luminoso con matización profesional. Tarifa base ($190.000–$360.000 según largo y abundancia; cotizable con foto).', 180, 190000, 1),
  ('Cabello, Corte & Color', 'Mechas / Iluminaciones / Rayitos', 'Diseño de mechas, iluminaciones o rayitos personalizados según tu colorimetría. Tarifa base ($160.000–$320.000 según largo y técnica; cotizable con foto).', 165, 160000, 1),
  ('Pestañas & Mirada', 'Pestañas en Tira (Aplicación Profesional)', 'Postura profesional de pestañas en tira adaptadas a la forma de tu ojo, ideales para eventos y ocasiones especiales.', 20, 25000, 1),
  ('Pestañas & Mirada', 'Pestañas Punto a Punto', 'Aplicación de racimos ligeros punto a punto para realce y volumen inmediato en la mirada.', 40, 40000, 1),
  ('Pestañas & Mirada', 'Extensiones de Pestañas Pelo a Pelo (Efecto Natural)', 'Extensión clásica fibra por fibra con acabado sutil, elegante y natural adaptado a tus pestañas.', 105, 85000, 1),
  ('Pestañas & Mirada', 'Extensiones de Pestañas Volumen 3D', 'Diseño de abanicos ligeros 3D para una mirada más densa, definida y glamorosa sin maltratar tu pestaña natural.', 120, 115000, 1),
  ('Mantenimiento', 'Mantenimiento', 'Servicio de mantenimiento (uñas, cabello, pestañas u otro) con valor acordado en cotización con la especialista.', 60, 0, 0);

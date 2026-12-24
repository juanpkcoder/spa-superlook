-- ============================================================================
-- MIGRACIÓN SEGURA SIN PÉRDIDA DE DATOS - SPA SUPERLOOK V3
-- 1. Reemplaza public.d1_exec por versión segura de UNA SOLA PASADA (sin colisión ?1/?2)
-- 2. Crea tablas relacionales v3 con Row Level Security (RLS):
--    cotizaciones, gastos_caja, bloqueos_agenda, webhook_eventos, fichas_clientas, citas_meta
-- (Ejecutar en Supabase -> SQL Editor; no borra ningún dato existente)
-- ============================================================================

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

ALTER TABLE public.cotizaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gastos_caja ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bloqueos_agenda ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_eventos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fichas_clientas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.citas_meta ENABLE ROW LEVEL SECURITY;

-- Función RPC segura de UNA SOLA PASADA (solo accesible por service_role)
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

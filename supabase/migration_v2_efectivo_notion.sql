-- ============================================================================
-- MIGRACIÓN SEGURA SIN PÉRDIDA DE DATOS - SPA SUPERLOOK V2
-- Habilita el estado nativo PENDIENTE_APROBACION / RECHAZADA para solicitudes
-- de pago en efectivo en `public.citas` sin borrar ningún dato existente.
-- (Ejecutar en Supabase -> SQL Editor)
-- ============================================================================

ALTER TABLE public.citas DROP CONSTRAINT IF EXISTS citas_estado_check;

ALTER TABLE public.citas
  ADD CONSTRAINT citas_estado_check CHECK (
    estado IN (
      'PENDIENTE_APROBACION',
      'PENDIENTE_PAGO',
      'CONFIRMADA',
      'CANCELADA',
      'RECHAZADA',
      'REEMBOLSO_MANUAL_PENDIENTE',
      'REEMBOLSADA'
    )
  );

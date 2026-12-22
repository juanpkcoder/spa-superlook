import { Context } from 'hono';
import { Env } from '../types';

const encoder = new TextEncoder();

// Rate limiter en memoria con ventana deslizante (protección contra fuerza bruta y spam)
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

/**
 * Aplica límite de peticiones por clave (ej. IP + ruta) en una ventana de tiempo.
 */
export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = rateLimitStore.get(key);

  // Limpieza oportunista para evitar crecimiento infinito en memoria
  if (rateLimitStore.size > 500) {
    for (const [k, v] of rateLimitStore.entries()) {
      if (v.resetAt <= now) rateLimitStore.delete(k);
    }
  }

  if (!entry || entry.resetAt <= now) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (entry.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * Obtiene la IP del cliente desde headers de Cloudflare / Vercel.
 */
export function getClientIp(c: Context<{ Bindings: Env }>): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    'unknown'
  );
}

/**
 * Genera un HMAC-SHA256 en formato hexadecimal usando Web Crypto API.
 */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const keyData = encoder.encode(secret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signatureBuffer = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message));
  const hashArray = Array.from(new Uint8Array(signatureBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Comparación de strings en tiempo constante para evitar ataques de timing.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Obtiene el secreto maestro para firmar tokens del dashboard y enlaces de citas.
 */
export function getDashboardSigningSecret(env: Env): string {
  return (env.ADMIN_DASHBOARD_SECRET || '').trim();
}

/**
 * Genera el token HMAC exclusivo para que una clienta consulte o cancele únicamente su cita.
 */
export async function generateCitaAccessToken(citaId: string, env: Env): Promise<string> {
  const secret = getDashboardSigningSecret(env) || 'superlook-dev-fallback-secret-change-in-prod';
  return hmacSha256Hex(secret, `cita:${citaId}`);
}

/**
 * Verifica el token HMAC de acceso a una cita específica.
 */
export async function verifyCitaAccessToken(
  citaId: string,
  token: string | undefined | null,
  env: Env
): Promise<boolean> {
  if (!citaId || !token) return false;
  const expected = await generateCitaAccessToken(citaId, env);
  return timingSafeEqualStr(expected.toLowerCase(), token.trim().toLowerCase());
}

/**
 * Construye la URL firmada hacia el Dashboard para que la clienta vea o cancele su cita.
 */
export async function buildClientCitaUrl(env: Env, citaId: string): Promise<{
  token: string;
  url: string;
}> {
  const token = await generateCitaAccessToken(citaId, env);
  const baseUrl = (env.DASHBOARD_URL || 'https://spa-superlook.vercel.app').replace(/\/$/, '');
  const url = `${baseUrl}/?cita=${encodeURIComponent(citaId)}&token=${encodeURIComponent(token)}`;
  return { token, url };
}

/**
 * Genera y verifica un token HMAC exclusivo para que Mamá apruebe o rechace
 * una solicitud de pago en efectivo en 1 toque desde WhatsApp sin abrir el dashboard.
 */
export async function generateAdminActionToken(citaId: string, env: Env): Promise<string> {
  const secret = getDashboardSigningSecret(env) || 'superlook-dev-fallback-secret-change-in-prod';
  return hmacSha256Hex(secret, `admin-cash-action:${citaId}`);
}

export async function verifyAdminActionToken(
  citaId: string,
  token: string | undefined | null,
  env: Env
): Promise<boolean> {
  if (!citaId || !token) return false;
  const expected = await generateAdminActionToken(citaId, env);
  return timingSafeEqualStr(expected.toLowerCase(), token.trim().toLowerCase());
}

export async function buildAdminCashDecisionUrl(env: Env, citaId: string): Promise<string> {
  const token = await generateAdminActionToken(citaId, env);
  const baseUrl = (env.DASHBOARD_URL || 'https://spa-superlook.vercel.app').replace(/\/$/, '');
  return `${baseUrl}/api/efectivo/${encodeURIComponent(citaId)}/decidir?token=${encodeURIComponent(token)}`;
}

export const ADMIN_SESSION_COOKIE_NAME = 'superlook_admin_session';
export const ADMIN_SESSION_SHORT_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
export const ADMIN_SESSION_REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días (sliding)

/**
 * Genera un token de sesión administrativo firmado con HMAC-SHA256
 * (24 horas estándar o 30 días cuando Mamá marca "Recordar sesión").
 */
export async function createAdminSessionToken(
  env: Env,
  options: { rememberMe?: boolean } = {}
): Promise<{ token: string; expiresInHours: number; maxAgeSec: number }> {
  const secret = getDashboardSigningSecret(env);
  if (!secret) {
    throw new Error('ADMIN_DASHBOARD_SECRET no está configurado.');
  }
  const rememberMe = Boolean(options.rememberMe);
  const ttlMs = rememberMe ? ADMIN_SESSION_REMEMBER_TTL_MS : ADMIN_SESSION_SHORT_TTL_MS;
  const prefix = rememberMe ? 'admin30' : 'admin';
  const exp = Date.now() + ttlMs;
  const payload = `${prefix}.${exp}`;
  const sig = await hmacSha256Hex(secret, payload);
  return {
    token: `${payload}.${sig}`,
    expiresInHours: Math.round(ttlMs / (60 * 60 * 1000)),
    maxAgeSec: Math.round(ttlMs / 1000),
  };
}

function extractCookieValue(cookieHeader: string | undefined | null, name: string): string {
  if (!cookieHeader) return '';
  const pairs = cookieHeader.split(';');
  for (const rawPair of pairs) {
    const idx = rawPair.indexOf('=');
    if (idx === -1) continue;
    const k = rawPair.slice(0, idx).trim();
    if (k === name) {
      return rawPair.slice(idx + 1).trim();
    }
  }
  return '';
}

export function isHttpsRequest(c: Context<{ Bindings: Env }>): boolean {
  const proto = (c.req.header('x-forwarded-proto') || '').toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  return c.req.url.startsWith('https://');
}

export function buildAdminSessionCookieHeader(
  token: string,
  options: { rememberMe: boolean; isHttps: boolean }
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (options.isHttps) {
    parts.push('Secure');
  }
  if (options.rememberMe) {
    parts.push(`Max-Age=${Math.round(ADMIN_SESSION_REMEMBER_TTL_MS / 1000)}`);
  }
  return parts.join('; ');
}

export function buildClearAdminSessionCookieHeader(isHttps: boolean): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

async function verifyAdminTokenString(
  token: string,
  secret: string
): Promise<{ valid: boolean; rememberMe: boolean; exp: number }> {
  const trimmed = (token || '').trim();
  if (!trimmed) return { valid: false, rememberMe: false, exp: 0 };

  if (timingSafeEqualStr(trimmed, secret)) {
    return { valid: true, rememberMe: false, exp: Date.now() + ADMIN_SESSION_SHORT_TTL_MS };
  }

  const parts = trimmed.split('.');
  if (parts.length !== 3 || (parts[0] !== 'admin' && parts[0] !== 'admin30')) {
    return { valid: false, rememberMe: false, exp: 0 };
  }

  const exp = Number(parts[1]);
  const providedSig = parts[2].toLowerCase();
  if (!Number.isFinite(exp) || Date.now() > exp) {
    return { valid: false, rememberMe: false, exp: 0 };
  }

  const expectedSig = (await hmacSha256Hex(secret, `${parts[0]}.${parts[1]}`)).toLowerCase();
  if (!timingSafeEqualStr(providedSig, expectedSig)) {
    return { valid: false, rememberMe: false, exp: 0 };
  }

  return {
    valid: true,
    rememberMe: parts[0] === 'admin30',
    exp,
  };
}

/**
 * Verifica si el request cuenta con sesión administrativa válida, ya sea mediante
 * cookie HttpOnly firmada (`superlook_admin_session`) o header `Authorization: Bearer`.
 */
export async function verifyAdminRequestDetailed(
  c: Context<{ Bindings: Env }>
): Promise<{ valid: boolean; via: 'cookie' | 'bearer' | 'none'; rememberMe: boolean; exp: number }> {
  const secret = getDashboardSigningSecret(c.env);
  if (!secret) {
    return { valid: false, via: 'none', rememberMe: false, exp: 0 };
  }

  // 1. Revisar cookie HttpOnly segura primero
  const cookieToken = extractCookieValue(c.req.header('Cookie'), ADMIN_SESSION_COOKIE_NAME);
  if (cookieToken) {
    const cookieCheck = await verifyAdminTokenString(cookieToken, secret);
    if (cookieCheck.valid) {
      return { valid: true, via: 'cookie', rememberMe: cookieCheck.rememberMe, exp: cookieCheck.exp };
    }
  }

  // 2. Respaldo: header Authorization: Bearer <token>
  const authHeader = c.req.header('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    const bearerCheck = await verifyAdminTokenString(bearerToken, secret);
    if (bearerCheck.valid) {
      return { valid: true, via: 'bearer', rememberMe: bearerCheck.rememberMe, exp: bearerCheck.exp };
    }
  }

  return { valid: false, via: 'none', rememberMe: false, exp: 0 };
}

/**
 * Verifica si el request incluye una sesión de administrador válida (cookie HttpOnly o Bearer).
 */
export async function isValidAdminRequest(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const check = await verifyAdminRequestDetailed(c);
  return check.valid;
}

/**
 * Valida la firma X-Hub-Signature-256 enviada por Meta WhatsApp Cloud API
 * usando META_APP_SECRET.
 */
export async function verifyMetaWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined | null,
  metaAppSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedHex = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  const expectedHex = (await hmacSha256Hex(metaAppSecret, rawBody)).toLowerCase();
  return timingSafeEqualStr(providedHex, expectedHex);
}

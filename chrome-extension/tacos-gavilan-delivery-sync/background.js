/**
 * Tacos Gavilan — Delivery Sync Bridge (Manifest V3 Service Worker)
 *
 * Sincroniza de forma legítima y segura las sesiones autorizadas de DoorDash,
 * Uber Eats y Grubhub (perfil corporativo ap@tacosgavilan.com) hacia:
 *   - Producción: https://tacosgavilan.vercel.app/api/delivery-reconciliation/sync-session
 *   - Localhost:  http://localhost:3000/api/delivery-reconciliation/sync-session (opcional/simultáneo)
 *
 * Nota de arquitectura:
 * - Producción y localhost comparten la misma base de datos de Supabase, por lo que
 *   sincronizar a Producción actualiza ambos entornos automáticamente; habilitar
 *   localhost simultáneamente permite validar cambios locales al instante sin
 *   afectar Producción si localhost está apagado.
 * - CERO bypass de CAPTCHA/2FA y CERO apertura automática de pestañas de login.
 * - CERO persistencia de cookies o tokens en logs locales.
 */

const PRODUCTION_ORIGIN = 'https://tacosgavilan.vercel.app';
const LOCALHOST_ORIGIN = 'http://localhost:3000';
const SYNC_SESSION_PATH = '/api/delivery-reconciliation/sync-session';

const CONFIG_STORAGE_KEY = 'tgDeliverySyncConfig';
const STATE_STORAGE_KEY = 'tgDeliverySyncState';

const PERIODIC_ALARM_NAME = 'tg-delivery-periodic-sync';
const PERIODIC_INTERVAL_MINUTES = 30;
const MIN_RESYNC_SAME_HASH_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEBOUNCE_DELAY_MS = 15 * 1000; // 15 seconds

const UBER_AUTH_COOKIE_WHITELIST = new Set(['sid', 'jwt-session-uem', '_ua']);
const UBER_TRIGGER_COOKIES = new Set(['sid', 'jwt-session-uem']);

const DOORDASH_AUTH_COOKIE_WHITELIST = new Set([
  'ddweb_mx_portal_token',
  'portal-web.sid',
  'dd_session_id',
  'dd_device_id',
  'csrf_token',
  'cf_clearance',
  '__cf_bm',
  '_cfuvid',
]);
const DOORDASH_TRIGGER_COOKIES = new Set(['ddweb_mx_portal_token', 'portal-web.sid']);

const DEFAULT_CONFIG = {
  token: '',
  accountEmail: 'ap@tacosgavilan.com',
  productionOrigin: PRODUCTION_ORIGIN,
  syncProduction: true,
  syncLocalhost: true,
  autoSyncEnabled: true,
  pcLabel: '',
  language: 'es',
};

const DEFAULT_STATE = {
  lastPushByPlatform: {},
  lastServerHealth: null,
  lastHealthOrigin: null,
  lastHealthAt: null,
  lastHealthError: null,
  lastLocalhostStatus: null,
  lastRunLog: [],
};

// In-memory debounce timers (paired with chrome.alarms fallback for MV3 resilience)
const debounceTimers = new Map();
const inFlightPlatformSync = new Map();
let presetBootstrapPromise = null;

function sanitizeAccountEmail(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return val || 'ap@tacosgavilan.com';
}

function sanitizeOrigin(raw, fallback) {
  const val = String(raw || '').trim().replace(/\/+$/, '');
  if (!val) return fallback;
  if (/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(val)) {
    return val;
  }
  return fallback;
}

function normalizeConfig(stored) {
  const obj = stored || {};
  return {
    ...DEFAULT_CONFIG,
    ...obj,
    token: String(obj.token || '').trim(),
    accountEmail: sanitizeAccountEmail(obj.accountEmail),
    productionOrigin: sanitizeOrigin(obj.productionOrigin, PRODUCTION_ORIGIN),
    syncProduction: obj.syncProduction !== false,
    syncLocalhost: obj.syncLocalhost !== false,
    autoSyncEnabled: obj.autoSyncEnabled !== false,
    pcLabel: String(obj.pcLabel || '').trim(),
    language: obj.language === 'en' ? 'en' : 'es',
  };
}

/**
 * Intenta leer `preset-config.json` (inyectado dinámicamente en el instalador .zip).
 * En checkouts limpios del repositorio devuelve `null` silenciosamente (ignora 404).
 */
async function loadBundledPresetConfig() {
  try {
    const presetUrl = chrome.runtime.getURL('preset-config.json');
    const res = await fetch(presetUrl, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    const token = String(data.token || '').trim();
    if (!token) return null;
    return {
      token,
      accountEmail: sanitizeAccountEmail(data.accountEmail),
      productionOrigin: sanitizeOrigin(data.productionOrigin, PRODUCTION_ORIGIN),
      syncProduction: data.syncProduction !== false,
      syncLocalhost: Boolean(data.syncLocalhost),
      autoSyncEnabled: data.autoSyncEnabled !== false,
      pcLabel: String(data.pcLabel || '').trim(),
    };
  } catch {
    return null;
  }
}

/**
 * Si `chrome.storage.local` aún no tiene `token` guardado, carga y persiste
 * automáticamente el archivo opcional `preset-config.json` empaquetado en el `.zip`.
 */
async function ensurePresetBootstrapped() {
  if (presetBootstrapPromise) {
    return presetBootstrapPromise;
  }

  presetBootstrapPromise = (async () => {
    const res = await chrome.storage.local.get(CONFIG_STORAGE_KEY);
    const current = normalizeConfig(res[CONFIG_STORAGE_KEY]);
    if (current.token) {
      return { config: current, bootstrapped: false };
    }

    const preset = await loadBundledPresetConfig();
    if (!preset) {
      return { config: current, bootstrapped: false };
    }

    const merged = normalizeConfig({
      ...current,
      ...preset,
      language: current.language,
    });
    await chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: merged });
    await appendLog({
      type: 'PRESET_BOOTSTRAP',
      platform: 'ALL',
      trigger: 'preset-config.json',
      ok: true,
      note: merged.pcLabel ? `Pre-configurado (${merged.pcLabel})` : 'Pre-configurado desde preset-config.json',
    });
    return { config: merged, bootstrapped: true };
  })();

  try {
    return await presetBootstrapPromise;
  } finally {
    presetBootstrapPromise = null;
  }
}

async function getSettings() {
  const { config } = await ensurePresetBootstrapped();
  return config;
}

const getConfig = getSettings;

async function saveConfig(partial) {
  const current = await getConfig();
  const next = normalizeConfig({
    ...current,
    ...partial,
    token: partial.token !== undefined ? partial.token : current.token,
    accountEmail: partial.accountEmail !== undefined ? partial.accountEmail : current.accountEmail,
    productionOrigin:
      partial.productionOrigin !== undefined ? partial.productionOrigin : current.productionOrigin,
    syncProduction:
      partial.syncProduction !== undefined ? Boolean(partial.syncProduction) : current.syncProduction,
    syncLocalhost:
      partial.syncLocalhost !== undefined ? Boolean(partial.syncLocalhost) : current.syncLocalhost,
    autoSyncEnabled:
      partial.autoSyncEnabled !== undefined ? Boolean(partial.autoSyncEnabled) : current.autoSyncEnabled,
    pcLabel: partial.pcLabel !== undefined ? partial.pcLabel : current.pcLabel,
    language: (partial.language || current.language) === 'en' ? 'en' : 'es',
  });
  await chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: next });
  return next;
}

async function getState() {
  const res = await chrome.storage.local.get(STATE_STORAGE_KEY);
  const stored = res[STATE_STORAGE_KEY] || {};
  return {
    ...DEFAULT_STATE,
    ...stored,
    lastPushByPlatform: stored.lastPushByPlatform || {},
    lastRunLog: Array.isArray(stored.lastRunLog) ? stored.lastRunLog : [],
  };
}

async function updateState(updater) {
  const current = await getState();
  const next = typeof updater === 'function' ? updater(current) : { ...current, ...updater };
  if (Array.isArray(next.lastRunLog) && next.lastRunLog.length > 25) {
    next.lastRunLog = next.lastRunLog.slice(0, 25);
  }
  await chrome.storage.local.set({ [STATE_STORAGE_KEY]: next });
  return next;
}

async function appendLog(entry) {
  await updateState((state) => ({
    ...state,
    lastRunLog: [
      {
        at: new Date().toISOString(),
        ...entry,
      },
      ...(state.lastRunLog || []),
    ].slice(0, 25),
  }));
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recolecta únicamente cookies whitelisted de Uber Eats (excluyendo estrictamente
 * `selectedRestaurant` y cookies de marketing/telemetría).
 */
async function collectUberEatsCredentials() {
  const urls = ['https://merchants.ubereats.com/', 'https://auth.uber.com/'];
  const byName = new Map();

  for (const url of urls) {
    try {
      const list = await chrome.cookies.getAll({ url });
      for (const c of list || []) {
        if (!c || !c.name || !c.value) continue;
        if (c.name === 'selectedRestaurant') continue;
        if (!UBER_AUTH_COOKIE_WHITELIST.has(c.name)) continue;
        // Prefer merchants.ubereats.com / .ubereats.com first
        if (!byName.has(c.name)) {
          byName.set(c.name, {
            name: c.name,
            value: c.value,
            domain: c.domain || undefined,
            expirationDate: typeof c.expirationDate === 'number' ? c.expirationDate : undefined,
          });
        }
      }
    } catch {
      // Ignore individual origin query errors safely
    }
  }

  const cookies = Array.from(byName.values());
  const hasCoreAuth = byName.has('sid') || byName.has('jwt-session-uem');
  if (!hasCoreAuth || cookies.length === 0) {
    return { available: false, reason: 'NO_UBER_AUTH_COOKIES' };
  }

  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return {
    available: true,
    platform: 'UBER_EATS',
    cookies,
    cookieHeader,
    fingerprintSource: cookies
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => `${c.name}=${c.value}`)
      .join(';'),
  };
}

/**
 * Recolecta únicamente cookies de autenticación/WAF whitelisted de DoorDash
 * (eliminando ~70 cookies de marketing/analítica).
 */
async function collectDoorDashCredentials() {
  const urls = ['https://merchant-portal.doordash.com/', 'https://www.doordash.com/'];
  const byName = new Map();

  for (const url of urls) {
    try {
      const list = await chrome.cookies.getAll({ url });
      for (const c of list || []) {
        if (!c || !c.name || !c.value) continue;
        if (!DOORDASH_AUTH_COOKIE_WHITELIST.has(c.name)) continue;
        if (!byName.has(c.name)) {
          byName.set(c.name, {
            name: c.name,
            value: c.value,
            domain: c.domain || undefined,
            expirationDate: typeof c.expirationDate === 'number' ? c.expirationDate : undefined,
          });
        }
      }
    } catch {
      // Ignore individual origin query errors safely
    }
  }

  const cookies = Array.from(byName.values());
  const hasCoreAuth = byName.has('ddweb_mx_portal_token') || byName.has('portal-web.sid');
  if (!hasCoreAuth || cookies.length === 0) {
    return { available: false, reason: 'NO_DOORDASH_AUTH_COOKIES' };
  }

  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return {
    available: true,
    platform: 'DOORDASH',
    cookies,
    cookieHeader,
    fingerprintSource: cookies
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => `${c.name}=${c.value}`)
      .join(';'),
  };
}

function isGrubhubLoginUrl(urlStr) {
  const lower = String(urlStr || '').toLowerCase();
  return (
    !lower.startsWith('https://restaurant.grubhub.com/') ||
    lower.includes('/login') ||
    lower.includes('/authn') ||
    lower.includes('/signin') ||
    lower.includes('/logout')
  );
}

/**
 * Lee localStorage de Grubhub únicamente cuando existe una pestaña abierta
 * y autenticada de `restaurant.grubhub.com` (NUNCA abre pestañas nuevas).
 */
async function collectGrubhubCredentials() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: 'https://restaurant.grubhub.com/*' });
  } catch {
    return { available: false, reason: 'GRUBHUB_TABS_QUERY_ERROR' };
  }

  const eligibleTabs = (tabs || []).filter((t) => t && t.id && !isGrubhubLoginUrl(t.url));
  if (eligibleTabs.length === 0) {
    return { available: false, reason: 'NO_LOGGED_IN_GRUBHUB_TAB' };
  }

  for (const tab of eligibleTabs) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          try {
            let authToken = localStorage.getItem('authToken') || '';
            let authExp = localStorage.getItem('authTokenExpireTime') || '';
            let refreshToken =
              localStorage.getItem('Authentication.refreshToken') ||
              localStorage.getItem('refreshToken') ||
              '';
            const rawSession = localStorage.getItem('grub-api:authenticatedSession');
            if (rawSession) {
              try {
                const parsed = JSON.parse(rawSession);
                if (!authToken) {
                  authToken = parsed?.session_handle?.access_token || parsed?.access_token || '';
                }
                if (!refreshToken) {
                  refreshToken =
                    parsed?.session_handle?.refresh_token || parsed?.refresh_token || '';
                }
                if (!authExp) {
                  authExp =
                    parsed?.session_handle?.expire_time ||
                    parsed?.expire_time ||
                    parsed?.expires_at ||
                    '';
                }
              } catch {
                // Ignore malformed JSON in localStorage
              }
            }
            return {
              authToken: String(authToken || '').trim(),
              refreshToken: String(refreshToken || '').trim(),
              authExp: String(authExp || '').trim(),
            };
          } catch {
            return null;
          }
        },
      });

      const val = results?.[0]?.result;
      if (val && (val.authToken || val.refreshToken)) {
        return {
          available: true,
          platform: 'GRUBHUB',
          authToken: val.authToken || undefined,
          refreshToken: val.refreshToken || undefined,
          authExp: val.authExp || undefined,
          fingerprintSource: `${val.authToken || ''}|${val.refreshToken || ''}|${val.authExp || ''}`,
        };
      }
    } catch {
      // Tab may be navigating or discarded; try next tab
    }
  }

  return { available: false, reason: 'NO_GRUBHUB_LOCALSTORAGE_TOKENS' };
}

async function collectCredentialsForPlatform(platform) {
  if (platform === 'UBER_EATS') return collectUberEatsCredentials();
  if (platform === 'DOORDASH') return collectDoorDashCredentials();
  if (platform === 'GRUBHUB') return collectGrubhubCredentials();
  return { available: false, reason: 'UNKNOWN_PLATFORM' };
}

async function postSessionToOrigin(origin, token, body, timeoutMs) {
  const url = `${origin}${SYNC_SESSION_PATH}`;
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      },
      timeoutMs
    );

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: data?.error || data?.message || `HTTP ${res.status}`,
      };
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      verified: Boolean(data?.verified !== false),
      serverEnv: data?.serverEnv || (origin.includes('localhost') ? 'localhost' : 'production'),
      capturedAt: data?.capturedAt || new Date().toISOString(),
      expiresAt: data?.expiresAt || null,
      cookiesKept: typeof data?.cookiesKept === 'number' ? data.cookiesKept : null,
    };
  } catch (err) {
    const isLocal = origin.startsWith('http://localhost');
    return {
      ok: false,
      offline: isLocal,
      status: 0,
      error: isLocal ? 'Localhost apagado' : err?.name === 'AbortError' ? 'Timeout' : 'Network error',
    };
  }
}

async function syncSinglePlatform(platform, options = {}) {
  const { force = false, trigger = 'manual' } = options;

  if (inFlightPlatformSync.has(platform)) {
    return inFlightPlatformSync.get(platform);
  }

  const runPromise = (async () => {
    const config = await getConfig();
    if (!config.token) {
      return { platform, skipped: true, reason: 'MISSING_TOKEN' };
    }
    if (!config.syncProduction && !config.syncLocalhost) {
      return { platform, skipped: true, reason: 'NO_TARGETS_ENABLED' };
    }

    const creds = await collectCredentialsForPlatform(platform);
    if (!creds.available) {
      return { platform, skipped: true, reason: creds.reason };
    }

    const hash = await sha256Hex(creds.fingerprintSource);
    const state = await getState();
    const prev = state.lastPushByPlatform?.[platform];
    const prevTime = prev?.pushedAt ? Date.parse(prev.pushedAt) : 0;
    const withinThrottle =
      !force &&
      prev &&
      prev.hash === hash &&
      prev.anyTargetOk &&
      prevTime > 0 &&
      Date.now() - prevTime < MIN_RESYNC_SAME_HASH_MS;

    if (withinThrottle) {
      return {
        platform,
        skipped: true,
        reason: 'UNCHANGED_WITHIN_6H',
        hashPrefix: hash.slice(0, 12),
      };
    }

    const body =
      platform === 'GRUBHUB'
        ? {
            platform: 'GRUBHUB',
            authToken: creds.authToken,
            refreshToken: creds.refreshToken,
            authExp: creds.authExp,
            accountEmail: config.accountEmail,
            source: `chrome_extension_mv3:${trigger}`,
          }
        : {
            platform,
            cookieHeader: creds.cookieHeader,
            cookies: creds.cookies,
            accountEmail: config.accountEmail,
            source: `chrome_extension_mv3:${trigger}`,
          };

    let productionResult = null;
    let localhostResult = null;
    const prodOrigin = sanitizeOrigin(config.productionOrigin, PRODUCTION_ORIGIN);

    if (config.syncProduction) {
      productionResult = await postSessionToOrigin(prodOrigin, config.token, body, 15000);
    }

    if (config.syncLocalhost) {
      localhostResult = await postSessionToOrigin(LOCALHOST_ORIGIN, config.token, body, 4500);
    }

    const prodOk = Boolean(productionResult?.ok);
    const localOk = Boolean(localhostResult?.ok);
    const localOffline = Boolean(localhostResult?.offline);
    const anyTargetOk = prodOk || localOk;

    let summaryNote = '';
    if (config.syncProduction && config.syncLocalhost) {
      if (prodOk && localOk) summaryNote = 'Producción OK · Localhost OK';
      else if (prodOk && localOffline) summaryNote = 'Localhost apagado (Producción OK)';
      else if (prodOk && !localOk) summaryNote = `Producción OK · Localhost HTTP ${localhostResult?.status || 'ERR'}`;
      else if (!prodOk && localOk) summaryNote = `Producción ERR (${productionResult?.status || 'NET'}) · Localhost OK`;
      else summaryNote = `Producción ERR (${productionResult?.error || 'ERR'})`;
    } else if (config.syncProduction) {
      summaryNote = prodOk ? 'Producción OK' : `Producción ERR (${productionResult?.error || 'ERR'})`;
    } else {
      summaryNote = localOk ? 'Localhost OK' : localOffline ? 'Localhost apagado' : `Localhost ERR (${localhostResult?.error || 'ERR'})`;
    }

    await updateState((cur) => ({
      ...cur,
      lastLocalhostStatus: config.syncLocalhost
        ? localOk
          ? 'online'
          : localOffline
            ? 'offline'
            : 'error'
        : 'disabled',
      lastPushByPlatform: {
        ...(cur.lastPushByPlatform || {}),
        [platform]: {
          hash,
          hashPrefix: hash.slice(0, 12),
          pushedAt: new Date().toISOString(),
          anyTargetOk,
          productionOk: prodOk,
          localhostOk: localOk,
          localhostOffline: localOffline,
          summaryNote,
          trigger,
        },
      },
    }));

    await appendLog({
      type: 'SYNC',
      platform,
      trigger,
      ok: anyTargetOk,
      note: summaryNote,
    });

    return {
      platform,
      skipped: false,
      ok: anyTargetOk,
      production: productionResult,
      localhost: localhostResult,
      summaryNote,
    };
  })();

  inFlightPlatformSync.set(platform, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlightPlatformSync.delete(platform);
  }
}

async function fetchHealthFromOrigin(origin, token, timeoutMs) {
  const url = `${origin}${SYNC_SESSION_PATH}`;
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      timeoutMs
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: data?.error || data?.message || `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      offline: false,
      status: res.status,
      origin,
      data,
    };
  } catch (err) {
    const isLocal = origin.startsWith('http://localhost');
    return {
      ok: false,
      offline: isLocal,
      status: 0,
      error: isLocal ? 'Localhost apagado' : err?.name === 'AbortError' ? 'Timeout' : 'Network error',
    };
  }
}

async function setBadge(text, bgColor) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: bgColor });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    }
  } catch {
    // Badge updates may fail transiently during extension reload
  }
}

async function updateBadgeFromHealth(healthData, authErrorStatus) {
  if (authErrorStatus === 401 || authErrorStatus === 403) {
    await setBadge('ERR', '#DC2626');
    return;
  }
  if (!healthData || !healthData.platforms) {
    await setBadge('!', '#D97706');
    return;
  }

  const p = healthData.platforms;
  const list = [p.DOORDASH, p.UBER_EATS, p.GRUBHUB].filter(Boolean);
  if (list.length === 0) {
    await setBadge('!', '#D97706');
    return;
  }

  const hasExpired = list.some(
    (item) => item.status === 'EXPIRED' || item.status === 'NOT_CONNECTED' || !item.connected
  );
  if (hasExpired) {
    await setBadge('ERR', '#DC2626');
    return;
  }

  const uberDays = typeof p.UBER_EATS?.daysSinceCapture === 'number' ? p.UBER_EATS.daysSinceCapture : 0;
  const hasWarning =
    uberDays >= 9 || list.some((item) => item.status === 'WARNING_EXPIRING' || item.needsRefresh);
  if (hasWarning) {
    await setBadge('!', '#D97706');
    return;
  }

  await setBadge('OK', '#16A34A');
}

async function refreshServerHealth() {
  const config = await getConfig();
  if (!config.token) {
    await updateState({
      lastServerHealth: null,
      lastHealthOrigin: null,
      lastHealthAt: new Date().toISOString(),
      lastHealthError: 'MISSING_TOKEN',
    });
    await setBadge('!', '#D97706');
    return { ok: false, error: 'MISSING_TOKEN' };
  }

  let primary = null;
  let localhostStatus = config.syncLocalhost ? 'unknown' : 'disabled';
  const prodOrigin = sanitizeOrigin(config.productionOrigin, PRODUCTION_ORIGIN);

  if (config.syncProduction) {
    primary = await fetchHealthFromOrigin(prodOrigin, config.token, 12000);
  }

  if (config.syncLocalhost) {
    const localRes = await fetchHealthFromOrigin(LOCALHOST_ORIGIN, config.token, 3500);
    localhostStatus = localRes.ok ? 'online' : localRes.offline ? 'offline' : 'error';
    if ((!primary || !primary.ok) && localRes.ok) {
      primary = localRes;
    }
  }

  if (primary && primary.ok) {
    await updateState({
      lastServerHealth: primary.data,
      lastHealthOrigin: primary.origin,
      lastHealthAt: new Date().toISOString(),
      lastHealthError: null,
      lastLocalhostStatus: localhostStatus,
    });
    await updateBadgeFromHealth(primary.data, null);
    return {
      ok: true,
      origin: primary.origin,
      localhostStatus,
      health: primary.data,
    };
  }

  const errStatus = primary?.status || 0;
  const errMsg = primary?.error || 'UNREACHABLE';
  await updateState({
    lastHealthAt: new Date().toISOString(),
    lastHealthError: errMsg,
    lastLocalhostStatus: localhostStatus,
  });
  await updateBadgeFromHealth(null, errStatus === 401 || errStatus === 403 ? errStatus : 500);
  return {
    ok: false,
    status: errStatus,
    error: errMsg,
    localhostStatus,
  };
}

async function syncAllPlatforms(options = {}) {
  const { force = false, trigger = 'manual', platforms = ['UBER_EATS', 'DOORDASH', 'GRUBHUB'] } =
    options;
  const results = {};

  // Sequential execution to keep backend probes lightweight (zero parallel fan-out)
  for (const platform of platforms) {
    results[platform] = await syncSinglePlatform(platform, { force, trigger });
  }

  const healthResult = await refreshServerHealth();
  return { ok: true, results, healthResult };
}

function scheduleDebouncedPlatformSync(platform, trigger) {
  const existingTimer = debounceTimers.get(platform);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  // Pair in-memory 15s timeout with chrome.alarms fallback in case MV3 worker suspends
  const alarmName = `tg-debounce-${platform}`;
  chrome.alarms.create(alarmName, { when: Date.now() + DEBOUNCE_DELAY_MS + 1000 });

  const timer = setTimeout(async () => {
    debounceTimers.delete(platform);
    chrome.alarms.clear(alarmName);
    const config = await getConfig();
    if (!config.autoSyncEnabled || !config.token) return;
    await syncSinglePlatform(platform, { force: false, trigger });
    await refreshServerHealth();
  }, DEBOUNCE_DELAY_MS);

  debounceTimers.set(platform, timer);
}

async function ensurePeriodicAlarm() {
  const existing = await chrome.alarms.get(PERIODIC_ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(PERIODIC_ALARM_NAME, {
      periodInMinutes: PERIODIC_INTERVAL_MINUTES,
      delayInMinutes: 1,
    });
  }
}

// --- Lifecycle & Event Listeners ---

chrome.runtime.onInstalled.addListener(async () => {
  await ensurePeriodicAlarm();
  const { config, bootstrapped } = await ensurePresetBootstrapped();
  if (bootstrapped && config.token && config.autoSyncEnabled) {
    await syncAllPlatforms({ force: false, trigger: 'preset_install' });
  } else {
    await refreshServerHealth();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await ensurePeriodicAlarm();
  const { config, bootstrapped } = await ensurePresetBootstrapped();
  if (bootstrapped && config.token && config.autoSyncEnabled) {
    await syncAllPlatforms({ force: false, trigger: 'preset_startup' });
  } else {
    await refreshServerHealth();
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm || !alarm.name) return;

  if (alarm.name === PERIODIC_ALARM_NAME) {
    const config = await getConfig();
    if (!config.token) {
      await setBadge('!', '#D97706');
      return;
    }
    if (config.autoSyncEnabled) {
      await syncAllPlatforms({ force: false, trigger: 'alarm_30m' });
    } else {
      await refreshServerHealth();
    }
    return;
  }

  if (alarm.name.startsWith('tg-debounce-')) {
    const platform = alarm.name.replace('tg-debounce-', '');
    if (debounceTimers.has(platform)) {
      clearTimeout(debounceTimers.get(platform));
      debounceTimers.delete(platform);
    }
    const config = await getConfig();
    if (!config.autoSyncEnabled || !config.token) return;
    await syncSinglePlatform(platform, { force: false, trigger: 'cookie_change_alarm' });
    await refreshServerHealth();
  }
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (!changeInfo || changeInfo.removed) return;
  const cookie = changeInfo.cookie;
  if (!cookie || !cookie.name || !cookie.value) return;

  const domain = String(cookie.domain || '').toLowerCase();
  if (
    UBER_TRIGGER_COOKIES.has(cookie.name) &&
    (domain.includes('ubereats.com') || domain.includes('uber.com'))
  ) {
    scheduleDebouncedPlatformSync('UBER_EATS', 'cookie_onChanged');
    return;
  }

  if (DOORDASH_TRIGGER_COOKIES.has(cookie.name) && domain.includes('doordash.com')) {
    scheduleDebouncedPlatformSync('DOORDASH', 'cookie_onChanged');
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab?.url) return;
  if (!isGrubhubLoginUrl(tab.url)) {
    scheduleDebouncedPlatformSync('GRUBHUB', 'grubhub_tab_ready');
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    await ensurePeriodicAlarm();

    if (!message || !message.type) {
      sendResponse({ ok: false, error: 'INVALID_MESSAGE' });
      return;
    }

    if (message.type === 'GET_STATE') {
      const [config, state] = await Promise.all([getConfig(), getState()]);
      sendResponse({ ok: true, config, state });
      return;
    }

    if (message.type === 'SAVE_CONFIG') {
      const config = await saveConfig(message.payload || {});
      const healthResult = await refreshServerHealth();
      const state = await getState();
      sendResponse({ ok: true, config, state, healthResult });
      return;
    }

    if (message.type === 'REFRESH_HEALTH') {
      const healthResult = await refreshServerHealth();
      const [config, state] = await Promise.all([getConfig(), getState()]);
      sendResponse({ ok: true, config, state, healthResult });
      return;
    }

    if (message.type === 'SYNC_NOW') {
      const platforms =
        Array.isArray(message.platforms) && message.platforms.length > 0
          ? message.platforms
          : ['UBER_EATS', 'DOORDASH', 'GRUBHUB'];
      const syncResult = await syncAllPlatforms({
        force: true,
        trigger: 'popup_manual',
        platforms,
      });
      const [config, state] = await Promise.all([getConfig(), getState()]);
      sendResponse({ ok: true, config, state, syncResult });
      return;
    }

    sendResponse({ ok: false, error: 'UNKNOWN_MESSAGE_TYPE' });
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'INTERNAL_ERROR' });
  });

  return true;
});

/**
 * Tacos Gavilan — Delivery Sync Bridge (Popup Controller)
 * Bilingüe ES/EN (Español por defecto). Sin scripts inline (100% compatible MV3 CSP).
 */

const I18N = {
  es: {
    subtitle: 'Puente de Sincronización Delivery',
    accountLabel: 'Cuenta Finanzas:',
    healthTitle: 'Salud de Sesiones en Servidor',
    openPortal: 'Abrir portal ↗',
    toastPermanent: 'OAuth Permanente',
    syncNow: '🔄 Sincronizar Sesiones Ahora',
    syncing: '⏳ Sincronizando sesiones...',
    configTitle: 'Configuración de Conexión',
    tokenLabel: 'Llave de Extensión (Token)',
    emailLabel: 'Correo Corporativo Finanzas',
    targetsTitle: 'Servidores Destino',
    syncProd: (origin) => `Producción (${origin || 'https://tacosgavilan.vercel.app'})`,
    syncLocal: 'http://localhost:3000 (simultáneo)',
    autoSync: 'Auto-sync en segundo plano (cada 30 min + al iniciar sesión)',
    sharedDbNote:
      'Producción y localhost comparten Supabase: sincronizar a Producción actualiza ambos automáticamente; activar localhost valida tu entorno local al instante.',
    saveConfig: 'Guardar Configuración',
    saving: 'Guardando...',
    logoutWarning:
      '⚠️ No presiones "Cerrar Sesión / Log Out" en los portales de este perfil de Chrome.',
    envProd: 'Producción',
    envLocal: 'Localhost',
    envOffline: 'Sin conexión',
    statusOk: 'Activa',
    statusWarn: 'Por expirar',
    statusExpired: 'Expirada',
    statusNotConnected: 'No conectada',
    uberDay: (d) => `Día ${d} / 11`,
    capturedDays: (d) => `Capturada hace ${d}d`,
    capturedToday: 'Capturada hoy',
    noSessionOnServer: 'Sin sesión activa en servidor',
    grubhubAutoNote: 'Auto-refresh S2S activo',
    grubhubTabNeeded: 'Abre restaurant.grubhub.com si expiró',
    missingTokenBanner:
      'Configura tu llave teg_dsync_... generada en /admin/conciliar-delivery (Tab 3) para conectar.',
    unauthorizedBanner:
      'Token inválido o revocado (HTTP 401). Genera una nueva llave en /admin/conciliar-delivery.',
    savedOk: 'Configuración guardada y salud actualizada.',
    savedNoToken: 'Configuración guardada. Falta pegar la llave teg_dsync_...',
    syncDonePrefix: 'Resultado:',
    localhostOnline: 'Localhost activo',
    localhostOffline: 'Localhost apagado',
    checkedAt: (t) => `Actualizado ${t}`,
    noCredsInBrowser: 'sin sesión abierta en Chrome',
    unchanged6h: 'sin cambios (<6h)',
    langBtn: 'EN',
  },
  en: {
    subtitle: 'Delivery Session Sync Bridge',
    accountLabel: 'Finance Account:',
    healthTitle: 'Server Session Health',
    openPortal: 'Open portal ↗',
    toastPermanent: 'Permanent OAuth',
    syncNow: '🔄 Sync Sessions Now',
    syncing: '⏳ Syncing sessions...',
    configTitle: 'Connection Settings',
    tokenLabel: 'Extension Key (Scoped Token)',
    emailLabel: 'Corporate Finance Email',
    targetsTitle: 'Target Servers',
    syncProd: (origin) => `Production (${origin || 'https://tacosgavilan.vercel.app'})`,
    syncLocal: 'http://localhost:3000 (simultaneous)',
    autoSync: 'Background auto-sync (every 30 min + on login)',
    sharedDbNote:
      'Production and localhost share Supabase: syncing to Production updates both automatically; enabling localhost validates local dev immediately.',
    saveConfig: 'Save Settings',
    saving: 'Saving...',
    logoutWarning:
      '⚠️ Do not click "Log Out / Sign Out" on delivery portals in this Chrome profile.',
    envProd: 'Production',
    envLocal: 'Localhost',
    envOffline: 'Offline',
    statusOk: 'Healthy',
    statusWarn: 'Expiring soon',
    statusExpired: 'Expired',
    statusNotConnected: 'Not connected',
    uberDay: (d) => `Day ${d} / 11`,
    capturedDays: (d) => `Captured ${d}d ago`,
    capturedToday: 'Captured today',
    noSessionOnServer: 'No active session on server',
    grubhubAutoNote: 'S2S auto-refresh active',
    grubhubTabNeeded: 'Open restaurant.grubhub.com if expired',
    missingTokenBanner:
      'Paste your teg_dsync_... key generated in /admin/conciliar-delivery (Tab 3) to connect.',
    unauthorizedBanner:
      'Token invalid or revoked (HTTP 401). Generate a new key in /admin/conciliar-delivery.',
    savedOk: 'Settings saved and server health refreshed.',
    savedNoToken: 'Settings saved. Paste your teg_dsync_... key to start syncing.',
    syncDonePrefix: 'Result:',
    localhostOnline: 'Localhost online',
    localhostOffline: 'Localhost offline',
    checkedAt: (t) => `Updated ${t}`,
    noCredsInBrowser: 'not logged in on Chrome',
    unchanged6h: 'unchanged (<6h)',
    langBtn: 'ES',
  },
};

let currentLang = 'es';
let latestConfig = null;
let latestState = null;

function $(id) {
  return document.getElementById(id);
}

function t(key, ...args) {
  const dict = I18N[currentLang] || I18N.es;
  const val = dict[key];
  return typeof val === 'function' ? val(...args) : val || key;
}

function sendBgMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false, error: 'NO_RESPONSE' });
    });
  });
}

function showBanner(kind, text) {
  const el = $('feedbackBanner');
  if (!text) {
    el.className = 'banner hidden';
    el.textContent = '';
    return;
  }
  el.className = `banner ${kind}`;
  el.textContent = text;
}

function formatShortTime(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(currentLang === 'en' ? 'en-US' : 'es-MX', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function applyStaticLabels() {
  document.documentElement.lang = currentLang;
  $('subtitleText').textContent = t('subtitle');
  $('accountStripLabel').textContent = t('accountLabel');
  $('healthSectionTitle').textContent = t('healthTitle');
  $('link-UBER_EATS').textContent = t('openPortal');
  $('link-DOORDASH').textContent = t('openPortal');
  $('link-GRUBHUB').textContent = t('openPortal');
  $('status-TOAST').textContent = t('toastPermanent');
  $('syncNowBtn').textContent = t('syncNow');
  $('configSectionTitle').textContent = t('configTitle');
  $('tokenLabel').textContent = t('tokenLabel');
  $('emailLabel').textContent = t('emailLabel');
  $('targetsTitle').textContent = t('targetsTitle');
  $('syncProdLabel').textContent = t('syncProd', latestConfig?.productionOrigin || 'https://tacosgavilan.vercel.app');
  $('syncLocalLabel').textContent = t('syncLocal');
  $('autoSyncLabel').textContent = t('autoSync');
  $('sharedDbNote').textContent = t('sharedDbNote');
  $('saveConfigBtn').textContent = t('saveConfig');
  $('logoutWarningBox').textContent = t('logoutWarning');
  $('langToggleBtn').textContent = t('langBtn');
}

function renderPlatformCard(platform, healthObj, pushMeta) {
  const dot = $(`dot-${platform}`);
  const statusEl = $(`status-${platform}`);
  const detailEl = $(`detail-${platform}`);

  if (!healthObj) {
    dot.className = 'dot dot-neutral';
    statusEl.className = 'status-pill pill-neutral';
    statusEl.textContent = '—';
    detailEl.textContent = t('noSessionOnServer');
    if (platform === 'UBER_EATS') {
      $('uberDayBadge').className = 'day-badge hidden';
    }
    return;
  }

  const st = String(healthObj.status || 'NOT_CONNECTED').toUpperCase();
  const days = typeof healthObj.daysSinceCapture === 'number' ? Math.max(0, Math.floor(healthObj.daysSinceCapture)) : null;

  if (st === 'OK') {
    dot.className = 'dot dot-ok';
    statusEl.className = 'status-pill pill-ok';
    statusEl.textContent = t('statusOk');
  } else if (st === 'WARNING_EXPIRING') {
    dot.className = 'dot dot-warn';
    statusEl.className = 'status-pill pill-warn';
    statusEl.textContent = t('statusWarn');
  } else if (st === 'EXPIRED') {
    dot.className = 'dot dot-err';
    statusEl.className = 'status-pill pill-err';
    statusEl.textContent = t('statusExpired');
  } else {
    dot.className = 'dot dot-err';
    statusEl.className = 'status-pill pill-err';
    statusEl.textContent = t('statusNotConnected');
  }

  if (platform === 'UBER_EATS') {
    const dayBadge = $('uberDayBadge');
    if (days !== null && healthObj.connected) {
      dayBadge.textContent = t('uberDay', days);
      const cls = days >= 11 || st === 'EXPIRED' ? 'day-err' : days >= 9 || st === 'WARNING_EXPIRING' ? 'day-warn' : 'day-ok';
      dayBadge.className = `day-badge ${cls}`;
    } else {
      dayBadge.className = 'day-badge hidden';
    }
  }

  const parts = [];
  if (days !== null && healthObj.connected) {
    parts.push(days === 0 ? t('capturedToday') : t('capturedDays', days));
  } else if (platform === 'GRUBHUB') {
    parts.push(st === 'OK' ? t('grubhubAutoNote') : t('grubhubTabNeeded'));
  } else {
    parts.push(t('noSessionOnServer'));
  }

  if (healthObj.lastError) {
    parts.push(String(healthObj.lastError));
  } else if (pushMeta?.summaryNote) {
    parts.push(pushMeta.summaryNote);
  }

  detailEl.textContent = parts.join(' · ');
  detailEl.title = parts.join(' · ');
}

function renderAll(config, state) {
  latestConfig = config;
  latestState = state;
  currentLang = config?.language === 'en' ? 'en' : 'es';
  applyStaticLabels();

  // Populate config inputs
  $('tokenInput').value = config?.token || '';
  $('emailInput').value = config?.accountEmail || 'ap@tacosgavilan.com';
  $('syncProdCheckbox').checked = config?.syncProduction !== false;
  $('syncLocalCheckbox').checked = config?.syncLocalhost !== false;
  $('autoSyncCheckbox').checked = config?.autoSyncEnabled !== false;
  const emailDisplay = config?.accountEmail || 'ap@tacosgavilan.com';
  const pcLabel = String(config?.pcLabel || '').trim();
  $('accountEmailDisplay').textContent = pcLabel ? `${emailDisplay} · ${pcLabel}` : emailDisplay;
  $('accountEmailDisplay').title = pcLabel ? `${emailDisplay} (${pcLabel})` : emailDisplay;

  // Server environment pill
  const envPill = $('serverEnvPill');
  const health = state?.lastServerHealth;
  if (health?.ok) {
    const originStr = String(state.lastHealthOrigin || '');
    const isProd =
      health.serverEnv === 'production' ||
      (originStr.length > 0 && !originStr.includes('localhost') && !originStr.includes('127.0.0.1'));
    envPill.className = `env-pill ${isProd ? 'env-prod' : 'env-local'}`;
    envPill.textContent = isProd ? t('envProd') : t('envLocal');
  } else {
    envPill.className = 'env-pill env-neutral';
    envPill.textContent = t('envOffline');
  }

  // Localhost chip
  const localChip = $('localhostStatusChip');
  if (config?.syncLocalhost && state?.lastLocalhostStatus && state.lastLocalhostStatus !== 'disabled') {
    const online = state.lastLocalhostStatus === 'online';
    localChip.className = `localhost-chip ${online ? 'localhost-online' : 'localhost-offline'}`;
    localChip.textContent = online ? t('localhostOnline') : t('localhostOffline');
  } else {
    localChip.className = 'localhost-chip hidden';
  }

  // Timestamp
  $('lastCheckedText').textContent = state?.lastHealthAt ? t('checkedAt', formatShortTime(state.lastHealthAt)) : '';

  // Platform cards
  const platforms = health?.platforms || {};
  const pushes = state?.lastPushByPlatform || {};
  renderPlatformCard('UBER_EATS', platforms.UBER_EATS || null, pushes.UBER_EATS || null);
  renderPlatformCard('DOORDASH', platforms.DOORDASH || null, pushes.DOORDASH || null);
  renderPlatformCard('GRUBHUB', platforms.GRUBHUB || null, pushes.GRUBHUB || null);

  // Contextual banners
  if (!config?.token) {
    showBanner('warn', t('missingTokenBanner'));
  } else if (String(state?.lastHealthError || '').includes('401')) {
    showBanner('err', t('unauthorizedBanner'));
  }
}

async function loadBundledPresetFallback() {
  try {
    const res = await fetch(chrome.runtime.getURL('preset-config.json'), { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object' || !String(data.token || '').trim()) return null;
    return {
      token: String(data.token).trim(),
      accountEmail: String(data.accountEmail || 'ap@tacosgavilan.com').trim(),
      productionOrigin: String(data.productionOrigin || 'https://tacosgavilan.vercel.app').trim(),
      syncProduction: data.syncProduction !== false,
      syncLocalhost: Boolean(data.syncLocalhost),
      autoSyncEnabled: data.autoSyncEnabled !== false,
      pcLabel: String(data.pcLabel || '').trim(),
    };
  } catch {
    return null;
  }
}

async function initPopup() {
  let initial = await sendBgMessage({ type: 'GET_STATE' });

  // Fallback defensivo: si el servicio aún no había aplicado preset-config.json, aplicarlo ahora
  if (initial?.ok && !initial?.config?.token) {
    const preset = await loadBundledPresetFallback();
    if (preset) {
      const saved = await sendBgMessage({ type: 'SAVE_CONFIG', payload: preset });
      if (saved?.ok) {
        initial = saved;
      }
    }
  }

  if (initial?.ok) {
    renderAll(initial.config, initial.state);
  }
  if (initial?.config?.token) {
    const refreshed = await sendBgMessage({ type: 'REFRESH_HEALTH' });
    if (refreshed?.ok) {
      renderAll(refreshed.config, refreshed.state);
    }
  }
}

$('langToggleBtn').addEventListener('click', async () => {
  const nextLang = currentLang === 'es' ? 'en' : 'es';
  const res = await sendBgMessage({
    type: 'SAVE_CONFIG',
    payload: { language: nextLang },
  });
  if (res?.ok) {
    renderAll(res.config, res.state);
  }
});

$('toggleTokenBtn').addEventListener('click', () => {
  const inp = $('tokenInput');
  inp.type = inp.type === 'password' ? 'text' : 'password';
});

$('refreshHealthBtn').addEventListener('click', async () => {
  const btn = $('refreshHealthBtn');
  btn.disabled = true;
  const res = await sendBgMessage({ type: 'REFRESH_HEALTH' });
  btn.disabled = false;
  if (res?.ok) {
    renderAll(res.config, res.state);
  }
});

$('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const saveBtn = $('saveConfigBtn');
  saveBtn.disabled = true;
  saveBtn.textContent = t('saving');

  const payload = {
    token: $('tokenInput').value.trim(),
    accountEmail: $('emailInput').value.trim() || 'ap@tacosgavilan.com',
    syncProduction: $('syncProdCheckbox').checked,
    syncLocalhost: $('syncLocalCheckbox').checked,
    autoSyncEnabled: $('autoSyncCheckbox').checked,
    language: currentLang,
  };

  const res = await sendBgMessage({ type: 'SAVE_CONFIG', payload });
  saveBtn.disabled = false;
  saveBtn.textContent = t('saveConfig');

  if (res?.ok) {
    renderAll(res.config, res.state);
    if (!payload.token) {
      showBanner('warn', t('savedNoToken'));
    } else if (res.healthResult?.ok) {
      showBanner('ok', t('savedOk'));
    } else if (res.healthResult?.status === 401) {
      showBanner('err', t('unauthorizedBanner'));
    } else {
      showBanner('warn', `${t('savedOk')} (${res.healthResult?.error || 'offline'})`);
    }
  } else {
    showBanner('err', res?.error || 'Error');
  }
});

$('syncNowBtn').addEventListener('click', async () => {
  const btn = $('syncNowBtn');
  if (!latestConfig?.token) {
    showBanner('warn', t('missingTokenBanner'));
    return;
  }

  btn.disabled = true;
  btn.textContent = t('syncing');

  const res = await sendBgMessage({ type: 'SYNC_NOW' });
  btn.disabled = false;
  btn.textContent = t('syncNow');

  if (!res?.ok) {
    showBanner('err', res?.error || 'Error');
    return;
  }

  renderAll(res.config, res.state);

  const results = res.syncResult?.results || {};
  const parts = [];
  let anyOk = false;
  let anyErr = false;

  for (const [plat, label] of [
    ['UBER_EATS', 'Uber'],
    ['DOORDASH', 'DoorDash'],
    ['GRUBHUB', 'Grubhub'],
  ]) {
    const r = results[plat];
    if (!r) continue;
    if (r.skipped) {
      const reasonText =
        r.reason === 'UNCHANGED_WITHIN_6H' ? t('unchanged6h') : t('noCredsInBrowser');
      parts.push(`${label}: ${reasonText}`);
    } else if (r.ok) {
      anyOk = true;
      parts.push(`${label}: ${r.summaryNote || 'OK'}`);
    } else {
      anyErr = true;
      parts.push(`${label}: ${r.summaryNote || 'ERR'}`);
    }
  }

  const kind = anyErr ? (anyOk ? 'warn' : 'err') : anyOk ? 'ok' : 'warn';
  showBanner(kind, `${t('syncDonePrefix')} ${parts.join(' | ')}`);
});

document.addEventListener('DOMContentLoaded', initPopup);

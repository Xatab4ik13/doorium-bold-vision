// Доставка PUSH-уведомлений по трём каналам: Web Push (CRM в браузере), APNs (iPhone), FCM (Android).
// Приватные ключи читаются только с диска сервера. Канал без ключей пропускается.
const fs = require('fs');
const http2 = require('http2');
const jwt = require('jsonwebtoken');

const PLATFORMS = ['ios', 'android'];
const ENVIRONMENTS = ['sandbox', 'production'];
const TIMEOUT_MS = 10000;
// Повторы при временных сбоях. Apple и Google просят не повторять сразу: ждать указанное в Retry-After,
// иначе увеличивать паузу с каждой попыткой и добавлять случайный разброс, чтобы повторы не шли залпом.
const MAX_ATTEMPTS = 4;
const RETRY_WAIT_MS = [10 * 1000, 30 * 1000, 90 * 1000];
const RETRY_429_MIN_MS = 60 * 1000; // «слишком много запросов» без Retry-After — не раньше чем через минуту
const RETRY_AFTER_MAX_MS = 10 * 60 * 1000;
const RETRY_JITTER = 0.2;
const LOG_KEEP_DAYS = 90;

// --- Формат сообщений (общий вид: { title, body, url, data: { event, request_id, request_number, role } }) ---

function messageData(msg, role) {
  const data = { event: msg.event || 'test', role: role || '' };
  if (msg.request_id) data.request_id = String(msg.request_id);
  if (msg.request_number) data.request_number = String(msg.request_number);
  if (msg.comment_id) data.comment_id = String(msg.comment_id);
  if (msg.comment_stage) data.comment_stage = String(msg.comment_stage);
  return data;
}

function requestUrl(msg, role) {
  if (!msg.request_id) {
    if (role === 'manager' && msg.url?.startsWith('/admin/')) return '/manager';
    return msg.url || '/login';
  }
  const id = encodeURIComponent(msg.request_id);
  if (role === 'admin') return '/admin/requests?open=' + id;
  if (role === 'manager') return '/manager?open=' + id;
  if (role === 'partner') return '/partner/dashboard?open=' + id;
  if (role === 'installer' || role === 'measurer') {
    if (['executor_removed', 'request_cancelled'].includes(msg.event)) return '/' + role;
    return '/' + role + '?highlight=' + id;
  }
  return '/login';
}

function buildWebPayload(msg, role) {
  const data = messageData(msg, role);
  // Сохраняем поля и теги PWA, в data передаём тот же формат, что и в FCM.
  const tag = [data.event, data.request_id, data.comment_id].filter(Boolean).join('-');
  return { title: msg.title, body: msg.body, url: requestUrl(msg, role), tag, ...data, data };
}

function buildApnsPayload(msg, role) {
  return { aps: { alert: { title: msg.title, body: msg.body }, sound: 'default' }, ...messageData(msg, role) };
}

function buildFcmMessage(msg, role, token, packageName) {
  return {
    message: {
      token,
      notification: { title: msg.title, body: msg.body },
      data: messageData(msg, role), // у FCM значения data — только строки
      android: { priority: 'HIGH', ...(packageName && { restricted_package_name: packageName }) },
    },
  };
}

// --- Разбор ответа службы доставки: ok | retry (временная ошибка) | invalid (токен больше не действует) | failed ---

const APNS_DEAD_TOKEN = ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'];

function classify(channel, status, reason = '') {
  if (status >= 200 && status < 300) return 'ok';
  if (channel === 'web' && (status === 404 || status === 410)) return 'invalid';
  if (channel === 'ios' && (status === 410 || APNS_DEAD_TOKEN.includes(reason))) return 'invalid';
  if (channel === 'android' && reason === 'UNREGISTERED') return 'invalid';
  if (!status || status === 429 || status >= 500) return 'retry';
  if (channel === 'ios' && reason === 'ExpiredProviderToken') return 'retry';
  if (channel === 'android' && status === 401) return 'retry';
  return 'failed';
}

// Retry-After приходит числом секунд или датой → миллисекунды (0, если заголовка нет или он не разобран)
function parseRetryAfter(value) {
  if (value === undefined || value === null || value === '') return 0;
  const v = Array.isArray(value) ? value[0] : value;
  const seconds = Number(v);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
}

// Пауза перед попыткой № attempt + 1. Разброс только вверх: раньше срока из Retry-After не повторяем
function retryDelayMs(attempt, status, retryAfterMs = 0, random = Math.random) {
  let ms = RETRY_WAIT_MS[Math.min(attempt, RETRY_WAIT_MS.length) - 1];
  if (status === 429) ms = Math.max(ms, RETRY_429_MIN_MS);
  if (retryAfterMs > 0) ms = Math.max(ms, Math.min(retryAfterMs, RETRY_AFTER_MAX_MS));
  return Math.round(ms * (1 + random() * RETRY_JITTER));
}

// --- Проверка данных устройства от мобильного приложения ---

function validateDevice(body, env = process.env) {
  const b = body || {};
  const str = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
  if (!PLATFORMS.includes(b.platform)) return { error: 'platform: ios или android' };
  if (!str(b.push_token, 4096) || /[\s\x00-\x1f]/.test(b.push_token.trim())) return { error: 'Не передан push_token' };
  if (!str(b.device_id, 200) || /[\x00-\x1f]/.test(b.device_id)) return { error: 'Не передан device_id' };
  const environment = b.environment === undefined ? 'production' : b.environment;
  if (!ENVIRONMENTS.includes(environment)) return { error: 'environment: sandbox или production' };
  const configured = b.platform === 'ios' ? env.APNS_BUNDLE_ID : env.FCM_ANDROID_PACKAGE;
  const app_id = b.app_id === undefined ? (configured || '') : b.app_id;
  if (b.app_id !== undefined && (!str(app_id, 200) || !/^[a-zA-Z0-9._-]+$/.test(app_id))) {
    return { error: 'Неверный app_id' };
  }
  if (configured && app_id !== configured) return { error: 'Приложение не соответствует настройкам сервера' };
  return { device: { platform: b.platform, push_token: b.push_token.trim(), device_id: b.device_id.trim(), environment, app_id: app_id.trim() } };
}

// web-push выполняет запрос к endpoint. Разрешаем только службы браузеров.
function validSubscription(subscription) {
  const { endpoint, keys } = subscription || {};
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  const key = (value, length) => typeof value === 'string' && value.length <= 100
    && /^[A-Za-z0-9_-]+=*$/.test(value) && Buffer.from(value, 'base64url').length === length;
  if (!key(keys?.p256dh, 65) || !key(keys?.auth, 16)) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return false;
    return ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com',
      'notify.windows.com', 'push.microsoft.com', 'push.samsungbrowser.com'].some(
      host => url.hostname === host || url.hostname.endsWith('.' + host));
  } catch {
    return false;
  }
}

// --- Запрос к APNs (HTTP/2) ---

function apnsRequest({ host, deviceToken, providerToken, topic, payload }) {
  return new Promise((resolve) => {
    let done = false;
    let client;
    const finish = (r) => { if (done) return; done = true; try { client && client.close(); } catch (_) {} resolve(r); };
    try {
      client = http2.connect(`https://${host}`);
    } catch (err) {
      return finish({ status: 0, reason: 'APNs connection failed' });
    }
    client.on('error', () => finish({ status: 0, reason: 'APNs connection failed' }));
    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${encodeURIComponent(deviceToken)}`,
      authorization: `bearer ${providerToken}`,
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
    });
    let status = 0;
    let retryAfter = 0;
    let text = '';
    req.setEncoding('utf8');
    req.on('response', (headers) => { status = Number(headers[':status']) || 0; retryAfter = parseRetryAfter(headers['retry-after']); });
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      let reason = '';
      try { reason = JSON.parse(text).reason || ''; } catch (_) {}
      finish({ status, reason, retryAfter });
    });
    req.on('error', () => finish({ status: 0, reason: 'APNs stream failed' }));
    req.setTimeout(TIMEOUT_MS, () => { try { req.close(); } catch (_) {} finish({ status: 0, reason: 'timeout' }); });
    req.end(JSON.stringify(payload));
  });
}

function createPush({ pool, webpush, env = process.env, fetchImpl = (...a) => fetch(...a), apns = apnsRequest, wait = (ms) => new Promise((r) => setTimeout(r, ms)), readFile = (p) => fs.readFileSync(p, 'utf8') }) {
  let webReady = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
  if (webReady) {
    try { webpush.setVapidDetails('mailto:info@doorium.ru', env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY); }
    catch { webReady = false; console.error('Invalid VAPID configuration'); }
  }

  // Ключи Apple: файл .p8 + Key ID + Team ID
  let apnsKey = null;
  let apnsToken = null; // { value, at }
  function apnsConfigured() {
    if (apnsKey) return true;
    if (!env.APNS_KEY_FILE || !env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_BUNDLE_ID) return false;
    try { apnsKey = readFile(env.APNS_KEY_FILE); return Boolean(apnsKey); }
    catch { console.error('APNs key read error'); return false; }
  }
  function apnsProviderToken(fresh) {
    if (!fresh && apnsToken && Date.now() - apnsToken.at < 40 * 60 * 1000) return apnsToken.value;
    const value = jwt.sign({}, apnsKey, { algorithm: 'ES256', keyid: env.APNS_KEY_ID, issuer: env.APNS_TEAM_ID });
    apnsToken = { value, at: Date.now() };
    return value;
  }

  // Ключ Firebase: файл сервисного аккаунта (JSON)
  let fcmAccount = null;
  let fcmToken = null; // { value, until }
  function fcmConfigured() {
    if (fcmAccount) return true;
    if (!env.FCM_SERVICE_ACCOUNT_FILE) return false;
    try {
      const a = JSON.parse(readFile(env.FCM_SERVICE_ACCOUNT_FILE));
      if (!a.project_id || !a.client_email || !a.private_key) throw new Error('в файле нет project_id, client_email или private_key');
      fcmAccount = a;
      return true;
    } catch { console.error('FCM service account read error'); return false; }
  }
  // Одна авторизация на параллельную рассылку нескольким Android-устройствам.
  let pendingFcmToken;
  async function fcmAccessToken(fresh) {
    if (!fresh && fcmToken && Date.now() < fcmToken.until) return fcmToken.value;
    if (!pendingFcmToken) {
      pendingFcmToken = refreshFcmToken().finally(() => { pendingFcmToken = null; });
    }
    return pendingFcmToken;
  }
  async function refreshFcmToken() {
    const tokenUri = 'https://oauth2.googleapis.com/token';
    const assertion = jwt.sign({ scope: 'https://www.googleapis.com/auth/firebase.messaging' }, fcmAccount.private_key,
      { algorithm: 'RS256', issuer: fcmAccount.client_email, audience: tokenUri, expiresIn: 3600 });
    const res = await fetchImpl(tokenUri, {
      method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) throw new Error('FCM auth failed');
    fcmToken = { value: body.access_token, until: Date.now() + (Number(body.expires_in) || 3600) * 1000 - 5 * 60 * 1000 };
    return fcmToken.value;
  }

  // Одна попытка отправки → { status, reason }
  async function attempt(target, msg, role, retrying) {
    if (target.channel === 'web') {
      try {
        await webpush.sendNotification(
          { endpoint: target.endpoint, keys: { p256dh: target.keys_p256dh, auth: target.keys_auth } },
          JSON.stringify(buildWebPayload(msg, role)), { timeout: TIMEOUT_MS }
        );
        return { status: 201 };
      } catch (err) {
        return { status: err.statusCode || 0, reason: 'Web Push', retryAfter: parseRetryAfter(err.headers && err.headers['retry-after']) };
      }
    }
    if (target.channel === 'ios') {
      return apns({
        host: target.environment === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com',
        deviceToken: target.push_token,
        providerToken: apnsProviderToken(retrying),
        topic: env.APNS_BUNDLE_ID,
        payload: buildApnsPayload(msg, role),
      });
    }
    try {
      const token = await fcmAccessToken(retrying);
      const res = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${fcmAccount.project_id}/messages:send`, {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildFcmMessage(msg, role, target.push_token, env.FCM_ANDROID_PACKAGE)),
      });
      if (res.ok) return { status: res.status };
      const body = await res.json().catch(() => ({}));
      const details = (body.error && body.error.details) || [];
      const code = (details.find((d) => d.errorCode) || {}).errorCode || (body.error && body.error.status) || '';
      return { status: res.status, reason: code, retryAfter: parseRetryAfter(res.headers && res.headers.get && res.headers.get('retry-after')) };
    } catch (err) {
      return { status: 0, reason: 'FCM unavailable' };
    }
  }

  async function log(userId, channel, msg, status, attempts, error) {
    try {
      await pool.query(
        'INSERT INTO push_log (user_id, channel, event, request_id, title, status, attempts, error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [userId, channel, msg.event || null, msg.request_id ? String(msg.request_id) : null, msg.title || null, status, attempts, error ? String(error).slice(0, 500) : null]
      );
    } catch (err) {
      console.error('Push log error:', err.message);
    }
  }

  // Во время паузы перед повтором сотрудник мог выйти, сменить роль или аккаунт.
  async function stillSubscribed(user, target) {
    const active = 'SELECT 1 FROM users u WHERE u.id = $1 AND u.active = true AND u.role = $2 AND EXISTS ';
    const result = target.channel === 'web'
      ? await pool.query(active + '(SELECT 1 FROM push_subscriptions WHERE user_id = u.id AND endpoint = $3 AND keys_p256dh = $4 AND keys_auth = $5)',
          [user.id, user.role, target.endpoint, target.keys_p256dh, target.keys_auth])
      : await pool.query(active + '(SELECT 1 FROM push_devices WHERE user_id = u.id AND id = $3 AND push_token = $4 AND active = true)',
          [user.id, user.role, target.id, target.push_token]);
    return result.rows.length > 0;
  }

  // Отправка на одно устройство с повторами при временных ошибках
  async function deliver(user, target, msg, maxAttempts) {
    if (target.channel === 'web' && !webReady) return { channel: 'web', status: 'not_configured' };
    if (target.channel === 'ios' && !apnsConfigured()) return { channel: 'ios', status: 'not_configured' };
    if (target.channel === 'android' && !fcmConfigured()) return { channel: 'android', status: 'not_configured' };
    const configured = target.channel === 'ios' ? env.APNS_BUNDLE_ID : env.FCM_ANDROID_PACKAGE;
    if (target.app_id && configured && configured !== target.app_id) {
      return { channel: target.channel, status: 'failed', attempts: 0, error: 'App ID mismatch' };
    }
    let attempts = 0;
    let last = {};
    let verdict = 'failed';
    while (attempts < maxAttempts) {
      attempts += 1;
      if (attempts > 1 && !await stillSubscribed(user, target)) {
        return { channel: target.channel, status: 'skipped', attempts: attempts - 1 };
      }
      last = await attempt(target, msg, user.role, last.reason === 'ExpiredProviderToken' || last.status === 401);
      verdict = classify(target.channel, last.status, last.reason);
      if (verdict !== 'retry' || attempts >= maxAttempts) break;
      await wait(retryDelayMs(attempts, last.status, last.retryAfter));
    }
    if (verdict === 'invalid') {
      try {
        if (target.channel === 'web') await pool.query(
          'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2 AND keys_p256dh = $3 AND keys_auth = $4',
          [target.endpoint, user.id, target.keys_p256dh, target.keys_auth]);
        // отключаем только тот токен, на который пришёл отказ: если устройство за это время прислало новый, он остаётся рабочим
        else await pool.query('UPDATE push_devices SET active = false, updated_at = NOW() WHERE id = $1 AND push_token = $2 AND user_id = $3', [target.id, target.push_token, user.id]);
      } catch (err) {
        console.error('Push token cleanup error:', err.message);
      }
    }
    const status = verdict === 'ok' ? 'sent' : verdict === 'retry' ? 'failed' : verdict;
    const error = status === 'sent' ? null : `${last.status || 'нет ответа'} ${last.reason || ''}`.trim();
    return { channel: target.channel, status, attempts, error };
  }

  // Все устройства одного сотрудника. Отправки идут одновременно, и сбой одной не останавливает остальные
  async function sendToUser(user, msg, maxAttempts) {
    let targets;
    try {
      const [subs, devices] = await Promise.allSettled([
        pool.query('SELECT endpoint, keys_p256dh, keys_auth FROM push_subscriptions WHERE user_id = $1', [user.id]),
        pool.query('SELECT id, platform, push_token, environment, app_id FROM push_devices WHERE user_id = $1 AND active = true', [user.id]),
      ]);
      targets = [
        ...(subs.value?.rows || []).map((r) => ({ channel: 'web', ...r })),
        ...(devices.value?.rows || []).map((r) => ({ channel: r.platform, ...r })),
      ];
      if (subs.status === 'rejected' || devices.status === 'rejected') {
        const channel = subs.status === 'rejected' ? 'web' : null;
        const error = subs.status === 'rejected' ? 'Web subscriptions unavailable' : 'Mobile devices unavailable';
        await log(user.id, channel, msg, 'failed', 0, error);
        if (!targets.length) return [{ user_id: user.id, channel, status: 'failed', error }];
      }
    } catch (err) {
      await log(user.id, null, msg, 'failed', 0, err.message);
      return [{ user_id: user.id, channel: null, status: 'failed', error: err.message }];
    }
    if (targets.length === 0) {
      await log(user.id, null, msg, 'no_devices', 0, null);
      return [{ user_id: user.id, channel: null, status: 'no_devices' }];
    }
    return Promise.all(targets.map(async (target) => {
      let r;
      try {
        r = await deliver(user, target, msg, maxAttempts);
      } catch (err) {
        r = { channel: target.channel, status: 'failed', attempts: 0, error: err.message };
      }
      await log(user.id, r.channel, msg, r.status, r.attempts || 0, r.error);
      return { user_id: user.id, ...r };
    }));
  }

  // users: [{ id, role }] — только активные сотрудники
  async function sendToActiveUsers(users, msg, maxAttempts = MAX_ATTEMPTS) {
    return (await Promise.all(users.map((user) => sendToUser(user, msg, maxAttempts)))).flat();
  }

  // Заблокированным сотрудникам уведомления не отправляются
  async function activeUsersById(userIds) {
    const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
    if (ids.length === 0) return [];
    return (await pool.query('SELECT id, role FROM users WHERE id::text = ANY($1) AND active = true', [ids])).rows;
  }
  async function activeUsersByRole(roles) {
    return (await pool.query('SELECT id, role FROM users WHERE role = ANY($1) AND active = true', [roles])).rows;
  }

  // options.attempts: 1 — без повторов (тестовая отправка, где ответ нужен сразу)
  async function sendToUsers(userIds, msg, options = {}) {
    return sendToActiveUsers(await activeUsersById(userIds), msg, options.attempts);
  }

  async function sendToRoles(roles, msg, options = {}) {
    return sendToActiveUsers(await activeUsersByRole(roles), msg, options.attempts);
  }

  // Отправка списка событий одного сохранения без ожидания: ошибка доставки не мешает сохранению заявки.
  // Сотрудник получает одно уведомление за вызов: личное событие важнее рассылки по роли.
  // Возвращает обещание — для проверок; сервер его не ждёт.
  function dispatch(events) {
    const run = (async () => {
      const notified = new Set();
      const sends = [];
      const ordered = [...events.filter((e) => !e.roles), ...events.filter((e) => e.roles)];
      for (const e of ordered) {
        try {
          const found = e.roles ? await activeUsersByRole(e.roles) : await activeUsersById([e.userId]);
          const users = found.filter((u) =>
            (!e.expectedRole || u.role === e.expectedRole) &&
            String(u.id) !== e.excludeUserId && !notified.has(String(u.id))
          );
          users.forEach((u) => notified.add(String(u.id)));
          // доставка не ждёт предыдущих событий: повторы у одного получателя не задерживают остальных
          sends.push(sendToActiveUsers(users, e).catch((err) => console.error('Push dispatch error:', e.event, err.message)));
        } catch (err) {
          console.error('Push dispatch error:', e.event, err.message);
        }
      }
      await Promise.all(sends);
    })();
    run.catch((err) => console.error('Push dispatch error:', err.message));
    return run;
  }

  async function ensureTables() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE NOT NULL,
        endpoint TEXT UNIQUE NOT NULL,
        keys_p256dh TEXT NOT NULL,
        keys_auth TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions (user_id);
      CREATE TABLE IF NOT EXISTS push_devices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
        push_token TEXT NOT NULL,
        device_id TEXT UNIQUE NOT NULL,
        environment TEXT NOT NULL DEFAULT 'production' CHECK (environment IN ('sandbox', 'production')),
        app_id TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices (user_id) WHERE active;
      CREATE TABLE IF NOT EXISTS push_log (
        id BIGSERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        channel TEXT,
        event TEXT,
        request_id TEXT,
        title TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_push_log_created ON push_log (created_at DESC);
    `);
    await pool.query(`DELETE FROM push_log WHERE created_at < NOW() - INTERVAL '${LOG_KEEP_DAYS} days'`);
  }

  // Регистрация устройства: повторная — обновляет запись, вход под другим сотрудником — перепривязывает
  async function registerDevice(userId, device) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Одновременные входы с одним токеном не должны оставлять двух владельцев.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [device.platform + ':' + device.push_token]);
      await client.query(
        'UPDATE push_devices SET active = false, updated_at = NOW() WHERE platform = $1 AND push_token = $2 AND device_id <> $3 AND active = true',
        [device.platform, device.push_token, device.device_id]
      );
      const { rows } = await client.query(
        `INSERT INTO push_devices (user_id, platform, push_token, device_id, environment, app_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (device_id) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, push_token = EXCLUDED.push_token,
           environment = EXCLUDED.environment, app_id = EXCLUDED.app_id, active = true, updated_at = NOW()
         RETURNING id`,
        [userId, device.platform, device.push_token, device.device_id, device.environment, device.app_id]
      );
      await client.query('COMMIT');
      return rows[0].id;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Отвязка при выходе: только своё устройство
  async function unregisterDevice(userId, deviceId) {
    const { rowCount } = await pool.query('UPDATE push_devices SET active = false, updated_at = NOW() WHERE device_id = $1 AND user_id = $2', [deviceId, userId]);
    return rowCount > 0;
  }

  const publicKey = () => webReady ? env.VAPID_PUBLIC_KEY : null;
  const channels = () => ({ web: webReady, ios: apnsConfigured(), android: fcmConfigured() });

  return { sendToUsers, sendToRoles, dispatch, ensureTables, registerDevice, unregisterDevice, channels, publicKey };
}

module.exports = { createPush, classify, retryDelayMs, parseRetryAfter, validateDevice, validSubscription, buildWebPayload, buildApnsPayload, buildFcmMessage };

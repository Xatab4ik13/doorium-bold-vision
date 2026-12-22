const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPush, classify, retryDelayMs, parseRetryAfter, validateDevice, validSubscription, buildWebPayload, buildApnsPayload, buildFcmMessage } = require('./push');

const msg = { event: 'installation_assigned', title: 'Новый монтаж', body: 'Ходынский б-р, 4 · 17 декабря', url: '/installer?highlight=r1', request_id: 'r1', request_number: 'REQ-1842' };
const data = { event: 'installation_assigned', role: 'installer', request_id: 'r1', request_number: 'REQ-1842' };

test('одно сообщение адаптируется под Web Push, APNs и FCM', () => {
  assert.deepEqual(buildWebPayload(msg, 'installer'), { title: msg.title, body: msg.body, url: msg.url, ...data, tag: 'installation_assigned-r1', data });
  assert.deepEqual(buildApnsPayload(msg, 'installer'), { aps: { alert: { title: msg.title, body: msg.body }, sound: 'default' }, ...data });
  assert.deepEqual(buildFcmMessage(msg, 'installer', 'tok').message, { token: 'tok', notification: { title: msg.title, body: msg.body }, data, android: { priority: 'HIGH' } });
});

test('ответы служб доставки: недействительный токен, временная ошибка, отказ', () => {
  assert.equal(classify('web', 201), 'ok');
  assert.equal(classify('web', 410), 'invalid');
  assert.equal(classify('ios', 400, 'BadDeviceToken'), 'invalid');
  assert.equal(classify('ios', 410, 'Unregistered'), 'invalid');
  assert.equal(classify('android', 404, 'UNREGISTERED'), 'invalid');
  assert.equal(classify('android', 503), 'retry');
  assert.equal(classify('ios', 0, 'timeout'), 'retry');
  assert.equal(classify('ios', 429), 'retry');
  assert.equal(classify('ios', 400, 'BadTopic'), 'failed');
  assert.equal(classify('android', 400, 'INVALID_ARGUMENT'), 'failed');
});

test('данные устройства проверяются', () => {
  const ok = { platform: 'ios', push_token: 'T', device_id: 'D' };
  assert.deepEqual(validateDevice(ok, env).device, { platform: 'ios', push_token: 'T', device_id: 'D', environment: 'production', app_id: 'test.doorium.field' });
  assert.ok(validateDevice({ ...ok, platform: 'windows' }).error);
  assert.ok(validateDevice({ ...ok, push_token: '' }).error);
  assert.ok(validateDevice({ ...ok, device_id: undefined }).error);
  assert.ok(validateDevice({ ...ok, environment: 'test' }).error);
});

// Поддельная база: пользователи, веб-подписки, устройства и журнал
function fakeDb({ users, subs = [], devices = [] }) {
  const db = { users, subs, devices, log: [] };
  db.pool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT 1 FROM users u')) {
        const [id, role, key, token, auth] = params;
        const current = db.users.some(u => u.id === id && u.role === role && u.active);
        const subscribed = sql.includes('FROM push_devices')
          ? db.devices.some(d => d.user_id === id && d.id === key && d.push_token === token && d.active)
          : db.subs.some(s => s.user_id === id && s.endpoint === key && s.keys_p256dh === token && s.keys_auth === auth);
        return { rows: current && subscribed ? [{}] : [] };
      }
      if (sql.includes('FROM users WHERE id::text')) return { rows: db.users.filter((u) => params[0].includes(u.id) && u.active).map(({ id, role }) => ({ id, role })) };
      if (sql.includes('FROM users WHERE role')) return { rows: db.users.filter((u) => params[0].includes(u.role) && u.active).map(({ id, role }) => ({ id, role })) };
      if (sql.includes('FROM push_subscriptions WHERE user_id')) return { rows: db.subs.filter((s) => s.user_id === params[0]) };
      if (sql.includes('FROM push_devices WHERE user_id')) return { rows: db.devices.filter((d) => d.user_id === params[0] && d.active) };
      if (sql.startsWith('INSERT INTO push_log')) { db.log.push({ user_id: params[0], channel: params[1], status: params[5], attempts: params[6] }); return { rows: [] }; }
      if (sql.startsWith('DELETE FROM push_subscriptions')) { db.subs = db.subs.filter((s) => s.endpoint !== params[0] || s.user_id !== params[1] || s.keys_p256dh !== params[2] || s.keys_auth !== params[3]); return { rows: [] }; }
      if (sql.startsWith('UPDATE push_devices SET active = false')) { db.devices.forEach((d) => { if (d.id === params[0] && d.push_token === params[1] && d.user_id === params[2]) d.active = false; }); return { rows: [] }; }
      throw new Error('unexpected sql: ' + sql);
    },
  };
  return db;
}
const env = { VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'k', APNS_KEY_FILE: '/k.p8', APNS_KEY_ID: 'KID', APNS_TEAM_ID: 'TEAM', APNS_BUNDLE_ID: 'test.doorium.field' };
const TEST_EC_KEY = require('node:crypto').generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const make = (db, { web = async () => {}, apns = async () => ({ status: 200 }) } = {}) =>
  createPush({ pool: db.pool, webpush: { setVapidDetails() {}, sendNotification: web }, env, apns, wait: async () => {}, readFile: () => TEST_EC_KEY });

test('заблокированному сотруднику уведомление не отправляется', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: false }], subs: [{ user_id: 'u1', endpoint: 'e1' }] });
  let sent = 0;
  const results = await make(db, { web: async () => { sent += 1; } }).sendToUsers(['u1'], msg);
  assert.equal(sent, 0);
  assert.deepEqual(results, []);
});

test('уведомление уходит на все устройства сотрудника и попадает в журнал', async () => {
  const db = fakeDb({
    users: [{ id: 'u1', role: 'installer', active: true }],
    subs: [{ user_id: 'u1', endpoint: 'e1' }],
    devices: [{ id: 'd1', user_id: 'u1', platform: 'ios', push_token: 'aa', environment: 'sandbox', app_id: 'test.doorium.field', active: true }],
  });
  const calls = [];
  const results = await make(db, { apns: async (r) => { calls.push(r); return { status: 200 }; } }).sendToUsers(['u1'], msg);
  assert.deepEqual(results.map((r) => `${r.channel}:${r.status}`), ['web:sent', 'ios:sent']);
  assert.equal(calls[0].host, 'api.sandbox.push.apple.com');
  assert.equal(calls[0].topic, 'test.doorium.field');
  assert.deepEqual(db.log.map((l) => `${l.channel}:${l.status}`).sort(), ['ios:sent', 'web:sent']);
});

test('временная ошибка повторяется, затем доставка проходит', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], devices: [{ id: 'd1', user_id: 'u1', platform: 'ios', push_token: 'aa', environment: 'production', app_id: 'test.doorium.field', active: true }] });
  let n = 0;
  const results = await make(db, { apns: async () => (++n < 3 ? { status: 503 } : { status: 200 }) }).sendToUsers(['u1'], msg);
  assert.equal(results[0].status, 'sent');
  assert.equal(results[0].attempts, 3);
});

test('недействительный токен отключается и больше не используется', async () => {
  const db = fakeDb({
    users: [{ id: 'u1', role: 'installer', active: true }],
    subs: [{ user_id: 'u1', endpoint: 'e1' }],
    devices: [{ id: 'd1', user_id: 'u1', platform: 'ios', push_token: 'aa', environment: 'production', app_id: 'test.doorium.field', active: true }],
  });
  const push = make(db, {
    web: async () => { const e = new Error('gone'); e.statusCode = 410; throw e; },
    apns: async () => ({ status: 400, reason: 'BadDeviceToken' }),
  });
  const results = await push.sendToUsers(['u1'], msg);
  assert.deepEqual(results.map((r) => r.status), ['invalid', 'invalid']);
  assert.equal(db.subs.length, 0);
  assert.equal(db.devices[0].active, false);
  assert.deepEqual((await push.sendToUsers(['u1'], msg)).map((r) => r.status), ['no_devices']);
});

test('сбой доставки не выбрасывает ошибку наружу', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], subs: [{ user_id: 'u1', endpoint: 'e1' }] });
  const results = await make(db, { web: async () => { throw new Error('network down'); } }).sendToUsers(['u1'], msg);
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].attempts, 4);
});

const iosDevice = (id, user_id, push_token) => ({ id, user_id, platform: 'ios', push_token, environment: 'production', app_id: 'test.doorium.field', active: true });

test('ошибка на одном устройстве не прерывает рассылку остальным', async () => {
  const db = fakeDb({
    users: [{ id: 'u1', role: 'installer', active: true }, { id: 'u2', role: 'installer', active: true }],
    subs: [{ user_id: 'u1', endpoint: 'e1' }],
    devices: [iosDevice('d1', 'u1', 'bad'), iosDevice('d2', 'u1', 'good'), iosDevice('d3', 'u2', 'good2')],
  });
  const delivered = [];
  const push = make(db, {
    web: async () => { throw new TypeError('сломанная подписка'); },
    apns: async (r) => { if (r.deviceToken === 'bad') throw new Error('сбой внутри отправки'); delivered.push(r.deviceToken); return { status: 200 }; },
  });
  const results = await push.sendToUsers(['u1', 'u2'], msg);
  assert.deepEqual(delivered.sort(), ['good', 'good2']);
  assert.deepEqual(results.map((r) => `${r.user_id}:${r.channel}:${r.status}`).sort(), ['u1:ios:failed', 'u1:ios:sent', 'u1:web:failed', 'u2:ios:sent']);
});

test('сбой чтения устройств одного сотрудника не мешает остальным', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }, { id: 'u2', role: 'installer', active: true }], subs: [{ user_id: 'u2', endpoint: 'e2' }] });
  const query = db.pool.query;
  db.pool.query = async (sql, params) => { if (sql.includes('FROM push_devices WHERE user_id') && params[0] === 'u1') throw new Error('db'); return query(sql, params); };
  const results = await make(db).sendToUsers(['u1', 'u2'], msg);
  assert.deepEqual(results.map((r) => `${r.user_id}:${r.status}`).sort(), ['u1:failed', 'u2:sent']);
});

test('отказ по старому токену не отключает новый токен того же устройства', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], devices: [iosDevice('d1', 'u1', 'old')] });
  const push = make(db, {
    apns: async () => { db.devices[0].push_token = 'new'; return { status: 410, reason: 'Unregistered' }; }, // приложение обновило токен, пока шла отправка
  });
  assert.equal((await push.sendToUsers(['u1'], msg))[0].status, 'invalid');
  assert.equal(db.devices[0].active, true);
  assert.equal(db.devices[0].push_token, 'new');
});

test('паузы между повторами растут и учитывают Retry-After', () => {
  const none = () => 0;
  assert.deepEqual([1, 2, 3].map((n) => retryDelayMs(n, 503, 0, none)), [10000, 30000, 90000]);
  assert.equal(retryDelayMs(1, 429, 0, none), 60000);           // без заголовка — не раньше минуты
  assert.equal(retryDelayMs(1, 503, 120000, none), 120000);     // сервер просит подождать дольше
  assert.equal(retryDelayMs(3, 503, 5000, none), 90000);        // короче своей паузы не ждём
  assert.equal(retryDelayMs(1, 503, 3600000, none), 600000);    // не дольше 10 минут
  assert.equal(retryDelayMs(1, 503, 0, () => 1), 12000);        // разброс только вверх, до 20%
  assert.equal(parseRetryAfter('30'), 30000);
  assert.equal(parseRetryAfter(undefined), 0);
});

test('при временном сбое сервер ждёт указанное в Retry-After', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], devices: [iosDevice('d1', 'u1', 'aa')] });
  const waits = [];
  let n = 0;
  const push = createPush({ pool: db.pool, webpush: { setVapidDetails() {}, sendNotification: async () => {} }, env, readFile: () => TEST_EC_KEY,
    apns: async () => (++n === 1 ? { status: 503, retryAfter: 120000 } : { status: 200 }), wait: async (ms) => { waits.push(ms); } });
  assert.equal((await push.sendToUsers(['u1'], msg))[0].attempts, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 120000 && waits[0] <= 144000);
});

test('тестовая отправка без повторов отвечает сразу', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], devices: [iosDevice('d1', 'u1', 'aa')] });
  const results = await make(db, { apns: async () => ({ status: 503 }) }).sendToUsers(['u1'], msg, { attempts: 1 });
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].attempts, 1);
});

test('за одно сохранение сотрудник получает одно уведомление, даже если подходит под несколько событий', async () => {
  const db = fakeDb({
    users: [{ id: 'm1', role: 'manager', active: true }, { id: 'm2', role: 'manager', active: true }],
    subs: [{ user_id: 'm1', endpoint: 'e1' }, { user_id: 'm2', endpoint: 'e2' }],
  });
  const sent = [];
  const push = make(db, { web: async (sub, payload) => { sent.push(`${sub.endpoint}:${JSON.parse(payload).data.event}`); } });
  await push.dispatch([
    { roles: ['manager'], event: 'date_assigned', title: 'Дата согласована', body: 'b' },
    { userId: 'm1', event: 'measurement_assigned', title: 'Новая заявка на замер', body: 'b' },
    { roles: ['manager'], event: 'work_done', title: 'Работа завершена', body: 'b' },
  ]);
  assert.deepEqual(sent.sort(), ['e1:measurement_assigned', 'e2:date_assigned']);
});

test('пуш комментария не раскрывает текст, имя, адрес, данные партнёра или стоимость ни в одном канале', () => {
  const { commentCreatedEvents } = require('./requestEvents');
  const [e] = commentCreatedEvents({
    id: 'r1', number: 'REQ-1842', type: 'installation', installer_id: 'a', partner_id: 'p1',
    client_name: 'Иван', client_address: 'Улица Лесная', partner_name: 'Салон', amount: 12000,
  }, { id: 42, stage: 'installation', author_id: 'p1', author_name: 'Иванов', text: 'Текст сообщения' });
  const fields = {
    event: 'comment_created', role: 'installer', request_id: 'r1', request_number: 'REQ-1842',
    comment_id: '42', comment_stage: 'installation',
  };
  const alert = { title: 'Новый комментарий', body: 'Заявка REQ-1842' };
  assert.deepEqual(buildWebPayload(e, 'installer'), { ...alert, url: '/installer?highlight=r1', tag: 'comment_created-r1-42', ...fields, data: fields });
  assert.deepEqual(buildApnsPayload(e, 'installer'), { aps: { alert, sound: 'default' }, ...fields });
  assert.deepEqual(buildFcmMessage(e, 'installer', 'tok').message, { token: 'tok', notification: alert, data: fields, android: { priority: 'HIGH' } });
});

test('рассылка комментария учитывает активность, роль и назначение, исключает автора и дубли', async () => {
  const { commentCreatedEvents } = require('./requestEvents');
  const roles = {
    owner: 'admin', manager: 'manager', otherManager: 'manager', shop: 'partner', otherShop: 'partner',
    worker: 'installer', disabled: 'installer', colleague: 'installer', changedRole: 'measurer', former: 'installer',
  };
  const users = Object.entries(roles).map(([id, role]) => ({ id, role, active: id !== 'disabled' }));
  const request = {
    id: 'r1', number: 'REQ-8', type: 'installation', partner_id: 'shop',
    installer_id: 'worker', installer_2_id: 'worker', installer_3_id: 'disabled', installer_4_id: 'changedRole',
  };
  const eligible = ['owner', 'manager', 'otherManager', 'shop', 'worker'];
  for (const author of eligible) {
    const db = fakeDb({ users, subs: users.map(u => ({ user_id: u.id, endpoint: u.id })) });
    const sent = [];
    const push = make(db, { web: async (sub, data) => sent.push([sub.endpoint, JSON.parse(data).data.role]) });
    const events = commentCreatedEvents(request, { id: 'c1', stage: 'installation', author_id: author });
    await push.dispatch(events);
    assert.deepEqual(sent.sort(), eligible.filter(id => id !== author).map(id => [id, roles[id]]).sort());
  }
});

test('передача на монтаж: Web Push, APNs и FCM передают новую заявку и role=partner', () => {
  const { requestCreatedEvents } = require('./requestEvents');
  const event = requestCreatedEvents({ id: 'new', number: 'REQ-9', type: 'installation' }, { type: 'measurement', partner_id: 'p1' }).find(e => e.userId);
  const expected = { event: 'measurement_to_installation', request_id: 'new', request_number: 'REQ-9', role: 'partner' };
  assert.deepEqual(buildWebPayload(event, 'partner').data, expected);
  const { aps, ...data } = buildApnsPayload(event, 'partner');
  assert.deepEqual(data, expected);
  assert.equal(aps.alert.title, 'Заявка передана на монтаж');
  assert.deepEqual(buildFcmMessage(event, 'partner', 'test-token').message.data, expected);
});

test('app_id не переопределяет серверный topic, ключи одного канала не включают другой', async () => {
  const device = { platform: 'ios', device_id: 'id', push_token: 'token', app_id: 'wrong.app' };
  assert.ok(validateDevice(device, env).error);
  assert.ok(validateDevice({ ...device, platform: 'android' }, { FCM_ANDROID_PACKAGE: 'test.doorium' }).error);
  assert.ok(validateDevice({ ...device, app_id: 'app', device_id: 'x\0' }, {}).error);
  assert.ok(validateDevice({ ...device, app_id: 'app', push_token: 'x y' }, {}).error);
  const db = fakeDb({ users: [{ id: 'u', role: 'installer', active: true }], devices: [iosDevice('d', 'u', 'a')] });
  const push = createPush({ pool: db.pool, env: {} });
  assert.deepEqual(push.channels(), { web: false, ios: false, android: false });
  assert.equal(push.publicKey(), null);
  assert.equal((await push.sendToUsers(['u'], msg))[0].status, 'not_configured');
});

test('Web Push принимает подписки браузера с действительной структурой и HTTPS', () => {
  const keys = { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: Buffer.alloc(16).toString('base64url') };
  for (const host of ['fcm.googleapis.com', 'web.push.apple.com', 'updates.push.services.mozilla.com']) {
    assert.ok(validSubscription({ endpoint: 'https://' + host + '/test', keys }));
  }
  for (const endpoint of ['https://example.org/test', 'https://fcm.googleapis.com.example.org/test', 'http://fcm.googleapis.com/test']) {
    assert.equal(validSubscription({ endpoint, keys }), false);
  }
  assert.equal(validSubscription({ endpoint: 'https://web.push.apple.com/test', keys: {} }), false);
});

test('повтор отменяется при блокировке, смене владельца или выходе во время ожидания', async () => {
  for (const action of ['inactive', 'logout', 'transfer']) {
    const db = fakeDb({ users: [{ id: 'u', role: 'installer', active: true }], devices: [iosDevice('d', 'u', 't')] });
    let calls = 0;
    const push = createPush({
      pool: db.pool, env: { ...env, VAPID_PRIVATE_KEY: '' }, readFile: () => TEST_EC_KEY,
      apns: async () => { calls++; return { status: 503 }; },
      wait: async () => {
        if (action === 'inactive') db.users[0].active = false;
        else if (action === 'logout') db.devices[0].active = false;
        else db.devices[0].user_id = 'another';
      },
    });
    assert.equal((await push.sendToUsers(['u'], msg))[0].status, 'skipped');
    assert.equal(calls, 1);
  }
});

test('доставка через FCM HTTP v1, кэш OAuth и отключение только UNREGISTERED', async () => {
  const db = fakeDb({
    users: [{ id: 'u', role: 'installer', active: true }],
    devices: [{ id: 'd', user_id: 'u', platform: 'android', push_token: 't', app_id: 'test.doorium', active: true }],
  });
  const private_key = require('node:crypto').generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' });
  let oauth = 0;
  const messages = [];
  const push = createPush({
    pool: db.pool, env: { FCM_SERVICE_ACCOUNT_FILE: '/test.json', FCM_ANDROID_PACKAGE: 'test.doorium' },
    readFile: () => JSON.stringify({ project_id: 'example', client_email: 'test@example.org', private_key }),
    wait: async () => {},
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'POST');
      assert.ok(options.signal);
      if (url === 'https://oauth2.googleapis.com/token') {
        oauth++;
        assert.ok(new URLSearchParams(options.body).has('assertion'));
        return { ok: true, status: 200, json: async () => ({ access_token: 'example-token', expires_in: 3600 }) };
      }
      assert.equal(url, 'https://fcm.googleapis.com/v1/projects/example/messages:send');
      assert.equal(options.headers.Authorization, 'Bearer example-token');
      messages.push(JSON.parse(options.body).message);
      if (messages.length === 1) return { ok: true, status: 200 };
      const details = messages.length === 2 ? [] : [{ errorCode: 'UNREGISTERED' }];
      return { ok: false, status: 404, json: async () => ({ error: { status: 'NOT_FOUND', details } }) };
    },
  });
  assert.equal((await push.sendToUsers(['u'], msg))[0].status, 'sent');
  assert.equal((await push.sendToUsers(['u'], msg))[0].status, 'failed');
  assert.equal(db.devices[0].active, true);
  assert.equal((await push.sendToUsers(['u'], msg))[0].status, 'invalid');
  assert.equal(db.devices[0].active, false);
  assert.equal(oauth, 1);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0], { token: 't', notification: { title: msg.title, body: msg.body }, data,
    android: { priority: 'HIGH', restricted_package_name: 'test.doorium' } });
});

test('временная ошибка при загрузке мобильных устройств не мешает подпискам браузера', async () => {
  const db = fakeDb({ users: [{ id: 'u', role: 'installer', active: true }], subs: [{ user_id: 'u', endpoint: 'e' }] });
  const query = db.pool.query;
  db.pool.query = async (sql, params) => {
    if (sql.includes('FROM push_devices WHERE user_id')) throw Error('offline');
    return query(sql, params);
  };
  const results = await make(db).sendToUsers(['u'], msg);
  assert.equal(results[0].status, 'sent');
  assert.deepEqual(db.log.map(r => r.status), ['failed', 'sent']);
});

test('отказ регистрации откатывает отвязку предыдущей установки и освобождает соединение', async () => {
  const calls = [];
  const pool = {
    connect: async () => ({
      query: async (sql, values) => {
        calls.push([sql.split(' ')[0], values]);
        if (sql.startsWith('INSERT')) throw Error('insert failed');
      },
      release: () => calls.push(['release']),
    }),
  };
  const device = { platform: 'ios', device_id: 'd', push_token: 't', environment: 'production', app_id: 'test' };
  await assert.rejects(createPush({ pool, env: {} }).registerDevice('u', device), /insert failed/);
  assert.deepEqual(calls.map(c => c[0]), ['BEGIN', 'SELECT', 'UPDATE', 'INSERT', 'ROLLBACK', 'release']);
  assert.deepEqual(calls[2][1], ['ios', 't', 'd']);
  assert.deepEqual(calls[3][1], ['u', 'ios', 't', 'd', 'production', 'test']);
});

test('маршруты используют сессию владельца, тест и журнал доступны только администратору', async () => {
  const source = require('node:fs').readFileSync(__dirname + '/server.js', 'utf8');
  const routes = {}, queries = [], registered = [];
  const auth = () => {};
  const route = (path, middleware, handler) => {
    assert.equal(middleware, auth);
    routes[path] = handler;
  };
  const push = {
    async ensureTables() {}, channels: () => ({}), publicKey: () => 'test-key',
    async registerDevice(userId, device) { registered.push([userId, device]); return 'id'; },
    async unregisterDevice(id, deviceId) { return id === 'u' && deviceId === 'mine'; },
    async sendToUsers(ids, data, options) {
      assert.equal(options.attempts, 1);
      return [{ user_id: ids[0], channel: 'ios', status: 'sent' }];
    },
  };
  const pool = { async query(sql, params) { queries.push({ sql, params }); return { rows: [] }; } };
  const code = source.slice(source.indexOf('// === Web Push Notifications ==='), source.indexOf('// === Bridge API'));
  require('node:vm').runInNewContext(code, {
    auth, app: { post: route, get: route }, push, pool,
    validateDevice: body => validateDevice(body, env), validSubscription,
  });
  const call = async (path, body, role = 'installer') => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
    await routes['/api/' + path]({ body, user: { id: 'u', role }, query: {} }, res);
    return res;
  };
  assert.equal((await call('push/vapid-public-key')).value.publicKey, 'test-key');
  assert.equal((await call('push/register', {})).code, 400);
  const body = { user_id: 'someone', platform: 'ios', device_id: 'mine', push_token: 'T' };
  assert.equal((await call('push/register', body)).value.id, 'id');
  assert.deepEqual(registered, [['u', validateDevice(body, env).device]]);
  assert.equal((await call('push/unregister', { device_id: 'theirs' })).code, 404);
  assert.equal((await call('push/unregister', { device_id: 'mine' })).code, 200);
  assert.equal((await call('push/subscribe', { subscription: {} })).code, 400);
  await call('push/unsubscribe', { endpoint: 'ep', user_id: 'someone' });
  assert.match(queries[0].sql, /AND user_id = \$2/);
  assert.deepEqual(Array.from(queries[0].params), ['ep', 'u']);
  assert.equal((await call('admin/push-test', { user_id: 'target' })).code, 403);
  assert.equal((await call('admin/push-log', {}, 'manager')).code, 403);
  assert.equal(queries.length, 1);
  assert.equal((await call('admin/push-test', { user_id: 'target' }, 'admin')).value.sent, 1);
  assert.equal((await call('admin/push-log', {}, 'admin')).code, 200);
});

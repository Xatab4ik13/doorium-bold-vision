// Обработчики семи маршрутов и PostgreSQL в памяти. Ключи и службы доставки подменены.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');
const { createPush, validateDevice, validSubscription } = require('../push');
const read = name => fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8');

async function setup(db) {
  const schema = read('schema.sql');
  await db.exec(schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS users'), schema.indexOf('-- === Requests')));
  const { rows: [first, second, admin] } = await db.query(
    `INSERT INTO users (name, role, active) VALUES
       ('A', 'installer', true), ('B', 'installer', true), ('C', 'admin', true)
       RETURNING id, role`
  );
  const pool = {
    async query(sql, params) {
      if (!params && sql.includes('CREATE TABLE')) return db.exec(sql);
      const result = await db.query(sql, params);
      return { ...result, rowCount: result.affectedRows };
    },
    async connect() { return { query: pool.query, release() {} }; },
  };

  const env = { APNS_BUNDLE_ID: 'doorium.test', VAPID_PUBLIC_KEY: 'fake-public', VAPID_PRIVATE_KEY: 'fake-private' };
  const sent = [], errors = [];
  const webpush = {
    setVapidDetails() {},
    async sendNotification(sub, payload) { sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }); },
  };
  function unexpectedCall() { throw Error('No external calls or keys expected'); }
  const push = createPush({
    pool, env, webpush, fetchImpl: unexpectedCall, apns: unexpectedCall, readFile: unexpectedCall, wait: unexpectedCall,
  });

  const server = read('server.js');
  const code = server.slice(server.indexOf('// === Web Push Notifications ==='), server.indexOf('// === Bridge API'));
  const routes = {};
  const auth = () => {};
  const register = (route, middleware, handler) => {
    assert.equal(middleware, auth);
    routes[route] = handler;
  };
  const ready = push.ensureTables();
  vm.runInNewContext(code, {
    app: { post: register, get: register }, auth, pool,
    push: { ...push, ensureTables: () => ready },
    validateDevice: body => validateDevice(body, env), validSubscription,
    console: { log() {}, error(...args) { errors.push(args); } },
  });
  await ready;
  await push.ensureTables(); // повторный запуск не требует удаления данных
  assert.equal(Object.keys(routes).length, 7);

  async function api(route, user, body = {}, status = 200, query = {}) {
    const res = {
      code: 200,
      status(n) { this.code = n; return this; },
      json(value) { this.data = value; },
    };
    await routes['/api/' + route]({ body, query, user }, res);
    assert.equal(res.code, status, JSON.stringify([route, res.data, errors]));
    return res.data;
  }
  async function devices(user) {
    return (await db.query('SELECT * FROM push_devices WHERE active AND user_id = $1', [user.id])).rows;
  }
  return { api, push, sent, errors, first, second, admin, devices };
}

test('владельцы, устройства, тестовая отправка и журнал семи маршрутов push', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const { api, push, sent, errors, first, second, admin, devices } = await setup(db);
  const device = { platform: 'ios', push_token: 'ABCDEF', device_id: 'ios-1' };
  const registration = await api('push/register', first, { ...device, user_id: admin.id });
  assert.equal((await devices(first)).length, 1);
  assert.equal((await devices(admin)).length, 0);
  assert.equal((await api('push/register', first, device)).id, registration.id);
  await api('push/register', second, { ...device, app_id: 'other' }, 400);
  await api('push/unregister', second, { device_id: device.device_id }, 404);
  await api('push/register', second, device);
  await api('push/unregister', first, { device_id: device.device_id }, 404);
  assert.equal((await devices(second)).length, 1);

  // После переустановки тот же APNs-токен принадлежит только новой установке.
  await api('push/register', first, { ...device, device_id: 'ios-2' });
  await api('push/register', first, { platform: 'android', device_id: 'android-1', push_token: 'fcm-fake' });
  assert.equal((await devices(first)).length, 2);
  assert.equal((await devices(second)).length, 0);

  // Ошибка внешнего ключа при регистрации не должна отключить прежний токен.
  await assert.rejects(push.registerDevice('00000000-0000-0000-0000-000000000000', {
    ...device, device_id: 'other', app_id: 'doorium.test', environment: 'production',
  }), { code: '23503' });
  assert.equal((await devices(first)).length, 2);

  const subscription = {
    endpoint: 'https://web.push.apple.com/test',
    keys: { auth: Buffer.alloc(16).toString('base64url'), p256dh: Buffer.alloc(65, 4).toString('base64url') },
  };
  assert.equal((await api('push/vapid-public-key', first)).publicKey, 'fake-public');
  await api('push/subscribe', second, { subscription });
  await api('push/subscribe', first, { subscription });
  await api('push/unsubscribe', second, { endpoint: subscription.endpoint });
  assert.equal((await db.query('SELECT user_id FROM push_subscriptions')).rows[0].user_id, first.id);

  await api('admin/push-test', second, { user_id: first.id }, 403);
  await api('admin/push-log', second, {}, 403);
  const result = await api('admin/push-test', admin, { user_id: first.id });
  assert.equal(result.sent, 1);
  assert.equal(result.results.length, 3);
  assert.deepEqual(result.results.map(r => r.status).sort(), ['not_configured', 'not_configured', 'sent']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, subscription.endpoint);
  assert.equal(sent[0].payload.event, 'test');
  assert.equal((await api('admin/push-log', admin, {}, 200, { user_id: first.id })).length, 3);
  assert.equal((await api('admin/push-log', admin, {}, 200, { user_id: second.id })).length, 0);

  await db.query('UPDATE users SET active = false WHERE id = $1', [first.id]);
  assert.equal((await api('admin/push-test', admin, { user_id: first.id })).results.length, 0);
  assert.equal(sent.length, 1);
  await db.query('UPDATE users SET active = true WHERE id = $1', [first.id]);
  await api('push/unsubscribe', first, { endpoint: subscription.endpoint });
  await api('push/unregister', first, { device_id: 'ios-2' });
  assert.equal((await db.query('SELECT * FROM push_subscriptions')).rows.length, 0);
  assert.deepEqual((await devices(first)).map(d => d.platform), ['android']);
  assert.deepEqual(errors, []);
});

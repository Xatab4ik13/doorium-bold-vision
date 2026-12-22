// Сквозная проверка с настоящим Express, JWT и БД в памяти. Внешние клиенты отключены.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const express = require('express');
const { once } = require('node:events');
const local = createRequire(path.join(__dirname, '../server.js'));
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('HTTP: регистрация, PIN, мобильные устройства, подсказки и повтор заявки офлайн', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const schema = read('schema.sql');
  await db.exec(schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS users'), schema.indexOf('-- === Create admin user')));
  await db.exec(read('migrations/2026-08_comments_and_extras.sql').replace('CREATE EXTENSION IF NOT EXISTS "pgcrypto";', ''));
  for (const file of ['migrations/sync_versions.sql', 'bridgeComments.sql', 'migrations/doorium_bridge_access.sql']) await db.exec(read(file));
  const errors = [], events = [];
  const pool = {
    query: async (sql, args) => {
      if (!args && sql.trim().replace(/;$/, '').includes(';')) return (await db.exec(sql)).at(-1);
      const out = await db.query(sql, args);
      return { ...out, rowCount: out.affectedRows };
    },
    connect: async () => ({ query: pool.query, release() {} }),
  };
  const app = express();
  const env = { JWT_SECRET: randomUUID() };
  const mocks = {
    dotenv: { config() {} },
    express: Object.assign(() => app, { json: express.json }),
    pg: { Pool: class { constructor() { return pool; } } },
    './addressSuggestions': { createAddressSuggestions: options =>
      local('./addressSuggestions').createAddressSuggestions({ ...options, token: 'mock',
        fetchImpl: async () => ({ ok: true, json: async () => ({ suggestions: [{ value: 'г Москва, ул Лесная' }] }) }) }) },
    './push': { ...local('./push'), validateDevice: data => local('./push').validateDevice(data, env),
      createPush: options => ({ ...local('./push').createPush({ ...options, env }), dispatch: list => events.push(...list) }) },
    './bridgeComments': { createBridge: () => ({ start() {}, handle() {}, kick() {}, replay: async () => {} }) },
  };
  const listener = app.listen.bind(app);
  app.listen = () => {};
  const context = {
    require: name => mocks[name] || local(name), process: { env }, URL, setInterval: () => ({ unref() {} }),
    console: { log() {}, info() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) },
  };
  // Express распознаёт маршрут RegExp через instanceof в текущем контексте.
  vm.compileFunction(read('server.js'), Object.keys(context), { filename: 'server.js' })(...Object.values(context));
  const server = listener(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  let token;
  async function post(route, body, status = 200, custom = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + route, {
      method: 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }), ...custom },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify({ route, data, errors }));
    return { data, replay: response.headers.get('Idempotent-Replayed') };
  }
  const city = 'Москва', query = 'Лесная';
  await post('addresses/suggest', { city, query }, 401);
  const pub = await post('addresses/suggest/public', { city, query });
  assert.equal(pub.data.suggestions.length, 1);
  const login = { phone: '+70000000000', pin: '1248' };
  const { data: account } = await post('auth/register', { ...login, role: 'partner', name: 'Партнёр' });
  assert.equal(account.user.active, false);
  await post('auth/pin', login, 403);
  await db.query('UPDATE users SET active = true WHERE id=$1', [account.user.id]);
  token = (await post('auth/pin', login)).data.token;
  assert.ok(token);
  assert.deepEqual((await post('addresses/suggest', { city, query })).data, pub.data);
  for (const platform of ['ios', 'android']) {
    const device_id = randomUUID();
    await post('push/register', { platform, device_id, push_token: randomUUID(), app_id: 'test.app' });
    await post('push/unregister', { device_id });
  }
  const headers = { 'Idempotency-Key': randomUUID() };
  const body = { client_name: 'Тест', client_phone: login.phone, client_address: 'Адрес', city, type: 'measurement' };
  const saved = await post('requests', body, 200, headers);
  const repeated = await post('requests', body, 200, headers);
  assert.ok(saved.data.updated_at);
  assert.deepEqual(saved.data, repeated.data);
  assert.equal(repeated.replay, 'true');
  assert.deepEqual(events.map(event => event.event), ['user_registered', 'request_created']);
  await db.query('UPDATE users SET active = false WHERE id=$1', [account.user.id]);
  await post('requests', body, 401, headers);
  assert.deepEqual(errors, []);
});

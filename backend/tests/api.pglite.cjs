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
const { Readable } = require('node:stream');
const local = createRequire(path.join(__dirname, '../server.js'));
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

async function serve(t, { download } = {}) {
  const pg = local('pg');
  const dateOID = pg.types.builtins.DATE;
  let dateParser = pg.types.getTypeParser(dateOID);
  const db = new PGlite({ parsers: { [dateOID]: raw => dateParser(raw) } });
  t.after(() => db.close());
  const schema = read('schema.sql');
  await db.exec(schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS users'), schema.indexOf('-- === Create admin user')));
  await db.exec(read('migrations/2026-08_comments_and_extras.sql').replace('CREATE EXTENSION IF NOT EXISTS "pgcrypto";', ''));
  for (const file of ['migrations/sync_versions.sql', 'bridgeComments.sql', 'migrations/doorium_bridge_access.sql']) await db.exec(read(file));
  const errors = [], events = [], uploads = [];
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
    pg: { ...pg, Pool: class {
      constructor({ types = pg.types }) {
        dateParser = types.getTypeParser(dateOID);
        return pool;
      }
    } },
    '@aws-sdk/client-s3': { ...local('@aws-sdk/client-s3'), S3Client: class {
      async send({ input }) {
        if (download && !input.Body) return download(input);
        uploads.push(input.Body.length);
      }
    } },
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
  async function request(method, route, { body, status = 200, token, headers = {} } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + route, {
      method, redirect: 'error', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }), ...headers },
    });
    // Ответы входа и выдачи паролей не должны попадать в отчёт даже при падении теста.
    const expected = Array.isArray(status) ? status : [status];
    assert.ok(expected.includes(response.status), `${method} ${route}: HTTP ${response.status}, ожидали ${expected}`);
    return { data: await response.json(), replay: response.headers.get('Idempotent-Replayed') };
  }
  return { request, db, events, errors, uploads, baseURL: 'http://127.0.0.1:' + server.address().port + '/api/' };
}

test('HTTP: загрузка до 80 МБ после входа и до 10 МБ для публичной рекламации', async t => {
  const { db, request, errors, uploads, baseURL } = await serve(t);
  const login = { phone: '+70000000001', pin: '02481357' };
  await db.query("INSERT INTO users (name, role, phone, pin) VALUES ('Монтажник','installer',$1,$2)",
    [login.phone, login.pin]);
  const { data: { token } } = await request('POST', 'auth/pin', { body: login });
  await request('POST', 'upload', { status: 401 });
  const chunk = Buffer.alloc(1024 * 1024);
  async function send(route, bytes, auth) {
    async function* multipart() {
      yield Buffer.from('--test\r\nContent-Disposition: form-data; name="file"; filename="report.pdf"\r\nContent-Type: application/pdf\r\n\r\n');
      for (let n = bytes; n > 0; n -= chunk.length) yield chunk.subarray(0, n);
      yield Buffer.from('\r\n--test--\r\n');
    }
    return fetch(baseURL + route, {
      method: 'POST', body: multipart(), duplex: 'half',
      headers: { 'Content-Type': 'multipart/form-data; boundary=test', ...(auth && { Authorization: 'Bearer ' + token }) },
    });
  }
  for (const [route, mb, auth] of [['upload', 80, true], ['upload/reclamation', 10, false]]) {
    const size = mb * chunk.length;
    const accepted = await send(route, size, auth);
    assert.equal(accepted.status, 200);
    assert.ok((await accepted.json()).key);
    assert.deepEqual(uploads.splice(0), [size]);
    for (const extra of [1, 2]) {
      const rejected = await send(route, size + extra, auth);
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error, new RegExp(mb + ' МБ'));
    }
    assert.deepEqual(uploads, []);
  }
  assert.deepEqual(errors, []);
});

test('HTTP: до трёх попыток чтения файла с прежним Range, без повторов при 404', async t => {
  const calls = [];
  const failing = [502, 503, null, 504, 'xml', 502, 404];
  const { baseURL } = await serve(t, { download(input) {
    calls.push(input);
    const code = failing.shift();
    if (code === 'xml') throw Error('XML parse error: invalid S3 response');
    if (code !== null) throw Object.assign(Error('S3'), { $metadata: { httpStatusCode: code } });
    return { Body: Readable.from([Buffer.from('pdf')]), ContentLength: 3, ContentRange: 'bytes 1-3/8' };
  } });
  const file = baseURL + 'files/measurements/visit.pdf';
  const partial = await fetch(file, { headers: { Range: 'bytes=1-3' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 1-3/8');
  assert.equal(await partial.text(), 'pdf');
  assert.deepEqual(calls.map(({ Key, Range }) => [Key, Range]), Array(3).fill(['measurements/visit.pdf', 'bytes=1-3']));
  const failed = await fetch(file);
  assert.equal(failed.status, 500);
  assert.equal(calls.length, 6);
  const missing = await fetch(file);
  assert.equal(missing.status, 404);
  assert.equal(calls.length, 7);
});

test('HTTP: дата выезда одинакова в списке, карточке, правке, конфликте и старом ответе офлайн', async t => {
  const { db, request, errors } = await serve(t);
  const login = { phone: '+70000000001', pin: '02481357' };
  const { rows: [actor] } = await db.query(
    "INSERT INTO users (name, role, phone, pin) VALUES ('Монтажник','installer',$1,$2) RETURNING id",
    [login.phone, login.pin]);
  const { data: { token } } = await request('POST', 'auth/pin', { body: login });
  const { rows: [row] } = await db.query(`INSERT INTO requests
    (number,client_name,client_phone,client_address,installer_id,type,status,agreed_date)
    VALUES ('REQ-001','Тест','+70000000000','Адрес',$1,'installation','date_agreed','2026-12-24') RETURNING id`,
    [actor.id]);
  const route = 'requests/' + row.id;
  const list = await request('GET', 'requests?page=1&limit=1000', { token });
  assert.equal(list.data.data[0].agreed_date, '2026-12-24');
  const { data: initial } = await request('GET', route, { token });
  assert.equal(initial.agreed_date, '2026-12-24');
  assert.match(initial.updated_at, /T.*Z$/);
  const key = randomUUID();
  const headers = { 'X-Expected-Updated-At': initial.updated_at, 'Idempotency-Key': key };
  const body = { agreed_date: '2026-12-25' };
  const saved = await request('PUT', route, { token, headers, body });
  assert.equal(saved.data.agreed_date, '2026-12-25');
  const stale = await request('PUT', route, { token, body, status: 409,
    headers: { 'X-Expected-Updated-At': initial.updated_at } });
  assert.equal(stale.data.current.agreed_date, '2026-12-25');
  assert.equal(stale.data.current.updated_at, saved.data.updated_at);
  // Старый ответ сохранён до смены формата. Новое назначение не должно менять результат повтора.
  await db.query("UPDATE requests SET agreed_date = NULL WHERE id = $1", [row.id]);
  await db.query(`UPDATE idempotency_keys SET response = jsonb_set(response, '{agreed_date}',
    '"2026-12-24T21:00:00.000Z"'::jsonb) WHERE key = $1`, [key]);
  const replay = await request('PUT', route, { token, headers, body });
  assert.equal(replay.replay, 'true');
  assert.deepEqual(replay.data, saved.data);
  assert.equal((await request('GET', route, { token })).data.agreed_date, null);
  assert.deepEqual(errors, []);
});

test('HTTP: регистрация, PIN, мобильные устройства, подсказки и повтор заявки офлайн', async t => {
  const { db, request, errors, events } = await serve(t);
  let token;
  const post = (route, body, status, headers) => request('POST', route, { body, status, token, headers });
  const city = 'Москва', query = 'Лесная';
  await post('addresses/suggest', { city, query }, 401);
  const pub = await post('addresses/suggest/public', { city, query });
  assert.equal(pub.data.suggestions.length, 1);
  const login = { phone: '+70000000000', pin: '02481357' };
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
  assert.equal(errors.length, 0);
});

test('HTTP: переход со старых PIN, выдача паролей администратором и отзыв входов', async t => {
  const { db, request, errors, events } = await serve(t);
  const post = async (route, body, token, status) => (await request('POST', route, { body, token, status })).data;
  const login = (body, status) => post('auth/pin', body, undefined, status);
  const assertRedacted = row => assert.ok(['pin', 'pin_hash', 'password', 'password_hash'].every(field => !(field in row)));
  const list = async (token, status = 200) => {
    const { data } = await request('GET', 'users', { token, status });
    if (status === 200) data.forEach(assertRedacted);
  };
  const reset = (token, status) => post('users/reset-passwords', {}, token, status);
  const admin = { phone: '+70000000001', pin: '1248' };
  const manager = { phone: '+70000000002', pin: '6351' };
  const emailOnly = { email: 'admin@example.invalid', password: randomUUID() };
  const hash = await local('bcrypt').hash(emailOnly.password, 4);
  await db.query(`INSERT INTO users (name, role, phone, pin, email, password_hash) VALUES
    ('Администратор', 'admin', $1, $2, NULL, NULL),
    ('Менеджер', 'manager', $3, $4, NULL, NULL),
    ('Почта', 'admin', NULL, NULL, $5, $6)`,
    [admin.phone, admin.pin, manager.phone, manager.pin, emailOnly.email, hash]);

  const operator = await login(admin);
  const session = await login(manager);
  const trusted = { phone: manager.phone, device_token: session.device_token };
  const emailSession = await post('auth/admin', emailOnly);
  assert.ok((await login(trusted)).token);
  await reset(undefined, 401);
  await reset(session.token, 403);
  await list(session.token);
  await list(operator.token);

  const pending = { name: 'Замерщик', role: 'measurer', phone: '+70000000003' };
  await post('auth/register', { ...pending, pin: '8591' }, undefined, 400);
  await post('auth/register', { ...pending, pin: '12345678' }, undefined, 400);
  await post('auth/register', { ...pending, pin: '03971268' });
  const installer = { name: 'Монтажник', role: 'installer', phone: '+70000000004' };
  await post('users', { ...installer, pin: '3425' }, operator.token, 400);
  const created = await post('users', { ...installer, pin: '03791648' }, operator.token);
  assertRedacted(created);
  const first = await login({ phone: installer.phone, pin: '03791648' });
  const update = (pin, status) => request('PUT', 'users/' + created.id, { token: operator.token, body: { pin }, status });
  await update('3425', 400);
  assertRedacted((await update('04185923', 200)).data);
  await request('GET', 'push/vapid-public-key', { token: first.token, status: 401 });
  await login({ phone: installer.phone, pin: '04185923' });

  const partner = { name: 'Партнёр', phone: '+70000000005', email: 'shop@example.invalid', store_name: 'Двери', store_address: 'Тест' };
  await post('partner-form', partner);
  const forms = async () => (await request('GET', 'partner-forms', { token: operator.token })).data;
  const [{ id }] = await forms();
  const approved = await post('partner-forms/' + id + '/approve', {}, operator.token);
  assert.ok(typeof approved.pin === 'string' && /^\d{8}$/.test(approved.pin));
  assert.ok(!String((await forms())[0].notes).includes(approved.pin));
  await login({ phone: partner.phone, pin: approved.pin });

  const previousEvents = events.length;
  const issued = await reset(operator.token);
  assert.equal(events.length, previousEvents);
  assert.ok(issued.token);
  const duplicate = await reset(issued.token, 429);
  assert.ok(!duplicate.users && !duplicate.token);
  const recipients = [admin, manager, pending, installer, partner];
  assert.deepEqual(issued.users.map(u => u.phone).sort(), recipients.map(u => u.phone).sort());
  const storedRows = await db.query('SELECT phone, pin FROM users WHERE phone IS NOT NULL');
  const stored = new Map(storedRows.rows.map(row => [row.phone, row.pin]));
  for (const u of issued.users) {
    assert.deepEqual(Object.keys(u).sort(), ['active', 'name', 'password', 'phone', 'role']);
    assert.ok(typeof u.password === 'string' && /^\d{8}$/.test(u.password));
    assert.equal(u.active, u.phone !== pending.phone);
    assert.ok(await local('bcrypt').compare(u.password, stored.get(u.phone)));
    const result = await login({ phone: u.phone, pin: u.password }, u.active ? 200 : 403);
    if (u.active) assert.ok(result.token && result.device_token);
    if (u.role === 'manager') {
      await list(result.token);
      assert.ok((await login({ phone: u.phone, device_token: result.device_token })).token);
    }
  }
  await login(manager, 403);
  await login(trusted, [400, 401, 403]);
  await list(session.token, 401);
  await list(operator.token, 401);
  await list(issued.token);
  await list(emailSession.token);
  assert.ok((await post('auth/admin', emailOnly)).token);
  assert.equal(errors.length, 0);
});

test('HTTP: ошибка записи отменяет смену паролей у всей группы', async t => {
  const { db, request } = await serve(t);
  await db.exec(`
    INSERT INTO users (name, role, phone, pin) VALUES
      ('Администратор', 'admin', '+70000000001', '1248'),
      ('Партнёр', 'partner', '+70000000002', '8974');
    CREATE FUNCTION fail_last_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated write failure'; END;
    $$;
    CREATE TRIGGER fail_partner BEFORE UPDATE ON users FOR EACH ROW
      WHEN (OLD.role = 'partner') EXECUTE FUNCTION fail_last_write();
  `);
  const { data: admin } = await request('POST', 'auth/pin', { body: { phone: '+70000000001', pin: '1248' } });
  const snapshot = async () => JSON.stringify((await db.query('SELECT id, pin FROM users ORDER BY id')).rows);
  const before = await snapshot();
  const failure = await request('POST', 'users/reset-passwords', { token: admin.token, body: {}, status: 500 });
  assert.ok(!failure.data.users && !failure.data.token);
  assert.ok((await snapshot()) === before);
  await request('GET', 'users', { token: admin.token });
  await db.exec('DROP TRIGGER fail_partner ON users');
  const retry = await request('POST', 'users/reset-passwords', { token: admin.token, body: {} });
  assert.equal(retry.data.users.length, 2);
});

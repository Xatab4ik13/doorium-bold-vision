// Реальные обработчики и SQL на изолированном PostgreSQL. Запуск описан в docs/sync-api.md.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');
const sync = require('../syncGuard');
const read = name => fs.readFileSync(__dirname + '/../' + name, 'utf8');

async function schema(db) {
  const schema = read('schema.sql');
  await db.exec(schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS users'), schema.indexOf('-- === Create admin user')));
  await db.exec(read('migrations/2026-08_comments_and_extras.sql').replace('CREATE EXTENSION IF NOT EXISTS "pgcrypto";', ''));
  await db.exec('ALTER TABLE requests ADD COLUMN IF NOT EXISTS pencil_cases INTEGER');
  await db.exec(read('bridgeComments.sql'));
  await db.exec(`
    INSERT INTO requests (number,client_name,client_phone,client_address,external_id,external_system)
      VALUES ('REQ-000','Тест','+70000000000','Адрес','r','primedoor');
    INSERT INTO request_comments (request_id,text,updated_at) SELECT id,'Архив',null FROM requests;
    DELETE FROM bridge_comment_outbox;
  `);
  await db.exec(read('migrations/sync_versions.sql'));
  await db.exec(read('migrations/sync_versions.sql'));
  assert.ok((await db.query('SELECT updated_at FROM request_comments')).rows[0].updated_at);
  assert.deepEqual((await db.query('SELECT * FROM bridge_comment_outbox')).rows, []);
}

function harness(db) {
  const src = read('server.js');
  const section = (start, stop) => {
    const i = src.indexOf(start);
    const j = src.indexOf(stop, i + 1);
    assert.ok(i >= 0 && j > i, start);
    return src.slice(i, j);
  };
  const events = [], errors = [], app = {}, handlers = {};
  for (const method of ['get', 'put', 'post', 'delete']) {
    app[method] = (name, ...args) => { handlers[method + ' ' + name] = args.at(-1); };
  }
  const pool = { query: db.query.bind(db), connect: async () => ({ query: pool.query, release() {} }) };
  const log = { info() {}, error(...args) { errors.push(args.join(' ')); } };
  class Command { constructor(data) { this.data = data; } }
  vm.runInNewContext([
    section('// === Status flow validation', 'const app = express();'),
    section('// === Upload / Delete', '// === File proxy'),
    section("app.delete('/api/files'", '// === Auth'),
    section('// === Requests ===', '// === Articles ==='),
    section('// === Estimates ===', '// === Startup'),
  ].join('\n'), {
    app, auth() {}, console: log, require: name => require('../' + name), pool, process: { env: {} },
    normalizePhone: s => s, hasClosedAtColumn: true, statusLabels: {}, typeLabels: {},
    ...sync, syncWrite: sync.createSyncWriter(pool, log),
    upload() {}, s3: { send(cmd) { events.push('s3 ' + cmd.data.Key); } },
    PutObjectCommand: Command, DeleteObjectCommand: Command,
    publishRequestCreated() { events.push('created'); }, publishUpdate() { events.push('updated'); },
    bridgeAutoSync() { events.push('bridge'); }, bridgePushComment() { events.push('flush'); },
    publishComment() { events.push('comment'); },
  });
  async function call(method, name, user, { id, body = {}, key, version, query = {}, file } = {}) {
    const handler = handlers[method + ' ' + name];
    assert.ok(handler, method + ' ' + name);
    const headers = {};
    if (key) headers['idempotency-key'] = key;
    if (version) headers['x-expected-updated-at'] = version;
    const res = {
      code: 200, headers: {}, status(n) { this.code = n; return this; },
      set(k, v) { this.headers[k] = v; }, json(obj) { this.body = JSON.parse(JSON.stringify(obj)); },
    };
    await handler({
      method: method.toUpperCase(), path: name.replace(/:(commentId|id)/, id),
      route: { path: name }, user, headers, body, query, params: { id, commentId: id }, file,
    }, res);
    assert.deepEqual(errors, [], JSON.stringify(errors));
    return res;
  }
  return { call, events };
}

test('mobile sync: retries, role access, bridge delivery, conflicts and deletes', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await schema(db);
  const { call, events } = harness(db);
  const [partner, installer, admin] = (await db.query(`INSERT INTO users (name,role)
    VALUES ('Партнёр','partner'),('Монтажник','installer'),('Администратор','admin') RETURNING *`)).rows;
  const create = { key: 'create', body: { type: 'installation', client_name: 'Тест', client_phone: '+70000000000', client_address: 'Адрес' } };
  const first = await call('post', '/api/requests', partner, create);
  assert.equal(first.code, 200);
  const id = first.body.id;
  assert.ok(first.body.updated_at);
  const again = await call('post', '/api/requests', partner, create);
  assert.deepEqual(again.body, first.body);
  assert.equal(again.headers['Idempotent-Replayed'], 'true');
  assert.deepEqual(events.splice(0), ['created']);
  assert.equal((await call('post', '/api/estimates', partner, create)).code, 422);

  const path = '/api/requests/:id';
  const [row] = (await db.query(`UPDATE requests SET installer_4_id=$1, amount=50, status='date_agreed',
    external_id='remote', external_system='primedoor', notes='Изменено в CRM' WHERE id=$2 RETURNING *`, [installer.id, id])).rows;
  const edit = { id, body: { notes: 'Мой отчёт', updated_at: '2021-01-01' }, key: 'save', version: first.body.updated_at };
  const stale = await call('put', path, installer, edit);
  assert.equal(stale.code, 409);
  assert.equal(stale.body.code, 'version_conflict');
  assert.equal(stale.body.current.notes, 'Изменено в CRM');
  for (const f of ['amount', 'partner_id']) assert.equal(f in stale.body.current, false);
  assert.deepEqual(events, []);
  edit.version = row.updated_at.toISOString();
  const saved = await call('put', path, installer, edit);
  assert.equal(saved.code, 200);
  assert.equal(saved.body.notes, 'Мой отчёт');
  assert.ok(saved.body.updated_at > edit.version);
  const ack = (await db.query('UPDATE requests SET external_synced_at=now() WHERE id=$1 RETURNING updated_at', [id])).rows[0];
  assert.equal(ack.updated_at.toISOString(), saved.body.updated_at);
  assert.deepEqual((await call('put', path, installer, edit)).body, saved.body);
  assert.deepEqual(events.splice(0), ['bridge', 'updated']);
  assert.equal((await call('put', path, installer, { id, body: { status: 'new' } })).body.code, 'status_conflict');
  assert.equal((await call('delete', path, admin, { id, version: edit.version })).code, 409);
  assert.deepEqual((await db.query('SELECT * FROM bridge_rejected')).rows, []);

  const add = { id, key: 'message', body: { text: 'Готово' } };
  const message = await call('post', '/api/requests/:id/comments', installer, add);
  assert.equal(message.code, 200);
  assert.deepEqual((await call('post', '/api/requests/:id/comments', installer, add)).body, message.body);
  assert.deepEqual(events.splice(0), ['flush', 'comment']);
  const commentPath = '/api/comments/:commentId';
  const comment = { id: message.body.id, version: message.body.updated_at, body: { text: 'Исправлено' } };
  const edited = await call('put', commentPath, installer, comment);
  assert.equal(edited.code, 200);
  assert.equal((await call('delete', commentPath, installer, comment)).code, 409);
  comment.version = edited.body.updated_at;
  const removed = await call('delete', commentPath, installer, comment);
  assert.deepEqual(removed.body, { success: true, hard: false });
  assert.equal((await call('post', '/api/requests/:id/comments', installer, add)).code, 403);
  assert.deepEqual(events.splice(0), ['flush', 'flush']);

  const estimate = { key: 'create', body: { request_id: id, client_name: 'Заказчик', total: 50 } };
  const est = await call('post', '/api/estimates', installer, estimate);
  assert.equal(est.code, 200);
  assert.deepEqual((await call('post', '/api/estimates', installer, estimate)).body, est.body);
  const estPath = '/api/estimates/:id';
  const estEdit = { id: est.body.id, version: est.body.updated_at, body: { total: 60 } };
  assert.equal((await call('put', estPath, partner, estEdit)).code, 403);
  const estSaved = await call('put', estPath, installer, estEdit);
  assert.equal(estSaved.code, 200);
  assert.equal((await call('put', estPath, installer, estEdit)).code, 409);
  assert.equal((await call('delete', estPath, admin, estEdit)).code, 409);
  estEdit.version = estSaved.body.updated_at;
  await db.query('UPDATE requests SET installer_4_id=null WHERE id=$1', [id]);
  const newEstimate = await call('post', '/api/estimates', installer, { ...estimate, key: 'another-estimate' });
  assert.equal(newEstimate.body.code, 'not_assigned');
  assert.equal((await call('put', path, installer, edit)).code, 403);
  assert.equal((await call('post', '/api/requests/:id/comments', installer, { ...add, key: 'another' })).body.code, 'not_assigned');
  const afterRemoval = await call('put', estPath, installer, { ...estEdit, body: { total: 70 } });
  assert.equal(afterRemoval.code, 200);
  assert.equal(Number(afterRemoval.body.total), 70);
  assert.equal(afterRemoval.body.request_id, id);
  assert.equal((await call('delete', estPath, installer, estEdit)).body.code, 'version_conflict');
  estEdit.version = afterRemoval.body.updated_at;
  assert.equal((await call('delete', estPath, installer, estEdit)).code, 200);
  assert.equal((await call('delete', estPath, admin, estEdit)).code, 200);

  const file = { key: 'photo', file: { originalname: 'фото.jpg' } };
  const uploaded = await call('post', '/api/upload', installer, file);
  assert.equal(uploaded.code, 200);
  assert.deepEqual((await call('post', '/api/upload', installer, file)).body, uploaded.body);
  assert.deepEqual(events.splice(0), ['s3 ' + uploaded.body.key]);
  const del = { key: 'remove', query: { key: uploaded.body.key } };
  assert.equal((await call('delete', '/api/files', installer, del)).code, 403);
  assert.equal((await call('delete', '/api/files', admin, del)).code, 200);
  assert.equal((await call('delete', '/api/files', admin, del)).code, 200);
  assert.equal((await call('delete', '/api/files', admin, { ...del, query: { key: 'other' } })).code, 422);
  assert.deepEqual(events.splice(0), ['s3 ' + uploaded.body.key]);
  assert.equal((await call('delete', path, admin, { id, key: 'delete' })).code, 200);
  assert.equal((await call('delete', path, admin, { id, key: 'delete' })).headers['Idempotent-Replayed'], 'true');
  assert.equal((await db.query('SELECT external_id FROM bridge_rejected')).rows[0].external_id, 'remote');
});

test('a cancelled visit blocks new estimates, but only the author on the crew can edit and delete an existing one', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await schema(db);
  const { call } = harness(db);
  const [owner, other] = (await db.query(`INSERT INTO users (name,role)
    VALUES ('Монтажник 1','installer'),('Монтажник 2','installer') RETURNING *`)).rows;
  const [job] = (await db.query('UPDATE requests SET installer_id=$1, installer_2_id=$2 RETURNING id',
    [other.id, owner.id])).rows;
  const body = { request_id: job.id, client_name: 'Заказчик', total: 50 };
  const created = await call('post', '/api/estimates', owner, { body });
  assert.equal(created.code, 200);
  const path = '/api/estimates/:id';
  const id = created.body.id;
  await db.query("UPDATE requests SET status='cancelled' WHERE id=$1", [job.id]);
  assert.equal((await call('post', '/api/estimates', owner, { body })).body.code, 'request_cancelled');
  const update = { id, version: created.body.updated_at, body: { total: 60 } };
  assert.equal((await call('put', path, other, update)).code, 403);
  const edit = await call('put', path, owner, update);
  assert.equal(edit.code, 200);
  assert.equal((await call('put', path, owner, update)).body.code, 'version_conflict');
  const remove = { id, version: created.body.updated_at, key: 'remove-estimate' };
  assert.equal((await call('delete', path, other, remove)).code, 403);
  const stale = await call('delete', path, owner, remove);
  assert.equal(stale.code, 409);
  assert.equal(stale.body.code, 'version_conflict');
  assert.equal(stale.body.current.updated_at, edit.body.updated_at);
  remove.version = edit.body.updated_at;
  assert.deepEqual((await call('delete', path, owner, remove)).body, { success: true });
  assert.deepEqual((await db.query('SELECT id FROM estimates WHERE id=$1', [id])).rows, []);
  const replay = await call('delete', path, owner, remove);
  assert.equal(replay.headers['Idempotent-Replayed'], 'true');
  assert.deepEqual(replay.body, { success: true });
  assert.equal((await call('delete', path, owner, { id })).code, 200);
});

test('a linked request copies files and comments but only uses work details supplied in the new form', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await schema(db);
  const { call, events } = harness(db);
  const [partner, other] = (await db.query(`INSERT INTO users (name,role)
    VALUES ('Салон 1','partner'),('Салон 2','partner') RETURNING *`)).rows;
  const photo = { url: '/api/files/measurements/plan.pdf', stage: 'measurement' };
  const [parent] = (await db.query(`UPDATE requests SET partner_id=$1, type='measurement',
    status='measurement_done', notes='Старый отчёт', photos=$2, interior_doors=4, entrance_doors=1,
    partitions=2, entrance_panels=1, baseboard_meters=12.5, portals=3, pencil_cases=2 RETURNING *`,
    [partner.id, JSON.stringify([photo])])).rows;
  await db.query(`INSERT INTO request_comments (request_id,text,is_deleted)
    VALUES ($1,'Удалено',true)`, [parent.id]);
  const path = '/api/requests';
  const base = { parent_request_id: parent.id, source: 'partner', client_name: 'Клиент',
    client_phone: '+70000000000', client_address: 'Адрес' };
  assert.equal((await call('post', path, other, { body: { ...base, type: 'installation' } })).code, 404);
  for (const [source, type, fields, expectedNotes] of [
    ['measurement', 'installation', { interior_doors: 3, entrance_doors: 0, portals: null }, null],
    ['measurement', 'measurement', { notes: 'Новая заметка' }, 'Новая заметка'],
    ['installation', 'installation', { pencil_cases: 1, baseboard_meters: null, comment: 'Новая запись' }, 'Новая запись'],
    ['installation', 'reclamation', { notes: parent.notes }, null], // Старая форма без явного ввода заметки.
  ]) {
    await db.query('UPDATE requests SET type=$1, status=$2 WHERE id=$3',
      [source, source === 'measurement' ? 'measurement_done' : 'closed', parent.id]);
    const create = { key: source + '-' + type, body: { ...base, type, ...fields } };
    const { code, body: child } = await call('post', path, partner, create);
    assert.equal(code, 200);
    assert.equal(child.parent_request_id, parent.id);
    assert.equal(child.notes, expectedNotes);
    for (const field of ['interior_doors', 'entrance_doors', 'partitions', 'entrance_panels',
      'baseboard_meters', 'portals', 'pencil_cases']) {
      assert.equal(child[field], fields[field] ?? null, type + ' ' + field);
    }
    assert.deepEqual(child.photos, [photo]);
    assert.deepEqual((await call('post', path, partner, create)).body, child);
    const comments = await db.query('SELECT text FROM request_comments WHERE request_id=$1', [child.id]);
    assert.deepEqual(comments.rows, [{ text: 'Архив' }]);
    assert.deepEqual(events.splice(0), ['created']);
  }
});

test('a partner may correct their own closed request while preserving the report and closure', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await schema(db);
  const { call, events } = harness(db);
  const [owner, other] = (await db.query(`INSERT INTO users (name,role)
    VALUES ('Салон 1','partner'),('Салон 2','partner') RETURNING *`)).rows;
  const [job] = (await db.query(`UPDATE requests SET partner_id=$1, status='closed',
    closed_at=now(), notes='Отчёт мастера' RETURNING *`, [owner.id])).rows;
  const path = '/api/requests/:id';
  const body = { client_address: 'Новый адрес', work_description: 'Три двери', pencil_cases: 2 };
  const edit = { id: job.id, body, key: 'correct-closed', version: job.updated_at.toISOString() };
  assert.equal((await call('put', path, other, edit)).code, 403);
  for (const [field, value] of Object.entries({
    status: 'new', closed_at: null, partner_id: other.id, installer_id: other.id,
    amount: 100, notes: 'Перезаписать отчёт', partner_notes: 'Изменить заметки',
  })) {
    const denied = await call('put', path, owner, { ...edit, body: { ...body, [field]: value } });
    assert.equal(denied.code, 403, field);
  }
  assert.deepEqual(events, []);
  const saved = await call('put', path, owner, edit);
  assert.equal(saved.code, 200);
  for (const field of Object.keys(body)) assert.equal(saved.body[field], body[field]);
  assert.equal(saved.body.status, 'closed');
  assert.equal(saved.body.closed_at, job.closed_at.toISOString());
  assert.equal(saved.body.notes, job.notes);
  assert.ok(saved.body.updated_at > edit.version);
  const replay = await call('put', path, owner, edit);
  assert.equal(replay.headers['Idempotent-Replayed'], 'true');
  assert.deepEqual(replay.body, saved.body);
  const stale = await call('put', path, owner, { ...edit, key: 'later-edit' });
  assert.equal(stale.code, 409);
  assert.equal(stale.body.code, 'version_conflict');
  assert.deepEqual(events, ['bridge', 'updated']);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { requestForRole, stampPhotos, commentStage } = require('./requestAccess');

const installer = { role: 'installer', id: 'i' };
const measurer = { role: 'measurer', id: 'm' };
const partner = { role: 'partner', id: 'p' };
const admin = { role: 'admin', id: 'a' };
const request = {
  id: 'r', number: 'REQ-001', status: 'date_agreed', type: 'measurement',
  partner_id: 'p', partner_name: 'Салон', partner_phone: 'Телефон', amount: '5500',
  installer_3_id: 'i', measurer_id: 'm',
  photos: [
    { url: 'plan', stage: 'partner', source: 'partner', uploaded_by: 'p' },
    { url: 'measure', stage: 'general', uploaded_by: 'm' },
    { url: 'install', stage: 'installation', uploaded_by: 'i' },
    'legacy',
  ],
};

const source = fs.readFileSync(__dirname + '/server.js', 'utf8');
const routes = source.slice(source.indexOf('// === Requests ==='), source.indexOf('// === Articles ==='));

// Исходные обработчики Express без запуска сервера, внешних запросов и PostgreSQL.
function harness(query, events = []) {
  const handlers = {};
  const app = {};
  for (const method of ['get', 'put', 'post', 'delete']) {
    app[method] = (path, ...args) => { handlers[method + ' ' + path] = args.at(-1); };
  }
  const sync = require('./syncGuard');
  const connect = async () => ({
    query: (sql, params) => /^(BEGIN|ROLLBACK|COMMIT)$/.test(sql) ? {} : query(sql, params),
    release() {},
  });
  vm.runInNewContext(routes, {
    ...sync, syncWrite: sync.createSyncWriter({ connect }, { error() {} }),
    app, auth() {}, require, pool: { query }, console: { info() {}, error() {} },
    normalizePhone: value => value, hasClosedAtColumn: true,
    publishRequestCreated() {}, publishComment() {}, publishUpdate() {},
    bridgePushComment: () => events.push('flush'),
  });
  return async (name, user, body = {}) => {
    const response = {
      code: 200, status(value) { this.code = value; return this; },
      json(value) { this.body = value; return this; },
    };
    await handlers[name]({ user, body, query: {}, params: { id: 'r', commentId: 'c' } }, response);
    return response;
  };
}

test('installer sees the same filtered data in the list, details and save response', async () => {
  const route = harness(async sql => sql.includes('COUNT(') ? { rows: [{ total: 1 }] } : { rows: [request] });
  const list = await route('get /api/requests', installer);
  const detail = await route('get /api/requests/:id', installer);
  const saved = await route('put /api/requests/:id', installer, { notes: 'Готово' });
  for (const row of [list.body.data[0], detail.body, saved.body]) {
    assert.equal(row.id, 'r');
    for (const key of ['amount', 'partner_id', 'partner_name', 'partner_phone']) assert.equal(key in row, false);
    assert.ok(row.photos.every(p => !('uploaded_by' in p)));
  }
  for (const user of [admin, { role: 'manager' }, partner, measurer]) {
    assert.equal(requestForRole(user, request).amount, '5500');
  }
  assert.equal(request.photos[0].uploaded_by, 'p');
});

test('measurer report appends files without losing hidden and older attachments', async () => {
  const visible = requestForRole(measurer, request);
  assert.equal(visible.partner_name, 'Салон');
  assert.equal('partner_phone' in visible, false);
  assert.deepEqual(visible.photos.map(p => p.url), ['plan', 'measure', 'legacy']);
  let actual;
  const route = harness(async (sql, values) => {
    if (sql.startsWith('SELECT')) {
      assert.match(sql, /FOR UPDATE/);
      return { rows: [request] };
    }
    actual = JSON.parse(values[0]);
    return { rows: [{ ...request, photos: actual }] };
  });
  const saved = await route('put /api/requests/:id', measurer, {
    photos: [{ url: 'plan', source: 'measurer' }, { url: 'new', stage: 'general' }, { url: 'new' }],
  });
  assert.equal(saved.code, 200);
  assert.deepEqual(actual.map(p => p.url), ['plan', 'measure', 'install', 'legacy', 'new']);
  assert.deepEqual(actual[0], request.photos[0]);
  assert.deepEqual(actual.at(-1), { url: 'new', stage: 'measurement', source: 'measurer', uploaded_by: 'm' });
  assert.equal(saved.body.photos.some(p => p.url === 'install'), false);
});

test('only staff replace the list; new files get the actual role and user', () => {
  for (const [user, stage] of [[partner, 'partner'], [measurer, 'measurement'], [installer, 'installation']]) {
    const photos = stampPhotos(user, request.photos, [{ url: 'a', stage: 'general', source: 'admin', uploaded_by: 'a' }], 'measurement');
    assert.equal(photos.length, 5);
    assert.deepEqual(photos.at(-1), { url: 'a', stage, source: user.role, uploaded_by: user.id });
  }
  assert.deepEqual(stampPhotos(admin, request.photos, [{ url: 'plan' }]), [request.photos[0]]);
  assert.deepEqual(stampPhotos(admin, request.photos, []), []);
});

test('conversion to installation preserves measurement data even when the PWA resends files', async () => {
  let stored;
  const route = harness(async (sql, params) => {
    if (sql.startsWith('SELECT * FROM requests')) return { rows: [request] };
    if (sql.includes('MAX(')) return { rows: [{ count: 1 }] };
    if (sql.startsWith('INSERT INTO requests ')) {
      stored = { id: 'child', type: 'installation', notes: params[9], photos: JSON.parse(params[12]) };
      return { rows: [stored] };
    }
    return { rows: [] };
  });
  const res = await route('post /api/requests', partner, {
    type: 'installation', parent_request_id: 'r', notes: 'Замер',
    photos: [{ url: 'measure', stage: 'general' }, { url: 'extra' }],
  });
  assert.equal(res.code, 200);
  assert.equal(stored.notes, 'Замер');
  assert.deepEqual(stored.photos.map(p => p.stage), ['partner', 'measurement', 'installation', 'measurement', 'partner']);
  assert.equal(stored.photos[1].uploaded_by, 'm');
  assert.equal('uploaded_by' in res.body.photos[1], false);
});

test('assigned installers cannot change CRM amount; reassigned or cancelled jobs decline writes', async () => {
  for (const [row, user, body, code] of [
    [request, installer, { amount: 5 }, 403],
    [request, { ...installer, id: 'old' }, { notes: 'Отчёт' }, 403],
    [{ ...request, status: 'cancelled' }, measurer, { photos: [] }, 409],
  ]) {
    const route = harness(async sql => { assert.match(sql, /^SELECT/); return { rows: [row] }; });
    assert.equal((await route('put /api/requests/:id', user, body)).code, code);
  }
});

test('comments: measurer sees measurements only; installer sees partner label', async () => {
  const comments = ['general', 'measurement', 'installation'].map(stage => ({
    stage, author_id: 'p', author_name: 'Салон', author_role: 'partner', text: 'Чертёж',
  }));
  const route = harness(async sql => ({ rows: sql.includes('FROM requests') ? [request] : comments }));
  const seen = await route('get /api/requests/:id/comments', measurer);
  assert.deepEqual(Array.from(seen.body, c => c.stage), ['general', 'measurement']);
  const all = await route('get /api/requests/:id/comments', installer);
  assert.equal(all.body.length, 3);
  assert.ok(all.body.every(c => c.author_id === null && c.author_name === 'Партнёр'));
  assert.equal(commentStage('installer', 'general'), 'installation');
  assert.equal(commentStage('measurer', undefined), 'measurement');
  assert.equal(commentStage('partner', 'installation'), 'installation');
});

test('comments: employee writes only to their own stage', async () => {
  const events = [];
  const route = harness(async (sql, params) => {
    if (sql.startsWith('SELECT')) return { rows: [request] };
    return { rows: [{ stage: params[4], text: params[5] }] };
  }, events);
  const path = 'post /api/requests/:id/comments';
  assert.equal((await route(path, measurer, { text: 'ОК', stage: 'installation' })).code, 403);
  assert.equal((await route(path, installer, { text: 'ОК', stage: 'measurement' })).code, 403);
  assert.equal((await route(path, installer, { text: 'ОК' })).body.stage, 'installation');
  assert.deepEqual(events, ['flush']);
});

test('external comments are read-only; local deletions are bridged after a successful write', async () => {
  for (const user of [admin, partner]) {
    for (const mode of ['external', 'failed', 'success']) {
      const events = [];
      const comment = { id: 'c', request_id: 'r', author_id: 'p', stage: 'measurement', external_system: mode === 'external' ? 'primedoor' : null };
      const route = harness(async sql => {
        if (sql.startsWith('SELECT * FROM request_comments')) return { rows: [comment] };
        if (sql.includes('FROM requests')) return { rows: [request] };
        if (mode === 'failed') throw Error('save failed');
        events.push(sql.startsWith('DELETE') ? 'hard' : 'soft');
        return { rows: [comment] };
      }, events);
      if (mode === 'external') {
        assert.equal((await route('put /api/comments/:commentId', user, { text: 'Исправить' })).code, 409);
      }
      const res = await route('delete /api/comments/:commentId', user);
      assert.equal(res.code, { external: 409, failed: 500, success: 200 }[mode]);
      assert.deepEqual(events, mode === 'success' ? [user === admin ? 'hard' : 'soft', 'flush'] : []);
    }
  }
});

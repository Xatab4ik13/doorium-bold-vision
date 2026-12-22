const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkRequestWrite, checkVersion, createSyncWriter, rejectWrite, uploadObjectName } = require('./syncGuard');

function harness({ busy = false, failStore = false, previous } = {}) {
  const events = [], errors = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('pg_try_advisory')) return { rows: [{ acquired: !busy }] };
          if (sql.startsWith('SELECT role,')) return { rows: previous ? [previous] : [] };
          if (sql.startsWith('INSERT INTO idempotency_keys')) {
            if (failStore) throw new Error('Хранилище недоступно');
            events.push('cached');
          } else {
            events.push(sql);
          }
          return { rows: [] };
        },
        release() { events.push('release'); },
      };
    },
  };
  const wrap = createSyncWriter(pool, { error(...args) { errors.push(args); } });
  const run = async (key, handler) => {
    const res = {
      code: 200, headers: {}, status(n) { this.code = n; return this; },
      set(k, v) { this.headers[k] = v; }, json(value) { this.body = value; },
    };
    await wrap('Ошибка записи', handler)({
      user: { id: 'u', role: 'installer' }, method: 'PUT', path: '/api/requests/r',
      headers: { 'idempotency-key': key },
    }, res);
    return res;
  };
  return { run, events, errors };
}

test('a concurrent retry is retriable and never starts a second mutation', async () => {
  const { run, events } = harness({ busy: true });
  const res = await run('key', () => events.push('mutate'));
  assert.equal(res.code, 409);
  assert.equal(res.body.code, 'in_progress');
  assert.equal(res.headers['Retry-After'], '5');
  assert.deepEqual(events, ['BEGIN', 'ROLLBACK', 'release']);
});

test('blank or oversized keys fail before the transaction', async () => {
  const { run, events } = harness();
  for (const key of ['', '  ', 'x'.repeat(201)]) {
    const res = await run(key, () => events.push('mutate'));
    assert.equal(res.code, 400);
    assert.equal(res.body.code, 'bad_idempotency_key');
  }
  assert.deepEqual(events, []);
});

test('key and business change are atomic, no bridge or push on rollback', async () => {
  for (const failure of ['validation', 'storage', 'notification']) {
    const { run, events } = harness({ failStore: failure === 'storage' });
    const res = await run('key', async (_req, db, after) => {
      await db.query('mutate');
      after(() => events.push('bridge'));
      after(() => { throw new Error('notification failed'); });
      if (failure === 'validation') rejectWrite(400, { error: 'Отказ' });
      return { success: true };
    });
    if (failure === 'notification') {
      assert.equal(res.code, 200);
      assert.deepEqual(events, ['BEGIN', 'mutate', 'cached', 'COMMIT', 'release', 'bridge']);
    } else {
      assert.equal(res.code, failure === 'storage' ? 500 : 400);
      assert.deepEqual(events, ['BEGIN', 'mutate', 'ROLLBACK', 'release']);
    }
  }
});

test('changing role blocks access to cached payloads', async () => {
  const previous = { role: 'admin', method: 'PUT', path: '/api/requests/r', response: { amount: 5 } };
  const { run, events } = harness({ previous });
  const res = await run('key', () => events.push('mutate'));
  assert.equal(res.code, 403);
  assert.equal('amount' in res.body, false);
  assert.deepEqual(events, ['BEGIN', 'ROLLBACK', 'release']);
});

test('access precedes version, version precedes cancellation, filtered conflicts never expose partner data', () => {
  const row = { installer_2_id: 'i', status: 'cancelled', amount: 10, partner_id: 'p', updated_at: '2026-01-01T00:00:00.001Z' };
  const req = { user: { id: 'other', role: 'installer' }, headers: { 'x-expected-updated-at': '2026-01-01T00:00:00.000Z' } };
  const check = () => checkRequestWrite(req, row, { version: true });
  assert.throws(check, e => e.status === 403 && e.body.code === 'not_assigned' && !e.body.current);
  req.user.id = 'i';
  assert.throws(check, e => e.status === 409 && e.body.code === 'version_conflict' && !('amount' in e.body.current));
  req.headers['x-expected-updated-at'] = '2026-01-01T03:00:00.001+03:00';
  assert.throws(check, e => e.body.code === 'request_cancelled' && !('partner_id' in e.body.current));
  req.headers['x-expected-updated-at'] = '1';
  assert.throws(() => checkVersion(req, row), e => e.status === 400 && e.body.code === 'bad_expected_version');
  checkVersion({}, row);
});

test('file names are deterministic for retries and differ by user and operation', () => {
  const filename = uploadObjectName('u', 'one');
  assert.equal(filename, uploadObjectName('u', 'one'));
  assert.notEqual(filename, uploadObjectName('u', 'two'));
  assert.notEqual(filename, uploadObjectName('other', 'one'));
  assert.notEqual(uploadObjectName('u'), uploadObjectName('u'));
});

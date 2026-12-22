const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Exercise the real bridge handlers and response parsing without a network or database.
const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
function section(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return source.slice(first, last);
}
const script = new vm.Script([
  section('function normalizePhone(', '\n}').concat('\n}'),
  section('// === Bridge API', '// Auto-add external columns'),
  section('// Auto-sync local updates', '// === Bridge comments'),
].join('\n'));

function harness({ linked = true, rejected = false, replies = [] } = {}) {
  const row = { id: 'local', number: 'REQ-001', status: 'pending', agreed_date: new Date(2027, 1, 14), pencil_cases: 2, baseboard_meters: '18.75', extra_name: 'Тест', extra_phone: null,
    ...(linked && { external_id: 'remote', external_system: 'primedoor' }) };
  const routes = {}, writes = [], calls = [], comments = [];
  function register(path, ...handlers) { routes[path] = handlers.at(-1); }
  const context = vm.createContext({
    app: { get: register, put: register, post: register }, auth() {},
    Date, hasClosedAtColumn: true, SITE_URL: 'https://local.invalid',
    process: { env: { PRIMEDOOR_API_URL: 'https://remote.invalid', PRIMEDOOR_API_KEY: 'test' } },
    console: { error() {}, info() {} },
    push: { dispatch() {} }, publishRequestCreated() {}, publishUpdate() {},
    bridgePushAllComments: async id => { comments.push(id); },
    fetch: async (url, options) => {
      calls.push({ url, body: options.body && JSON.parse(options.body) });
      const [status, data] = replies.shift();
      return { status, ok: status === 200, json: async () => {
        if (data === undefined) throw new Error('Not JSON');
        return data;
      } };
    },
    pool: { query: async (sql, values) => {
      if (sql.includes('FROM bridge_rejected')) return { rows: rejected && values.includes('remote') ? [{}] : [] };
      if (sql.startsWith('SELECT COALESCE')) return { rows: [{ count: 0 }] };
      if (sql.includes('FROM requests WHERE external_id') && !linked) return { rows: [] };
      if (/^(UPDATE|INSERT)/.test(sql)) writes.push({ sql, values });
      return { rows: [row] };
    } },
  });
  context.pool.connect = async () => ({query:context.pool.query,release() {}});
  script.runInContext(context);
  async function run(path, body = {}) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.body = data; } };
    await routes['/api/bridge/' + path]({ user: { role: 'admin' }, params: { id: row.id }, body }, res);
    return res;
  }
  return { calls, writes, comments, run, sync: () => context.bridgeAutoSync(row.id) };
}

const incoming = { source_id: 'remote', source_system: 'primedoor', client_name: 'Тест', client_phone: '+70000000000' };
test('new requests retain explicit zeros, blank notes and the source of attachments', async () => {
  const h = harness({ linked: false });
  const res = await h.run('receive', { ...incoming, notes: '', amount: 0, interior_doors: 0, entrance_doors: 0,
    partitions: 0, entrance_panels: 0, baseboard_meters: '12.50', portals: 3, penals: 2, photos: ['/api/files/report.jpg'] });
  assert.equal(res.code, 200);
  const { values } = h.writes[0];
  assert.equal(values[8], '');
  assert.deepEqual(Array.from(values.slice(20,24)), [0, '12.50', 3, 2]);
  assert.equal(values[16], 0);
  assert.deepEqual(Array.from(values.slice(12, 15)), [0, 0, 0]);
  assert.equal(JSON.parse(values[11])[0], 'https://remote.invalid/api/files/report.jpg');
});

test('direct and repeated deliveries update the second contact and preserve omitted fields', async () => {
  for (const endpoint of ['update/:id', 'receive', 'status']) {
    const h = harness();
    const res = await h.run(endpoint, { ...incoming, extra_name: '', extra_phone: '8 900 000-00-00',
      photos: [{ url: '/api/files/test.png', stage: 'measurement' }], client_address: null,
      amount: 0, penals: 0, portals: 2, baseboard_meters: '5.75', installer_id: 'other', number: 'different' });
    assert.equal(res.code, 200);
    assert.equal(h.writes.length, 1);
    const { sql, values } = h.writes[0];
    const updates = Object.fromEntries([...sql.matchAll(/(\w+) = \$(\d+)/g)].map(([, key, i]) => [key, values[i - 1]]));
    assert.equal(updates.extra_name, '');
    assert.equal(updates.extra_phone, '+79000000000');
    assert.equal(updates.client_address, '');
    assert.equal(updates.amount, 0);
    assert.equal(updates.pencil_cases, 0);
    assert.equal(updates.baseboard_meters, '5.75');
    assert.equal(updates.portals, 2);
    assert.ok(!('entrance_panels' in updates));
    assert.deepEqual(JSON.parse(updates.photos), [{ url: 'https://remote.invalid/api/files/test.png', stage: 'measurement' }]);
    for (const key of ['installer_id', 'number', 'notes']) assert.ok(!(key in updates));
  }
});

test('a rejected source id blocks recreation and updates even if the URL contains a local id', async () => {
  for (const endpoint of ['receive', 'update/:id']) {
    const h = harness({ rejected: true });
    const res = await h.run(endpoint, incoming);
    assert.equal(res.code, 409);
    assert.equal(res.body.blocked, true);
    assert.equal(h.writes.length, 0);
  }
});

test('first send links the returned id only on confirmed receipt', async () => {
  for (const data of [{ blocked: true }, { success: true }, {}, undefined, { id: 'other', error: 'failed' }]) {
    const h = harness({ linked: false, replies: [[200, data]] });
    assert.ok((await h.run('send/:id')).code >= 400);
    assert.equal(h.writes.length, 0);
    assert.equal(h.comments.length, 0);
  }
  const h = harness({ linked: false, replies: [[200, { id: 'remote', created: true }]] });
  assert.equal((await h.run('send/:id')).code, 200);
  assert.equal(h.calls[0].body.source_number, 'REQ-001');
  assert.equal(h.calls[0].body.agreed_date, '2027-02-14');
  assert.deepEqual(Array.from(h.writes[0].values), ['remote', 'primedoor', 'local']);
  assert.deepEqual(h.comments, ['local']);
});

test('manual and automatic sync never mark a failed response as success or try to recreate on errors', async () => {
  for (const reply of [[200, undefined], [200, {}], [200, { blocked: true }], [500, { error: 'unavailable' }]]) {
    for (const action of ['manual', 'auto']) {
      const h = harness({ replies: [reply] });
      if (action === 'manual') assert.ok((await h.run('sync/:id')).code >= 400);
      else await h.sync();
      assert.equal(h.calls.length, 1);
      assert.equal(h.writes.length, 0);
      assert.equal(h.comments.length, 0);
    }
  }
  const h = harness({ replies: [[200, { id: 'remote', updated: true }]] });
  await h.sync();
  assert.equal(h.calls[0].body.extra_phone, null);
  assert.equal(h.calls[0].body.penals, 2);
  assert.equal(h.calls[0].body.baseboard_meters, '18.75');
  assert.equal(h.calls[0].body.extra_name, 'Тест');
  assert.equal(h.writes.length, 1);
});

test('the original closure date survives the first transfer; an unrelated pair is not updated', async () => {
  const closedAt = '2026-02-05T16:14:00.000Z';
  const h = harness({ linked:false });
  assert.equal((await h.run('receive', {...incoming, status:'closed', closed_at:closedAt})).code, 200);
  assert.equal(h.writes[0].values[24], closedAt);
  const other = harness();
  assert.equal((await other.run('update/:id', {...incoming, source_id:'unrelated'})).code, 404);
  assert.equal(other.writes.length, 0);
});

test('automatic confirmation must refer to the linked request', async () => {
  const h = harness({ replies:[[200,{id:'different',updated:true}]] });
  await h.sync();
  assert.equal(h.writes.length, 0);
});

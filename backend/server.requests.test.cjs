const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
const { computeTopMeasurers } = require('./topMeasurers');

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Function ${name} not found`);
  const end = source.indexOf('\n}', start) + 2;
  return source.slice(start, end);
}

function extractGetRoute(path) {
  const start = source.indexOf(`app.get('${path}'`);
  assert.ok(start >= 0, `Route ${path} not found`);
  const end = source.indexOf('\n});', start) + 4;
  return source.slice(start, end);
}

function response() {
  return {
    body: null,
    statusCode: 200,
    json(value) { this.body = value; return this; },
    status(value) { this.statusCode = value; return this; },
  };
}

test('request access restrictions stay role-specific', () => {
  const context = vm.createContext({});
  vm.runInContext(extractFunction('appendRequestAccess'), context);

  for (const [role, id, expected] of [
    ['partner', 'partner-id', 'partner_id = $1'],
    ['measurer', 'measurer-id', 'measurer_id = $1'],
    ['installer', 'installer-id', 'installer_4_id = $1'],
  ]) {
    const conds = [], params = [];
    context.appendRequestAccess({ role, id }, conds, params);
    assert.ok(conds[0].includes(expected));
    assert.deepEqual(params, [id]);
  }

  const conds = [], params = [];
  context.appendRequestAccess({ role: 'admin', id: 'admin-id' }, conds, params);
  assert.deepEqual(conds, []);
  assert.deepEqual(params, []);
});

test('calendar query uses agreed_date range and a bounded result', async () => {
  const queries = [];
  const context = vm.createContext({
    console: { error() {} },
    ...require('./requestAccess'),
    app: { get(path, ...handlers) { this.handler = handlers.at(-1); } },
    auth() {},
    hasClosedAtColumn: true,
    pool: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.startsWith('SELECT * FROM requests')) return { rows: [] };
        if (sql.includes('as total')) return { rows: [{ total: 0 }] };
        return { rows: [{ all: 0, new: 0, pending: 0, in_progress: 0, reclamation: 0 }] };
      },
    },
  });
  vm.runInContext(`${extractFunction('appendRequestAccess')}\n${extractGetRoute('/api/requests')}`, context);
  const res = response();
  await context.app.handler({
    query: {
      scheduled: '1', date_field: 'agreed_date',
      date_from: '2026-11-30', date_to: '2027-01-03', limit: '1000', page: '1',
    },
    user: { role: 'admin', id: 'admin-id' },
  }, res);

  const dataQuery = queries[0];
  assert.match(dataQuery.sql, /agreed_date >= \$\d+/);
  assert.match(dataQuery.sql, /agreed_date < \$\d+::date \+ interval '1 day'/);
  assert.match(dataQuery.sql, /agreed_date IS NOT NULL/);
  assert.match(dataQuery.sql, /LIMIT \$\d+ OFFSET \$\d+/);
  assert.deepEqual([...dataQuery.params.slice(-2)], [1000, 0]);
  assert.equal(res.statusCode, 200);
});

test('overdue filter keeps only installations and reclamations older than five calendar days', async () => {
  const queries = [];
  const context = vm.createContext({
    console: { error() {} },
    ...require('./requestAccess'),
    app: { get(path, ...handlers) { this.handler = handlers.at(-1); } },
    auth() {},
    hasClosedAtColumn: true,
    pool: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.startsWith('SELECT * FROM requests')) return { rows: [] };
        if (sql.includes('as total')) return { rows: [{ total: 0 }] };
        return { rows: [{ all: 0, new: 0, pending: 0, in_progress: 0, reclamation: 0 }] };
      },
    },
  });
  vm.runInContext(`${extractFunction('appendRequestAccess')}\n${extractGetRoute('/api/requests')}`, context);
  await context.app.handler({ query: { quick: 'overdue', limit: '1000', page: '1' }, user: { role: 'manager', id: 'manager-id' } }, response());

  const sql = queries[0].sql;
  assert.ok(sql.includes("type IN ('installation','reclamation')"));
  assert.ok(sql.includes("status NOT IN ('closed','cancelled','client_refused','pending')"));
  assert.ok(sql.includes("AT TIME ZONE 'Europe/Moscow'"));
  assert.ok(sql.includes('::date - 5'));
});

test('measurer ranking counts completed measurements independently of other rankings', () => {
  const rows = [
    { measurer_id: 'm1', name: 'Первый', type: 'measurement', status: 'measurement_done' },
    { measurer_id: 'm1', name: 'Первый', type: 'measurement', status: 'closed' },
    { measurer_id: 'm2', name: 'Второй', type: 'measurement', status: 'closed' },
    { measurer_id: 'm2', name: 'Второй', type: 'measurement', status: 'date_agreed' },
    { measurer_id: 'm3', name: 'Монтажник', type: 'installation', status: 'closed' },
    { measurer_id: null, name: 'Без назначения', type: 'measurement', status: 'closed' },
  ];
  assert.deepEqual(
    computeTopMeasurers(rows).map(({ name, completed }) => ({ name, completed })),
    [{ name: 'Первый', completed: 2 }, { name: 'Второй', completed: 1 }],
  );
});

test('dashboard stats return concrete aggregates and reject partners', async () => {
  const queries = [];
  const stats = { total: 3036, newCount: 12, pendingCount: 4, inProgress: 30, completed: 2500, reclamations: 8 };
  const context = vm.createContext({
    console: { error() {} },
    ...require('./requestAccess'),
    app: { get(path, ...handlers) { this.handler = handlers.at(-1); } },
    auth() {},
    hasClosedAtColumn: true,
    computeTopMeasurers,
    pool: {
      query: async (sql) => {
        queries.push(sql);
        if (sql.includes('AS "newCount"')) return { rows: [stats] };
        if (sql.includes('WITH days')) return { rows: [{ date: '2026-12-05', created: 2, done: 1 }] };
        if (sql.includes('AS measurer_assigned')) return { rows: [{ new: 3036, pending: 500, measurer_assigned: 450, date_agreed: 400, measurement_done: 300, closed: 2500 }] };
        if (sql.includes('r.measurer_id')) return { rows: [
          { measurer_id: 'm1', name: 'Замерщик', type: 'measurement', status: 'measurement_done' },
          { measurer_id: 'm1', name: 'Замерщик', type: 'measurement', status: 'closed' },
        ] };
        return { rows: [] };
      },
    },
  });
  vm.runInContext(extractGetRoute('/api/requests/dashboard-stats'), context);

  const denied = response();
  await context.app.handler({ user: { role: 'partner', id: 'partner-id' } }, denied);
  assert.equal(denied.statusCode, 403);
  assert.equal(queries.length, 0);

  const res = response();
  await context.app.handler({ user: { role: 'admin', id: 'admin-id' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.stats, stats);
  assert.deepEqual(res.body.weekly, [{ date: '2026-12-05', created: 2, done: 1 }]);
  assert.equal(res.body.topMeasurers[0].completed, 2);
  assert.equal(res.body.funnel.find((item) => item.status === 'closed').value, 2500);
  const measurerQuery = queries.find((sql) => sql.includes('r.measurer_id'));
  assert.ok(measurerQuery.includes("r.type = 'measurement'"));
  assert.ok(measurerQuery.includes("r.status IN ('measurement_done','closed')"));
});

async function runListQuery(query, user = { role: 'admin', id: 'admin-id' }) {
  const queries = [];
  const context = vm.createContext({
    console: { error() {} },
    ...require('./requestAccess'),
    app: { get(path, ...handlers) { this.handler = handlers.at(-1); } },
    auth() {}, hasClosedAtColumn: true,
    pool: { query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: sql.startsWith('SELECT *') ? [] : [{ total: 61, all: 100 }] };
    } },
  });
  vm.runInContext(`${extractFunction('appendRequestAccess')}\n${extractGetRoute('/api/requests')}`, context);
  const res = response();
  await context.app.handler({ query, user }, res);
  assert.equal(res.statusCode, 200);
  return { queries, body: res.body };
}

test('closed dashboard link filters completed orders instead of returning every status', async () => {
  const { queries } = await runListQuery({ quick: 'closed' });
  assert.match(queries[0].sql, /WHERE status = 'closed'/);
});

test('assignment loads only new requests without the existing primary executors', async () => {
  const { queries } = await runListQuery({ quick: 'unassigned' });
  assert.match(queries[0].sql, /status = 'new' AND measurer_id IS NULL AND installer_id IS NULL/);
});

test('history status filter preserves role access and paginates thirty rows', async () => {
  const { queries, body } = await runListQuery(
    { statuses: 'measurement_done,closed', page: '2', limit: '30', include_counts: '0', search: 'Клиент', search_fields: 'history' },
    { role: 'measurer', id: 'm1' },
  );
  assert.match(queries[0].sql, /measurer_id = \$1/);
  assert.match(queries[0].sql, /status = ANY\(\$3::text\[\]\)/);
  assert.deepEqual([...queries[0].params.slice(-2)], [30, 30]);
  assert.deepEqual([...queries[0].params[2]], ['measurement_done', 'closed']);
  assert.ok(!queries[0].sql.includes('client_phone ILIKE'));
  assert.ok(!queries[0].sql.includes('city ILIKE'));
  assert.equal(queries.length, 2);
  assert.equal(body.total, 61);
});

test('partner history keeps cancelled requests and normalized phone search', async () => {
  const { queries } = await runListQuery(
    { statuses: 'closed,cancelled', search: '+7 900', search_fields: 'partner_history', include_counts: '0' },
    { role: 'partner', id: 'p1' },
  );
  assert.match(queries[0].sql, /partner_id = \$1/);
  assert.match(queries[0].sql, /regexp_replace/);
  assert.equal(queries[0].params[2], '%+7900%');
  assert.deepEqual([...queries[0].params[3]], ['closed', 'cancelled']);
});

test('installer dashboard puts open work first by its agreed date before closed work', async () => {
  const { queries } = await runListQuery({ quick: 'role_dashboard', sort: 'role_dashboard', limit: '30' }, { role: 'installer', id: 'i1' });
  assert.match(queries[0].sql, /status <> 'cancelled'/);
  assert.match(queries[0].sql, /ORDER BY CASE WHEN status = 'closed' THEN 1 ELSE 0 END, agreed_date ASC NULLS LAST/);
  assert.deepEqual([...queries[0].params.slice(-2)], [30, 0]);
});

test('measurer dashboard retains completed measurements after active work', async () => {
  const { queries } = await runListQuery({ quick: 'role_dashboard', sort: 'role_dashboard', limit: '30' }, { role: 'measurer', id: 'm1' });
  assert.match(queries[0].sql, /CASE WHEN status IN \('measurement_done','closed'\) THEN 1 ELSE 0 END/);
});

test('file list filters attachments in SQL and keeps global file counts independent of search', async () => {
  const { queries } = await runListQuery({ quick: 'files', search: 'Клиент', search_fields: 'files', include_file_stats: '1', include_counts: '0', limit: '30' });
  assert.match(queries[0].sql, /jsonb_array_length/);
  assert.ok(!queries[0].sql.includes('client_address ILIKE'));
  const totalsQuery = queries.find(q => q.sql.includes('AS "totalFiles"'));
  assert.ok(totalsQuery);
  assert.equal(totalsQuery.params.length, 0);
});

test('manager quick counters use the selected city, and all-city mode has no city restriction', async () => {
  const selected = await runListQuery({ city: 'Москва', status: 'new' });
  const counters = selected.queries.find(q => q.sql.includes('as "all"'));
  assert.ok(counters);
  assert.match(counters.sql, /WHERE city = \$1/);
  assert.deepEqual([...counters.params], ['Москва']);
  const all = await runListQuery({ city: 'all' });
  const allCounters = all.queries.find(q => q.sql.includes('as "all"'));
  assert.ok(allCounters);
  assert.equal(allCounters.params.length, 0);
  assert.ok(!allCounters.sql.includes('WHERE city'));
});

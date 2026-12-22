const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequestNotifications } = require('./requestNotifications');
const { createPush, buildWebPayload } = require('./push');

const job = { type: 'installation', number: 'REQ-1', id: 'id1', installer_id: 'i', installer_4_id: 'k', partner_id: 'p', status: 'installer_assigned' };
function harness() {
  const sent = [], errors = [];
  const roles = { m: 'manager', a: 'admin', i: 'installer', k: 'installer', p: 'partner', z: 'measurer' };
  const push = createPush({
    env: { VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 's' },
    pool: { async query(sql, [filter]) {
      if (sql.includes('FROM users WHERE')) {
        assert.match(sql, /active = true/);
        return { rows: Object.entries(roles)
          .filter(([id, role]) => filter.includes(sql.includes('WHERE role') ? role : id))
          .map(([id, role]) => ({ role, id })) };
      }
      if (sql.includes('FROM push_subscriptions')) return { rows: [{ endpoint: filter }] };
      if (sql.includes('FROM push_devices') || sql.includes('INSERT INTO push_log')) return { rows: [] };
      throw Error('unexpected sql');
    } },
    webpush: { setVapidDetails() {}, async sendNotification({ endpoint }, payload) { sent.push([endpoint, JSON.parse(payload)]); } },
  });
  const actions = createRequestNotifications({ push, typeLabels: {}, statusLabels: {}, report: err => errors.push(err.message) });
  return { sent, errors, ...actions };
}

test('comment goes once to each participant except author, with a role-specific URL', async () => {
  const h = harness();
  await h.publishComment(job, { id: 'c', author_id: 'i', stage: 'installation' });
  assert.deepEqual(Object.fromEntries(h.sent.map(([id, p]) => [id, p.url])), {
    m: '/manager?open=id1', a: '/admin/requests?open=id1', k: '/installer?highlight=id1', p: '/partner/dashboard?open=id1',
  });
  assert.equal(h.sent.length, 4);
  assert.deepEqual(h.errors, []);
});

test('conversion notifies the original partner and staff', async () => {
  const h = harness();
  await h.publishRequestCreated(job, { type: 'measurement', partner_id: 'p' });
  assert.deepEqual(h.sent.map(([id]) => id).sort(), ['a', 'm', 'p']);
  assert.equal(h.sent.find(([id]) => id === 'p')[1].event, 'measurement_to_installation');
});

test('incoming status update alerts local partner while equal status is silent', async () => {
  const h = harness(), after = { ...job, status: 'date_agreed' };
  await h.publishUpdate(job, after, 'bridge');
  await h.publishUpdate(after, after, 'bridge');
  assert.deepEqual(h.sent.map(([id]) => id), ['p']);
});

test('changing crew order is silent, cancelling alerts both crew members and partner', async () => {
  const h = harness();
  await h.publishUpdate(job, { ...job, installer_id: 'k', installer_4_id: 'i' }, 'manager');
  assert.equal(h.sent.length, 0);
  await h.publishUpdate(job, { ...job, status: 'cancelled' }, 'manager');
  assert.deepEqual(h.sent.map(([id]) => id).sort(), ['i', 'k', 'p']);
});

test('routes for a measurer, a removed executor and office users stay inside their own cabinets', () => {
  const event = { request_id: 'a/b', event: 'measurement_assigned' };
  assert.equal(buildWebPayload(event, 'measurer').url, '/measurer?highlight=a%2Fb');
  assert.equal(buildWebPayload({ ...event, event: 'executor_removed' }, 'installer').url, '/installer');
  for (const url of ['/admin/accounts', '/admin/partners']) {
    assert.equal(buildWebPayload({ url }, 'manager').url, '/manager');
    assert.equal(buildWebPayload({ url }, 'admin').url, url);
  }
});

test('synchronous and async notification errors stay outside the save handler', async () => {
  const errors = [];
  const h = createRequestNotifications({
    push: { dispatch: async () => { throw Error('offline'); } }, report: error => errors.push(error.message),
  });
  const result = h.publishRequestCreated(job);
  assert.deepEqual(errors, []);
  await result;
  assert.deepEqual(errors, ['offline']);
  await h.publishRequestCreated(null);
  assert.equal(errors.length, 2);
});

test('a stale assignment or partner id cannot notify a recipient whose role has changed', async () => {
  const h = harness();
  // z is currently a measurer, k and i installers, p a partner.
  await h.publishUpdate({ ...job, installer_id: 'p', installer_4_id: null }, {
    ...job, measurer_id: 'i', installer_id: 'z', installer_4_id: null,
    partner_id: 'k', status: 'date_agreed',
  }, 'manager');
  assert.deepEqual(h.sent, []);
  await h.publishUpdate({ ...job, measurer_id: 'z' }, { ...job, installer_id: 'i' }, 'manager');
  assert.deepEqual(h.sent.map(([id, response]) => [id, response.url]), [['z', '/measurer']]);
});

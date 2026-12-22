const { test } = require('node:test');
const assert = require('node:assert/strict');
const { requestUpdateEvents, commentCreatedEvents } = require('./requestEvents');

const base = {
  id: 'r1', number: 'REQ-1842', type: 'installation', status: 'installer_assigned',
  client_name: 'Иванов', client_address: 'Ходынский б-р, 4', agreed_date: null, partner_id: null,
  measurer_id: null, installer_id: null, installer_2_id: null, installer_3_id: null, installer_4_id: null,
};
const run = (before, after, role = 'manager') => requestUpdateEvents({ ...base, ...before }, { ...base, ...after }, role);
const users = (events) => events.filter((e) => e.userId).map((e) => `${e.userId}:${e.event}`).sort();

test('новый замер — назначенному замерщику', () => {
  assert.deepEqual(users(run({}, { type: 'measurement', measurer_id: 'm1' })), ['m1:measurement_assigned']);
});

test('новый монтаж — всем назначенным монтажникам, включая места 2–4', () => {
  assert.deepEqual(users(run({}, { installer_id: 'a', installer_3_id: 'c' })), ['a:installation_assigned', 'c:installation_assigned']);
});

test('замерщик и дата назначены одним сохранением — дата входит в уведомление', () => {
  const events = run({ type: 'measurement' }, { type: 'measurement', measurer_id: 'm1', agreed_date: '2026-12-17' });
  assert.deepEqual(users(events), ['m1:measurement_assigned']);
  assert.equal(events.find((e) => e.userId === 'm1').body, 'Иванов — Ходынский б-р, 4, дата: 17.12.2026');
});

test('замерщик назначен без даты — в уведомлении только клиент и адрес', () => {
  const [e] = run({ type: 'measurement' }, { type: 'measurement', measurer_id: 'm1' });
  assert.equal(e.body, 'Иванов — Ходынский б-р, 4');
});

test('дата и завершение работы одним сохранением — менеджерам одно уведомление', () => {
  const events = run({ installer_id: 'a' }, { installer_id: 'a', agreed_date: '2026-12-17', status: 'closed' }, 'installer').filter((e) => e.roles);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'work_done');
  assert.ok(events[0].body.endsWith('дата согласована: 17.12.2026'));
});

test('новая рекламация — назначенным монтажникам', () => {
  assert.deepEqual(users(run({ type: 'reclamation' }, { type: 'reclamation', installer_id: 'a' })), ['a:reclamation_assigned']);
});

test('добавление в бригаду — только новому участнику', () => {
  assert.deepEqual(users(run({ installer_id: 'a' }, { installer_id: 'a', installer_2_id: 'b' })), ['b:installation_assigned']);
});

test('снятие с заявки — снятому исполнителю, в том числе с мест 2–4', () => {
  assert.deepEqual(users(run({ installer_id: 'a', installer_4_id: 'd' }, { installer_id: 'a', installer_4_id: null })), ['d:executor_removed']);
});

test('замена исполнителя — и предыдущему, и новому', () => {
  assert.deepEqual(users(run({ installer_id: 'a' }, { installer_id: 'b' })), ['a:executor_removed', 'b:installation_assigned']);
  assert.deepEqual(users(run({ measurer_id: 'm1' }, { measurer_id: 'm2' })), ['m1:executor_removed', 'm2:measurement_assigned']);
});

test('перестановка монтажников внутри бригады не даёт уведомлений', () => {
  assert.deepEqual(users(run({ installer_id: 'a', installer_2_id: 'b' }, { installer_id: 'b', installer_2_id: 'a' })), []);
});

test('назначение даты менеджером — всем назначенным исполнителям', () => {
  const crew = { measurer_id: 'm1', installer_id: 'a', installer_2_id: 'b', installer_3_id: 'c', installer_4_id: 'd' };
  assert.deepEqual(users(run(crew, { ...crew, agreed_date: '2026-12-17' })),
    ['a:date_assigned', 'b:date_assigned', 'c:date_assigned', 'd:date_assigned', 'm1:date_assigned']);
});

test('перенос даты менеджером — всем назначенным исполнителям', () => {
  assert.deepEqual(users(run({ installer_id: 'a', agreed_date: '2026-12-17' }, { installer_id: 'a', agreed_date: '2026-12-19' })), ['a:date_changed']);
});

test('та же дата, сохранённая повторно, уведомлений не даёт', () => {
  const events = run({ installer_id: 'a', agreed_date: new Date('2026-12-17T00:00:00Z') }, { installer_id: 'a', agreed_date: '2026-12-17T00:00:00.000Z' });
  assert.deepEqual(events, []);
});

test('дату поставил сам исполнитель — исполнителям не шлём, менеджерам шлём', () => {
  const events = run({ installer_id: 'a' }, { installer_id: 'a', agreed_date: '2026-12-17' }, 'installer');
  assert.deepEqual(users(events), []);
  assert.deepEqual(events.filter((e) => e.roles).map((e) => e.event), ['date_assigned']);
});

test('отмена заявки — замерщику и всем четырём монтажникам', () => {
  const crew = { measurer_id: 'm1', installer_id: 'a', installer_2_id: 'b', installer_3_id: 'c', installer_4_id: 'd' };
  assert.deepEqual(users(run(crew, { ...crew, status: 'cancelled' })),
    ['a:request_cancelled', 'b:request_cancelled', 'c:request_cancelled', 'd:request_cancelled', 'm1:request_cancelled']);
});

test('один сотрудник получает одно уведомление за сохранение', () => {
  const events = run({}, { installer_id: 'a', installer_2_id: 'a', agreed_date: '2026-12-17' });
  assert.deepEqual(users(events), ['a:installation_assigned']);
});

test('в уведомлении есть данные для открытия заявки', () => {
  const [e] = run({}, { installer_id: 'a', agreed_date: '2026-12-17' });
  assert.equal(e.request_id, 'r1');
  assert.equal(e.request_number, 'REQ-1842');
  assert.equal(e.title, 'Новый монтаж');
  assert.equal(e.body, 'Иванов — Ходынский б-р, 4, дата: 17.12.2026');
  assert.equal(e.url, '/installer?highlight=r1');
});

test('смена статуса — партнёру, завершение работы — менеджерам', () => {
  const events = run({ partner_id: 'p1' }, { partner_id: 'p1', status: 'closed' });
  assert.deepEqual(users(events), ['p1:status_changed']);
  assert.deepEqual(events.filter((e) => e.roles).map((e) => e.event), ['work_done']);
});

const assigned = { ...base, partner_id: 'p1', measurer_id: 'm1', installer_id: 'a', installer_2_id: 'b', installer_3_id: 'c', installer_4_id: 'd' };
const comment = { id: 'c1', author_id: 'boss', stage: 'measurement', text: 'Содержимое комментария' };

test('комментарий к монтажу или рекламации получают все четыре монтажника и партнёр, замерщику карточка недоступна', () => {
  for (const type of ['installation', 'reclamation']) {
    const events = commentCreatedEvents({ ...assigned, type }, comment);
    assert.deepEqual(users(events), ['a:comment_created', 'b:comment_created', 'c:comment_created', 'd:comment_created', 'p1:comment_created']);
    assert.equal(events.find(e => e.userId === 'd').url, '/installer?highlight=r1');
    assert.equal(events.find(e => e.userId === 'p1').url, '/partner?search=REQ-1842&comment_request=r1');
    const staff = events.filter(e => e.roles);
    assert.deepEqual(staff.map(e => [e.roles[0], e.url, e.excludeUserId]), [
      ['admin', '/admin/requests?search=REQ-1842&comment_request=r1', 'boss'],
      ['manager', '/manager?search=REQ-1842&comment_request=r1', 'boss'],
    ]);
  }
});

test('комментарий к замеру получает только назначенный замерщик в доступной ветке, свой комментарий не возвращается', () => {
  const row = { ...assigned, type: 'measurement' };
  for (const stage of ['measurement', 'general']) {
    const events = commentCreatedEvents(row, { ...comment, author_id: 'p1', stage });
    assert.deepEqual(users(events), ['m1:comment_created']);
    assert.equal(events.find(e => e.userId === 'm1').url, '/measurer?highlight=r1');
  }
  assert.deepEqual(users(commentCreatedEvents(row, { ...comment, stage: 'installation' })), ['p1:comment_created']);
  assert.deepEqual(users(commentCreatedEvents(row, { ...comment, author_id: 'm1' })), ['p1:comment_created']);
});

test('повторяющийся монтажник получает один пуш, автор и неназначенные исполнители исключены', () => {
  const row = { ...assigned, installer_3_id: 'b', installer_4_id: null, partner_id: null };
  assert.deepEqual(users(commentCreatedEvents(row, { ...comment, author_id: 'a' })), ['b:comment_created']);
  assert.deepEqual(users(commentCreatedEvents(base, comment)), []);
});

test('монтаж из замера уведомляет партнёра исходного замера, даже если у монтажа другой партнёр', () => {
  const { requestCreatedEvents, EVENTS } = require('./requestEvents');
  const events = requestCreatedEvents({ ...base, partner_id: 'other' }, { type: 'measurement', partner_id: 'p1' });
  assert.ok(EVENTS.includes('measurement_to_installation'));
  assert.deepEqual(users(events), ['p1:measurement_to_installation']);
  assert.deepEqual(events.find(e => e.userId), {
    userId: 'p1', expectedRole: 'partner', event: 'measurement_to_installation',
    title: 'Заявка передана на монтаж', body: 'Заявка REQ-1842',
    url: '/partner?search=REQ-1842', request_id: 'r1', request_number: 'REQ-1842',
  });
  assert.deepEqual(events.filter(e => e.roles).map(e => [e.roles, e.event]), [[['admin', 'manager'], 'request_created']]);
});

test('новый монтаж без замера, повторный замер и рекламация не дают события передачи на монтаж', () => {
  const { requestCreatedEvents } = require('./requestEvents');
  for (const [request, parent] of [
    [base, undefined], [base, { type: 'installation', partner_id: 'p1' }],
    [base, { type: 'measurement', partner_id: null }],
    [{ ...base, type: 'measurement' }, { type: 'measurement', partner_id: 'p1' }],
    [{ ...base, type: 'reclamation' }, { type: 'measurement', partner_id: 'p1' }],
  ]) {
    const events = requestCreatedEvents(request, parent);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'request_created');
  }
});

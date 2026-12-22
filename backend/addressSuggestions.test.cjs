const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createAddressSuggestions } = require('./addressSuggestions');

const valid = { city: 'Москва', query: 'Лесная' };
const token = 'fake-address-token';
const manual = { error: 'Подсказки временно недоступны. Введите адрес вручную.' };
const ok = (suggestions = []) => ({ ok: true, json: async () => ({ suggestions }) });

// Все обращения DaData перехватываются локально. Сохраняем параметры для проверок
// после выхода из обработчика, чтобы его catch не скрыл ошибки самих тестов.
function setup(fetchImpl = async () => ok(), options = {}) {
  const calls = [];
  const handle = createAddressSuggestions({
    token, ...options,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      return fetchImpl(init);
    },
  });
  async function send(body, id = 'user1', res = new EventEmitter()) {
    res.headers = {};
    res.statusCode = 200;
    res.set = (key, val) => { res.headers[key] = val; return res; };
    res.status = code => { res.statusCode = code; return res; };
    res.json = data => { res.body = data; return res; };
    await handle(options.publicForm ? { body, ip: id } : { body, user: { id } }, res);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.listenerCount('close'), 0);
    assert.ok(!JSON.stringify([res.headers, res.body]).includes(token));
    return res;
  }
  return { calls, send };
}

test('DaData: Москва с областью и Санкт-Петербург с областью, токен только в заголовке', async () => {
  const { send, calls } = setup(undefined, { token: '  ' + token + '  ' });
  for (const [city, regions] of [['Москва', ['77', '50']], ['Санкт-Петербург', ['78', '47']]]) {
    const res = await send({
      city, query: '   Лесная  ', count: 100, locations: [], token: 'ignored', client_name: 'Не передавать',
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { suggestions: [] });
    const call = calls.at(-1);
    assert.equal(call.url, 'https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/address');
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Token ' + token);
    assert.equal(call.headers.Accept, 'application/json');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(call.body), { query: 'Лесная', count: 10, locations: regions.map(kladr_id => ({ kladr_id })) });
  }
});

test('DaData: допускаются только выбранные города и от 3 до 300 символов после обрезки пробелов', async () => {
  const { send, calls } = setup();
  for (const body of [undefined, null, {}, [], { city: 'Москва' }, { query: 'Лесная' },
    { ...valid, city: 'Казань' }, { ...valid, city: ['Москва'] },
    ...[null, true, 123, {}, ['Лесная'], '    ', '  Аб  ', 'я'.repeat(301)].map(query => ({ ...valid, query }))]) {
    assert.equal((await send(body)).statusCode, 400);
  }
  assert.equal(calls.length, 0);
  for (const n of [3, 300]) assert.equal((await send({ ...valid, query: 'я'.repeat(n) })).statusCode, 200);
  assert.equal(calls.length, 2);
});

test('DaData: без токена сервер предлагает ручной ввод, запрос к поставщику не уходит', async () => {
  for (const missing of [null, '', '   ']) {
    const { send, calls } = setup(undefined, { token: missing });
    const res = await send(valid);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, manual);
    assert.equal(calls.length, 0);
  }
});

test('DaData: полный и краткий адрес без индекса и страны, удаление дублей, пустых строк и метаданных', async () => {
  const { send } = setup(async () => ok([
    null, {}, { value: 1 }, { value: ' ' }, { unrestricted_value: ['адрес'] },
    { value: '  ул Лесная, д 1  ', unrestricted_value: '123456, Россия, г Москва, ул Лесная, д 1', data: { extra: token } },
    { value: 'Другой заголовок', unrestricted_value: 'Россия, 123456, г Москва, ул Лесная, д 1' },
    { unrestricted_value: ' Россия, г Москва, ул Лесная, д 2 ' },
    { value: '123456, г Москва, ул Лесная, д 3', unrestricted_value: '' },
    { value: 'г Москва, ул Лесная, д 3' },
  ]));
  const res = await send(valid);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.suggestions, [
    { value: 'ул Лесная, д 1', address: 'г Москва, ул Лесная, д 1' },
    { value: 'г Москва, ул Лесная, д 2', address: 'г Москва, ул Лесная, д 2' },
    { value: 'г Москва, ул Лесная, д 3', address: 'г Москва, ул Лесная, д 3' },
  ]);
});

test('DaData: максимум 10 уникальных адресов в исходном порядке, дубли не занимают места', async () => {
  const rows = Array.from({ length: 16 }, (_, i) => ({ value: 'ул Лесная, д ' + i }));
  const { send } = setup(async () => ok([rows[0], {}, ...rows]));
  const res = await send(valid);
  assert.deepEqual(res.body.suggestions.map(r => r.value), rows.slice(0, 10).map(r => r.value));
});

test('DaData: ошибки поставщика и невалидные ответы не раскрывают токен или служебное сообщение', async () => {
  for (const status of [401, 403, 429, 502]) {
    let cancelled = false;
    const { send } = setup(async () => ({
      ok: false, status, body: { cancel: async () => { cancelled = true; } }, json: async () => ({ error: token }),
    }));
    const res = await send(valid);
    assert.equal(res.statusCode, status === 429 ? 429 : 502);
    assert.deepEqual(res.body, manual);
    assert.equal(cancelled, true);
  }
  for (const fetch of [
    async () => { throw new Error(token); },
    async () => ({ ok: true, json: async () => { throw new SyntaxError(token); } }),
    async () => ({ ok: true, json: async () => null }),
    async () => ok({ value: 'адрес' }),
  ]) {
    const res = await setup(fetch).send(valid);
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.body, manual);
  }
});

test('DaData: 60 запросов в минуту на пользователя, общая квота для двух городов, Retry-After и сброс', async () => {
  let time = 100;
  const { send, calls } = setup(undefined, { now: () => time });
  assert.equal((await send({ ...valid, query: 'а' })).statusCode, 400);
  for (let i = 0; i < 60; i++) assert.equal((await send(valid)).statusCode, 200);
  const busy = await send({ ...valid, city: 'Санкт-Петербург' });
  assert.equal(busy.statusCode, 429);
  assert.deepEqual(busy.body, manual);
  assert.equal(busy.headers['Retry-After'], '60');
  assert.equal(calls.length, 60);
  assert.equal((await send(valid, 'user2')).statusCode, 200);
  time += 59999;
  assert.equal((await send(valid)).headers['Retry-After'], '1');
  time += 1;
  assert.equal((await send(valid)).statusCode, 200);
  assert.equal(calls.length, 62);
});

function waitForAbort({ signal }) {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('DaData: при разрыве соединения отменяем запрос и не пишем ответ в закрытый сокет', async () => {
  const { send, calls } = setup(waitForAbort);
  const socket = new EventEmitter();
  const result = send(valid, 'user1', socket);
  socket.destroyed = true;
  socket.emit('close');
  assert.equal(calls[0].signal.aborted, true);
  assert.equal((await result).body, undefined);
});

test('DaData: тайм-аут через 4 секунды отменяет запрос и возвращает 504', async t => {
  let deadline;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { deadline = { fn, ms }; return deadline; });
  const clear = t.mock.method(globalThis, 'clearTimeout', () => {});
  const { send, calls } = setup(waitForAbort);
  const result = send(valid);
  assert.equal(deadline.ms, 4000);
  deadline.fn();
  const res = await result;
  assert.equal(res.statusCode, 504);
  assert.deepEqual(res.body, manual);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(clear.mock.calls[0].arguments[0], deadline);
});

test('Публичные формы ограничены по IP отдельно от кабинета', async () => {
  const browser = setup(undefined, { publicForm: true });
  const app = setup();
  for (let i = 0; i < 30; i++) assert.equal((await browser.send(valid, '192.0.2.1')).statusCode, 200);
  const limited = await browser.send(valid, '192.0.2.1');
  assert.equal(limited.statusCode, 429);
  assert.ok(limited.headers['Retry-After']);
  assert.equal((await browser.send(valid, '192.0.2.2')).statusCode, 200);
  assert.equal((await app.send(valid, '192.0.2.1')).statusCode, 200);
  assert.equal(browser.calls.length, 31);
});

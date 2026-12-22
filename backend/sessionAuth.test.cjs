const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sessionAuth } = require('./sessionAuth');
const user = { id: 'one', role: 'installer', name: 'Новое имя' };

async function run(payload, rows = [user]) {
  const req = { headers: { authorization: 'Bearer session' } };
  const res = { status(code) { this.statusCode = code; return this; }, json() {} };
  const calls = [];
  const pool = { query: async (sql, args) => {
    calls.push({ sql, args });
    if (rows === null) throw Error('offline');
    return { rows };
  } };
  const auth = sessionAuth({ pool, jwt: { verify: () => payload }, secret: 'fixture' });
  let passed = false;
  await auth(req, res, () => { passed = true; });
  return { passed, user: req.user, code: res.statusCode, calls };
}

test('Сессия получает актуальное имя только активного пользователя', async () => {
  const result = await run({ ...user, name: 'Старое имя' });
  assert.equal(result.passed, true);
  assert.deepEqual(result.user, user);
  assert.match(result.calls[0].sql, /active = true/);
  assert.deepEqual(result.calls[0].args, [user.id]);
});
test('После отключения или изменения роли нужен новый вход', async () => {
  for (const rows of [[], [{ ...user, role: 'partner' }]]) {
    const result = await run(user, rows);
    assert.equal(result.passed, false);
    assert.equal(result.code, 401);
  }
});
test('Токен устройства не заменяет вход в приложение', async () => {
  const result = await run({ type: 'device' });
  assert.equal(result.code, 401);
  assert.equal(result.calls.length, 0);
});
test('При временной недоступности базы сессия не отзывается', async () => {
  assert.equal((await run(user, null)).code, 503);
});

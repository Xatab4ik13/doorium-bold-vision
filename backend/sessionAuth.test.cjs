const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sessionAuth, sessionTokens, passwordStamp } = require('./sessionAuth');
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
  if (payload?.id && payload.pv === undefined) payload = { ...payload, pv: passwordStamp(payload, 'fixture') };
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

test('старые сессии и запомненные устройства нельзя использовать после смены пароля', async () => {
  const jwt = require('jsonwebtoken');
  const secret = require('node:crypto').randomUUID();
  const tokens = sessionTokens({ jwt, secret });
  const current = { ...user, pin: '0597', phone: '+70000000000' };
  const device = tokens.signDevice(current);
  assert.ok(tokens.trustedDevice(current, device));
  assert.equal(tokens.trustedDevice(current, tokens.signSession(current)), false);
  assert.equal(tokens.trustedDevice({ ...current, pin: 'different' }, device), false);
  assert.equal(tokens.trustedDevice({ ...current, id: 'another' }, device), false);
  assert.equal((await run(current, [{ ...current, pin: 'different' }])).code, 401);
  assert.deepEqual((await run(current, [current])).user, user);
  assert.equal((await run({ ...current, pv: null }, [current])).code, 401);
});

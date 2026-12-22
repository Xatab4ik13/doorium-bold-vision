const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isValidPassword, generatePassword, samePassword, hashPassword } = require('./passwords');

test('пароль — ровно 8 цифр', () => {
  assert.equal(isValidPassword('48205917'), true);
  assert.equal(isValidPassword('1234'), false);
  assert.equal(isValidPassword('4820591'), false);
  assert.equal(isValidPassword('482059170'), false);
  assert.equal(isValidPassword('4820591a'), false);
  assert.equal(isValidPassword(48205917), false);
});

test('простые пароли не принимаются', () => {
  for (const p of ['00000000', '11111111', '12345678', '87654321', '01234567', '12341234']) {
    assert.equal(isValidPassword(p), false, p);
  }
});

test('выданный пароль всегда проходит проверку', () => {
  for (let i = 0; i < 2000; i++) assert.equal(isValidPassword(generatePassword()), true);
});

test('старый PIN годится для входа, новый хранится как хеш и сохраняет начальный ноль', async () => {
  assert.ok(await samePassword('0123', '0123'));
  assert.equal(await samePassword('0123', '123'), false);
  assert.throws(() => hashPassword('0123'));
  const hash = await hashPassword('03971682');
  assert.ok(hash.startsWith('$2'));
  assert.ok(await samePassword(hash, '03971682'));
  for (const wrong of ['03971681', '0397', 3971682, '', null, hash]) {
    assert.equal(await samePassword(hash, wrong), false);
  }
  assert.equal(await samePassword(null, ''), false);
});

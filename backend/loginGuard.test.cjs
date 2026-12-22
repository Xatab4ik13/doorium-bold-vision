const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPinGuard } = require('./loginGuard');

test('после 5 неверных ПИН-кодов телефон блокируется на 15 минут', () => {
  let t = 0;
  const g = createPinGuard(() => t);
  for (let i = 0; i < 4; i++) g.fail('+79990000000');
  assert.equal(g.isLocked('+79990000000'), false);
  g.fail('+79990000000');
  assert.equal(g.isLocked('+79990000000'), true);
  assert.equal(g.isLocked('+79991111111'), false);
  t = 15 * 60 * 1000 + 1;
  assert.equal(g.isLocked('+79990000000'), false);
});

test('верный ПИН-код сбрасывает счётчик', () => {
  const g = createPinGuard(() => 0);
  for (let i = 0; i < 4; i++) g.fail('+79990000000');
  g.success('+79990000000');
  g.fail('+79990000000');
  assert.equal(g.isLocked('+79990000000'), false);
});

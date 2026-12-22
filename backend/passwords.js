// Пароли сотрудников для входа по телефону: 8 цифр вместо ПИН-кода из 4.
const crypto = require('crypto');

const PASSWORD_LENGTH = 8;
const DIGITS = '0123456789012345678';

// Простые пароли, которые пробуют первыми: одна цифра, подряд идущие, повтор половины
function isWeakPassword(p) {
  if (/^(\d)\1+$/.test(p)) return true;
  if (DIGITS.includes(p) || DIGITS.includes(p.split('').reverse().join(''))) return true;
  return p.slice(0, 4) === p.slice(4);
}

function isValidPassword(p) {
  return typeof p === 'string' && new RegExp(`^\\d{${PASSWORD_LENGTH}}$`).test(p) && !isWeakPassword(p);
}

const PASSWORD_RULE = `Пароль — ${PASSWORD_LENGTH} цифр, не подряд и не одинаковые`;

function generatePassword() {
  for (;;) {
    const p = String(crypto.randomInt(0, 10 ** PASSWORD_LENGTH)).padStart(PASSWORD_LENGTH, '0');
    if (!isWeakPassword(p)) return p;
  }
}

// Поле users.pin имеет тип TEXT. Хеши новых паролей допускают
// постепенный переход со старых PIN без массовой замены при запуске.
const bcrypt = require('bcrypt');
function hashPassword(pin) {
  if (!isValidPassword(pin)) throw new TypeError(PASSWORD_RULE);
  return bcrypt.hash(pin, 10);
}

async function samePassword(stored, given) {
  if (typeof stored !== 'string' || typeof given !== 'string' || !/^\d{4}(?:\d{4})?$/.test(given)) return false;
  if (stored.startsWith('$2')) return given.length === PASSWORD_LENGTH && bcrypt.compare(given, stored);
  if (!/^\d{4}(?:\d{4})?$/.test(stored) || given.length !== stored.length) return false;
  return crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(given));
}

module.exports = { PASSWORD_LENGTH, PASSWORD_RULE, isValidPassword, generatePassword, hashPassword, samePassword };

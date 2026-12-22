// Защита входа: блокировка подбора пароля.

const MAX_WRONG_PINS = 5;
const LOCK_MS = 15 * 60 * 1000;

function createPinGuard(now = () => Date.now()) {
  const wrong = new Map(); // phone -> { count, until }
  return {
    // true — вход по ПИН-коду для этого телефона временно закрыт
    isLocked(phone) {
      const e = wrong.get(phone);
      if (!e) return false;
      if (e.until <= now()) { wrong.delete(phone); return false; }
      return e.count >= MAX_WRONG_PINS;
    },
    fail(phone) {
      const e = wrong.get(phone);
      const count = e && e.until > now() ? e.count + 1 : 1;
      wrong.set(phone, { count, until: now() + LOCK_MS });
    },
    success(phone) { wrong.delete(phone); },
  };
}

module.exports = { createPinGuard, MAX_WRONG_PINS, LOCK_MS };

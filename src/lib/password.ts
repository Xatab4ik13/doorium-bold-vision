// Пароль сотрудника для входа по телефону. Правило то же, что на сервере (backend/passwords.js).
export const PASSWORD_LENGTH = 8;
export const PASSWORD_RULE = `Пароль — ${PASSWORD_LENGTH} цифр, не подряд и не одинаковые`;

const DIGITS = "0123456789012345678";

export function isValidPassword(p: string): boolean {
  if (!new RegExp(`^\\d{${PASSWORD_LENGTH}}$`).test(p)) return false;
  if (/^(\d)\1+$/.test(p)) return false;
  if (DIGITS.includes(p) || DIGITS.includes(p.split("").reverse().join(""))) return false;
  return p.slice(0, 4) !== p.slice(4);
}

export function generatePassword(): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(PASSWORD_LENGTH));
    // 250 делится на 10 без остатка, поэтому каждая цифра выпадает одинаково часто
    if (bytes.some((b) => b >= 250)) continue;
    const p = Array.from(bytes, (b) => b % 10).join("");
    if (isValidPassword(p)) return p;
  }
}

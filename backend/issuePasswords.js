const { generatePassword, hashPassword, samePassword } = require('./passwords');
const { passwordStamp } = require('./sessionAuth');

// Как в PrimeDoor, в выдачу входят и отключённые аккаунты. Их статус сохраняется.
// У администратора, который входит только по почте, второй способ входа не появится.
const recipients = `
  SELECT id, name, role, phone, active, pin FROM users
  WHERE NULLIF(btrim(phone), '') IS NOT NULL AND (role <> 'admin' OR NULLIF(pin, '') IS NOT NULL)
  ORDER BY role, name, id`;

async function preparePasswords(users, res) {
  const taken = new Set();
  const credentials = new Map();
  // Ограничиваем число одновременных задач bcrypt. До конца подготовки
  // не блокируем строки сотрудников и не меняем действующие пароли.
  for (let i = 0; i < users.length; i += 4) {
    if (res.destroyed) throw new Error('Disconnected');
    await Promise.all(users.slice(i, i + 4).map(async user => {
      let password;
      do {
        password = generatePassword();
      } while (await samePassword(user.pin, password) || taken.has(password));
      taken.add(password);
      credentials.set(user.id, { password, hash: await hashPassword(password) });
    }));
  }
  return credentials;
}

function createPasswordIssuer({ pool, secret, signSession, pinGuard }) {
  let running = false;
  let retryAfter = 0;
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
    if (running || Date.now() < retryAfter) {
      res.set('Retry-After', String(running ? 30 : Math.ceil((retryAfter - Date.now()) / 1000)));
      return res.status(429).json({ error: 'Выдача уже выполняется или только что завершена. Проверьте загрузки.' });
    }
    running = true;
    let db;
    let commitStarted = false;
    try {
      const { rows: original } = await pool.query(recipients);
      if (!original.length) return res.json({ users: [] });
      const credentials = await preparePasswords(original, res);
      if (res.destroyed) return;
      db = await pool.connect();
      await db.query('BEGIN');
      // Другой процесс мог изменить сотрудников или уже завершить выдачу.
      const { rows: locked } = await db.query(recipients + ' FOR UPDATE');
      const { rows: [admin] } = await db.query(
        "SELECT id, name, role, phone, pin, password_hash FROM users WHERE id=$1 AND active AND role='admin' FOR UPDATE",
        [req.user.id]);
      if (!admin || req.sessionVersion !== passwordStamp(admin, secret)) {
        await db.query('ROLLBACK');
        return res.status(401).json({ error: 'Войдите в аккаунт заново' });
      }
      if (locked.length !== original.length || locked.some((user, i) =>
        ['id', 'phone', 'pin', 'role', 'active'].some(field => user[field] !== original[i][field]))) {
        await db.query('ROLLBACK');
        return res.status(409).json({ error: 'Список аккаунтов изменился. Обновите страницу и проверьте список.' });
      }
      const updated = await db.query(
        `UPDATE users SET pin = batch.hash
         FROM unnest($1::uuid[], $2::text[]) AS batch(uid, hash)
         WHERE users.id = batch.uid RETURNING users.id`,
        [locked.map(u => u.id), locked.map(u => credentials.get(u.id).hash)]);
      if (updated.rows.length !== locked.length || res.destroyed) throw new Error('Incomplete batch');
      const me = credentials.get(admin.id);
      const token = me ? signSession({ ...admin, pin: me.hash }) : undefined;
      const users = locked.map(({ id, name, role, phone, active }) => ({
        name, role, phone, active, password: credentials.get(id).password,
      }));
      commitStarted = true;
      await db.query('COMMIT');
      retryAfter = Date.now() + 30000;
      for (const user of users) pinGuard.success(user.phone);
      console.info('Выдача паролей', { adminId: admin.id, count: users.length });
      return res.json({ users, token });
    } catch (err) {
      if (db) await db.query('ROLLBACK').catch(() => {});
      // Не пишем в лог текст ошибки драйвера, параметры SQL или содержимое выгрузки.
      console.error('Password issuance error', err.code || 'unknown');
      if (res.destroyed || res.headersSent) return;
      if (commitStarted) {
        retryAfter = Date.now() + 30000;
        return res.status(503).json({ error: 'Нет подтверждения выдачи. Перед повтором проверьте, изменились ли пароли.' });
      }
      return res.status(500).json({ error: 'Выдача отменена. Пароли не изменились.' });
    } finally {
      db?.release();
      running = false;
    }
  };
}
module.exports = { createPasswordIssuer };

// Идентификатор приходит из подписанной сессии. Права и имя актуальны в БД.
function sessionAuth({ pool, jwt, secret }) {
  return async (req, res, next) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
    if (!token) return res.status(401).json({ error: 'Нет токена' });
    let session;
    try {
      session = jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({ error: 'Невалидный токен' });
    }
    if (!session?.id || session.type === 'device' || !session.role) {
      return res.status(401).json({ error: 'Требуется вход' });
    }
    try {
      const { rows } = await pool.query('SELECT id, name, role FROM users WHERE id = $1 AND active = true', [session.id]);
      if (!rows.length || rows[0].role !== session.role) {
        return res.status(401).json({ error: 'Войдите в аккаунт заново' });
      }
      req.user = rows[0];
    } catch {
      return res.status(503).json({ error: 'Проверка аккаунта временно недоступна' });
    }
    return next();
  };
}
module.exports = { sessionAuth };

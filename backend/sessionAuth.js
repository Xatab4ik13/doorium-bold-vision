const { createHmac } = require('node:crypto');

// Версия меняется при смене пароля, в том числе при возврате к прежним цифрам
// с новым bcrypt-хешем. Сами учётные данные в токены не попадают.
function passwordStamp(user, secret) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['doorium-session', user.id, user.phone, user.role, user.pin, user.password_hash]))
    .digest('base64url');
}

function sessionTokens({ jwt, secret }) {
  function signSession(user) {
    const { id, name, role } = user;
    return jwt.sign({ id, name, role, pv: passwordStamp(user, secret) }, secret, { expiresIn: '30d' });
  }
  function signDevice(user) {
    return jwt.sign({ id: user.id, phone: user.phone, type: 'device', pv: passwordStamp(user, secret) },
      secret, { expiresIn: '365d' });
  }
  function trustedDevice(user, token) {
    if (!user.pin || !token) return false;
    try {
      const device = jwt.verify(token, secret, { algorithms: ['HS256'] });
      return device.type === 'device' && device.phone === user.phone && device.id === user.id
        && device.pv === passwordStamp(user, secret);
    } catch {
      return false;
    }
  }
  return { signSession, signDevice, trustedDevice };
}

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
      const { rows: [user] } = await pool.query(
        'SELECT id, name, role, phone, pin, password_hash FROM users WHERE id = $1 AND active = true', [session.id]);
      if (!user || user.role !== session.role || session.pv !== passwordStamp(user, secret)) {
        return res.status(401).json({ error: 'Войдите в аккаунт заново' });
      }
      req.user = { id: user.id, name: user.name, role: user.role };
      req.sessionVersion = session.pv;
    } catch {
      return res.status(503).json({ error: 'Проверка аккаунта временно недоступна' });
    }
    return next();
  };
}
module.exports = { sessionAuth, sessionTokens, passwordStamp };

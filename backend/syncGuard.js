// Один клиент PostgreSQL на операцию. Изменение и ответ для повтора фиксируются вместе.
const crypto = require('node:crypto');
const { canViewRequest, requestForRole, writeProblem, commentVisible } = require('./requestAccess');

class SyncProblem extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

function rejectWrite(status, body) {
  throw new SyncProblem(status, body);
}

function checkVersion(req, current) {
  const raw = req.headers?.['x-expected-updated-at'];
  if (raw == null) return;
  const expected = new Date(raw).getTime();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(raw) || !Number.isFinite(expected)) {
    rejectWrite(400, { error: 'Некорректный X-Expected-Updated-At', code: 'bad_expected_version' });
  }
  if (!current.updated_at || new Date(current.updated_at).getTime() !== expected) {
    rejectWrite(409, { error: 'Данные изменились на сервере. Обновите и повторите', code: 'version_conflict', current });
  }
}

function checkRequestWrite(req, row, { version = false } = {}) {
  if (!row) rejectWrite(404, { error: 'Заявка не найдена' });
  const issue = writeProblem(req.user, row);
  if (issue?.status === 403) {
    const executor = ['installer', 'measurer'].includes(req.user.role);
    rejectWrite(403, executor ? { error: 'Заявка больше не назначена вам', code: 'not_assigned' } : { error: issue.error });
  }
  if (version) checkVersion(req, requestForRole(req.user, row));
  if (issue) rejectWrite(issue.status, { error: issue.error, code: issue.code, current: requestForRole(req.user, row) });
}

function uploadObjectName(userId, key) {
  return key
    ? crypto.createHash('sha256').update(userId + ':' + key).digest('hex').slice(0, 32)
    : crypto.randomUUID();
}

// Смена роли, переназначение и смена видимости комментария не должны раскрывать старый ответ.
async function checkReplayAccess(db, req, saved) {
  const deny = () => rejectWrite(403, { error: 'Нет доступа к сохранённому ответу' });
  if (saved.role !== req.user.role) deny();
  const body = saved.response;
  if (!body.id || ['manager', 'admin'].includes(req.user.role)) return;
  if (req.route.path.startsWith('/api/estimates')) {
    const { rows } = await db.query('SELECT created_by FROM estimates WHERE id = $1', [body.id]);
    if (rows[0]?.created_by !== req.user.id) deny();
    return;
  }
  const isComment = req.route.path.includes('/comments');
  const id = isComment ? body.request_id : body.id;
  const { rows } = await db.query('SELECT * FROM requests WHERE id = $1 FOR SHARE', [id]);
  if (!canViewRequest(req.user, rows[0])) deny();
  if (isComment) {
    const current = await db.query('SELECT stage FROM request_comments WHERE id = $1 AND request_id = $2 AND NOT is_deleted', [body.id, id]);
    if (!current.rows.length || !commentVisible(req.user.role, current.rows[0], rows[0].type)) deny();
  }
}

async function lookupReplay(db, req, key, path) {
  // Параллельный повтор не ждёт S3. Блокировка снимается автоматически даже при сбое API.
  const lock = await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [req.user.id + ':' + key]);
  if (!lock.rows[0].acquired) {
    rejectWrite(409, { error: 'Запрос с этим ключом ещё выполняется', code: 'in_progress' });
  }
  const ids = [req.user.id, key];
  const { rows } = await db.query(
    'SELECT role, method, path, response FROM idempotency_keys WHERE user_id = $1 AND key = $2', ids
  );
  const saved = rows[0];
  if (!saved) return null;
  if (saved.method !== req.method || saved.path !== path) {
    rejectWrite(422, { error: 'Этот Idempotency-Key уже использован для другого запроса', code: 'idempotency_key_reused' });
  }
  await checkReplayAccess(db, req, saved);
  return saved;
}

function createSyncWriter(pool, log = console) {
  return (errorMessage, handler) => async (req, res) => {
    const jobs = [];
    let db, body, replay;
    try {
      const raw = req.headers?.['idempotency-key'];
      const key = raw?.trim();
      if (raw != null && (!key || key.length > 200)) {
        rejectWrite(400, { error: 'Некорректный Idempotency-Key', code: 'bad_idempotency_key' });
      }
      const path = req.path === '/api/files' ? req.path + '?' + req.query.key : req.path;
      db = await pool.connect();
      await db.query('BEGIN');
      if (key) replay = await lookupReplay(db, req, key, path);
      if (replay) {
        body = replay.response;
        // До перехода на SQL DATE как строку в кеше могла остаться московская полночь в UTC.
        // Возвращаем день исходной операции, даже если выезд с тех пор перенесли.
        if (typeof body.agreed_date === 'string' && body.agreed_date.includes('T')) {
          const original = new Date(body.agreed_date);
          if (Number.isFinite(original.getTime())) {
            body = { ...body, agreed_date: original.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' }) };
          }
        }
      } else {
        req.idempotencyKey = key;
        body = await handler(req, db, job => jobs.push(job));
        if (key) {
          await db.query(
            'INSERT INTO idempotency_keys (user_id, key, role, method, path, response) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
            [req.user.id, key, req.user.role, req.method, path, JSON.stringify(body)]
          );
        }
      }
      await db.query('COMMIT');
    } catch (error) {
      if (db) {
        try { await db.query('ROLLBACK'); } catch (failure) { db.release(failure); db = null; }
      }
      if (error instanceof SyncProblem) {
        if (error.body.code === 'in_progress') res.set('Retry-After', '5');
        return res.status(error.status).json(error.body);
      }
      log.error(errorMessage, error.message);
      return res.status(500).json({ error: errorMessage });
    } finally {
      db?.release();
    }
    // Запускаем мост раньше уведомлений. Их сбои не меняют результат уже сохранённой операции.
    const report = error => log.error('Post-commit error:', error.message);
    for (const job of jobs) {
      try { Promise.resolve(job()).catch(report); } catch (error) { report(error); }
    }
    if (replay) res.set('Idempotent-Replayed', 'true');
    return res.json(body);
  };
}

function scheduleSyncCleanup(pool, log = console) {
  const cleanup = () => pool.query("DELETE FROM idempotency_keys WHERE created_at < NOW() - INTERVAL '30 days'")
    .catch(error => log.error('Sync cleanup error:', error.message));
  cleanup();
  setInterval(cleanup, 24 * 60 * 60 * 1000).unref();
}

module.exports = { createSyncWriter, scheduleSyncCleanup, uploadObjectName, checkVersion, checkRequestWrite, rejectWrite };

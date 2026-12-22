// Общий протокол Doorium ↔ PrimeDoor. Не пересылаем обратно полученную копию.
const fs = require('node:fs');
const path = require('node:path');
const label = { primedoor: 'PrimeDoor', doorium: 'Doorium' };
const schema = fs.readFileSync(path.join(__dirname, 'bridgeComments.sql'), 'utf8');

async function receive(pool, remote, body) {
  const { source_system: system, comment_id: remoteId, source_request_id: sourceId,
    target_request_id: targetId, action = 'upsert', revision = '0' } = body;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const stage = ['measurement', 'installation'].includes(body.stage) ? body.stage : 'general';
  if (system !== remote || !remoteId || !sourceId || !targetId ||
      !/^\d{1,19}$/.test(String(revision)) || BigInt(revision) > 9223372036854775807n ||
      !['upsert', 'delete'].includes(action) || (action === 'upsert' && (!text || text.length > 5000))) {
    return { status: 400, error: 'Неверные данные комментария' };
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // Проверяем оба идентификатора и сериализуем одновременные повторы для этой заявки.
    const { rows: [request] } = await db.query(
      'SELECT * FROM requests WHERE id::text = $1 AND external_id = $2 AND external_system = $3 FOR UPDATE',
      [targetId, sourceId, system]);
    if (!request) {
      await db.query('ROLLBACK');
      return { status: 404, error: 'Связанная заявка не найдена' };
    }
    const ids = [request.id, system, String(remoteId)];
    const receipt = await db.query(
      `INSERT INTO bridge_comment_receipts(request_id, source_system, source_id, revision) VALUES ($1,$2,$3,$4)
       ON CONFLICT (request_id, source_system, source_id) DO UPDATE SET revision = EXCLUDED.revision
       WHERE bridge_comment_receipts.revision < EXCLUDED.revision
          OR (bridge_comment_receipts.revision = 0 AND EXCLUDED.revision = 0)
       RETURNING revision`, [...ids, String(revision)]);
    if (!receipt.rows.length) {
      await db.query('COMMIT');
      return { duplicate: true };
    }
    const match = 'request_id = $1 AND external_system = $2 AND external_id = $3';
    if (action === 'delete') {
      await db.query('DELETE FROM request_comments WHERE ' + match, ids);
      await db.query('COMMIT');
      return { deleted: true };
    }
    const { rows: [old] } = await db.query('SELECT * FROM request_comments WHERE ' + match + ' LIMIT 1', ids);
    const name = (body.author_name || 'Без имени') + ' (' + label[system] + ')';
    const fields = [name, body.author_role || null, stage, text];
    let created;
    if (!old) {
      const inserted = await db.query(
        `INSERT INTO request_comments(request_id, external_system, external_id, author_name, author_role, stage, text, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,now())) RETURNING *`,
        [...ids, ...fields, body.created_at || null]);
      created = inserted.rows[0];
    } else if (old.text !== text || old.stage !== stage || old.author_name !== name || old.author_role !== fields[1]) {
      await db.query('UPDATE request_comments SET author_name=$4,author_role=$5,stage=$6,text=$7,updated_at=now() WHERE ' + match,
        [...ids, ...fields]);
    }
    await db.query('COMMIT');
    return { id: (old || created).id, created: !!created, notify: created && !body.replay ? { request, comment: created } : null };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

function createBridge({ pool, local, remote, url, key, notify, send = fetch, log = console.error }) {
  let running = false;
  let ready = false;
  let timer;
  async function flush() {
    if (running || !ready || !url || !key) return;
    running = true;
    try {
      // Аренда задания ограничена по времени на случай остановки процесса.
      const { rows } = await pool.query(
        `WITH jobs AS (
           SELECT o.request_id, o.comment_id FROM bridge_comment_outbox o
           JOIN requests r ON r.id=o.request_id
           WHERE due_at <= now() AND r.external_system=$1 AND r.external_id IS NOT NULL
           ORDER BY due_at, revision LIMIT 6 FOR UPDATE OF o SKIP LOCKED
         ), claimed AS (
           UPDATE bridge_comment_outbox o SET due_at=now()+interval '45 seconds', attempts=attempts+1
           FROM jobs j WHERE o.request_id=j.request_id AND o.comment_id=j.comment_id RETURNING o.*
         )
         SELECT q.*, r.external_id AS target, to_jsonb(c) AS item FROM claimed q
         JOIN requests r ON r.id=q.request_id
         LEFT JOIN request_comments c ON c.id=q.comment_id AND c.request_id=q.request_id`, [remote]);
      await Promise.all(rows.map(async job => {
        const c = job.item;
        const deleted = !c || !!c.is_deleted;
        const ids = [job.request_id, job.comment_id, job.revision];
        try {
          const response = await send(url.replace(/\/$/, '') + '/api/bridge/comments', {
            method: 'POST', signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': 'application/json', 'X-Bridge-Key': key },
            body: JSON.stringify({
              action: deleted ? 'delete' : 'upsert', revision: String(job.revision), replay: job.replay,
              source_system: local, source_request_id: job.request_id, target_request_id: job.target,
              comment_id: job.comment_id, author_name: c?.author_name, author_role: c?.author_role,
              stage: c?.stage, text: deleted ? '' : c.text, created_at: c?.created_at,
            }),
          });
          if (!response.ok || (await response.json())?.success !== true) throw Error('HTTP ' + response.status);
          await pool.query('DELETE FROM bridge_comment_outbox WHERE request_id=$1 AND comment_id=$2 AND revision=$3', ids);
        } catch (err) {
          log('Bridge comment delivery deferred:', err.message);
          const seconds = Math.min(3600, 5 * 2 ** Math.min(job.attempts, 10));
          await pool.query(`UPDATE bridge_comment_outbox SET due_at=now()+$4*interval '1 second'
             WHERE request_id=$1 AND comment_id=$2 AND revision=$3`, [...ids, seconds]);
        }
      }));
    } finally {
      running = false;
    }
  }
  const kick = () => flush().catch(e => log('Bridge queue:', e.message));
  async function start(interval = 5000) {
    const check = await pool.query("SELECT to_regclass('bridge_comment_receipts') AS installed");
    if (!check.rows[0].installed) await pool.query(schema);
    ready = true;
    if (interval) {
      timer = setInterval(kick, interval);
      timer.unref();
      kick();
    }
  }
  async function replay(requestId) {
    await pool.query(
      `INSERT INTO bridge_comment_outbox(request_id,comment_id,replay)
       SELECT request_id,id,TRUE FROM request_comments WHERE request_id=$1 AND external_system IS NULL
       ON CONFLICT (request_id,comment_id) DO NOTHING`, [requestId]);
    await kick();
  }
  async function handle(req, res) {
    if (!ready) return res.status(503).json({ error: 'Обмен комментариями ещё не готов' });
    try {
      const { notify: event, status, ...result } = await receive(pool, remote, req.body || {});
      if (status) return res.status(status).json(result);
      if (event) Promise.resolve().then(() => notify(event.request, event.comment)).catch(e => log('Bridge notification:', e.message));
      return res.json({ success: true, ...result });
    } catch (err) {
      log('Bridge comment:', err.message);
      return res.status(500).json({ error: 'Не удалось сохранить комментарий' });
    }
  }
  return { start, stop: () => clearInterval(timer), handle, flush, kick, replay };
}
module.exports = { createBridge, receive };

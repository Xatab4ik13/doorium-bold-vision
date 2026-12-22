-- Применяется один раз в каждой CRM от владельца таблиц.
-- Триггер записывает только идентификаторы. Новая правка заменяет ещё не отправленную.
ALTER TABLE request_comments ADD COLUMN IF NOT EXISTS external_id TEXT;
ALTER TABLE request_comments ADD COLUMN IF NOT EXISTS external_system TEXT;
CREATE INDEX IF NOT EXISTS idx_request_comments_external ON request_comments(external_system, external_id);
CREATE TABLE IF NOT EXISTS bridge_comment_outbox (
  request_id UUID NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  comment_id UUID NOT NULL,
  revision BIGSERIAL NOT NULL,
  replay BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, comment_id)
);
CREATE INDEX IF NOT EXISTS bridge_comment_due ON bridge_comment_outbox(due_at);
-- Подтверждения сохраняются и для удалённых комментариев, чтобы задержанная копия
-- не восстановила уже удалённое сообщение.
CREATE TABLE IF NOT EXISTS bridge_comment_receipts (
  request_id UUID NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  source_system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision BIGINT NOT NULL,
  PRIMARY KEY (request_id, source_system, source_id)
);

CREATE OR REPLACE FUNCTION enqueue_bridge_comment() RETURNS trigger AS $$
DECLARE c request_comments%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN c := OLD; ELSE c := NEW; END IF;
  IF c.external_system IS NULL AND EXISTS (
    SELECT 1 FROM requests WHERE id = c.request_id AND external_id IS NOT NULL AND external_system IS NOT NULL
  ) THEN
    INSERT INTO bridge_comment_outbox(request_id, comment_id) VALUES (c.request_id, c.id)
    ON CONFLICT (request_id, comment_id) DO UPDATE
      SET revision = EXCLUDED.revision, replay = FALSE, due_at = now(), attempts = 0;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS queue_comment_for_crm ON request_comments;
CREATE TRIGGER queue_comment_for_crm AFTER INSERT OR UPDATE OR DELETE ON request_comments
FOR EACH ROW EXECUTE FUNCTION enqueue_bridge_comment();

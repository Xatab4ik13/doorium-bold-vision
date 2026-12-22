-- После создания таблиц requests, estimates и request_comments. Можно запускать повторно.
BEGIN;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE request_comments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE estimates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE requests ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE request_comments ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE estimates ALTER COLUMN updated_at SET DEFAULT NOW();

UPDATE requests SET updated_at = COALESCE(created_at, NOW()) WHERE updated_at IS NULL;
UPDATE estimates SET updated_at = COALESCE(created_at, NOW()) WHERE updated_at IS NULL;
-- Заполнение технической даты не должно повторно отправлять архив комментариев в другую CRM.
DO $$
DECLARE bridge_enabled BOOLEAN;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'request_comments'::regclass
                 AND tgname = 'queue_comment_for_crm' AND tgenabled = 'O') INTO bridge_enabled;
  IF bridge_enabled THEN ALTER TABLE request_comments DISABLE TRIGGER queue_comment_for_crm; END IF;
  UPDATE request_comments SET updated_at = COALESCE(created_at, NOW()) WHERE updated_at IS NULL;
  IF bridge_enabled THEN ALTER TABLE request_comments ENABLE TRIGGER queue_comment_for_crm; END IF;
END $$;

CREATE OR REPLACE FUNCTION doorium_touch_version() RETURNS trigger AS $$
BEGIN
  -- Подтверждение доставки мостом не меняет видимые данные только что сохранённой заявки.
  IF TG_TABLE_NAME = 'requests' THEN
    IF NEW.external_synced_at IS DISTINCT FROM OLD.external_synced_at
       AND (to_jsonb(NEW) - 'external_synced_at') = (to_jsonb(OLD) - 'external_synced_at') THEN
      RETURN NEW;
    END IF;
  END IF;
  -- pg и мобильный клиент сравнивают миллисекунды. Две быстрые записи должны различаться.
  NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + INTERVAL '1 millisecond');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS requests_touch_version ON requests;
CREATE TRIGGER requests_touch_version BEFORE UPDATE ON requests
  FOR EACH ROW EXECUTE FUNCTION doorium_touch_version();
DROP TRIGGER IF EXISTS request_comments_touch_version ON request_comments;
CREATE TRIGGER request_comments_touch_version BEFORE UPDATE ON request_comments
  FOR EACH ROW EXECUTE FUNCTION doorium_touch_version();
DROP TRIGGER IF EXISTS estimates_touch_version ON estimates;
CREATE TRIGGER estimates_touch_version BEFORE UPDATE ON estimates
  FOR EACH ROW EXECUTE FUNCTION doorium_touch_version();

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  role TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX IF NOT EXISTS idempotency_keys_created ON idempotency_keys(created_at);

DO $$
DECLARE app_user TEXT;
BEGIN
  FOR app_user IN SELECT rolname FROM pg_roles WHERE rolname = 'doorium'
    OR oid = (SELECT relowner FROM pg_class WHERE oid = 'public.requests'::regclass)
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.idempotency_keys TO %I', app_user);
  END LOOP;
END $$;
COMMIT;

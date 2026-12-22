-- Для установки bridgeComments.sql администратором БД, а не процессом API.
-- Не меняем права других приложений или CRM.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS pencil_cases INTEGER;
DO $$
DECLARE app_user TEXT;
BEGIN
  FOR app_user IN SELECT rolname FROM pg_roles WHERE rolname = 'doorium'
    OR oid = (SELECT relowner FROM pg_class WHERE oid = 'public.requests'::regclass)
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.bridge_comment_outbox, public.bridge_comment_receipts TO %I', app_user);
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.bridge_comment_outbox_revision_seq TO %I', app_user);
  END LOOP;
END $$;

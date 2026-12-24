DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.fl_trigger_subscriptions'::regclass
      AND conname = 'fl_trigger_subscriptions_webhook_secret_ref_check'
      AND pg_catalog.pg_get_constraintdef(oid) LIKE '%enc_kv:whs_%'
  ) THEN
    ALTER TABLE public.fl_trigger_subscriptions DROP CONSTRAINT IF EXISTS fl_trigger_subscriptions_webhook_secret_ref_check;
    ALTER TABLE public.fl_trigger_subscriptions ADD CONSTRAINT fl_trigger_subscriptions_webhook_secret_ref_check CHECK (webhook_secret_ref IS NULL OR webhook_secret_ref ~ '^((env|custody|connect|vault|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}|enc_kv:whs_[A-Za-z0-9_-]{16,64})$');
  END IF;
END $$;

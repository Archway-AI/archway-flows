CREATE OR REPLACE FUNCTION public.fl_consume_run_quota(
  p_org_id text,
  p_now_sec double precision,
  p_stale_sec double precision,
  p_exclude_run_id text,
  p_charge_run boolean,
  p_def_runs_day integer,
  p_def_runs_month integer,
  p_def_steps_month bigint,
  p_def_concurrent integer
) RETURNS TABLE (
  exceeded_metric text,
  quota_limit bigint,
  current_usage bigint
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog AS $$
DECLARE
  v_now_ts timestamptz;
  v_day_key text;
  v_month_key text;
  v_runs_day integer;
  v_runs_month integer;
  v_steps_month bigint;
  v_concurrent integer;
  v_active integer;
  v_reaped integer;
  v_day_runs bigint;
  v_month_runs bigint;
  v_month_steps bigint;
BEGIN
  IF p_org_id IS NULL OR NULLIF(btrim(current_setting('app.org_id', true)), '') IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'tenant context mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_now_sec IS NULL
     OR p_stale_sec IS NULL
     OR p_now_sec = 'NaN'::double precision
     OR p_now_sec IN ('Infinity'::double precision, '-Infinity'::double precision)
     OR p_stale_sec = 'NaN'::double precision
     OR p_stale_sec IN ('Infinity'::double precision, '-Infinity'::double precision)
     OR p_now_sec < 0
     OR p_now_sec > 253402300799
     OR p_stale_sec < 0
     OR p_stale_sec > p_now_sec
     OR p_def_runs_day IS NULL OR p_def_runs_day < 0
     OR p_def_runs_month IS NULL OR p_def_runs_month < 0
     OR p_def_steps_month IS NULL OR p_def_steps_month < 0
     OR p_def_concurrent IS NULL OR p_def_concurrent < 0 THEN
    RAISE EXCEPTION 'invalid quota arguments' USING ERRCODE = '22004';
  END IF;

  v_now_ts := to_timestamp(p_now_sec);
  v_day_key := to_char(v_now_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_month_key := to_char(v_now_ts AT TIME ZONE 'UTC', 'YYYY-MM');

  PERFORM pg_advisory_xact_lock(hashtextextended('flows-quota:' || p_org_id, 0));

  SELECT
    COALESCE(q.max_runs_per_day, p_def_runs_day),
    COALESCE(q.max_runs_per_month, p_def_runs_month),
    COALESCE(q.max_steps_per_month, p_def_steps_month),
    COALESCE(q.max_concurrent_runs, p_def_concurrent)
  INTO v_runs_day, v_runs_month, v_steps_month, v_concurrent
  FROM (SELECT 1) AS _
  LEFT JOIN public.fl_org_quotas q ON q.org_id = p_org_id
  LIMIT 1;

  SELECT COUNT(*)::integer INTO v_active
  FROM public.fl_runs
  WHERE org_id = p_org_id
    AND status IN ('pending','queued','running','waiting','waiting_approval')
    AND (p_exclude_run_id IS NULL OR id <> p_exclude_run_id);

  IF v_active >= v_concurrent THEN
    UPDATE public.fl_runs
    SET status = 'timed_out',
        finished_at = now(),
        lease_expires_at = NULL,
        error_summary = COALESCE(error_summary, 'Reaped stale pending run')
    WHERE org_id = p_org_id
      AND id IN (
      SELECT id FROM public.fl_runs
      WHERE org_id = p_org_id
        AND status = 'pending'
        AND run_id LIKE 'pending:%'
        AND started_at <= to_timestamp(p_now_sec - p_stale_sec)
        AND (
          error_summary = 'uncertain_start'
          OR COALESCE(lease_expires_at, started_at + interval '60 seconds') <= v_now_ts
        )
        AND (p_exclude_run_id IS NULL OR id <> p_exclude_run_id)
      FOR UPDATE SKIP LOCKED
    );
    GET DIAGNOSTICS v_reaped = ROW_COUNT;
    IF v_reaped > 0 THEN
      SELECT COUNT(*)::integer INTO v_active
      FROM public.fl_runs
      WHERE org_id = p_org_id
        AND status IN ('pending','queued','running','waiting','waiting_approval')
        AND (p_exclude_run_id IS NULL OR id <> p_exclude_run_id);
    END IF;
  END IF;

  IF v_active >= v_concurrent THEN
    RETURN QUERY SELECT 'max_concurrent_runs'::text, v_concurrent::bigint, v_active::bigint;
    RETURN;
  END IF;

  IF NOT COALESCE(p_charge_run, TRUE) THEN
    RETURN QUERY SELECT NULL::text, 0::bigint, 0::bigint;
    RETURN;
  END IF;

  SELECT
    COALESCE(MAX(runs_started) FILTER (WHERE period_kind = 'day' AND period_key = v_day_key), 0)::bigint,
    COALESCE(MAX(runs_started) FILTER (WHERE period_kind = 'month' AND period_key = v_month_key), 0)::bigint,
    COALESCE(MAX(steps_recorded) FILTER (WHERE period_kind = 'month' AND period_key = v_month_key), 0)::bigint
  INTO v_day_runs, v_month_runs, v_month_steps
  FROM public.fl_usage_meters
  WHERE org_id = p_org_id
    AND (
      (period_kind = 'day' AND period_key = v_day_key)
      OR (period_kind = 'month' AND period_key = v_month_key)
    );

  IF v_day_runs >= v_runs_day THEN
    RETURN QUERY SELECT 'max_runs_per_day'::text, v_runs_day::bigint, v_day_runs;
    RETURN;
  END IF;
  IF v_month_runs >= v_runs_month THEN
    RETURN QUERY SELECT 'max_runs_per_month'::text, v_runs_month::bigint, v_month_runs;
    RETURN;
  END IF;
  IF v_month_steps >= v_steps_month THEN
    RETURN QUERY SELECT 'max_steps_per_month'::text, v_steps_month, v_month_steps;
    RETURN;
  END IF;

  INSERT INTO public.fl_usage_meters (org_id, period_kind, period_key, runs_started, steps_recorded, updated_at)
  VALUES
    (p_org_id, 'day', v_day_key, 1, 0, now()),
    (p_org_id, 'month', v_month_key, 1, 0, now())
  ON CONFLICT (org_id, period_kind, period_key) DO UPDATE
    SET runs_started = public.fl_usage_meters.runs_started + 1, updated_at = now();

  RETURN QUERY SELECT NULL::text, 0::bigint, 0::bigint;
END;
$$;
REVOKE ALL ON FUNCTION public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.fl_record_step_usage(
  p_org_id text,
  p_now_sec double precision,
  p_step_count integer
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog AS $$
DECLARE
  v_now_ts timestamptz;
  v_day_key text;
  v_month_key text;
BEGIN
  IF p_org_id IS NULL OR NULLIF(btrim(current_setting('app.org_id', true)), '') IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'tenant context mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_now_sec IS NULL
     OR p_step_count IS NULL
     OR p_now_sec = 'NaN'::double precision
     OR p_now_sec IN ('Infinity'::double precision, '-Infinity'::double precision)
     OR p_now_sec < 0
     OR p_now_sec > 253402300799
     OR p_step_count <= 0 THEN
    RAISE EXCEPTION 'invalid step usage arguments' USING ERRCODE = '22004';
  END IF;

  v_now_ts := to_timestamp(p_now_sec);
  v_day_key := to_char(v_now_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_month_key := to_char(v_now_ts AT TIME ZONE 'UTC', 'YYYY-MM');

  PERFORM pg_advisory_xact_lock(hashtextextended('flows-quota:' || p_org_id, 0));

  INSERT INTO public.fl_usage_meters (org_id, period_kind, period_key, runs_started, steps_recorded, updated_at)
  VALUES
    (p_org_id, 'day', v_day_key, 0, p_step_count, now()),
    (p_org_id, 'month', v_month_key, 0, p_step_count, now())
  ON CONFLICT (org_id, period_kind, period_key) DO UPDATE
    SET steps_recorded = public.fl_usage_meters.steps_recorded + EXCLUDED.steps_recorded,
        updated_at = now();
END;
$$;
REVOKE ALL ON FUNCTION public.fl_record_step_usage(text, double precision, integer) FROM PUBLIC;

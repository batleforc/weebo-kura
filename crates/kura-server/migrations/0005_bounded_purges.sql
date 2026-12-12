-- The daily purges in bounded batches (review 2026-12-12): one DELETE over a
-- large backlog passed kura_app's 5 s statement timeout, and failed again
-- every day. Same signatures: the caller repeats until nothing is removed; a
-- replica still on the previous version removes one batch a day.
CREATE OR REPLACE FUNCTION kura_device_purge() RETURNS bigint
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
    AS $$
        WITH gone AS (
            DELETE FROM device WHERE ctid = ANY (ARRAY(
                SELECT ctid FROM device WHERE revoked_at IS NULL
                    AND (last_seen < now() - interval '180 days'
                         OR (profile = 'web' AND last_seen < now() - interval '30 days'))
                LIMIT 1000))
            RETURNING 1
        )
        SELECT count(*) FROM gone
    $$;

CREATE OR REPLACE FUNCTION kura_token_upload_purge() RETURNS bigint
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
    AS $$
        WITH gone AS (
            DELETE FROM token_upload WHERE ctid = ANY (ARRAY(
                SELECT ctid FROM token_upload WHERE created_at < now() - interval '24 hours' LIMIT 10000))
            RETURNING 1
        )
        SELECT count(*) FROM gone
    $$;

CREATE OR REPLACE FUNCTION kura_commit_purge() RETURNS bigint
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
    AS $$
        WITH gone AS (
            DELETE FROM commit_record WHERE ctid = ANY (ARRAY(
                SELECT ctid FROM commit_record WHERE created_at < now() - interval '7 days' LIMIT 1000))
            RETURNING 1
        )
        SELECT count(*) FROM gone
    $$;

CREATE OR REPLACE FUNCTION kura_notification_purge() RETURNS bigint
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
    AS $$
        WITH gone AS (
            DELETE FROM notification_event WHERE ctid = ANY (ARRAY(
                SELECT ctid FROM notification_event WHERE created_at < now() - interval '7 days' LIMIT 1000))
            RETURNING 1
        )
        SELECT count(*) FROM gone
    $$;

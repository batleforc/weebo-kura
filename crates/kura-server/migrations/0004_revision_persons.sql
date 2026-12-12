-- History names the person beside the device (RFC 0005 §4.5, amended
-- 2026-12-12): the owner's name kept on the device since RFC 0006 §18.8,
-- never their subject. A new column of the result needs a new function; a
-- replica still on the previous version reads its columns by name.
DROP FUNCTION kura_revision_authors(uuid, uuid[]);
CREATE FUNCTION kura_revision_authors(p_vault uuid, p_revisions uuid[])
    RETURNS TABLE (id uuid, kind text, name text, person text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
    AS $$
        SELECT r.id,
               CASE WHEN r.user_sub LIKE 'key:%' THEN 'key' ELSE 'device' END,
               CASE WHEN r.user_sub LIKE 'key:%' THEN t.name ELSE d.name END,
               d.owner_name
        FROM revision r
        LEFT JOIN device d ON d.id = r.device_id AND r.user_sub NOT LIKE 'key:%'
        LEFT JOIN scoped_token t ON t.id = r.device_id AND r.user_sub LIKE 'key:%'
        WHERE r.vault_id = p_vault AND r.tenant_id = kura_current_tenant() AND r.id = ANY(p_revisions)
    $$;
REVOKE ALL ON FUNCTION kura_revision_authors(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kura_revision_authors(uuid, uuid[]) TO kura_app;

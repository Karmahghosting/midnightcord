WITH owner AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM meta WHERE k = 'me'
), account AS (
    SELECT JSON_EXTRACT(doc, '$.id') AS id
    FROM owner WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
), guild_docs AS (
    SELECT k, LTRIM(k, '0') AS id,
        CASE WHEN LENGTH(CAST(v AS BLOB)) <= 1048576 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE ?2 = 'servers' AND EXISTS (SELECT 1 FROM account)
        AND LENGTH(k) BETWEEN 17 AND 20 AND k NOT GLOB '*[^0-9]*'
), ordered_guilds AS (
    SELECT id, doc, ROW_NUMBER() OVER (PARTITION BY id ORDER BY LENGTH(k) DESC) AS priority
    FROM guild_docs WHERE k IN (id, SUBSTR('00000000000000000000' || id, -20))
), guild_ids AS (
    SELECT id, doc FROM ordered_guilds WHERE priority = 1
)
SELECT id AS account_id, CASE WHEN ?2 = 'servers' THEN (
    SELECT COUNT(*) FROM guild_ids
    WHERE TYPEOF(id) = 'text' AND LENGTH(id) BETWEEN 17 AND 20
        AND id GLOB '[1-9]*' AND id NOT GLOB '*[^0-9]*'
        AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), JSON_EXTRACT(doc, '$.id')) = id
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), id) = id
        AND COALESCE(JSON_EXTRACT(doc, '$.id'), id) = id
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.properties.deleted'), 'null') IN ('null', 'false')
) END AS guild_count
FROM account;

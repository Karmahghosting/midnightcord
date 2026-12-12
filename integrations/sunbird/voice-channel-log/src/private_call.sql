WITH account AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM meta WHERE k = 'me'
), owner AS (
    SELECT ?1 AS id FROM account
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
), channel AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM channels
    WHERE k = ?2 AND EXISTS (SELECT 1 FROM owner)
), scoped AS (
    SELECT JSON_EXTRACT(doc, '$.type') AS kind,
        CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND 32
            THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM channel
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?3
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (1, 3)
        AND JSON_EXTRACT(doc, '$.guild_id') IS NULL
        AND COALESCE(JSON_TYPE(doc, '$.parent_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
), membership AS (
    SELECT CASE WHEN member.type = 'object' THEN member.value END AS doc
    FROM scoped CROSS JOIN JSON_EACH(recipients) AS member
    WHERE kind = 3 OR JSON_ARRAY_LENGTH(recipients) = 1
)
SELECT 'owner' AS kind, id, NULL AS name FROM owner WHERE EXISTS (SELECT 1 FROM scoped)
UNION ALL SELECT 'peer', CASE WHEN JSON_TYPE(doc, '$.id') = 'text'
    AND LENGTH(CAST(JSON_EXTRACT(doc, '$.id') AS BLOB)) <= 20 THEN JSON_EXTRACT(doc, '$.id') END,
    COALESCE(
        CASE WHEN JSON_TYPE(doc, '$.global_name') = 'text' AND LENGTH(CAST(JSON_EXTRACT(doc, '$.global_name') AS BLOB)) <= 512
            THEN JSON_EXTRACT(doc, '$.global_name') END,
        CASE WHEN JSON_TYPE(doc, '$.username') = 'text' AND LENGTH(CAST(JSON_EXTRACT(doc, '$.username') AS BLOB)) <= 512
            THEN JSON_EXTRACT(doc, '$.username') END)
FROM membership

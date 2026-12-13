WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE
        WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), channel AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM channels WHERE k = ?2 AND EXISTS (SELECT 1 FROM owner)
), scope AS (
    SELECT 1 FROM channel WHERE JSON_EXTRACT(doc, '$.id') = ?3
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 0
    AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null' OR JSON_EXTRACT(doc, '$.guild_id') = ?4)
    AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
), stored AS (
    SELECT k, CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), verified AS (
    SELECT k, doc, JSON_EXTRACT(doc, '$.author.id') AS author FROM stored
    WHERE JSON_EXTRACT(doc, '$.id') = ?6 AND JSON_EXTRACT(doc, '$.channel_id') = ?3
    AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null' OR JSON_EXTRACT(doc, '$.guild_id') = ?4)
    AND JSON_TYPE(doc, '$.author.id') = 'text' AND JSON_EXTRACT(doc, '$.author.id') <> ?1
    AND (?7 = '' OR JSON_EXTRACT(doc, '$.author.id') = ?7)
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 49344) = 0))
), classified AS (
SELECT CASE WHEN stored.k IS NULL THEN 'absent'
    WHEN verified.k IS NULL THEN 'invalid'
    WHEN ?8 <> '' AND JSON_EXTRACT(verified.doc, '$.edited_timestamp') IS NOT ?8 THEN 'unpublished'
    WHEN EXISTS (
        SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(verified.doc, '$.mentions') = 'array'
            AND JSON_ARRAY_LENGTH(verified.doc, '$.mentions') BETWEEN 1 AND 100
            THEN JSON_EXTRACT(verified.doc, '$.mentions') END) AS recipient
        WHERE JSON_EXTRACT(CASE WHEN recipient.type = 'object' THEN recipient.value END, '$.id') = ?1
    ) THEN 'verified' ELSE 'invalid' END AS state, verified.author
FROM scope LEFT JOIN stored ON 1 = 1 LEFT JOIN verified ON verified.k = stored.k
LIMIT 1
)
SELECT state, CASE WHEN state = 'verified' THEN author END AS author FROM classified

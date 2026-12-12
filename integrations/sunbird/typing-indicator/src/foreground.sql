WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE
        WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), candidates AS (
    SELECT LTRIM(SUBSTR(k, 1, 20), '0') AS guild,
        CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
            THEN CAST(v AS TEXT) END AS doc
    FROM channels
    WHERE EXISTS (SELECT 1 FROM owner)
        AND LENGTH(k) = 41 AND SUBSTR(k, 21, 1) = ':'
        AND SUBSTR(k, 22) = SUBSTR('00000000000000000000' || ?2, -20)
        AND SUBSTR(k, 1, 20) NOT GLOB '*[^0-9]*'
    LIMIT 2
)
SELECT CASE WHEN guild <> ''
    AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?2
    AND JSON_TYPE(doc, '$.type') = 'integer'
    AND JSON_EXTRACT(doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)
    AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = guild))
    AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
    THEN guild END AS guild
FROM candidates

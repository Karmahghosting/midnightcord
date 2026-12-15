, message_inputs(id) AS (
    VALUES (?4), (?5)
), message_scope AS (
    SELECT SUBSTR('00000000000000000000' || ?2, -20)
            || ':' || SUBSTR('00000000000000000000' || ?4, -20) AS message_key
    FROM scope WHERE NOT EXISTS (
        SELECT 1 FROM message_inputs
        WHERE TYPEOF(id) <> 'text' OR LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20
            OR INSTR(CAST(id AS BLOB), X'00') <> 0 OR id GLOB '*[^0-9]*' OR id GLOB '0*'
            OR (LENGTH(id) = 20 AND id > '18446744073709551615')
    )
), candidates AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM messages WHERE k = (SELECT message_key FROM message_scope)
    LIMIT 2
), verified AS (
    SELECT JSON_EXTRACT(doc, '$.author.id') AS author,
        JSON_EXTRACT(doc, '$.edited_timestamp') AS edited,
        CASE WHEN JSON_TYPE(doc, '$.content') = 'text'
            AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= 4096
            AND INSTR(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB), X'00') = 0
            THEN JSON_EXTRACT(doc, '$.content') END AS content
    FROM candidates
    WHERE (SELECT COUNT(*) FROM candidates) = 1
        AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?4
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND JSON_TYPE(doc, '$.channel_id') = 'text' AND JSON_EXTRACT(doc, '$.channel_id') = ?2
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND JSON_TYPE(doc, '$.author.id') = 'text' AND JSON_EXTRACT(doc, '$.author.id') = ?5
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc, '$.author') GROUP BY key HAVING COUNT(*) > 1)
        AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') IN ('false', 'true')
        AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.expired'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.tombstone'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.tombstoned'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 189128) = 0))
        AND (COALESCE(JSON_TYPE(doc, '$.edited_timestamp'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.edited_timestamp') = 'text'
                AND LENGTH(CAST(edited AS BLOB)) BETWEEN 20 AND 35 AND INSTR(CAST(edited AS BLOB), X'00') = 0
                AND edited NOT GLOB '*[^0-9T:Z+.-]*'))
)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM message_scope) THEN 'unverified'
        WHEN NOT EXISTS (SELECT 1 FROM candidates) THEN 'absent'
        WHEN EXISTS (SELECT 1 FROM verified) THEN 'verified'
        ELSE 'invalid' END AS state,
    (SELECT author FROM verified) AS author,
    (SELECT edited FROM verified) AS edited,
    (SELECT content FROM verified) AS content

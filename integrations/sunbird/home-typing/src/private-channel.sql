WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN LENGTH(v) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), exact_channel AS (
    SELECT CASE WHEN LENGTH(v) <= 262144 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels
    WHERE k = '00000000000000000000:' || SUBSTR('00000000000000000000' || ?2, -20)
        AND EXISTS (SELECT 1 FROM owner)
), private_channel AS (
    SELECT doc, CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array'
        AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND 32
        THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM exact_channel
    WHERE JSON_EXTRACT(doc, '$.id') = ?2 AND JSON_TYPE(doc, '$.type') = 'integer'
        AND JSON_EXTRACT(doc, '$.type') IN (1, 3)
        AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.is_message_request'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.is_spam'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
)
SELECT 1 FROM private_channel
WHERE ?1 <> ?3 AND (JSON_EXTRACT(doc, '$.type') = 3 OR JSON_ARRAY_LENGTH(recipients) = 1)
    AND EXISTS (SELECT 1 FROM JSON_EACH(recipients) AS peer
        WHERE JSON_EXTRACT(CASE WHEN peer.type = 'object' THEN peer.value END, '$.id') = ?3);

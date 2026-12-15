, target_keys AS (
    SELECT targets.*, SUBSTR('00000000000000000000' || ?2, -20)
        || ':' || SUBSTR('00000000000000000000' || id, -20) AS message_key
    FROM targets
), candidate_counts AS MATERIALIZED (
    SELECT target_keys.*, (
        SELECT COUNT(*) FROM (SELECT 1 FROM messages WHERE k = target_keys.message_key LIMIT 2)
    ) AS matches
    FROM target_keys
), candidates AS MATERIALIZED (
    SELECT candidate_counts.*, (
        SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
            THEN CAST(v AS TEXT) END
        FROM messages WHERE k = candidate_counts.message_key LIMIT 1
    ) AS doc
    FROM candidate_counts WHERE matches = 1
), verified AS MATERIALIZED (
    SELECT id, ordinal, CASE WHEN check_media = '1' THEN doc END AS media_doc, check_media,
        JSON_EXTRACT(doc, '$.author.id') AS author,
        JSON_EXTRACT(doc, '$.edited_timestamp') AS edited,
        CASE WHEN JSON_TYPE(doc, '$.content') = 'text'
            AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= 4096
            AND INSTR(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB), X'00') = 0
            THEN JSON_EXTRACT(doc, '$.content') END AS content,
        CASE WHEN check_mentions = '1' AND JSON_EXTRACT(doc, '$.author.id') <> ?1 THEN CASE
            WHEN EXISTS (
                SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, '$.mentions') = 'array'
                    AND JSON_ARRAY_LENGTH(doc, '$.mentions') BETWEEN 1 AND 100
                    THEN JSON_EXTRACT(doc, '$.mentions') END) AS recipient
                WHERE CASE recipient.type
                    WHEN 'text' THEN recipient.value
                    WHEN 'object' THEN CASE WHEN JSON_TYPE(recipient.value, '$.id') = 'text'
                        AND (SELECT COUNT(*) FROM JSON_EACH(recipient.value) WHERE key = 'id') = 1
                        THEN JSON_EXTRACT(recipient.value, '$.id') END
                END = ?1
            ) THEN 'direct'
            WHEN ?3 <> '' AND JSON_TYPE(doc, '$.mention_everyone') = 'true' THEN 'general'
        END END AS mention
    FROM candidates
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND JSON_TYPE(doc, '$.channel_id') = 'text' AND JSON_EXTRACT(doc, '$.channel_id') = ?2
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (?3 <> '' AND JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND JSON_TYPE(doc, '$.author.id') = 'text'
        AND LENGTH(CAST(author AS BLOB)) BETWEEN 17 AND 20 AND INSTR(CAST(author AS BLOB), X'00') = 0
        AND author NOT GLOB '*[^0-9]*' AND author NOT GLOB '0*'
        AND (LENGTH(author) < 20 OR author <= '18446744073709551615')
        AND (expected_author IS NULL OR author = expected_author)
        AND NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'authors' AND id = author)
        AND (EXISTS (SELECT 1 FROM allow_all_authors)
            OR EXISTS (SELECT 1 FROM policy_ids WHERE list = 'allowedAuthors' AND id = author))
        AND (?3 <> '' OR author = ?1 OR EXISTS (SELECT 1 FROM private_recipients WHERE id = author))
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc, '$.author') GROUP BY key HAVING COUNT(*) > 1)
        AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') IN ('false', 'true')
        AND (ignore_bots = '0' OR COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') = 'false')
        AND (ignore_self = '0' OR author <> ?1)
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

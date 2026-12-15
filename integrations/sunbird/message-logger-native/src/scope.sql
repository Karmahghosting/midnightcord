-- SPDX-License-Identifier: GPL-3.0-or-later
-- The native selection supplies the account, channel and guild as canonical snowflakes.
-- An empty guild selects the account's exact private-channel cache key.
WITH inputs(id, allow_empty) AS (
    VALUES (?1, 0), (?2, 0), (?3, 1)
), requested AS (
    SELECT SUBSTR('00000000000000000000' || ?3, -20)
            || ':' || SUBSTR('00000000000000000000' || ?2, -20) AS channel_key
    WHERE NOT EXISTS (
        SELECT 1 FROM inputs
        WHERE TYPEOF(id) <> 'text' OR (NOT (allow_empty = 1 AND id = '') AND (
            LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20
            OR INSTR(CAST(id AS BLOB), X'00') <> 0 OR id GLOB '*[^0-9]*' OR id GLOB '0*'
            OR (LENGTH(id) = 20 AND id > '18446744073709551615')
        ))
    )
), owners AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM meta WHERE k = 'me' LIMIT 2
), channels_in_place AS (
    SELECT k, CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM channels
    WHERE EXISTS (
        SELECT 1 FROM owners
        WHERE (SELECT COUNT(*) FROM owners) = 1
            AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
            AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
    )
        AND EXISTS (SELECT 1 FROM requested)
        AND LENGTH(k) = 41 AND SUBSTR(k, 21, 1) = ':'
        AND SUBSTR(k, 22) = SUBSTR('00000000000000000000' || ?2, -20)
    LIMIT 2
), visible_room AS (
    SELECT doc, JSON_EXTRACT(doc, '$.type') AS kind FROM channels_in_place CROSS JOIN requested
    WHERE (SELECT COUNT(*) FROM channels_in_place) = 1 AND k = channel_key
        AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?2
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND JSON_TYPE(doc, '$.type') = 'integer'
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.tombstone'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.tombstoned'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
), private_room AS (
    SELECT doc, kind, CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND 32
        THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM visible_room
    WHERE ?3 = '' AND kind IN (1, 3)
        AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.parent_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.is_message_request'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.is_spam'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.expired'), 'null') IN ('null', 'false')
), recipient_documents AS (
    SELECT CASE WHEN peer.type = 'object' THEN peer.value END AS doc
    FROM private_room CROSS JOIN JSON_EACH(recipients) AS peer
), private_recipients AS MATERIALIZED (
    SELECT CASE WHEN JSON_TYPE(doc, '$.id') = 'text'
            AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        THEN JSON_EXTRACT(doc, '$.id') END AS id
    FROM recipient_documents
), scope AS (
    SELECT 1 FROM visible_room WHERE ?3 <> '' AND kind = 0
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
    UNION ALL
    -- The signed-in account is bound by the cache owner. The roster supplies its peers.
    SELECT 1 FROM private_room
    WHERE (SELECT COUNT(*) FROM private_recipients) BETWEEN 1 AND CASE kind WHEN 1 THEN 1 ELSE 32 END
        AND NOT EXISTS (
            SELECT 1 FROM private_recipients WHERE id IS NULL OR id = ?1
                OR LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20 OR INSTR(CAST(id AS BLOB), X'00') <> 0
                OR id GLOB '*[^0-9]*' OR id GLOB '0*' OR (LENGTH(id) = 20 AND id > '18446744073709551615')
        )
        AND NOT EXISTS (SELECT 1 FROM private_recipients GROUP BY id HAVING COUNT(*) > 1)
        AND (COALESCE(JSON_TYPE(doc, '$.owner_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.owner_id') = 'text' AND (
                JSON_EXTRACT(doc, '$.owner_id') = ?1
                OR EXISTS (SELECT 1 FROM private_recipients WHERE id = JSON_EXTRACT(doc, '$.owner_id'))
            )))
)

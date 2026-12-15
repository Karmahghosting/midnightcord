-- SPDX-License-Identifier: GPL-3.0-or-later
-- The account, channel and guild are canonical snowflakes from
-- the native selection. A cache miss is meaningful only inside the verified room.
WITH inputs(id) AS (
    VALUES (?1), (?2), (?3)
), requested AS (
    SELECT SUBSTR('00000000000000000000' || ?3, -20)
            || ':' || SUBSTR('00000000000000000000' || ?2, -20) AS channel_key
    WHERE NOT EXISTS (
        SELECT 1 FROM inputs
        WHERE TYPEOF(id) <> 'text' OR LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20
            OR INSTR(CAST(id AS BLOB), X'00') <> 0 OR id GLOB '*[^0-9]*' OR id GLOB '0*'
            OR (LENGTH(id) = 20 AND id > '18446744073709551615')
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
), scope AS (
    SELECT 1 FROM channels_in_place CROSS JOIN requested
    WHERE (SELECT COUNT(*) FROM channels_in_place) = 1 AND k = channel_key
        AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?2
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 0
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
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
)

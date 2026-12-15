-- SPDX-License-Identifier: GPL-3.0-or-later
-- Appended to the exact account and visible-room proof in message-logger-native/src/scope.sql.
, self_membership AS MATERIALIZED (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM members
    WHERE EXISTS (SELECT 1 FROM scope WHERE ?3 <> '')
        AND k = SUBSTR('00000000000000000000' || ?3, -20)
            || ':' || SUBSTR('00000000000000000000' || ?1, -20)
    LIMIT 2
), verified_membership AS (
    SELECT doc FROM self_membership
    WHERE (SELECT COUNT(*) FROM self_membership) = 1
        AND JSON_TYPE(doc) = 'object'
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND (JSON_EXTRACT(doc, '$.user_id') = ?1 OR JSON_EXTRACT(doc, '$.user.id') = ?1)
        AND (JSON_TYPE(doc, '$.user_id') IS NULL OR (JSON_TYPE(doc, '$.user_id') = 'text'
            AND JSON_EXTRACT(doc, '$.user_id') = ?1))
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
            JSON_TYPE(doc, '$.user') = 'object' AND JSON_TYPE(doc, '$.user.id') = 'text'
            AND JSON_EXTRACT(doc, '$.user.id') = ?1
            AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc, '$.user') GROUP BY key HAVING COUNT(*) > 1)))
        AND (JSON_TYPE(doc, '$.guild_id') IS NULL OR (JSON_TYPE(doc, '$.guild_id') = 'text'
            AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.tombstone'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.tombstoned'), 'null') IN ('null', 'false')
)
SELECT COALESCE(JSON_TYPE(doc, '$.communication_disabled_until'), 'null') AS kind,
    CASE WHEN JSON_TYPE(doc, '$.communication_disabled_until') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(doc, '$.communication_disabled_until') AS BLOB)) BETWEEN 20 AND 35
        AND INSTR(CAST(JSON_EXTRACT(doc, '$.communication_disabled_until') AS BLOB), X'00') = 0
        THEN JSON_EXTRACT(doc, '$.communication_disabled_until') END AS deadline
FROM verified_membership;

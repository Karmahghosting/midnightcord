-- SPDX-License-Identifier: GPL-3.0-or-later
-- Appended to the exact account and visible-room proof in message-logger-native/src/scope.sql.
, member_scope AS (
    SELECT 1 FROM scope WHERE ?3 <> '' AND TYPEOF(?4) = 'text' AND ?4 <> ?1
        AND LENGTH(CAST(?4 AS BLOB)) BETWEEN 17 AND 20
        AND INSTR(CAST(?4 AS BLOB), X'00') = 0 AND ?4 NOT GLOB '*[^0-9]*' AND ?4 NOT GLOB '0*'
        AND (LENGTH(?4) < 20 OR ?4 <= '18446744073709551615')
), member_rows AS MATERIALIZED (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 262144 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM members
    WHERE EXISTS (SELECT 1 FROM member_scope)
        AND k = SUBSTR('00000000000000000000' || ?3, -20)
            || ':' || SUBSTR('00000000000000000000' || ?4, -20)
    LIMIT 2
), verified_member AS (
    SELECT JSON_EXTRACT(doc, '$.joined_at') AS joined_at FROM member_rows
    WHERE (SELECT COUNT(*) FROM member_rows) = 1
        AND JSON_TYPE(doc) = 'object'
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND (JSON_EXTRACT(doc, '$.user_id') = ?4 OR JSON_EXTRACT(doc, '$.user.id') = ?4)
        AND (JSON_TYPE(doc, '$.user_id') IS NULL OR (JSON_TYPE(doc, '$.user_id') = 'text'
            AND JSON_EXTRACT(doc, '$.user_id') = ?4))
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
            JSON_TYPE(doc, '$.user') = 'object' AND JSON_TYPE(doc, '$.user.id') = 'text'
            AND JSON_EXTRACT(doc, '$.user.id') = ?4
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
        AND (JSON_TYPE(doc, '$.joined_at') IS NULL OR (
            JSON_TYPE(doc, '$.joined_at') = 'text'
            AND LENGTH(CAST(JSON_EXTRACT(doc, '$.joined_at') AS BLOB)) BETWEEN 20 AND 35
            AND INSTR(CAST(JSON_EXTRACT(doc, '$.joined_at') AS BLOB), X'00') = 0
        ))
)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM member_rows) THEN 'absent'
        WHEN EXISTS (SELECT 1 FROM verified_member) THEN 'present' ELSE 'invalid' END AS state,
    (SELECT joined_at FROM verified_member) AS joined_at
FROM member_scope;

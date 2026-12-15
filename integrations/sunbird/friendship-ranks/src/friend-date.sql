-- SPDX-License-Identifier: GPL-3.0-or-later
WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE
        WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), documents AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 8192 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM relationships
    WHERE EXISTS (SELECT 1 FROM owner) AND k IN (?2, SUBSTR('00000000000000000000' || ?2, -20))
), candidate AS (
    SELECT doc FROM documents WHERE (SELECT COUNT(*) FROM documents) = 1
)
SELECT JSON_EXTRACT(doc, '$.since') AS since FROM candidate
WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?2
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 1
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
        JSON_TYPE(doc, '$.user') = 'object'
        AND JSON_TYPE(doc, '$.user.id') = 'text' AND JSON_EXTRACT(doc, '$.user.id') = ?2
    ))
    AND JSON_TYPE(doc, '$.since') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.since')) <= 32;

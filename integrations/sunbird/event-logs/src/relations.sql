-- SPDX-License-Identifier: GPL-3.0-or-later
WITH owner AS (
    SELECT ?1 AS account FROM meta WHERE k = 'me' AND CASE
        WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), selected AS (
    SELECT k, v FROM relationships
    WHERE EXISTS (SELECT 1 FROM owner) AND ?2 = '' AND LENGTH(k) BETWEEN 17 AND 20
    UNION ALL SELECT k, v FROM relationships
    WHERE EXISTS (SELECT 1 FROM owner) AND ?2 <> '' AND k IN (?2, SUBSTR('00000000000000000000' || ?2, -20))
    LIMIT 1501
), documents AS (
    SELECT LTRIM(k, '0') AS id,
        CASE WHEN LENGTH(CAST(v AS BLOB)) <= 8192 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM selected
), identities AS (
    SELECT id, doc, COUNT(*) OVER (PARTITION BY id) AS instances FROM documents
)
SELECT account, (SELECT COUNT(*) FROM documents), NULL, NULL, NULL FROM owner
UNION ALL
SELECT NULL, NULL, id, JSON_EXTRACT(doc, '$.type'),
    CASE WHEN JSON_TYPE(doc, '$.user.global_name') = 'text' THEN SUBSTR(JSON_EXTRACT(doc, '$.user.global_name'), 1, 80)
         WHEN JSON_TYPE(doc, '$.user.username') = 'text' THEN SUBSTR(JSON_EXTRACT(doc, '$.user.username'), 1, 80) END
FROM identities
WHERE instances = 1 AND id <> ?1 AND id NOT GLOB '*[^0-9]*'
    AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (1, 2, 3, 4)
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
        JSON_TYPE(doc, '$.user') = 'object'
        AND JSON_TYPE(doc, '$.user.id') = 'text' AND JSON_EXTRACT(doc, '$.user.id') = id
    ));

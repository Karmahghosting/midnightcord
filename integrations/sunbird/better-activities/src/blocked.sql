WITH account AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM meta WHERE k = 'me'
), verified AS (
    SELECT ?1 AS account FROM account
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
        AND (SELECT COUNT(*) FROM account) = 1
), relation AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc
    FROM relationships WHERE EXISTS (SELECT 1 FROM verified)
), candidates AS (
    SELECT CASE WHEN JSON_TYPE(doc, '$.type') = 'integer'
        AND COALESCE(JSON_TYPE(doc, '$.user_ignored'), 'false') IN ('true', 'false')
        AND JSON_TYPE(doc, '$.id') = 'text' AND LENGTH(CAST(JSON_EXTRACT(doc, '$.id') AS BLOB)) <= 20
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
            JSON_TYPE(doc, '$.user') = 'object' AND JSON_TYPE(doc, '$.user.id') = 'text'
                AND JSON_EXTRACT(doc, '$.user.id') = JSON_EXTRACT(doc, '$.id')
        )) THEN JSON_EXTRACT(doc, '$.id') END AS id
    FROM relation
    WHERE JSON_TYPE(doc, '$.type') IS NOT 'integer' OR JSON_EXTRACT(doc, '$.type') = 2
        OR COALESCE(JSON_TYPE(doc, '$.user_ignored'), 'false') <> 'false'
)
SELECT 'owner' AS kind, account AS id FROM verified
UNION ALL SELECT CASE WHEN id IS NOT NULL THEN 'blocked' ELSE 'invalid' END, id FROM candidates
LIMIT 1026;

-- Only project IDs and status bits from a cache belonging to the foreground account.
WITH me AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM meta WHERE k = 'me'
), verified AS (
    SELECT ?1 AS owner FROM me WHERE JSON_TYPE(doc, '$.id') = 'text'
        AND JSON_EXTRACT(doc, '$.id') = ?1 AND (SELECT COUNT(*) FROM me) = 1
), records AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM relationships WHERE EXISTS (SELECT 1 FROM verified)
), identities AS (
    SELECT doc, JSON_EXTRACT(doc, '$.id') AS id FROM records WHERE JSON_TYPE(doc, '$.id') = 'text'
), counted AS (
    SELECT id, doc, COUNT(*) OVER (PARTITION BY id) AS copies FROM identities
    WHERE id <> ?1 AND LENGTH(id) BETWEEN 17 AND 20
        AND id NOT GLOB '*[^0-9]*' AND SUBSTR(id, 1, 1) <> '0'
), statuses AS (
    SELECT id, (CASE WHEN JSON_EXTRACT(doc, '$.type') = 2 THEN 1 ELSE 0 END)
             + (CASE WHEN JSON_TYPE(doc, '$.user_ignored') = 'true' THEN 2 ELSE 0 END) AS flags
    FROM counted WHERE copies = 1 AND JSON_TYPE(doc, '$.type') = 'integer'
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
            JSON_TYPE(doc, '$.user') = 'object' AND JSON_TYPE(doc, '$.user.id') = 'text'
                AND JSON_EXTRACT(doc, '$.user.id') = id
        ))
)
SELECT owner AS id, 0 AS flags FROM verified
UNION ALL SELECT id, flags FROM statuses WHERE flags > 0
LIMIT 4098;

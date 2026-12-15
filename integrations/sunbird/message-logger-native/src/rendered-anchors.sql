, policy_request(value) AS (VALUES (?8)), batch_document AS (
    SELECT CASE WHEN TYPEOF(?4) = 'text' AND LENGTH(CAST(?4 AS BLOB)) BETWEEN 2 AND 320
        AND JSON_VALID(?4) THEN ?4 END AS doc
), batch_ids AS (
    SELECT key AS ordinal, value AS id, type
    FROM batch_document, JSON_EACH(CASE WHEN JSON_TYPE(doc) = 'array'
        AND JSON_ARRAY_LENGTH(doc) BETWEEN 0 AND 12 THEN doc END)
), batch_request AS (
    SELECT 1 FROM batch_document
    WHERE JSON_TYPE(doc) = 'array' AND JSON_ARRAY_LENGTH(doc) BETWEEN 0 AND 12
        AND TYPEOF(?5) = 'text' AND ?5 IN ('0', '1')
        AND TYPEOF(?6) = 'text' AND ?6 IN ('0', '1')
        AND TYPEOF(?7) = 'text' AND ?7 IN ('0', '1')
        AND TYPEOF(?9) = 'text' AND ?9 IN ('0', '1')
        AND NOT EXISTS (
            SELECT 1 FROM batch_ids
            WHERE type <> 'text' OR LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20
                OR INSTR(CAST(id AS BLOB), X'00') <> 0 OR id GLOB '*[^0-9]*' OR id GLOB '0*'
                OR (LENGTH(id) = 20 AND id > '18446744073709551615')
        )
        AND NOT EXISTS (SELECT 1 FROM batch_ids GROUP BY id HAVING COUNT(*) > 1)
), targets AS (
    SELECT id, NULL AS expected_author, ?5 AS ignore_bots, ?6 AS ignore_self,
        ?7 AS check_mentions, ?9 AS check_media, ordinal
    FROM batch_ids WHERE EXISTS (SELECT 1 FROM capture_scope) AND EXISTS (SELECT 1 FROM batch_request)
)

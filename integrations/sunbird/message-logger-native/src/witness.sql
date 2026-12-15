, policy_request(value) AS (VALUES (?7)), message_inputs(id) AS (
    VALUES (?4), (?5)
), targets AS (
    SELECT ?4 AS id, ?5 AS expected_author, '0' AS ignore_bots, '0' AS ignore_self,
        ?6 AS check_mentions, ?8 AS check_media, 0 AS ordinal
    FROM capture_scope WHERE NOT EXISTS (
        SELECT 1 FROM message_inputs
        WHERE TYPEOF(id) <> 'text' OR LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20
            OR INSTR(CAST(id AS BLOB), X'00') <> 0 OR id GLOB '*[^0-9]*' OR id GLOB '0*'
            OR (LENGTH(id) = 20 AND id > '18446744073709551615')
    )
        AND TYPEOF(?6) = 'text' AND ?6 IN ('0', '1')
        AND TYPEOF(?8) = 'text' AND ?8 IN ('0', '1')
        AND NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'authors' AND id = ?5)
        AND (EXISTS (SELECT 1 FROM allow_all_authors)
            OR EXISTS (SELECT 1 FROM policy_ids WHERE list = 'allowedAuthors' AND id = ?5))
        AND (?3 <> '' OR ?5 = ?1 OR EXISTS (SELECT 1 FROM private_recipients WHERE id = ?5))
)

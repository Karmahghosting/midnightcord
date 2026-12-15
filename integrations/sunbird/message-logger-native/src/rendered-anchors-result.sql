SELECT id, author, edited, content, mention FROM (
    SELECT 0 AS position,
        CASE WHEN NOT EXISTS (SELECT 1 FROM capture_scope) THEN 'unverified'
            WHEN NOT EXISTS (SELECT 1 FROM batch_request) THEN 'invalid'
            ELSE 'verified' END AS id,
        NULL AS author, NULL AS edited, NULL AS content, NULL AS mention
    UNION ALL
    SELECT ordinal + 1, id, author, edited, content, mention FROM verified
) ORDER BY position

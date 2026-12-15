SELECT id, author, edited, content, mention, media FROM (
    SELECT 0 AS position,
        CASE WHEN NOT EXISTS (SELECT 1 FROM capture_scope) THEN 'unverified'
            WHEN NOT EXISTS (SELECT 1 FROM batch_request) THEN 'invalid'
            ELSE 'verified' END AS id,
        NULL AS author, NULL AS edited, NULL AS content, NULL AS mention, NULL AS media
    UNION ALL
    SELECT ordinal + 1, verified.id, author, edited, content, mention, media
    FROM verified LEFT JOIN media_evidence ON media_evidence.id = verified.id
) ORDER BY position

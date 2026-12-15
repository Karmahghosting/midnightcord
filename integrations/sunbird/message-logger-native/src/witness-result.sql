SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM targets) THEN 'unverified'
        WHEN NOT EXISTS (SELECT 1 FROM candidate_counts WHERE matches <> 0) THEN 'absent'
        WHEN EXISTS (SELECT 1 FROM verified) THEN 'verified'
        ELSE 'invalid' END AS state,
    (SELECT author FROM verified) AS author,
    (SELECT edited FROM verified) AS edited,
    (SELECT content FROM verified) AS content,
    (SELECT mention FROM verified) AS mention,
    (SELECT media FROM media_evidence) AS media

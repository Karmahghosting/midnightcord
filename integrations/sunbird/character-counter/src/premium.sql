WITH profile AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM meta WHERE k = 'me'
)
SELECT JSON_EXTRACT(doc, '$.premium_type') FROM profile
WHERE CASE JSON_TYPE(doc, '$.id')
    WHEN 'text' THEN JSON_EXTRACT(doc, '$.id')
    -- Preserve the exact decimal digits, even for an unsigned ID above SQLite's i64.
    WHEN 'integer' THEN doc -> '$.id'
END = ?1 AND JSON_TYPE(doc, '$.premium_type') = 'integer'
LIMIT 2

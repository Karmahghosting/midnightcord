), picked AS (
    SELECT active.guild, CASE
        WHEN LENGTH(CAST(channels.v AS BLOB)) <= 262144 AND JSON_VALID(CAST(channels.v AS TEXT))
        THEN CAST(channels.v AS TEXT)
    END AS doc
    FROM active
    LEFT JOIN channels ON channels.k = SUBSTR('00000000000000000000' || active.guild, -20)
        || ':' || SUBSTR('00000000000000000000' || ?3, -20)
)
SELECT guild, CASE WHEN guild IS NOT NULL
    AND JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?3
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (2, 13)
    AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = guild))
    AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
    THEN 1 ELSE 0 END AS selected_is_voice
FROM picked

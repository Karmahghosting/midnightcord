), shown AS (
    SELECT active.guild, CASE
        WHEN LENGTH(CAST(channels.v AS BLOB)) <= 262144 AND JSON_VALID(CAST(channels.v AS TEXT))
        THEN CAST(channels.v AS TEXT) END AS doc
    FROM active
    LEFT JOIN channels ON channels.k = SUBSTR('00000000000000000000' || active.guild, -20)
        || ':' || SUBSTR('00000000000000000000' || ?2, -20)
)
SELECT CASE WHEN JSON_EXTRACT(doc, '$.type') = 0
    AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false' THEN guild END AS guild
FROM shown

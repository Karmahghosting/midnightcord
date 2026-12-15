
, authors AS (
    SELECT id, guild, json_extract(doc, '$.author.id') AS author
    FROM sources
    WHERE json_extract(doc, '$.id') = id
        AND json_extract(doc, '$.channel_id') = ?2
        AND length(guild) BETWEEN 17 AND 20
        AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
        AND json_type(doc, '$.type') = 'integer' AND json_extract(doc, '$.type') IN (0, 19)
        AND coalesce(json_type(doc, '$.author.bot'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.author.system'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.webhook_id'), 'null') = 'null'
        AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND coalesce(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.ephemeral'), 'null') IN ('null', 'false')
        AND coalesce(json_extract(doc, '$.state'), 'SENT') = 'SENT'
        AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
            AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 49352) = 0))
        AND json_type(doc, '$.author.id') = 'text'
        AND length(author) BETWEEN 17 AND 20 AND author GLOB '[1-9]*' AND author NOT GLOB '*[^0-9]*'
        AND (length(author) < 20 OR author <= '18446744073709551615')
), memberships AS (
    SELECT id, guild, author,
        CASE WHEN length(members.v) <= 262144 AND json_valid(CAST(members.v AS TEXT))
            THEN CAST(members.v AS TEXT) END AS doc
    FROM authors
    LEFT JOIN members ON members.k = substr('00000000000000000000' || guild, -20)
        || ':' || substr('00000000000000000000' || author, -20)
)
SELECT id, guild, author, CASE
    WHEN (json_extract(doc, '$.user_id') = author OR json_extract(doc, '$.user.id') = author)
        AND coalesce(json_extract(doc, '$.user_id'), author) = author
        AND coalesce(json_extract(doc, '$.user.id'), author) = author
        AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
        AND json_type(doc, '$.communication_disabled_until') = 'text'
        AND length(json_extract(doc, '$.communication_disabled_until')) BETWEEN 20 AND 35
    THEN json_extract(doc, '$.communication_disabled_until') ELSE ''
END
FROM memberships;

, replies AS (
    SELECT id, guild, doc, json_extract(doc, '$.message_reference.message_id') AS target
    FROM sources
    WHERE json_extract(doc, '$.id') = id
        AND json_extract(doc, '$.channel_id') = ?2
        AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
        AND json_type(doc, '$.type') = 'integer' AND json_extract(doc, '$.type') = 19
        AND json_type(doc, '$.message_reference') = 'object'
        AND (json_type(doc, '$.message_reference.type') IS NULL OR (json_type(doc, '$.message_reference.type') = 'integer'
            AND json_extract(doc, '$.message_reference.type') = 0))
        AND json_extract(doc, '$.message_reference.channel_id') = ?2
        AND coalesce(json_extract(doc, '$.message_reference.guild_id'), guild) = guild
        AND json_type(doc, '$.message_reference.message_id') = 'text'
        AND (json_type(doc, '$.referenced_message') IS NULL OR json_type(doc, '$.referenced_message') = 'object')
        AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND coalesce(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
            AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 49352) = 0))
), parents AS (
    SELECT id, guild, target, json_extract(doc, '$.timestamp') AS reply_time,
        CASE WHEN parent.k IS NULL THEN json_extract(doc, '$.referenced_message')
            WHEN length(parent.v) <= 262144 AND json_valid(CAST(parent.v AS TEXT)) THEN CAST(parent.v AS TEXT)
        END AS original
    FROM replies LEFT JOIN messages AS parent ON parent.k =
        substr('00000000000000000000' || ?2, -20) || ':' || substr('00000000000000000000' || target, -20)
    WHERE id <> target AND length(target) BETWEEN 17 AND 20
        AND target GLOB '[1-9]*' AND target NOT GLOB '*[^0-9]*'
        AND (length(target) < 20 OR target <= '18446744073709551615')
        AND json_type(doc, '$.timestamp') = 'text'
        AND (json_type(doc, '$.referenced_message') IS NULL OR (
            json_extract(doc, '$.referenced_message.id') = target
            AND json_extract(doc, '$.referenced_message.channel_id') = ?2
            AND coalesce(json_extract(doc, '$.referenced_message.guild_id'), guild) = guild))
)
SELECT id, reply_time, json_extract(original, '$.timestamp')
FROM parents
WHERE json_extract(original, '$.id') = target
    AND json_extract(original, '$.channel_id') = ?2
    AND coalesce(json_extract(original, '$.guild_id'), guild) = guild
    AND json_type(original, '$.type') = 'integer' AND json_extract(original, '$.type') IN (0, 19)
    AND coalesce(json_type(original, '$.deleted'), 'null') IN ('null', 'false')
    AND coalesce(json_type(original, '$.deleted_at'), 'null') = 'null'
    AND coalesce(json_type(original, '$.redacted'), 'null') IN ('null', 'false')
    AND coalesce(json_type(original, '$.hidden'), 'null') IN ('null', 'false')
    AND (json_type(original, '$.flags') IS NULL OR (json_type(original, '$.flags') = 'integer'
        AND json_extract(original, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(original, '$.flags') & 49352) = 0))
    AND length(reply_time) BETWEEN 20 AND 35
    AND json_type(original, '$.timestamp') = 'text'
    AND length(json_extract(original, '$.timestamp')) BETWEEN 20 AND 35;

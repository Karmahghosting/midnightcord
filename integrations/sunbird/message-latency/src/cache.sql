WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN length(v) <= 65536 AND json_valid(CAST(v AS TEXT))
        THEN json_extract(CAST(v AS TEXT), '$.id') END = ?1
), channels_at_key AS (
    SELECT ltrim(substr(k, 1, 20), '0') AS guild,
        CASE WHEN length(v) <= 262144 AND json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels WHERE EXISTS (SELECT 1 FROM owner)
        AND length(k) = 41 AND substr(k, 21, 1) = ':'
        AND substr(k, 22) = substr('00000000000000000000' || ?2, -20)
        AND substr(k, 1, 20) NOT GLOB '*[^0-9]*'
    LIMIT 2
), scope AS (
    SELECT guild FROM channels_at_key WHERE (SELECT COUNT(*) FROM channels_at_key) = 1
        AND json_extract(doc, '$.id') = ?2 AND json_type(doc, '$.type') = 'integer'
        AND ((guild = '' AND ?3 = '' AND json_extract(doc, '$.guild_id') IS NULL AND json_extract(doc, '$.type') IN (1, 3))
            OR (guild <> '' AND (?3 = '' OR guild = ?3) AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
                AND json_extract(doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)))
        AND coalesce(json_type(doc, '$.nsfw'), 'false') = 'false'
        AND coalesce(json_type(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND coalesce(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
            AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 131072) = 0))
), wanted AS (
    SELECT DISTINCT value AS id FROM json_each(?4) WHERE type = 'text'
        AND length(value) BETWEEN 17 AND 20 AND value GLOB '[1-9]*' AND value NOT GLOB '*[^0-9]*'
        AND (length(value) < 20 OR value <= '18446744073709551615')
    LIMIT 64
), sources AS (
    SELECT id, guild, CASE WHEN length(messages.v) <= 262144 AND json_valid(CAST(messages.v AS TEXT))
        THEN CAST(messages.v AS TEXT) END AS doc
    FROM scope CROSS JOIN wanted JOIN messages ON messages.k = substr('00000000000000000000' || ?2, -20)
        || ':' || substr('00000000000000000000' || id, -20)
)
SELECT id, CAST(json_extract(doc, '$.nonce') AS TEXT), json_extract(doc, '$.author.id')
FROM sources WHERE json_extract(doc, '$.id') = id AND json_extract(doc, '$.channel_id') = ?2
    AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
    AND json_type(doc, '$.type') = 'integer' AND json_extract(doc, '$.type') IN (0, 19)
    AND json_type(doc, '$.nonce') IN ('text', 'integer') AND length(CAST(json_extract(doc, '$.nonce') AS TEXT)) BETWEEN 17 AND 20
    AND json_type(doc, '$.author.id') = 'text' AND length(json_extract(doc, '$.author.id')) BETWEEN 17 AND 20
    AND coalesce(json_type(doc, '$.author.bot'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.author.system'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.webhook_id'), 'null') = 'null'
    AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
    AND coalesce(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
        AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 49352) = 0));

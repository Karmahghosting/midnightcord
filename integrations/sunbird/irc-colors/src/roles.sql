, authors AS (
    SELECT DISTINCT author, guild FROM visible WHERE guild <> ''
), member_docs AS MATERIALIZED (
    SELECT author, guild, CASE WHEN length(members.v) <= 262144 AND json_valid(CAST(members.v AS TEXT))
        THEN CAST(members.v AS TEXT) END AS doc
    FROM authors JOIN members ON members.k = substr('00000000000000000000' || guild, -20)
        || ':' || substr('00000000000000000000' || author, -20)
), assignments AS MATERIALIZED (
    SELECT author, json_extract(doc, '$.roles') AS roles FROM member_docs
    WHERE coalesce(json_extract(doc, '$.user_id'), json_extract(doc, '$.user.id')) = author
        AND coalesce(json_extract(doc, '$.user.id'), author) = author
        AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
        AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND json_type(doc, '$.roles') = 'array' AND json_array_length(doc, '$.roles') <= 512
), guild_doc AS MATERIALIZED (
    SELECT guild, CASE WHEN length(guilds.v) <= 1048576 AND json_valid(CAST(guilds.v AS TEXT))
        THEN CAST(guilds.v AS TEXT) END AS doc
    FROM scope JOIN guilds ON guilds.k = substr('00000000000000000000' || guild, -20)
    WHERE guild <> '' AND EXISTS (SELECT 1 FROM assignments WHERE json_array_length(roles) > 0)
), directory AS (
    SELECT CASE WHEN json_type(doc, '$.roles') IN ('array', 'object') THEN json_extract(doc, '$.roles')
        WHEN json_type(doc, '$.properties.roles') IN ('array', 'object') THEN json_extract(doc, '$.properties.roles')
        END AS roles
    FROM guild_doc WHERE coalesce(json_extract(doc, '$.properties.id'), json_extract(doc, '$.id')) = guild
        AND coalesce(json_extract(doc, '$.id'), guild) = guild
        AND coalesce(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
), role_docs AS MATERIALIZED (
    SELECT CASE WHEN item.type = 'object' THEN item.value END AS role
    FROM directory CROSS JOIN json_each(directory.roles) AS item LIMIT 513
), uncolored AS MATERIALIZED (
    SELECT json_extract(role, '$.id') AS id FROM role_docs
    WHERE json_type(role, '$.id') = 'text' AND (SELECT count(*) FROM role_docs) <= 512
    GROUP BY id HAVING count(*) = 1 AND (
        (coalesce(json_type(role, '$.colors'), 'null') = 'null'
            AND json_type(role, '$.color') = 'integer' AND json_extract(role, '$.color') = 0)
        OR (json_type(role, '$.colors') = 'object'
            AND json_type(role, '$.colors.primary_color') = 'integer' AND json_extract(role, '$.colors.primary_color') = 0
            AND coalesce(json_extract(role, '$.colors.secondary_color'), 0) = 0
            AND coalesce(json_extract(role, '$.colors.tertiary_color'), 0) = 0
            AND coalesce(json_extract(role, '$.color'), 0) = 0)
    )
), eligible AS (
    SELECT author FROM assignments
    WHERE NOT EXISTS (
        SELECT 1 FROM json_each(assignments.roles) AS item LEFT JOIN uncolored ON uncolored.id = item.value
        WHERE item.type <> 'text' OR length(item.value) NOT BETWEEN 17 AND 20
            OR item.value GLOB '*[^0-9]*' OR substr(item.value, 1, 1) = '0' OR uncolored.id IS NULL
    )
)
SELECT id, author, CASE WHEN guild = '' THEN 0 WHEN author IN (SELECT author FROM eligible) THEN 2 ELSE 1 END
FROM visible;

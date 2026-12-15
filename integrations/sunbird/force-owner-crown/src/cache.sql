
, guild_records AS (
    SELECT scope.guild, CASE WHEN length(guilds.v) <= 1048576 AND json_valid(CAST(guilds.v AS TEXT))
        THEN CAST(guilds.v AS TEXT) END AS doc
    FROM scope JOIN guilds ON guilds.k IN (scope.guild, substr('00000000000000000000' || scope.guild, -20))
    WHERE length(scope.guild) BETWEEN 17 AND 20
        AND (length(scope.guild) < 20 OR scope.guild <= '18446744073709551615')
), possible_owners AS (
    SELECT guild, coalesce(json_extract(doc, '$.properties.owner_id'), json_extract(doc, '$.owner_id')) AS owner
    FROM guild_records
    WHERE coalesce(json_extract(doc, '$.properties.id'), json_extract(doc, '$.id')) = guild
        AND coalesce(json_extract(doc, '$.properties.id'), guild) = guild
        AND coalesce(json_extract(doc, '$.id'), guild) = guild
        AND coalesce(json_type(doc, '$.properties.owner_id'), json_type(doc, '$.owner_id')) = 'text'
        AND coalesce(json_extract(doc, '$.properties.owner_id'), owner) = owner
        AND coalesce(json_extract(doc, '$.owner_id'), owner) = owner
        AND coalesce(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.properties.unavailable'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND coalesce(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
), owners AS (
    SELECT guild, min(owner) AS owner FROM possible_owners
    WHERE length(owner) BETWEEN 17 AND 20 AND owner GLOB '[1-9]*' AND owner NOT GLOB '*[^0-9]*'
        AND instr(CAST(owner AS BLOB), X'00') = 0 AND (length(owner) < 20 OR owner <= '18446744073709551615')
    GROUP BY guild
    HAVING count(DISTINCT owner) = 1 AND count(*) = (SELECT count(*) FROM guild_records)
)
SELECT id FROM sources JOIN owners USING (guild)
WHERE json_extract(doc, '$.id') = id
    AND json_extract(doc, '$.channel_id') = ?2
    AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
    AND json_extract(doc, '$.author.id') = owner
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
    AND coalesce(json_extract(doc, '$.state'), '') <> 'SEND_FAILED'
    AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
        AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 49352) = 0));

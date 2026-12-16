WITH active_account AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE
        WHEN length(v) <= 65536 AND json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) = ?1
        ELSE 0 END
), requested(id) AS (
    VALUES (?3), (?4), (?5)
), people AS (
    SELECT DISTINCT id, substr('00000000000000000000' || id, -20) AS key
    FROM requested WHERE id <> '' AND EXISTS (SELECT 1 FROM active_account)
), documents AS (
    SELECT id,
        CASE WHEN length(m.v) <= 16384 AND json_valid(CAST(m.v AS TEXT)) THEN CAST(m.v AS TEXT) END AS member,
        CASE WHEN length(u.v) <= 16384 AND json_valid(CAST(u.v AS TEXT)) THEN CAST(u.v AS TEXT) END AS user
    FROM people
    LEFT JOIN members AS m ON ?2 <> '' AND m.k = substr('00000000000000000000' || ?2, -20) || ':' || people.key
    LEFT JOIN users AS u ON u.k = people.key
)
SELECT id,
    CASE WHEN json_type(member, '$.avatar') = 'text'
        AND length(json_extract(member, '$.avatar')) IN (32, 34)
        AND CAST(COALESCE(json_extract(member, '$.user_id'), json_extract(member, '$.user.id')) AS TEXT) = id
        AND (json_type(member, '$.user') IS NULL OR CAST(json_extract(member, '$.user.id') AS TEXT) = id)
        AND (json_type(member, '$.guild_id') IS NULL OR CAST(json_extract(member, '$.guild_id') AS TEXT) = ?2)
        AND COALESCE(json_type(member, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(member, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(member, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(member, '$.unavailable'), 'null') IN ('null', 'false')
        THEN json_extract(member, '$.avatar') END,
    CASE WHEN json_type(user, '$.avatar') = 'text'
        AND length(json_extract(user, '$.avatar')) IN (32, 34)
        AND CAST(json_extract(user, '$.id') AS TEXT) = id
        AND COALESCE(json_type(user, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(user, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(user, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(user, '$.unavailable'), 'null') IN ('null', 'false')
        THEN json_extract(user, '$.avatar') END
FROM documents;

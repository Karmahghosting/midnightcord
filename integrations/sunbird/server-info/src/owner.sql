WITH guild AS (
    SELECT CASE WHEN length(v) <= 1048576 AND json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE k IN (?1, ?3) ORDER BY k <> ?1 LIMIT 1
), membership AS (
    SELECT k, CASE WHEN length(v) <= 16384 AND json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM members WHERE k IN (?1 || ':' || substr('00000000000000000000' || ?2, -20),
        ?1 || ':' || substr('00000000000000000000' || ?4, -20))
), members_in_guild AS (
    SELECT substr(k, 22) AS id, doc FROM membership
    WHERE CAST(COALESCE(json_extract(doc, '$.user_id'), json_extract(doc, '$.user.id')) AS TEXT) = ltrim(substr(k, 22), '0')
        AND (json_extract(doc, '$.user') IS NULL OR CAST(json_extract(doc, '$.user.id') AS TEXT) = ltrim(substr(k, 22), '0'))
        AND (json_extract(doc, '$.guild_id') IS NULL OR CAST(json_extract(doc, '$.guild_id') AS TEXT) = ?3)
        AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
), verified AS (
    SELECT 1 FROM guild WHERE CAST(COALESCE(json_extract(doc, '$.properties.id'), json_extract(doc, '$.id')) AS TEXT) = ?3
        AND (json_type(doc, '$.id') IS NULL OR CAST(json_extract(doc, '$.id') AS TEXT) = ?3)
        AND CAST(COALESCE(json_extract(doc, '$.properties.owner_id'), json_extract(doc, '$.owner_id')) AS TEXT) = ?4
        AND (json_type(doc, '$.owner_id') IS NULL OR CAST(json_extract(doc, '$.owner_id') AS TEXT) = ?4)
        AND COALESCE(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN length(v) <= 65536 AND json_valid(CAST(v AS TEXT))
            THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?2)
        AND EXISTS (SELECT 1 FROM members_in_guild WHERE id = substr('00000000000000000000' || ?2, -20))
), user_doc AS (
    SELECT CASE WHEN length(v) <= 16384 AND json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM users WHERE k = substr('00000000000000000000' || ?4, -20) AND EXISTS (SELECT 1 FROM verified)
), profile AS (
    SELECT doc FROM user_doc WHERE CAST(json_extract(doc, '$.id') AS TEXT) = ?4
        AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
)
SELECT CASE WHEN json_type(member.doc, '$.nick') = 'text' THEN substr(json_extract(member.doc, '$.nick'), 1, 100) END,
    CASE WHEN json_type(profile.doc, '$.global_name') = 'text' THEN substr(json_extract(profile.doc, '$.global_name'), 1, 100) END,
    CASE WHEN json_type(profile.doc, '$.username') = 'text' THEN substr(json_extract(profile.doc, '$.username'), 1, 100) END,
    CASE WHEN json_type(member.doc, '$.avatar') = 'text' AND length(json_extract(member.doc, '$.avatar')) IN (32, 34)
        THEN json_extract(member.doc, '$.avatar') END,
    CASE WHEN json_type(profile.doc, '$.avatar') = 'text' AND length(json_extract(profile.doc, '$.avatar')) IN (32, 34)
        THEN json_extract(profile.doc, '$.avatar') END
FROM verified LEFT JOIN members_in_guild AS member ON member.id = substr('00000000000000000000' || ?4, -20)
LEFT JOIN profile ON 1;


SELECT id, json_extract(doc, '$.content') FROM sources
WHERE json_extract(doc, '$.id') = id
    AND json_extract(doc, '$.channel_id') = ?2
    AND coalesce(json_extract(doc, '$.guild_id'), guild) = guild
    AND json_type(doc, '$.type') = 'integer' AND json_extract(doc, '$.type') IN (0, 19)
    AND json_type(doc, '$.content') = 'text'
    AND length(CAST(json_extract(doc, '$.content') AS BLOB)) BETWEEN 1 AND 24000
    AND instr(CAST(json_extract(doc, '$.content') AS BLOB), X'00') = 0
    AND coalesce(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.deleted_at'), 'null') = 'null'
    AND coalesce(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.hidden'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND coalesce(json_type(doc, '$.ephemeral'), 'null') IN ('null', 'false')
    AND coalesce(json_extract(doc, '$.state'), '') <> 'SEND_FAILED'
    AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
        AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 49352) = 0));

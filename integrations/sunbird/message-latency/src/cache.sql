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

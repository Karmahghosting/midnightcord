-- SPDX-License-Identifier: GPL-3.0-or-later
-- Only the bitmask leaves the verified row. Filenames and preview URLs are
-- inspected for visibility and shape and are never projected to the plugin.
, inventories AS MATERIALIZED (
    SELECT id, media_doc AS doc, CASE WHEN JSON_TYPE(media_doc, '$.attachments') = 'array'
            THEN JSON_ARRAY_LENGTH(media_doc, '$.attachments') END AS attachment_count,
        CASE WHEN JSON_TYPE(media_doc, '$.embeds') = 'array'
            THEN JSON_ARRAY_LENGTH(media_doc, '$.embeds') END AS embed_count,
        (COALESCE(JSON_EXTRACT(media_doc, '$.flags'), 0) & 4) = 0 AS show_embeds
    FROM verified WHERE check_media = '1'
), parts AS (
    SELECT inventories.id, 'attachment' AS kind, CASE WHEN part.type = 'object' THEN part.value END AS item
    FROM inventories CROSS JOIN JSON_EACH(CASE WHEN attachment_count BETWEEN 1 AND 10
        THEN JSON_EXTRACT(doc, '$.attachments') END) AS part
    UNION ALL
    SELECT inventories.id, 'embed', CASE WHEN part.type = 'object' THEN part.value END
    FROM inventories CROSS JOIN JSON_EACH(CASE WHEN show_embeds AND embed_count BETWEEN 1 AND 10
        THEN JSON_EXTRACT(doc, '$.embeds') END) AS part
), counted_parts AS (
    SELECT *, JSON_EXTRACT(item, '$.id') AS part_id,
        COUNT(*) OVER (PARTITION BY id, kind, JSON_EXTRACT(item, '$.id')) AS copies
    FROM parts
), visible_parts AS MATERIALIZED (
    SELECT id, kind, item FROM counted_parts WHERE item IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(item) GROUP BY key HAVING COUNT(*) > 1)
        AND COALESCE(JSON_TYPE(item, '$.is_spoiler'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.spoiler'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.expired'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.ephemeral'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(item, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(item, '$.expired_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(item, '$.expires_at'), 'null') = 'null'
        AND (CASE kind WHEN 'attachment' THEN
            copies = 1 AND JSON_TYPE(item, '$.id') = 'text'
                AND LENGTH(CAST(part_id AS BLOB)) BETWEEN 17 AND 20 AND INSTR(CAST(part_id AS BLOB), X'00') = 0
                AND part_id NOT GLOB '*[^0-9]*' AND part_id NOT GLOB '0*'
                AND (LENGTH(part_id) < 20 OR part_id <= '18446744073709551615')
                AND JSON_TYPE(item, '$.filename') = 'text'
                AND LENGTH(CAST(JSON_EXTRACT(item, '$.filename') AS BLOB)) BETWEEN 1 AND 300
                AND UPPER(SUBSTR(JSON_EXTRACT(item, '$.filename'), 1, 8)) <> 'SPOILER_'
                AND INSTR(JSON_EXTRACT(item, '$.filename'), '/') = 0
                AND INSTR(JSON_EXTRACT(item, '$.filename'), CHAR(92)) = 0
                AND INSTR(JSON_EXTRACT(item, '$.filename'), '%') = 0
                AND INSTR(CAST(JSON_EXTRACT(item, '$.filename') AS BLOB), X'00') = 0
                AND JSON_EXTRACT(item, '$.filename') NOT GLOB ('*[' || CHAR(1) || '-' || CHAR(31) || CHAR(127) || ']*')
                AND COALESCE(JSON_TYPE(item, '$.is_thumbnail'), 'null') IN ('null', 'false')
                AND (JSON_TYPE(item, '$.flags') IS NULL OR (JSON_TYPE(item, '$.flags') = 'integer'
                    AND JSON_EXTRACT(item, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(item, '$.flags') & 218) = 0))
            WHEN 'embed' THEN JSON_EXTRACT(item, '$.type') IN ('rich', 'image', 'video', 'gifv', 'article', 'link')
        END)
), preview_fields(bit, field) AS (
    VALUES (2, '$.image'), (2, '$.thumbnail'), (4, '$.video')
), media_bits AS (
    SELECT id, 1 AS base,
        CASE WHEN JSON_TYPE(item, '$.content_type') = 'text'
            AND LOWER(JSON_EXTRACT(item, '$.content_type')) LIKE 'image/_%' THEN 2 ELSE 0 END AS image,
        CASE WHEN JSON_TYPE(item, '$.content_type') = 'text'
            AND LOWER(JSON_EXTRACT(item, '$.content_type')) LIKE 'video/_%' THEN 4 ELSE 0 END AS video
    FROM visible_parts WHERE kind = 'attachment'
    UNION ALL SELECT id, 8, 0, 0 FROM visible_parts WHERE kind = 'embed'
    UNION ALL
    SELECT id, 8, bit & 2, bit & 4 FROM visible_parts CROSS JOIN preview_fields
    WHERE kind = 'embed' AND JSON_TYPE(item, field) = 'object'
        AND JSON_TYPE(item, field || '.url') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(item, field || '.url') AS BLOB)) BETWEEN 1 AND 2048
        AND INSTR(CAST(JSON_EXTRACT(item, field || '.url') AS BLOB), X'00') = 0
        AND (SELECT COUNT(*) FROM JSON_EACH(item, field) WHERE key = 'url') = 1
), media_by_message AS (
    SELECT id, MAX(base & 1) | MAX(base & 8) | MAX(image) | MAX(video) AS mask
    FROM media_bits GROUP BY id
), media_evidence AS (
    SELECT inventories.id, CASE WHEN attachment_count = 0 AND embed_count = 0 THEN 0
        ELSE media_by_message.mask END AS media
    FROM inventories LEFT JOIN media_by_message ON media_by_message.id = inventories.id
)

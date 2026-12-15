-- SPDX-License-Identifier: GPL-3.0-or-later
SELECT guild FROM sources
WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
    AND JSON_TYPE(doc, '$.channel_id') = 'text' AND JSON_EXTRACT(doc, '$.channel_id') = ?2
    AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        OR (guild <> '' AND JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = guild))
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.tombstone'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.tombstoned'), 'null') IN ('null', 'false')
    AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 189128) = 0))
LIMIT 2

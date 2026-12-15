-- SPDX-License-Identifier: GPL-3.0-or-later
-- Bound account policy. Room and category scope are checked before message lookup.
, policy_document AS (
    SELECT CASE WHEN TYPEOF(value) = 'text' AND LENGTH(CAST(value AS BLOB)) <= 4096
        AND JSON_VALID(value) THEN value END AS doc
    FROM policy_request
), policy_shape AS MATERIALIZED (
    SELECT doc FROM policy_document
    WHERE JSON_TYPE(doc) = 'object'
        AND (SELECT COUNT(*) FROM JSON_EACH(doc)) = 6
        AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc) GROUP BY key HAVING COUNT(*) > 1)
        AND JSON_TYPE(doc, '$.version') = 'integer' AND JSON_EXTRACT(doc, '$.version') = 1
        AND JSON_TYPE(doc, '$.accountId') = 'text' AND JSON_EXTRACT(doc, '$.accountId') = ?1
        AND (SELECT COUNT(*) FROM JSON_EACH(doc)
            WHERE key IN ('authors', 'channels', 'guilds', 'allowedAuthors')
                AND CASE WHEN type = 'array' THEN JSON_ARRAY_LENGTH(value) ELSE -1 END BETWEEN 0 AND 40) = 4
), policy_ids AS MATERIALIZED (
    SELECT field.key AS list, entry.type AS kind, entry.value AS id
    FROM policy_shape CROSS JOIN JSON_EACH(doc) AS field
    CROSS JOIN JSON_EACH(CASE WHEN field.type = 'array' THEN field.value END) AS entry
), policy AS (
    SELECT 1 FROM policy_shape
    WHERE NOT EXISTS (
        SELECT 1 FROM policy_ids
        WHERE kind <> 'text' OR LENGTH(CAST(id AS BLOB)) NOT BETWEEN 17 AND 20
            OR INSTR(CAST(id AS BLOB), X'00') <> 0 OR id GLOB '*[^0-9]*' OR id GLOB '0*'
            OR (LENGTH(id) = 20 AND id > '18446744073709551615')
    )
    AND NOT EXISTS (SELECT 1 FROM policy_ids GROUP BY list, id HAVING COUNT(*) > 1)
), capture_parent AS (
    SELECT JSON_TYPE(doc, '$.parent_id') AS kind, JSON_EXTRACT(doc, '$.parent_id') AS id
    FROM visible_room
), capture_scope AS MATERIALIZED (
    SELECT 1 FROM scope CROSS JOIN policy CROSS JOIN capture_parent
    WHERE NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'guilds' AND id = ?3)
        AND NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'channels' AND id = ?2)
        AND (NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'channels')
            OR COALESCE(capture_parent.kind, 'null') = 'null'
            OR (capture_parent.kind = 'text' AND LENGTH(CAST(capture_parent.id AS BLOB)) BETWEEN 17 AND 20
                AND INSTR(CAST(capture_parent.id AS BLOB), X'00') = 0
                AND capture_parent.id NOT GLOB '*[^0-9]*' AND capture_parent.id NOT GLOB '0*'
                AND capture_parent.id <> ?2
                AND (LENGTH(capture_parent.id) < 20 OR capture_parent.id <= '18446744073709551615')
                AND NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'channels' AND id = capture_parent.id))
        )
), allow_all_authors AS (
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM policy_ids WHERE list = 'allowedAuthors')
        OR EXISTS (SELECT 1 FROM policy_ids WHERE list = 'allowedAuthors' AND (id = ?2 OR id = ?3))
)

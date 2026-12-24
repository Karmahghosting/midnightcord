, visible AS MATERIALIZED (
    SELECT wanted.id AS id, scope.guild AS guild, wanted.id AS author
    FROM scope CROSS JOIN wanted
    WHERE scope.guild <> '' AND scope.guild = ?3
)

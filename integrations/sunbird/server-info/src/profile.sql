WITH selected AS (
    SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE k IN (?1, ?3)
      AND EXISTS (
          SELECT 1 FROM meta WHERE k = 'me' AND
              CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?2
      )
    ORDER BY k <> ?1 LIMIT 1
), fields AS (
    SELECT k,
        COALESCE(json_extract(doc, '$.properties.name'), json_extract(doc, '$.name')) AS name,
        COALESCE(json_extract(doc, '$.properties.description'), json_extract(doc, '$.description')) AS description,
        COALESCE(json_extract(doc, '$.properties.owner_id'), json_extract(doc, '$.owner_id')) AS owner,
        COALESCE(json_extract(doc, '$.properties.preferred_locale'), json_extract(doc, '$.preferred_locale')) AS locale,
        COALESCE(json_extract(doc, '$.properties.verification_level'), json_extract(doc, '$.verification_level')) AS verification,
        COALESCE(json_extract(doc, '$.properties.premium_tier'), json_extract(doc, '$.premium_tier')) AS tier,
        COALESCE(json_extract(doc, '$.properties.premium_subscription_count'), json_extract(doc, '$.premium_subscription_count')) AS boosts,
        COALESCE(json_extract(doc, '$.properties.icon'), json_extract(doc, '$.icon')) AS icon,
        COALESCE(json_extract(doc, '$.properties.banner'), json_extract(doc, '$.banner')) AS banner,
        COALESCE(json_extract(doc, '$.joined_at'), json_extract(doc, '$.properties.joined_at')) AS joined,
        COALESCE(json_extract(doc, '$.properties.vanity_url_code'), json_extract(doc, '$.vanity_url_code')) AS vanity,
        CASE
            WHEN json_type(doc, '$.roles') IN ('array', 'object') THEN json_extract(doc, '$.roles')
            WHEN json_type(doc, '$.properties.roles') IN ('array', 'object') THEN json_extract(doc, '$.properties.roles')
        END AS roles
    FROM selected
), role_ids AS (
    SELECT CASE WHEN role.type = 'object' THEN
        CASE WHEN json_type(role.value, '$.id') IN ('integer', 'text')
            THEN CAST(json_extract(role.value, '$.id') AS TEXT) END
        END AS id
    FROM fields, json_each(fields.roles) AS role
    LIMIT 513
), role_total AS (
    SELECT CASE
        WHEN COUNT(*) BETWEEN 1 AND 512
            AND COUNT(*) FILTER (WHERE id = ?3) = 1
            AND COUNT(DISTINCT CASE
                WHEN LENGTH(id) BETWEEN 1 AND 20 AND id GLOB '[1-9]*' AND id NOT GLOB '*[^0-9]*'
                    AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
                THEN id END) = COUNT(*)
        THEN COUNT(*) - 1
        END AS count
    FROM role_ids
)
SELECT CASE WHEN typeof(name) = 'text' THEN substr(name, 1, 100) END,
    CASE WHEN typeof(description) = 'text' THEN substr(description, 1, 512) END,
    CASE WHEN typeof(owner) IN ('integer', 'text') THEN substr(CAST(owner AS TEXT), 1, 24) END,
    CASE WHEN typeof(locale) = 'text' THEN substr(locale, 1, 16) END,
    verification, tier, boosts,
    strftime('%Y-%m-%d', ((CAST(k AS INTEGER) >> 22) + 1420070400000) / 1000, 'unixepoch'),
    CASE WHEN typeof(icon) = 'text' AND length(icon) IN (32, 34) THEN icon END,
    CASE WHEN typeof(banner) = 'text' AND length(banner) IN (32, 34) THEN banner END,
    CASE WHEN typeof(joined) = 'text' AND length(joined) BETWEEN 20 AND 35
        AND substr(joined, 11, 1) = 'T'
        AND (substr(joined, -1) = 'Z' OR (substr(joined, -6, 1) IN ('+', '-') AND substr(joined, -3, 1) = ':'))
        AND date(substr(joined, 1, 10), '+0 days') = substr(joined, 1, 10)
        THEN strftime('%Y-%m-%d', joined) END,
    CASE WHEN typeof(vanity) = 'text' AND length(vanity) BETWEEN 1 AND 32 THEN vanity END,
    (SELECT count FROM role_total)
FROM fields

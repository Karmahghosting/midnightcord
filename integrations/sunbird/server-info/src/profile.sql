WITH selected AS (
    SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE k = ?1
), fields AS (
    SELECT k,
        COALESCE(json_extract(doc, '$.properties.name'), json_extract(doc, '$.name')) AS name,
        COALESCE(json_extract(doc, '$.properties.description'), json_extract(doc, '$.description')) AS description,
        COALESCE(json_extract(doc, '$.properties.owner_id'), json_extract(doc, '$.owner_id')) AS owner,
        COALESCE(json_extract(doc, '$.properties.preferred_locale'), json_extract(doc, '$.preferred_locale')) AS locale,
        COALESCE(json_extract(doc, '$.properties.verification_level'), json_extract(doc, '$.verification_level')) AS verification,
        COALESCE(json_extract(doc, '$.properties.premium_tier'), json_extract(doc, '$.premium_tier')) AS tier,
        COALESCE(json_extract(doc, '$.properties.premium_subscription_count'), json_extract(doc, '$.premium_subscription_count')) AS boosts
    FROM selected
)
SELECT CASE WHEN typeof(name) = 'text' THEN substr(name, 1, 100) END,
    CASE WHEN typeof(description) = 'text' THEN substr(description, 1, 512) END,
    CASE WHEN typeof(owner) IN ('integer', 'text') THEN substr(CAST(owner AS TEXT), 1, 24) END,
    CASE WHEN typeof(locale) = 'text' THEN substr(locale, 1, 16) END,
    verification, tier, boosts,
    strftime('%Y-%m-%d', ((CAST(k AS INTEGER) >> 22) + 1420070400000) / 1000, 'unixepoch')
FROM fields
WHERE EXISTS (
    SELECT 1 FROM meta WHERE k = 'me' AND
        CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?2
)

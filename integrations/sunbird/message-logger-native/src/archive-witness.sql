-- SPDX-License-Identifier: GPL-3.0-or-later
, archive_author_arguments AS (
    SELECT CASE WHEN typeof(?4) = 'text' AND length(cast(?4 AS BLOB)) <= 2048 AND json_valid(?4)
        THEN ?4 END AS doc
)
SELECT 1 FROM scope CROSS JOIN archive_author_arguments
WHERE json_type(doc) = 'array' AND json_array_length(doc) BETWEEN 1 AND 48
    AND NOT EXISTS (
        SELECT 1 FROM JSON_EACH(doc) AS author
        WHERE author.type <> 'text'
            OR length(cast(author.value AS BLOB)) NOT BETWEEN 17 AND 20
            OR instr(cast(author.value AS BLOB), X'00') <> 0 OR author.value GLOB '*[^0-9]*'
            OR author.value GLOB '0*' OR (length(author.value) = 20 AND author.value > '18446744073709551615')
            OR (?3 = '' AND author.value <> ?1
                AND NOT EXISTS (SELECT 1 FROM private_recipients WHERE id = author.value))
    );

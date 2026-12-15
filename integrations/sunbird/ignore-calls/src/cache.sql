-- SPDX-License-Identifier: GPL-3.0-or-later
WITH input_rooms(id) AS (
    SELECT value FROM JSON_EACH(?2) WHERE type = 'text'
)
SELECT id FROM input_rooms
WHERE EXISTS (
    /* PRIVATE_SCOPE */
    SELECT 1 FROM scope
    WHERE ?3 = '' OR EXISTS (SELECT 1 FROM private_recipients WHERE id = ?3)
)

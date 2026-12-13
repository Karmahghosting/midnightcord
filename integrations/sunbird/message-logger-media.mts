/* SPDX-License-Identifier: GPL-3.0-or-later */

import { safeProfileName } from "./save-profile-fields.mts";

export const messageLogMediaKinds = { attachment: 1, image: 2, video: 4, embed: 8 } as const;

export function messageLogMediaMask(value: unknown): number | undefined {
    if (value === 0) return 0;
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 15
        && (value & (messageLogMediaKinds.attachment | messageLogMediaKinds.embed)) !== 0) return value;
}

const maxAttachments = 10;
const maxSize = 10 * 1024 ** 3;
const maxProjectedBytes = 4_096;
const kinds = ["file", "image", "video", "audio"] as const;
export type MessageLogAttachment = { kind: typeof kinds[number]; name?: string; size?: number; };

function safeAttachmentName(value: unknown) {
    const name = safeProfileName(value);
    if (!name) return;
    const folded = name.normalize("NFKC").trim();
    if (!folded || folded === "." || folded === ".." || /^SPOILER_/iu.test(folded)
        || /[\p{Cf}\\/:%?#@<>|]/u.test(folded) || /^www\./iu.test(folded)) return;
    return name.trim();
}

export function messageLogAttachments(value: unknown): MessageLogAttachment[] | undefined {
    if (!Array.isArray(value) || !value.length || value.length > maxAttachments) return;
    const entries: MessageLogAttachment[] = [];
    for (const raw of value) {
        const { kind, name: sourceName, size: sourceSize } = raw ?? {};
        if (!kinds.includes(kind)) return;
        const name = safeAttachmentName(sourceName);
        const size = typeof sourceSize === "number" && Number.isSafeInteger(sourceSize)
            && sourceSize >= 0 && sourceSize <= maxSize ? sourceSize : undefined;
        entries.push({ kind, ...(name !== undefined && { name }), ...(size !== undefined && { size }) });
    }
    return entries;
}

export function decodeMessageLogAttachments(raw: unknown) {
    if (typeof raw !== "string" || raw.length > maxProjectedBytes) return;
    try { return messageLogAttachments(JSON.parse(raw)); } catch { }
}

const hiddenAttachmentFlags = (1 << 1) | (1 << 3) | (1 << 4) | (1 << 6) | (1 << 7);
const suppressEmbeds = 1 << 2;

function arrayObjects(field: "attachments" | "embeds") {
    const path = "'$." + field + "'";
    return "(SELECT CASE WHEN type = 'object' THEN value END AS item, key AS position FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, " + path
        + ") = 'array' AND JSON_ARRAY_LENGTH(doc, " + path + ") BETWEEN 1 AND " + maxAttachments + " THEN JSON_EXTRACT(doc, " + path + ") END))";
}

const visibleAttachment = `JSON_TYPE(item, '$.id') = 'text' AND LENGTH(CAST(JSON_EXTRACT(item, '$.id') AS BLOB)) BETWEEN 17 AND 20
    AND JSON_EXTRACT(item, '$.id') NOT GLOB '*[^0-9]*' AND JSON_EXTRACT(item, '$.id') NOT GLOB '0*'
    AND INSTR(JSON_EXTRACT(item, '$.id'), CHAR(0)) = 0
    AND (LENGTH(JSON_EXTRACT(item, '$.id')) < 20 OR JSON_EXTRACT(item, '$.id') <= '18446744073709551615')
    AND JSON_TYPE(item, '$.filename') = 'text' AND LENGTH(CAST(JSON_EXTRACT(item, '$.filename') AS BLOB)) BETWEEN 1 AND 300
    AND UPPER(SUBSTR(JSON_EXTRACT(item, '$.filename'), 1, 8)) <> 'SPOILER_'
    AND INSTR(JSON_EXTRACT(item, '$.filename'), CHAR(0)) = 0
    AND INSTR(JSON_EXTRACT(item, '$.filename'), '/') = 0
    AND INSTR(JSON_EXTRACT(item, '$.filename'), CHAR(92)) = 0
    AND INSTR(JSON_EXTRACT(item, '$.filename'), '%') = 0
    AND JSON_EXTRACT(item, '$.filename') NOT GLOB ('*[' || CHAR(1) || '-' || CHAR(31) || CHAR(127) || ']*')
    AND COALESCE(JSON_TYPE(item, '$.ephemeral'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(item, '$.is_spoiler'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(item, '$.spoiler'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(item, '$.is_thumbnail'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(item, '$.flags') IS NULL OR (JSON_TYPE(item, '$.flags') = 'integer'
      AND JSON_EXTRACT(item, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(item, '$.flags') & ${hiddenAttachmentFlags}) = 0))`;

function isMime(type: "image" | "video" | "audio") {
    return `JSON_TYPE(item, '$.content_type') = 'text' AND LOWER(JSON_EXTRACT(item, '$.content_type')) LIKE '${type}/_%'`;
}

const activeAttachment = [
    ...["deleted", "expired", "hidden", "redacted", "unavailable"].map(field =>
        `COALESCE(JSON_TYPE(item, '$.${field}'), 'null') IN ('null', 'false')`),
    ...["deleted_at", "expired_at", "expires_at"].map(field =>
        `COALESCE(JSON_TYPE(item, '$.${field}'), 'null') = 'null'`)
].join(" AND ");

const visibleAttachments = `(
  SELECT item FROM (
    SELECT item, position, COUNT(*) OVER (PARTITION BY JSON_EXTRACT(item, '$.id')) AS copies FROM ${arrayObjects("attachments")}
  )
  WHERE copies = 1 AND ${visibleAttachment} AND ${activeAttachment} ORDER BY position
)`;

const attachmentMask = `COALESCE((
  SELECT (CASE WHEN COUNT(*) > 0 THEN ${messageLogMediaKinds.attachment} ELSE 0 END)
    | MAX(CASE WHEN ${isMime("image")} THEN ${messageLogMediaKinds.image} ELSE 0 END)
    | MAX(CASE WHEN ${isMime("video")} THEN ${messageLogMediaKinds.video} ELSE 0 END)
  FROM ${visibleAttachments}
), 0)`;

const attachmentDetails = `(
  SELECT JSON_GROUP_ARRAY(JSON_OBJECT(
    'name', JSON_EXTRACT(item, '$.filename'),
    'kind', CASE WHEN ${isMime("image")} THEN 'image' WHEN ${isMime("video")} THEN 'video'
        WHEN ${isMime("audio")} THEN 'audio' ELSE 'file' END,
    'size', CASE WHEN JSON_TYPE(item, '$.size') = 'integer'
        AND JSON_EXTRACT(item, '$.size') BETWEEN 0 AND ${maxSize} THEN JSON_EXTRACT(item, '$.size') END
  ))
  FROM ${visibleAttachments}
)`;

function mediaPresent(field: "image" | "thumbnail" | "video") {
    const url = "'$." + field + ".url'";
    return "(JSON_TYPE(item, " + url + ") = 'text' AND LENGTH(CAST(JSON_EXTRACT(item, " + url + ") AS BLOB)) BETWEEN 1 AND 2048)";
}

const embedMask = `CASE WHEN (COALESCE(JSON_EXTRACT(doc, '$.flags'), 0) & ${suppressEmbeds}) = 0 THEN COALESCE((
  SELECT (CASE WHEN COUNT(*) > 0 THEN ${messageLogMediaKinds.embed} ELSE 0 END)
    | MAX(CASE WHEN ${mediaPresent("image")} OR ${mediaPresent("thumbnail")} THEN ${messageLogMediaKinds.image} ELSE 0 END)
    | MAX(CASE WHEN ${mediaPresent("video")} THEN ${messageLogMediaKinds.video} ELSE 0 END)
  FROM ${arrayObjects("embeds")}
  WHERE JSON_EXTRACT(item, '$.type') IN ('rich', 'image', 'video', 'gifv', 'article', 'link')
    AND COALESCE(JSON_TYPE(item, '$.is_spoiler'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(item, '$.spoiler'), 'null') IN ('null', 'false')
), 0) ELSE 0 END`;

// Zero is a witnessed empty inventory. A missing, hidden or malformed inventory is unknown.
export const messageLogMediaProjection = `, CASE WHEN JSON_TYPE(doc, '$.attachments') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.attachments') = 0
    AND JSON_TYPE(doc, '$.embeds') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.embeds') = 0 THEN 0
    ELSE NULLIF(${attachmentMask} | ${embedMask}, 0) END AS mediaMask,
    ${attachmentDetails} AS attachments`;

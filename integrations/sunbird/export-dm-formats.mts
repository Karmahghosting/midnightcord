/* SPDX-License-Identifier: GPL-3.0-or-later */

export type SunbirdExportDmExtraFormat = "csv" | "md" | "html";

export type SunbirdExportDmAttachment = { filename: string; size: number; };
export type SunbirdExportDmRow = {
    id: string; timestamp: string; author: string; content: string; attachments?: readonly SunbirdExportDmAttachment[];
};

export const sunbirdExportDmExtraChoices = [
    { name: "CSV", value: "csv" },
    { name: "Markdown", value: "md" },
    { name: "HTML sans contenu distant", value: "html" }
] as const;

export function isSunbirdExportDmExtraFormat(value: unknown): value is SunbirdExportDmExtraFormat {
    return sunbirdExportDmExtraChoices.some(choice => choice.value === value);
}

const title = "Export de messages privés en cache";
const htmlEntities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const spreadsheetControls = /^[\t\r\n]/u;
const spreadsheetFormula = /^[\s\p{Cf}\p{Cc}]*[=+@\-＝＋＠－−]/u;

function htmlText(value: string) {
    return value.replace(/[&<>"']/gu, character => htmlEntities[character as keyof typeof htmlEntities]);
}

function csvCell(value: string) {
    const text = spreadsheetControls.test(value) || spreadsheetFormula.test(value) ? "'" + value : value;
    return `"${text.replaceAll('"', '""')}"`;
}

export function formatSunbirdExportDmAttachments(attachments: readonly SunbirdExportDmAttachment[] | undefined) {
    return attachments?.map(({ filename, size }) => `Pièce jointe · ${filename} (${size} octets)`).join("\n") ?? "";
}

function formatCsv(messages: readonly SunbirdExportDmRow[]) {
    const includeAttachments = messages.some(row => row.attachments?.length);
    const rows = [includeAttachments ? "ID,Timestamp,AuthorName,Content,Attachments" : "ID,Timestamp,AuthorName,Content"];
    for (const { id, timestamp, author, content, attachments } of messages) {
        const cells = [id, timestamp, author, content];
        if (includeAttachments) cells.push(formatSunbirdExportDmAttachments(attachments));
        rows.push(cells.map(csvCell).join(","));
    }
    return rows.join("\r\n") + "\r\n";
}

function backticks(value: string, minimum: number) {
    let length = minimum;
    for (const match of value.matchAll(/`+/gu)) length = Math.max(length, match[0].length + 1);
    return "`".repeat(length);
}

function inlineCode(value: string) {
    const text = value.replace(/[\r\n\u2028\u2029]/gu, " ");
    const fence = backticks(text, 1);
    return `${fence} ${text} ${fence}`;
}

function countText(count: number) {
    return `${count} message${count === 1 ? "" : "s"}`;
}

function formatMarkdown(messages: readonly SunbirdExportDmRow[], exportedAt: string) {
    const lines = [`# ${title}`, "", `Exporté le ${inlineCode(exportedAt)} · ${countText(messages.length)}`, ""];
    for (const { author, timestamp, content, attachments } of messages) {
        const body = [content.replace(/\r\n?/gu, "\n"), formatSunbirdExportDmAttachments(attachments)].filter(Boolean).join("\n\n");
        const fence = backticks(body, 3);
        lines.push(`## ${inlineCode(author)} · ${inlineCode(timestamp)}`, "", fence, body, fence, "");
    }
    return lines.join("\n");
}

function time(value: string) {
    const text = htmlText(value);
    return `<time datetime="${text}">${text}</time>`;
}

function formatHtml(messages: readonly SunbirdExportDmRow[], exportedAt: string) {
    const entries = messages.map(({ author, timestamp, content, attachments }) => {
        const media = formatSunbirdExportDmAttachments(attachments);
        return `<li><article><h2>${htmlText(author)}</h2><p class="date">${time(timestamp)}</p>`
            + (content ? `<p class="message">${htmlText(content)}</p>` : "")
            + (media ? `<p class="message">${htmlText(media)}</p>` : "")
            + "</article></li>";
    });

    return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; }
    body { font: 1rem/1.5 system-ui, sans-serif; padding: 1rem; margin: 0; }
    main { max-width: 70ch; margin-inline: auto; }
    ol { padding-inline-start: 1.5rem; }
    li { padding-block: 0.75rem; border-block-start: 1px solid GrayText; }
    h1, h2, p { margin: 0; overflow-wrap: anywhere; }
    h2 { font-size: 1rem; }
    .date { font-size: 0.875rem; }
    .message { margin-block-start: 0.5rem; white-space: pre-wrap; }
  </style>
</head>
<body>
  <main>
    <header><h1>${title}</h1><p>Exporté le ${time(exportedAt)} · ${countText(messages.length)}</p></header>
    <ol>
      ${entries.join("\n      ")}
    </ol>
  </main>
</body>
</html>
`;
}

export function formatSunbirdExportDmExtra(messages: readonly SunbirdExportDmRow[], format: SunbirdExportDmExtraFormat, exportedAt: string): string {
    switch (format) {
        case "csv": return formatCsv(messages);
        case "md": return formatMarkdown(messages, exportedAt);
        case "html": return formatHtml(messages, exportedAt);
    }
}

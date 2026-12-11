/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatSunbirdExportDmExtra, isSunbirdExportDmExtraFormat, sunbirdExportDmExtraChoices } from "../export-dm-formats.mts";

const exportedAt = "2025-01-02T03:04:05.000Z";
const row = { id: "18446744073709551615", timestamp: "2025-01-01T04:05:06.789Z", author: "Élodie", content: "Bonjour 👋" };

test("the three additional DM file choices validate exact format values", () => {
    assert.deepEqual(sunbirdExportDmExtraChoices.map(({ value }) => value), ["csv", "md", "html"]);
    assert.equal(sunbirdExportDmExtraChoices.every(({ value }) => isSunbirdExportDmExtraFormat(value)), true);
    for (const other of [null, "CSV", "html\n", ".md", "txt", "json", "__proto__"]) assert.equal(isSunbirdExportDmExtraFormat(other), false);
});

test("CSV preserves the exact message ID, UTC timestamp, quotes, delimiters and multiline cell", () => {
    const csv = formatSunbirdExportDmExtra([{ ...row, author: 'Élodie, "E"', content: 'Une ligne\nDeuxième "ligne", fin' }], "csv", exportedAt);
    assert.equal(csv, 'ID,Timestamp,AuthorName,Content\r\n'
        + '"18446744073709551615","2025-01-01T04:05:06.789Z","Élodie, ""E""","Une ligne\nDeuxième ""ligne"", fin"\r\n');
});

test("CSV neutralizes formulas in text fields, including Unicode variants and hidden prefixes", () => {
    const formulas = ["=1+1", "+1+1", "-1+1", "@SUM(1)", "  ＝1+1", "\u200b＋1+1", "\ufeff－1+1", "＠SUM(1)", "\u00a0\t=1+1", "\ttexte", "\ntexte"];
    for (const formula of formulas) {
        const csv = formatSunbirdExportDmExtra([{ ...row, author: formula, content: formula }], "csv", exportedAt);
        assert.ok(csv.endsWith(`,"'${formula}","'${formula}"\r\n`));
    }
    const attempt = 'guillemet","=1+1';
    assert.ok(formatSunbirdExportDmExtra([{ ...row, content: attempt }], "csv", exportedAt).endsWith(',"guillemet"",""=1+1"\r\n'));
});

test("Markdown keeps mixed line endings, formatting, and external image syntax inside literal code fences", () => {
    const author = 'Élodie` et [photo](https://media.invalid/image.png)';
    const content = 'Texte\r\n````\r   ```\n![photo](https://media.invalid/image.png)\n<script>ignored</script>';
    const md = formatSunbirdExportDmExtra([{ ...row, author, content }], "md", exportedAt);
    assert.ok(md.startsWith("# Export de messages privés en cache\n\n"));
    assert.ok(md.includes(`Exporté le \` ${exportedAt} \` · 1 message\n`));
    assert.ok(md.includes('## `` Élodie` et [photo](https://media.invalid/image.png) `` · ` 2025-01-01T04:05:06.789Z `\n'));
    assert.ok(md.endsWith('\n`````\nTexte\n````\n   ```\n![photo](https://media.invalid/image.png)\n<script>ignored</script>\n`````\n'));
    assert.equal(md.includes("\r"), false);
});

test("HTML is an accessible static document with escaped values and no link or external asset nodes", () => {
    const author = 'Élodie <img src="https://media.invalid/a.png">';
    const timestamp = '2025-01-01T04:05:06.789Z" &';
    const content = '<script>ignored</script>\n[image](https://media.invalid/a.png) & café \'emoji\'';
    const html = formatSunbirdExportDmExtra([{ ...row, author, timestamp, content }, row], "html", exportedAt);
    assert.ok(html.startsWith('<!doctype html>\n<html lang="fr">'));
    assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none';/);
    assert.ok(html.includes('Exporté le <time datetime="2025-01-02T03:04:05.000Z">2025-01-02T03:04:05.000Z</time> · 2 messages'));
    assert.ok(html.includes('<ol>\n      <li><article><h2>Élodie &lt;img src=&quot;https://media.invalid/a.png&quot;&gt;</h2>'));
    assert.ok(html.includes(`<time datetime="${row.timestamp}&quot; &amp;">${row.timestamp}&quot; &amp;</time>`));
    assert.ok(html.includes('&lt;script&gt;ignored&lt;/script&gt;\n[image](https://media.invalid/a.png) &amp; café &#39;emoji&#39;'));
    assert.doesNotMatch(html, /<(?:a\s|img\s|video\s|audio\s|iframe\s|script\b|link\s)/i);
    assert.match(html, /white-space: pre-wrap/);
});

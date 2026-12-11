/*
 * Midnightcord port of the MarkdownTables preview.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as parserModule from "../../src/plugins/markdownTables/parser.ts";
import type { MarkdownTable, TableAlignment } from "../../src/plugins/markdownTables/parser.ts";

const parserCommonJs: Pick<typeof parserModule, "parseMarkdownTableMatch"> | undefined = Reflect.get(parserModule, "default");
const { parseMarkdownTableMatch } = parserCommonJs ?? parserModule;

const maxMessage = 8_000;
const maxLines = 128;
const maxPipesPerLine = 16;
const maxColumns = 12;
const maxRenderedLength = 16_000;
const nonPrinting = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Bidi_Control}]/gu;
const wide = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}\uFF01-\uFF60]/u;
const combining = /[\p{M}\u200D]/u;
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Key = "markdownTablesEnabled" | "markdownTablesHideToggle";

interface Context {
    messageId: string;
    channelId?: string | null;
    currentUserId?: string | null;
    message?: { id: string; channel_id?: string; content?: string; };
}

interface Host {
    settings: { define(schema: Record<Key, Switch>): Readonly<Record<Key, boolean>>; };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: Context): boolean;
            onPress(context: Context): Promise<void>;
        }): () => void;
        showSheet?(options: {
            title: string; text: string; monospace: boolean; highlight: boolean; options: string[];
        }): Promise<number>;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
}

function displayWidth(line: string) {
    let columns = 0;
    for (const character of line) {
        if (!combining.test(character)) columns += wide.test(character) ? 2 : 1;
    }
    return columns;
}

function align(text: string, width: number, alignment: TableAlignment) {
    const gap = width - displayWidth(text);
    const left = alignment === "right" ? gap : alignment === "center" ? Math.floor(gap / 2) : 0;
    return " ".repeat(left) + text + " ".repeat(gap - left);
}

function formatTable(table: MarkdownTable) {
    const hasHeader = table.header.length > 0;
    const source = hasHeader ? [table.header, ...table.rows] : table.rows;
    const rows = source.map(cells => cells.map(cell => cell.replace(nonPrinting, "").replace(/\t/g, "  ").split(/\r\n?|\n/)));
    const widths = Array.from(table.alignments, () => 1);
    for (const row of rows) {
        for (const [index, cell] of row.entries()) {
            for (const line of cell) widths[index] = Math.max(widths[index], displayWidth(line));
        }
    }

    const border = "+" + widths.map(width => "-".repeat(width + 2)).join("+") + "+";
    let text = border;
    for (const [index, row] of rows.entries()) {
        const height = row.reduce((maximum, cell) => Math.max(maximum, cell.length), 1);
        for (let line = 0; line < height; line++) {
            const cells = row.map((cell, column) => align(cell[line] ?? "", widths[column], table.alignments[column]));
            text += "\n| " + cells.join(" | ") + " |";
            if (text.length + border.length + 1 > maxRenderedLength) return;
        }
        if (hasHeader && index === 0) text += "\n" + border;
    }
    return text + "\n" + border;
}

function tablePreview({ message, messageId, channelId }: Context) {
    if (!messageId || message?.id !== messageId || (channelId && message.channel_id !== channelId)) return;
    const { content } = message;
    // The native monospace viewer cannot preserve Discord's concealment of
    // spoilers. Leave those messages to the normal message renderer.
    if (typeof content !== "string" || content.length > maxMessage || !content.includes("|") || content.includes("||")) return;
    const lines = content.split(/\r\n?|\n/, maxLines + 1);
    if (lines.length > maxLines || lines.some(line => line.split("|", maxPipesPerLine + 2).length > maxPipesPerLine + 1)) return;
    const parsed = parseMarkdownTableMatch(content);
    if (!parsed || parsed.table.alignments.length > maxColumns) return;
    const rendered = formatTable(parsed.table);
    if (rendered) return { rendered, raw: parsed.tableRaw.replace(nonPrinting, "") };
}

export function registerMarkdownTables(host: Host, defaults: { enabled?: boolean; hideToggle?: boolean; } = {}) {
    if (typeof host.ui.addMessageAction !== "function" || typeof host.ui.showSheet !== "function"
        || typeof host.onUnload !== "function") return;
    const addAction = host.ui.addMessageAction.bind(host.ui);
    const showSheet = host.ui.showSheet.bind(host.ui);
    let active = true;
    let revision = 0;
    let activeAccount: string | undefined;
    let remove: (() => void) | undefined;

    function clear() {
        const previous = remove;
        remove = undefined;
        previous?.();
    }

    const settings = host.settings.define({
        markdownTablesEnabled: {
            type: "switch", title: "Afficher un aperçu des tableaux Markdown", default: defaults.enabled === true, onChange: refresh
        },
        markdownTablesHideToggle: {
            type: "switch", title: "Masquer la bascule vers le Markdown brut", default: defaults.hideToggle !== false, onChange: refresh
        }
    });

    function canView(context: Context) {
        return active && settings.markdownTablesEnabled === true
            && (activeAccount === undefined || context.currentUserId === activeAccount);
    }

    async function inspect(context: Context) {
        if (!canView(context)) return;
        const details = tablePreview(context);
        if (!details) return;
        const currentRevision = ++revision;
        const toggle = settings.markdownTablesHideToggle !== true;
        let showRaw = false;
        try {
            do {
                const choice = await showSheet({
                    title: showRaw ? "Markdown du tableau" : "Tableau Markdown",
                    text: showRaw ? details.raw : details.rendered,
                    monospace: true,
                    highlight: false,
                    options: toggle ? [showRaw ? "Voir le tableau" : "Voir le Markdown brut", "Fermer"] : ["Fermer"]
                });
                if (!toggle || choice !== 0 || !active || currentRevision !== revision) return;
                showRaw = !showRaw;
            } while (active);
        } catch { }
    }

    function refresh() {
        revision++;
        if (!active || settings.markdownTablesEnabled !== true) {
            clear();
            return;
        }
        remove ??= addAction({
            label: "Afficher le tableau Markdown",
            visible: context => canView(context) && tablePreview(context) !== undefined,
            onPress: inspect
        });
    }

    host.onAccountSwitch?.(accountId => {
        activeAccount = accountId;
        revision++;
    });
    host.onUnload(() => {
        active = false;
        revision++;
        clear();
    });

    return {
        title: "Tableaux Markdown",
        description: "Ouvre depuis le menu d’un message un tableau aligné dans un aperçu natif.",
        refresh
    };
}

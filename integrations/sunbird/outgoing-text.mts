/*
 * Midnightcord, a Discord client mod
 * Based on Vencord's Unindent and TalkInReverse.
 * Copyright (c) 2022–2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface ComposerContext {
    currentUserId?: string | null;
    channelId?: string | null;
}

interface SwitchSpec {
    type: "switch";
    title: string;
    default: boolean;
    onChange?(value: boolean): void;
}

interface ComposerButton {
    (): void;
    update(patch: { label?: string; tint?: number | null; }): void;
}

interface Host {
    settings: {
        define(schema: { unindentEnabled: SwitchSpec; talkInReverseEnabled: SwitchSpec; }): {
            readonly unindentEnabled: boolean;
            readonly talkInReverseEnabled: boolean;
        };
    };
    ui: {
        addComposerButton(options: {
            icon: string;
            label: string;
            backpackId?: string;
            backpackLabel?: string;
            onPress(context: ComposerContext): void;
        }): ComposerButton;
    };
    onAccountSwitch?(handler: () => void): void;
}

interface Preferences {
    Unindent?: { enabled?: boolean; };
    TalkInReverse?: { enabled?: boolean; };
}

const reverseIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4"/></svg>';
const reverseOffLabel = "Activer l’écriture à l’envers";
const reverseOnLabel = "Désactiver l’écriture à l’envers";

const structuredToken = /(?:https?:\/\/|www\.)[^\s<>`]+|<(?:[@#][!&]?\d{17,20}|a?:[\w-]+:\d{17,20}|t:\d+(?::[tTdDfFR])?|\/[^:<>]+:\d{17,20})>|@(?:everyone|here)\b/giu;
const markup = /[\\`<>\[\]@*_~|]|(?:^|\n) *(?:[#>-] |\d+[.)] )/u;
const link = /https?:\/\/|www\./iu;
// QuickJS can run without Intl. Keep complex scripts unchanged there when
// their graphemes cannot be determined. Preserve common emoji & Latin accents.
const fallbackGrapheme = /\r\n|\p{Regional_Indicator}{1,2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?|[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]\p{Grapheme_Extend}*|[\x00-\x7F‘’“”…—–·\u00A0\u202F]/gu;
const segmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : undefined;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^\d{17,20}$/.test(value);
}

export function unindentCodeBody(text: string) {
    const body = text.replace(/\t/g, "    ");
    const linesWithText = body.match(/^ *(?=\S)/gm);
    const indent = linesWithText?.reduce((minimum, spaces) => Math.min(minimum, spaces.length), Infinity) ?? 0;
    return indent
        ? body.replace(/^ +/gm, spaces => spaces.length >= indent ? spaces.slice(indent) : spaces)
        : body;
}

function unindentCode(text: string) {
    const firstBreak = text.indexOf("\n");
    const lastBreak = text.lastIndexOf("\n");
    const closingPadding = text.slice(lastBreak + 1);
    if (firstBreak === -1 || !/^[ \t]*$/.test(closingPadding)) return text;

    const trimmed = unindentCodeBody(text.slice(firstBreak + 1, lastBreak + 1));
    return text.slice(0, firstBreak + 1) + trimmed + closingPadding;
}

function reversePlainText(text: string) {
    if (markup.test(text)) return text;
    return text.replace(/\S(?:[\s\S]*\S)?/u, content => {
        const characters = segmenter
            ? Array.from(segmenter.segment(content), part => part.segment)
            : content.match(fallbackGrapheme);
        if (!characters || (!segmenter && characters.join("") !== content)) return content;
        const reversed = characters.reverse().join("");
        return link.test(reversed) || markup.test(reversed) ? content : reversed;
    });
}

function reverseOutsideTokens(text: string) {
    let result = "";
    let start = 0;
    for (const token of text.matchAll(structuredToken)) {
        result += reversePlainText(text.slice(start, token.index)) + token[0];
        start = token.index + token[0].length;
    }
    return result + reversePlainText(text.slice(start));
}

export function transformOutsideCode(text: string, plain: (text: string, offset: number) => string, fence?: (text: string) => string) {
    if (!text.includes("`")) return plain(text, 0);

    // Pair full backtick runs to leave inline code and longer fences intact.
    // Escaped backticks never start or close a code span.
    const markers = Array.from(text.matchAll(/\\[\s\S]|`+/g)).filter(([marker]) => marker.startsWith("`"));
    const lineClosings = new Set(Array.from(text.matchAll(/^[ \t]*(`{3,})[ \t]*\r?$/gm), line =>
        line.index + line[0].indexOf(line[1])));
    const nextOfWidth = new Map<number, number>();
    const nextLineOfWidth = new Map<number, number>();
    const closings = new Array<number | undefined>(markers.length);
    let newline = text.lastIndexOf("\n");
    let firstNewline = -1;
    for (let index = markers.length - 1; index >= 0; index--) {
        const opening = markers[index];
        const width = opening[0].length;
        const next = nextOfWidth.get(width);
        while (newline >= opening.index + width) {
            firstNewline = newline;
            newline = text.lastIndexOf("\n", newline - 1);
        }
        closings[index] = width < 3 || (next !== undefined
            && (firstNewline === -1 || markers[next].index < firstNewline)) ? next : nextLineOfWidth.get(width);
        if (lineClosings.has(opening.index)) nextLineOfWidth.set(width, index);
        nextOfWidth.set(width, index);
    }

    let result = "";
    let start = 0;
    for (let index = 0; index < markers.length; index++) {
        const opening = markers[index];
        const closingIndex = closings[index];
        if (closingIndex === undefined) {
            if (opening[0].length >= 3) return result + plain(text.slice(start, opening.index), start) + text.slice(opening.index);
            continue;
        }

        const closing = markers[closingIndex];
        const content = text.slice(opening.index + opening[0].length, closing.index);
        const rewritten = fence && opening[0].length >= 3 ? fence(content) : content;
        result += plain(text.slice(start, opening.index), start) + opening[0] + rewritten + closing[0];
        start = closing.index + closing[0].length;
        index = closingIndex;
    }
    return result + plain(text.slice(start), start);
}

function transformCodeAndText(text: string, unindent: boolean, reverse: boolean) {
    return transformOutsideCode(text, reverse ? reverseOutsideTokens : content => content, unindent ? unindentCode : undefined);
}

export function unindentCodeBlocks(text: string) {
    return transformCodeAndText(text, true, false);
}

export function registerOutgoingTextTools(host: Host, preferences: Preferences = {}) {
    let button: ComposerButton | undefined;
    let reversingFor: string | undefined;

    function disableReverse() {
        if (reversingFor === undefined) return;
        reversingFor = undefined;
        button?.update({ label: reverseOffLabel, tint: null });
    }

    function updateButton(enabled: boolean) {
        if (!enabled) {
            reversingFor = undefined;
            button?.();
            button = undefined;
            return;
        }
        button ??= host.ui.addComposerButton({
            icon: reverseIcon, label: reverseOffLabel, backpackId: "TalkInReverse", backpackLabel: "Écriture à l’envers", onPress: toggleReverse
        });
    }

    const settings = host.settings.define({
        unindentEnabled: {
            type: "switch",
            title: "Retirer l’indentation commune des blocs de code envoyés",
            default: preferences.Unindent?.enabled === true
        },
        talkInReverseEnabled: {
            type: "switch",
            title: "Afficher le bouton d’écriture à l’envers dans la zone de message",
            default: preferences.TalkInReverse?.enabled === true,
            onChange: updateButton
        }
    });

    function toggleReverse(context?: ComposerContext | null) {
        if (!button || !settings.talkInReverseEnabled
            || !isSnowflake(context?.channelId) || !isSnowflake(context?.currentUserId)) return;
        if (reversingFor === context.currentUserId) {
            disableReverse();
            return;
        }
        reversingFor = context.currentUserId;
        button.update({ label: reverseOnLabel, tint: 0xff23a559 });
    }

    host.onAccountSwitch?.(disableReverse);
    return {
        modules: [
            {
                title: "Unindent",
                description: "Retire l’indentation commune des blocs de code lorsque tu envoies un message.",
                enabledSetting: "unindentEnabled"
            },
            {
                title: "TalkInReverse",
                description: "Inverse le texte à l’envoi à l’aide du bouton de la zone de message. Le mode se désactive au redémarrage.",
                enabledSetting: "talkInReverseEnabled"
            }
        ],
        refresh() {
            updateButton(settings.talkInReverseEnabled);
        },
        transform(text: string, context?: ComposerContext | null) {
            if (!isSnowflake(context?.channelId) || !isSnowflake(context?.currentUserId)) return text;
            if (reversingFor && (reversingFor !== context.currentUserId || !settings.talkInReverseEnabled)) disableReverse();
            const reverse = reversingFor === context.currentUserId;
            return (settings.unindentEnabled || reverse)
                ? transformCodeAndText(text, settings.unindentEnabled, reverse)
                : text;
        }
    };
}

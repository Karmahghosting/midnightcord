/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

const customEmoji = /<(a?):([A-Za-z0-9_]{2,32})(?:~\d{1,8})?:([1-9]\d{16,19})>/gu;

// Work on visible prose only. An ambiguous Markdown destination is left to Discord's renderer.
export function* visibleExpressionSegments(content: string): Generator<string> {
    if (/\]\s*\(/u.test(content)) return;
    const delimiters = /\\[\s\S]|\|\||\x60+|(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s]+/giu;
    let cursor = 0;
    let spoiler = false;
    let fence = 0;
    for (const match of content.matchAll(delimiters)) {
        const token = match[0];
        if (!spoiler && !fence && cursor < match.index) yield content.slice(cursor, match.index);
        if (token[0] === "\x60") {
            if (!fence) fence = token.length;
            else if (fence === token.length) fence = 0;
        } else if (token === "||" && !fence) spoiler = !spoiler;
        cursor = match.index + token.length;
    }
    if (!spoiler && !fence && cursor < content.length) yield content.slice(cursor);
}

export function* visibleCustomEmojis(content: string): Generator<{ id: string; name: string; animated: boolean; }> {
    for (const segment of visibleExpressionSegments(content)) {
        for (const [, animated, name, id] of segment.matchAll(customEmoji)) {
            if (isSnowflake(id)) yield { id, name, animated: animated === "a" };
        }
    }
}

export function customEmojiMarkdown({ id, name, animated }: { id: string; name: string; animated: boolean; }) {
    return `<${animated ? "a" : ""}:${name}:${id}>`;
}

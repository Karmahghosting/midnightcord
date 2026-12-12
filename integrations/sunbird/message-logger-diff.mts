/* SPDX-License-Identifier: GPL-3.0-or-later */

export type MessageLoggerDiffPart = { kind: "same" | "removed" | "added"; text: string; };

export const maximumMessageLoggerDiffText = 2_000;
const maximumCells = 32_768;
const discordToken = /<(?:[@#][!&]?[1-9]\d{16,19}|a?:[\w-]{1,32}:[1-9]\d{16,19}|t:\d{1,15}(?::[tTdDfFRsS])?)>/gu;
const fallbackGrapheme = /\r\n|\p{Regional_Indicator}{1,2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}\p{Grapheme_Extend}*\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\p{Grapheme_Extend}*\p{Emoji_Modifier}?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?|[\s\S]\p{Grapheme_Extend}*/gu;
const segmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : undefined;

function tokenize(text: string) {
    const tokens: string[] = [];
    const addPlain = (plain: string) => {
        if (!plain) return;
        if (segmenter) for (const { segment } of segmenter.segment(plain)) tokens.push(segment);
        else tokens.push(...(plain.match(fallbackGrapheme) ?? []));
    };

    let offset = 0;
    for (const match of text.matchAll(discordToken)) {
        addPlain(text.slice(offset, match.index));
        tokens.push(match[0]);
        offset = match.index + match[0].length;
    }
    addPlain(text.slice(offset));
    return tokens;
}

export function messageLoggerTextDiff(before: string, after: string): MessageLoggerDiffPart[] | undefined {
    if (before.length > maximumMessageLoggerDiffText || after.length > maximumMessageLoggerDiffText) return;
    const old = tokenize(before);
    const next = tokenize(after);
    let start = 0;
    while (start < old.length && start < next.length && old[start] === next[start]) start++;

    let oldEnd = old.length;
    let nextEnd = next.length;
    while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) {
        oldEnd--;
        nextEnd--;
    }

    const height = oldEnd - start + 1;
    const width = nextEnd - start + 1;
    if (height * width > maximumCells) return;
    const parts: MessageLoggerDiffPart[] = [];
    function append(kind: MessageLoggerDiffPart["kind"], text: string) {
        if (!text) return;
        const last = parts.at(-1);
        if (last?.kind === kind) last.text += text;
        else parts.push({ kind, text });
    }

    append("same", old.slice(0, start).join(""));
    if (height === 1 || width === 1) {
        append("removed", old.slice(start, oldEnd).join(""));
        append("added", next.slice(start, nextEnd).join(""));
    } else {
        // Store only the changed middle in a bounded table. The equal prefix
        // and suffix above keep single-word edits cheap in long messages.
        const lengths = new Uint16Array(height * width);
        for (let i = height - 2; i >= 0; i--) {
            const row = i * width;
            for (let j = width - 2; j >= 0; j--) {
                lengths[row + j] = old[start + i] === next[start + j]
                    ? lengths[row + width + j + 1] + 1 : Math.max(lengths[row + width + j], lengths[row + j + 1]);
            }
        }

        let i = 0;
        let j = 0;
        while (i < height - 1 || j < width - 1) {
            if (i < height - 1 && j < width - 1 && old[start + i] === next[start + j]) {
                append("same", old[start + i]);
                i++;
                j++;
            } else if (i < height - 1 && (j === width - 1 || lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) {
                append("removed", old[start + i]);
                i++;
            } else {
                append("added", next[start + j]);
                j++;
            }
        }
    }
    append("same", old.slice(oldEnd).join(""));
    return parts;
}

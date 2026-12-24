/* Midnightcord port of CleanChannelName by AutumnVN. SPDX-License-Identifier: GPL-3.0-or-later */

export type ChannelNameFormatter = (name: string, kind: number) => string;

const smallCaps = Array.from("ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ");
const letters = new Map(smallCaps.map((letter, index) => [letter, String.fromCharCode(97 + index)]));
const emoji = /[#*0-9]\uFE0F?\u20E3|[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}[\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}]*(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}]*)*/gu;

export const cleanChannelName: ChannelNameFormatter = (name, kind) => {
    const separator = kind === 2 || kind === 4 || kind === 13 ? " " : "-";
    const cleaned = name.normalize("NFKC")
        .replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/gu, c => letters.get(c) ?? c)
        .replace(emoji, "")
        .replace(/-?\|-?|-?[^\p{Letter}\p{Mark}\p{Number} -~]-?/gu, separator)
        .replace(/-+/g, "-").replace(/\s+/gu, " ").replace(/^[\s-]+|[\s-]+$/gu, "");
    return cleaned || name;
};

export function registerCleanChannelName(host: {
    settings: { define(schema: { cleanChannelNameEnabled: { type: "switch"; title: string; default: boolean; }; }): { cleanChannelNameEnabled: boolean; }; };
}, defaults: { enabled?: boolean; } = {}) {
    const settings = host.settings.define({
        cleanChannelNameEnabled: { type: "switch", title: "Simplifier les noms de salons dans Midnightcord", default: defaults.enabled === true }
    });
    const format: ChannelNameFormatter = (name, kind) => settings.cleanChannelNameEnabled ? cleanChannelName(name, kind) : name;
    return { format, module: { title: "CleanChannelName", description: "Simplifie les noms dans les onglets, les favoris de salons et la recherche vocale." } };
}

/*
 * Midnightcord port of the helper's NoBulletPoints option.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";

interface Host {
    settings: {
        define(schema: { midnightcordHelperNoBulletPoints: { type: "switch"; title: string; default: boolean; }; }):
        { readonly midnightcordHelperNoBulletPoints: boolean; };
    };
}

const standardMessageLimit = 2_000;
const extendedMessageLimit = 4_000;
const firstMarker = /^([ \t]*)([+*-])(?=[ \t])/;
const laterMarkers = /(\r\n|\n|\r)([ \t]*)([+*-])(?=[ \t])/g;

function escapeBulletMarkers(text: string) {
    let firstSpan = true;
    return transformOutsideCode(text, plain => {
        const content = firstSpan ? plain.replace(firstMarker, "$1\\$2") : plain;
        // A span after an inline code block may start partway through a line.
        firstSpan = false;
        return content.replace(laterMarkers, "$1$2\\$3");
    });
}

export function registerNoBulletPoints(host: Host, defaults: { noBulletPoints?: boolean; } = {}) {
    const settings = host.settings.define({
        midnightcordHelperNoBulletPoints: {
            type: "switch",
            title: "Garder les puces Markdown en texte à l’envoi",
            default: defaults.noBulletPoints === true
        }
    });

    return {
        module: {
            title: "Puces en texte",
            description: "Garde les caractères *, + et - en début de ligne sans les convertir en liste."
        },
        transform(text: string) {
            if (settings.midnightcordHelperNoBulletPoints !== true || !text || text.length > extendedMessageLimit) return text;
            const escaped = escapeBulletMarkers(text);
            const limit = text.length <= standardMessageLimit ? standardMessageLimit : extendedMessageLimit;
            return escaped.length <= limit ? escaped : text;
        }
    };
}

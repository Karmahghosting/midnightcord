/*
 * ClearURLs, ported to the Sunbird send hook with a local list of tracking keys.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";

const trackingKeys = new Set([
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "utm_id", "utm_source_platform", "utm_creative_format", "utm_marketing_tactic",
    "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "ttclid", "twclid", "yclid",
    "igshid", "mc_cid", "mc_eid", "_hsenc", "_hsmi", "mkt_tok", "vero_id"
]);
const protectedKey = /^(?:auth|authorization|access_token|token|key|api[_-]?key|sig|signature|hm|policy|key-pair-id|expires|x-amz-.+|x-goog-.+)$/;
const maxMessageLength = 32_000;

interface Host {
    settings: {
        define(schema: {
            clearUrlsEnabled: { type: "switch"; title: string; default: boolean; };
        }): { clearUrlsEnabled: boolean; };
    };
}

function cleanLink(token: string) {
    // Drop prose punctuation from the URL candidate. Preserve balanced
    // parentheses and brackets that belong to the URL itself.
    const balance = (open: string, close: string) =>
        token.split(open).length - token.split(close).length;
    let end = token.length;
    let parentheses = balance("(", ")");
    let brackets = balance("[", "]");
    while (end > 0) {
        const last = token[end - 1];
        if (/[.,!;:]/.test(last)) end--;
        else if (last === ")" && parentheses < 0) { end--; parentheses++; }
        else if (last === "]" && brackets < 0) { end--; brackets++; }
        else break;
    }
    const url = token.slice(0, end);
    const fragment = url.indexOf("#");
    const queryStart = url.indexOf("?");
    if (queryStart < 0 || (fragment >= 0 && queryStart > fragment)) return token;
    const prefix = url.slice(0, queryStart);
    // Keep credentials, nonstandard authorities, and signed Discord attachment URLs intact.
    const authority = /^https?:\/\/([a-z0-9.-]+)(?::\d{1,5})?(?=\/|$)/i.exec(prefix)?.[1];
    if (!authority || !authority.includes(".") || /^(?:(?:cdn|media)\.discordapp\.(?:com|net))$/i.test(authority)
        || /[\\\u0000-\u0020\u007f]/.test(url)) return token;

    const query = url.slice(queryStart + 1, fragment >= 0 ? fragment : url.length);
    const remaining = [];
    let removed = false;
    for (const pair of query.split("&")) {
        let key;
        try {
            key = decodeURIComponent(pair.split("=", 1)[0].replace(/\+/g, " ")).toLowerCase();
        } catch { return token; }
        if (protectedKey.test(key)) return token;
        if (trackingKeys.has(key)) removed = true;
        else if (pair) remaining.push(pair);
    }
    if (!removed) return token;
    const suffix = fragment >= 0 ? url.slice(fragment) : "";
    return prefix + (remaining.length ? "?" + remaining.join("&") : "") + suffix + token.slice(end);
}

export function removeTrackingParameters(text: string) {
    if (text.length > maxMessageLength || !text.includes("?") || !/https?:\/\//i.test(text)) return text;
    return transformOutsideCode(text, plain => plain.replace(/https?:\/\/[^\s<>"'`]+/gi, cleanLink));
}

export function registerClearUrls(host: Host, defaults: { enabled?: boolean; } = {}) {
    const settings = host.settings.define({
        clearUrlsEnabled: {
            type: "switch",
            title: "Retirer les paramètres de suivi des liens envoyés",
            default: defaults.enabled === true
        }
    });
    return {
        module: {
            title: "ClearURLs",
            description: "Retire les paramètres de suivi courants des liens envoyés, à partir d’une liste locale."
        },
        transform(text: string) {
            return settings.clearUrlsEnabled ? removeTrackingParameters(text) : text;
        }
    };
}

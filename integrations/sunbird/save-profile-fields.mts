/* SPDX-License-Identifier: GPL-3.0-or-later */

import { inspectSecretText } from "./secret-guard-detector.mts";

export type ProfileFields = { globalName?: string | null; avatarHash?: string | null; bannerHash?: string | null; accentColor?: number | null; };

export const profileFieldLabels: Readonly<Record<keyof ProfileFields, string>> = {
    globalName: "Nom d’affichage", avatarHash: "Empreinte de l’avatar", bannerHash: "Empreinte de la bannière", accentColor: "Couleur d’accent"
};

const hash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/;
const emailAddress = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
const phoneLike = /\+?\d(?:[\s().-]*\d){6,}/u;

export function safeProfileName(value: unknown) {
    if (value === null) return null;
    if (typeof value !== "string" || !value.trim() || value.length > 128
        || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value)
        || emailAddress.test(value) || phoneLike.test(value)) return;
    const detected = inspectSecretText(value);
    if (detected !== "tooLong" && !detected.length) return value;
}

function asset(value: unknown) {
    if (value === null || (typeof value === "string" && hash.test(value))) return value;
}

function accent(value: unknown) {
    if (value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffff)) return value;
}

function own(value: object, key: string): unknown {
    return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function project(value: object, name: string, avatar: string, banner: string, color: string): ProfileFields {
    const globalName = safeProfileName(own(value, name));
    const avatarHash = asset(own(value, avatar));
    const bannerHash = asset(own(value, banner));
    const accentColor = accent(own(value, color));
    return {
        ...(globalName !== undefined && { globalName }),
        ...(avatarHash !== undefined && { avatarHash }),
        ...(bannerHash !== undefined && { bannerHash }),
        ...(accentColor !== undefined && { accentColor })
    };
}

export function profileForAccount(value: unknown, account: string) {
    if (!value || typeof value !== "object" || Array.isArray(value) || own(value, "id") !== account) return;
    return project(value, "global_name", "avatar", "banner", "accent_color");
}

export function validateStoredProfile(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const profile = project(value, "globalName", "avatarHash", "bannerHash", "accentColor");
    if (usableProfile(profile) && Object.keys(value).length === Object.keys(profile).length) return profile;
}

export function usableProfile(profile: ProfileFields | undefined): profile is ProfileFields {
    return !!profile && Object.values(profile).some(value => value !== null);
}

export function profileExportBytes(data: unknown) {
    const text = JSON.stringify(data, null, 2) + "\n";
    const spans = encodeURIComponent(text).match(/%[0-9A-F]{2}|./g) ?? [];
    return Uint8Array.from(spans, span => span.length === 3 ? Number.parseInt(span.slice(1), 16) : span.charCodeAt(0));
}

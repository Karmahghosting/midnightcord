/*
 * Midnightcord Cloud v1 settings using the text-only host transport
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import * as migrationEngine from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import { checksumSunbirdBytes, createSunbirdCloudCrypto, decodeSunbirdCloudText, encodeSunbirdBase64Url } from "./cloud-crypto.mjs";
import type { SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { createSunbirdCloudJsonClient, maxSunbirdCloudQuickCssBytes, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { sunbirdThemeDestination } from "./cloud-file-themes.mjs";
import * as preferencesModule from "./preferences.ts";
import type { SunbirdPreferenceOptions, SunbirdPreferences } from "./preferences.ts";
import { readSunbirdThemeSelection } from "./theme-library.mjs";
import { readEquicordThemeReferences } from "./theme-library-catalogue.mts";
import { readClassicTagSettings, tagField } from "./custom-command-tags.mts";
import { mergeClassicPinDmsAccount, pinDmsCloudField, readClassicPinDmsAccount, readCloudPinDmsSetting } from "./pin-dms-archive.mts";
import { readTextReplaceFileSettings } from "./text-replace-rule-settings.mts";
import { readClassicUrlPatternSetting, urlPatternField } from "./url-highlighter-settings.mjs";

// The sources are bundled as ESM for Sunbird and loaded as CommonJS by the Node CLI.
const migrationCommonJs: Pick<typeof migrationEngine, "MAX_THEMES" | "parseBackupObject" | "safeThemeName"> | undefined =
    Reflect.get(migrationEngine, "default");
const preferencesCommonJs: Pick<typeof preferencesModule,
    "includesSunbirdPreferences" | "readSunbirdPreferences" | "readSunbirdPreferencesFromObject" | "mergeSunbirdPreferences"
    | "readSunbirdDirectPreferences" | "mergeSunbirdDirectPreferences"> | undefined =
    Reflect.get(preferencesModule, "default");
const { MAX_THEMES, parseBackupObject, safeThemeName } = migrationCommonJs ?? migrationEngine;
const { includesSunbirdPreferences, readSunbirdPreferences, readSunbirdPreferencesFromObject, mergeSunbirdPreferences,
    readSunbirdDirectPreferences, mergeSunbirdDirectPreferences } =
    preferencesCommonJs ?? preferencesModule;

type HostFetch = Parameters<typeof createSunbirdCloudJsonClient>[0];
type Cloud = ReturnType<typeof createSunbirdCloudJsonClient>;
type DecryptSession = Pick<ReturnType<typeof createSunbirdCloudCrypto>, "decrypt">;
type WriteSession = Pick<ReturnType<typeof createSunbirdCloudCrypto>, "decrypt" | "encrypt">;
type Encrypt = (key: string, plaintext: string) => Promise<Uint8Array>;

function decodeSettingsBackup(session: DecryptSession, ciphertext: Uint8Array) {
    const plaintext = session.decrypt(ciphertext);
    try {
        return JSON.parse(decodeSunbirdCloudText(plaintext)) as unknown;
    } catch {
        throw new Error("Les réglages de la sauvegarde Cloud sont invalides.");
    } finally {
        plaintext.fill(0);
    }
}

async function readSettingsBackup(cloud: Pick<Cloud, "getSettings">, session: DecryptSession, entry: CloudManifestEntry) {
    if (!entry || entry.key !== "settings") throw new SunbirdCloudJsonError("invalid_request");
    const { ciphertext } = await cloud.getSettings(entry);
    return decodeSettingsBackup(session, ciphertext);
}

async function readExistingBackup(cloud: Cloud, session: DecryptSession) {
    const manifest = await cloud.getManifest();
    const entry = manifest.entries.find(item => item.key === "settings");
    if (!entry) throw new Error("Aucune sauvegarde de réglages Cloud n’est disponible pour cette clé.");
    return { backup: await readSettingsBackup(cloud, session, entry), entry };
}

function portablePreferences(backup: unknown, options?: SunbirdPreferenceOptions) {
    try {
        return readSunbirdPreferencesFromObject(backup, options);
    } catch {
        throw new Error("Les réglages de la sauvegarde Cloud sont invalides.");
    }
}

export async function readSunbirdCloudJsonSettings(cloud: Pick<Cloud, "getSettings">, session: DecryptSession, entry: CloudManifestEntry) {
    return (await readSunbirdCloudSettingsSnapshot(cloud, session, entry)).preferences;
}

export async function readSunbirdCloudSettingsSnapshot(cloud: Pick<Cloud, "getSettings">, session: DecryptSession, entry: CloudManifestEntry,
    accountId?: string) {
    return settingsSnapshot(await readSettingsBackup(cloud, session, entry), accountId);
}

function settingsSnapshot(backup: unknown, accountId?: string) {
    let preferences: SunbirdPreferences;
    try { preferences = readSunbirdDirectPreferences(backup); }
    catch { throw new Error("Les réglages de la sauvegarde Cloud sont invalides."); }
    // The preference parser validates the Classic export envelope and its settings object.
    const envelope = backup as Record<string, unknown>;
    const settings = (Object.hasOwn(envelope, "settings") ? envelope.settings : envelope) as Record<string, unknown>;
    const unsupportedSettings: string[] = readTextReplaceFileSettings(backup).filter(rule => !rule.incoming).map(rule => rule.setting);
    const tags = readClassicTagSettings(backup);
    if (tags && !tags.incoming) unsupportedSettings.push(tagField.key);
    const patterns = readClassicUrlPatternSetting(backup);
    if (patterns && !patterns.incoming) {
        delete preferences.UrlHighlighter?.patterns;
        unsupportedSettings.push(urlPatternField.key);
    }
    if (accountId) {
        const plugins = settings.plugins as Record<string, Record<string, unknown>>;
        const pins = readClassicPinDmsAccount(plugins?.PinDMs?.[pinDmsCloudField.option], accountId);
        if (pins && "invalid" in pins) unsupportedSettings.push(pinDmsCloudField.key);
        else if (pins) (preferences.PinDMs ??= {})[pinDmsCloudField.option] = pins.serialized;
    }
    const rawThemes = settings.enabledThemes;
    const enabledThemes = readSunbirdThemeSelection(Array.isArray(rawThemes) && rawThemes.length <= MAX_THEMES
        ? rawThemes.map(name => typeof name === "string" && /\.css$/i.test(name) ? sunbirdThemeDestination(name) : name)
        : rawThemes);
    const hasLocalSelection = Object.hasOwn(settings, "enabledThemes") && Array.isArray(rawThemes);
    const noOnlineThemes = ["themeLinks", "enabledThemeLinks"].every(key => {
        const links = settings[key];
        return !Object.hasOwn(settings, key) || (Array.isArray(links) && links.length === 0);
    });
    const baseThemeDisabled = hasLocalSelection && rawThemes.length === 0 && noOnlineThemes;
    const singleBaseTheme = hasLocalSelection && rawThemes.length === 1 && noOnlineThemes ? enabledThemes?.[0] : undefined;
    const equicordThemes = readEquicordThemeReferences(settings.enabledThemeLinks, settings.themeLinks);
    return {
        preferences,
        enabledThemes,
        ...(equicordThemes.length && { equicordThemes }),
        ...(baseThemeDisabled && { baseThemeDisabled: true as const }),
        ...(singleBaseTheme && { singleBaseTheme }),
        ...(unsupportedSettings.length && { unsupportedSettings })
    };
}

function decodeQuickCss(session: DecryptSession, ciphertext: Uint8Array) {
    const plaintext = session.decrypt(ciphertext);
    try {
        if (plaintext.byteLength > maxSunbirdCloudQuickCssBytes) throw new Error();
        const css = decodeSunbirdCloudText(plaintext);
        if (css.includes("\0")) throw new Error();
        return css.trim() ? css : "";
    } catch {
        throw new Error("La sauvegarde QuickCSS du Cloud est invalide.");
    } finally {
        plaintext.fill(0);
    }
}

export async function readSunbirdCloudJsonQuickCss(cloud: Pick<Cloud, "getQuickCss">, session: DecryptSession, entry: CloudManifestEntry) {
    const { ciphertext } = await cloud.getQuickCss(entry);
    return decodeQuickCss(session, ciphertext);
}

export async function restoreSunbirdCloudJsonRevision(
    cloud: Pick<Cloud, "getHistoryRevision" | "putSettings" | "putQuickCss">,
    session: DecryptSession,
    current: CloudManifestEntry,
    historical: CloudManifestEntry,
    isCurrent: () => boolean
) {
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    if (current.key !== historical.key || historical.version >= current.version) {
        throw new SunbirdCloudJsonError("invalid_request");
    }

    const { data, ciphertext, entry } = await cloud.getHistoryRevision(historical, isCurrent);
    try {
        if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        const upload = { data, checksum: entry.checksum, ifMatch: current.etag };
        // Authenticate and validate the selected payload before reusing those exact encrypted
        // bytes. Keeping the original envelope also restores settings only Classic understands.
        if (entry.key === "settings") {
            const snapshot = settingsSnapshot(decodeSettingsBackup(session, ciphertext));
            const restored = await cloud.putSettings(upload, isCurrent);
            return { key: entry.key, restored, snapshot } as const;
        }
        const css = decodeQuickCss(session, ciphertext);
        const restored = await cloud.putQuickCss(upload, isCurrent);
        return { key: entry.key, restored, css } as const;
    } finally {
        ciphertext.fill(0);
    }
}

export async function readSunbirdCloudJsonPreferences(hostFetch: HostFetch, cloudKey: string, options?: SunbirdPreferenceOptions) {
    const session = createSunbirdCloudCrypto(cloudKey);
    try {
        const cloud = createSunbirdCloudJsonClient(hostFetch, session.getAuthorization);
        const { backup } = await readExistingBackup(cloud, session);
        return portablePreferences(backup, options);
    } finally {
        session.close();
    }
}

function encryptedUpload(ciphertext: Uint8Array, ifMatch: string) {
    return { data: encodeSunbirdBase64Url(ciphertext), checksum: checksumSunbirdBytes(ciphertext), ifMatch };
}

async function putSettings(cloud: Pick<Cloud, "putSettings">, ifMatch: string, ciphertext: Uint8Array, isCurrent?: () => boolean) {
    try {
        if (isCurrent && !isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        const updated = await cloud.putSettings(encryptedUpload(ciphertext, ifMatch), isCurrent);
        if (isCurrent && !isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        return updated;
    } finally {
        ciphertext.fill(0);
    }
}

export async function createSunbirdCloudJsonSettings(
    cloud: Pick<Cloud, "putSettings">,
    session: Pick<WriteSession, "encrypt">,
    preferences: SunbirdPreferences,
    nonceSource: SunbirdCloudNonceSource,
    isCurrent: () => boolean,
    accountId?: string
) {
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");

    let selected: SunbirdPreferences;
    try {
        selected = readSunbirdDirectPreferences({ plugins: preferences }, true);
        const pins = accountId && readCloudPinDmsSetting(preferences.PinDMs?.[pinDmsCloudField.option]);
        if (pins) (selected.PinDMs ??= {})[pinDmsCloudField.option] = pins.serialized;
    } catch {
        throw new SunbirdCloudJsonError("invalid_request");
    }
    if (!Object.keys(selected).length || !includesSunbirdPreferences(selected, preferences)) {
        throw new SunbirdCloudJsonError("invalid_request");
    }

    // Keep Classic's structured settings in the encrypted backup.
    const plugins = {};
    mergeSunbirdDirectPreferences(plugins, selected);
    const pins = accountId && readCloudPinDmsSetting(selected.PinDMs?.[pinDmsCloudField.option]);
    if (accountId && pins) mergeClassicPinDmsAccount(plugins, accountId, pins.serialized);
    const ciphertext = session.encrypt(JSON.stringify({ settings: { plugins } }), nonceSource);
    const entry = await putSettings(cloud, "*", ciphertext, isCurrent);
    return { entry, preferences: selected };
}

export async function writeSunbirdCloudJsonSettings(
    cloud: Pick<Cloud, "getSettings" | "putSettings">,
    session: WriteSession,
    entry: CloudManifestEntry,
    preferences: SunbirdPreferences,
    nonceSource: SunbirdCloudNonceSource,
    isCurrent: () => boolean,
    accountId?: string
) {
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    const backup = await readSettingsBackup(cloud, session, entry);
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    const { settings: { plugins } } = parseBackupObject(backup);
    const changes = readSunbirdDirectPreferences({ plugins: preferences }, true);
    const changedSettings = mergeSunbirdDirectPreferences(plugins, changes);
    const requestedPins = preferences.PinDMs?.[pinDmsCloudField.option];
    const pins = accountId && readCloudPinDmsSetting(requestedPins);
    if (requestedPins !== undefined && !pins) throw new SunbirdCloudJsonError("invalid_request");
    const changedPins = accountId && pins && mergeClassicPinDmsAccount(plugins, accountId, pins.serialized);
    if (!changedSettings && !changedPins) return entry.etag;
    const ciphertext = session.encrypt(JSON.stringify(backup), nonceSource);
    return (await putSettings(cloud, entry.etag, ciphertext, isCurrent)).etag;
}

export function isSunbirdCloudThemeFile(value: unknown): value is string {
    return safeThemeName(value) && /\.theme\.css$/i.test(value) && readSunbirdThemeSelection([value])?.[0] === value;
}

export type SunbirdCloudThemeUpdate = { operation: "append"; file: string; } | { operation: "mirror"; file: string | null; };

async function readThemeUpdate(
    cloud: Pick<Cloud, "getSettings">,
    session: DecryptSession,
    entry: CloudManifestEntry,
    update: SunbirdCloudThemeUpdate,
    isCurrent: () => boolean
) {
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    const { file } = update;
    if (!isSunbirdCloudThemeFile(file) && (update.operation !== "mirror" || file !== null)) {
        throw new SunbirdCloudJsonError("invalid_request");
    }
    const backup = await readSettingsBackup(cloud, session, entry);
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    const { settings } = parseBackupObject(backup);
    const hasSelection = Object.hasOwn(settings, "enabledThemes");
    const selection = hasSelection ? settings.enabledThemes : [];
    if (!Array.isArray(selection) || selection.length > MAX_THEMES || !selection.every((value): value is string =>
        safeThemeName(value) || (typeof value === "string" && readSunbirdThemeSelection([value])?.[0] === value)
    )) {
        throw new SunbirdCloudJsonError("invalid_request");
    }
    if (update.operation === "append") {
        if (selection.includes(update.file)) return { backup, settings, selection, next: undefined };
        if (selection.length >= MAX_THEMES) throw new SunbirdCloudJsonError("capacity");
        return { backup, settings, selection, next: [...selection, update.file] };
    }

    if (selection.some(value => /[\p{Cc}\p{Bidi_Control}\u2028\u2029\uD800-\uDFFF]/u.test(value))) {
        throw new SunbirdCloudJsonError("invalid_request");
    }
    const localSelection = file === null ? [] : [file];
    const unchanged = hasSelection && selection.length === localSelection.length && selection.every((value, i) => value === localSelection[i]);
    return { backup, settings, selection, next: unchanged ? undefined : localSelection };
}

export async function reviewSunbirdCloudJsonThemeUpdate(
    cloud: Pick<Cloud, "getSettings">,
    session: DecryptSession,
    entry: CloudManifestEntry,
    update: SunbirdCloudThemeUpdate,
    isCurrent: () => boolean
) {
    const { selection, next } = await readThemeUpdate(cloud, session, entry, update, isCurrent);
    return { selection, changed: next !== undefined };
}

export async function writeSunbirdCloudJsonThemeUpdate(
    cloud: Pick<Cloud, "getSettings" | "putSettings">,
    session: WriteSession,
    entry: CloudManifestEntry,
    update: SunbirdCloudThemeUpdate,
    nonceSource: SunbirdCloudNonceSource,
    isCurrent: () => boolean
) {
    const { backup, settings, next } = await readThemeUpdate(cloud, session, entry, update, isCurrent);
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    if (!next) return entry;
    settings.enabledThemes = next;
    const ciphertext = session.encrypt(JSON.stringify(backup), nonceSource);
    return putSettings(cloud, entry.etag, ciphertext, isCurrent);
}

function normalizedQuickCss(css: string) {
    if (typeof css !== "string") throw new SunbirdCloudJsonError("invalid_request");
    if (css.length > maxSunbirdCloudQuickCssBytes) throw new SunbirdCloudJsonError("capacity");
    if (css.includes("\0")) throw new SunbirdCloudJsonError("invalid_request");

    // UTF-16 code units need an explicit check so the byte limit and malformed input
    // handling are identical with and without the host's optional TextEncoder.
    let bytes = 0;
    for (let index = 0; index < css.length; index++) {
        const code = css.charCodeAt(index);
        if (code <= 0x7f) bytes++;
        else if (code <= 0x7ff) bytes += 2;
        else if (code < 0xd800 || code > 0xdfff) bytes += 3;
        else {
            const trail = css.charCodeAt(++index);
            if (code > 0xdbff || !(trail >= 0xdc00 && trail <= 0xdfff)) {
                throw new SunbirdCloudJsonError("invalid_request");
            }
            bytes += 4;
        }
        if (bytes > maxSunbirdCloudQuickCssBytes) throw new SunbirdCloudJsonError("capacity");
    }
    return css.trim() ? css : "";
}

export async function writeSunbirdCloudJsonQuickCss(
    cloud: Pick<Cloud, "putQuickCss">,
    session: Pick<WriteSession, "encrypt">,
    entry: CloudManifestEntry | null,
    css: string,
    nonceSource: SunbirdCloudNonceSource,
    isCurrent: () => boolean
) {
    if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
    if (entry !== null && (!entry || entry.key !== "quickCss" || entry.etag !== `"${entry.version}-${entry.checksum}"`)) {
        throw new SunbirdCloudJsonError("invalid_request");
    }
    const revision = entry === null ? "*" : entry.etag;
    const text = normalizedQuickCss(css);

    const ciphertext = session.encrypt(text, nonceSource);
    try {
        if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        const updated = await cloud.putQuickCss(encryptedUpload(ciphertext, revision), isCurrent);
        if (!isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        return updated.etag;
    } finally {
        ciphertext.fill(0);
    }
}

export async function updateSunbirdCloudJsonPreferences(hostFetch: HostFetch, cloudKey: string, source: string, encrypt: Encrypt) {
    const preferences = readSunbirdPreferences(source, { preserveMissing: true });
    const session = createSunbirdCloudCrypto(cloudKey);
    try {
        const cloud = createSunbirdCloudJsonClient(hostFetch, session.getAuthorization);
        const { backup, entry } = await readExistingBackup(cloud, session);
        const { settings: { plugins } } = parseBackupObject(backup);

        const changed = mergeSunbirdPreferences(plugins, preferences);
        if (!changed) return { changed, version: entry.version };

        const ciphertext = await encrypt(cloudKey, JSON.stringify(backup));
        const updated = await putSettings(cloud, entry.etag, ciphertext);
        return { changed, version: updated.version };
    } finally {
        session.close();
    }
}

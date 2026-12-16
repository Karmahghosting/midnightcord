/*
 * Save and restore supported Midnightcord settings through Sunbird's local file dialogs.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { abbreviationDataStoreKey, readClassicAbbreviationBackup, readNativeAbbreviationBackup } from "./abbreviation.mjs";
import { decodeSunbirdCloudText, encodeSunbirdText } from "./cloud-crypto.mjs";
import { registerSunbirdCloudDirect } from "./cloud-direct-sync.mjs";
import {
    isQuickCssOnlyExport, maxVencordExportBytes, prepareVencordQuickCssImport, readVencordExportQuickCss, readVencordInstallationFiles,
    type VencordSettingsFile
} from "./cloud-file-quickcss.mjs";
import {
    installVencordLocalThemes, prepareVencordThemeImport, readVencordExportThemeSelection,
    type InstallLocalCss, type VencordInstalledThemeHost
} from "./cloud-file-themes.mjs";
import { registerSunbirdCloudFirstRun } from "./cloud-first-run.mjs";
import { cloudCompanionLabel, registerSunbirdCloudLoopback, supportsSunbirdCloudCompanion } from "./cloud-loopback-sync.mjs";
import type { createSunbirdNativeCloud } from "./cloud-native-entropy.mjs";
import { createSunbirdRememberedCloud } from "./cloud-remembered.mjs";
import type { SunbirdUploadItem, SunbirdUploadProgress } from "./cloud-upload-progress.mjs";
import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mts";
import { classicTagList, readClassicTagSettings, readNativeTagSettings, tagField, type SunbirdTagSettingsStore } from "./custom-command-tags.mts";
import {
    keywordRulesDataStoreKey, keywordRulesSettingKey, readClassicKeywordRulesBackup, readNativeKeywordRulesBackup
} from "./keyword-notify-rules.mts";
import { emptyPinDmsCategories, pinDmsCloudField, readCloudPinDmsSetting, type SunbirdPinDmsCloudStore } from "./pin-dms-archive.mts";
import { isPortableSettingValue, isSnowflake, portableSettingFields, readPortableSetting, writePortableSetting } from "./portable-settings.mjs";
import * as preferencesModule from "./preferences.ts";
import { readNativeTextReplaceRules, readTextReplaceFileSettings, textRuleFields } from "./text-replace-rule-settings.mts";
import type { SunbirdPreferenceValue as Value } from "./preferences.ts";
import { readClassicUrlPatternSetting, readNativeUrlPatterns, urlPatternField } from "./url-highlighter-settings.mjs";
import { type PrepareSunbirdWasmRestore, runWasmRestore, type SunbirdWasmRestore } from "./wasm-settings-backup.mts";
import { clockMinutes, clockText, sharedPortableSettingFields, sharedSettingTitles } from "./wasm-settings-providers.mjs";
import type { PendingWasmSetting, SunbirdWasmAutomaticSettings } from "./wasm-settings-sync.mts";

const { readSunbirdPreferencesFromObject } = (Reflect.get(preferencesModule, "default") as typeof preferencesModule | undefined) ?? preferencesModule;
const title = "Restauration Cloud";
const abbreviationKey = "abbreviationEntries";
const abbreviationCaseKey = "abbreviationCaseSensitive";
const abbreviationLabel = "Liste des abréviations";
const keywordRulesLabel = "Règles de mots-clés KeywordNotify";
const pinDmsLocalConflict = "Certaines épingles Cloud se trouvent déjà dans « Sans catégorie » ou dépassent la limite locale. Déplace ou retire les épingles locales puis utilise « Télécharger du Cloud ».";
type Preferences = ReturnType<typeof readSunbirdPreferencesFromObject>;
const directSettingFields = [...portableSettingFields, ...textRuleFields, tagField, pinDmsCloudField];
type SettingField = typeof directSettingFields[number];
type SettingDefinition = {
    title: string;
    default?: Value;
    options?: readonly { value: string; label?: string; }[];
    onChange?(value: Value): void;
};
type ReadOnlySettings = Partial<Record<string, { title: string; default?: Value; read(): Value | undefined; }>>;
type LocalChange = { read(): Value | undefined; write(previous: Value, next: Value): void; };
type SettingChange = {
    key: string; value: Value; previous: Value; definition: SettingDefinition;
    preview?: string; comparable?: Value; local?: LocalChange;
};
type RestoreLocation = { active(): boolean; keywordScope(): boolean; };
interface CommandContext {
    currentUserId: string | null;
    channelId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}
type SaveLocalFile = (file: { filename: string; data: Uint8Array; }) => Promise<
    "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed"
>;
interface Host {
    commands?: {
        register?(command: {
            name: string;
            description: string;
            options: ({
                name: string; type: "attachment"; required: true; description: string;
            } | {
                name: string; type: "text"; required: true; description: string; minLength: number; maxLength: number;
            })[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    onAccountSwitch(listener: (userId: string) => void): void;
    onUnload(cleanup: () => void): void;
    fetch?(url: string, init: { method: "GET" | "PUT" | "DELETE"; headers: Record<string, string>; body?: string; }): Promise<{
        status: number; ok: boolean; text(): string;
    }>;
    fetchBytes?: Parameters<typeof registerSunbirdCloudDirect>[0]["fetchBytes"];
    sleep?(ms: number): Promise<void>;
    themes?: Parameters<typeof registerSunbirdCloudDirect>[0]["themes"] & Partial<VencordInstalledThemeHost> & {
        installLocalCssForForeground?: InstallLocalCss;
    };
    storage?: Parameters<typeof createSunbirdRememberedCloud>[0];
    discord?: { me?: Parameters<typeof createSunbirdRememberedCloud>[2]; foregroundUser?(): string | null; };
    ui: {
        copy(text: string): void;
        toast?(text: string): void;
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; };
        chooseLocalFile?: Parameters<typeof registerSunbirdCloudDirect>[0]["ui"]["chooseLocalFile"];
        chooseLocalFiles?(options: { maxBytes: number; maxFiles: number; }): Promise<VencordSettingsFile[] | null>;
        offerFileDownload?: SaveLocalFile;
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        openRevocablePage?: Parameters<typeof registerSunbirdCloudLoopback>[0]["ui"]["openRevocablePage"];
    };
}

function choice(value: Value, definition: SettingDefinition) {
    if (typeof value === "boolean") return value ? "activé" : "désactivé";
    if (typeof value === "number") return String(value);
    const label = definition.options?.find(option => option.value === value)?.label;
    return label ?? (value === "metric" ? "métrique" : value === "imperial" ? "impérial" : value);
}

function preferenceValue(preferences: Preferences, field: SettingField) {
    const stored = readPortableSetting(preferences[field.plugin], field);
    if ("textRules" in field) return readNativeTextReplaceRules(stored, field.textRules)?.serialized;
    if ("tagList" in field) return readNativeTagSettings(stored)?.serialized;
    if ("pinList" in field) return readCloudPinDmsSetting(stored)?.serialized;
    if (!isPortableSettingValue(field, stored)) return;
    if (field.nativeBoolean && typeof stored === "boolean") return stored ? field.nativeBoolean.on : field.nativeBoolean.off;
    if (field.nativeClockMinutes) return clockMinutes(stored);
    if (field.nativeNumericSelect && typeof stored === "number") return String(stored);
    return stored;
}

function backupValue(field: SettingField, native: unknown): Value | undefined {
    if ("textRules" in field) return readNativeTextReplaceRules(native, field.textRules)?.serialized;
    if ("tagList" in field) return readNativeTagSettings(native)?.serialized;
    if ("pinList" in field) return readCloudPinDmsSetting(native)?.serialized;
    if (field.key === urlPatternField.key) return readNativeUrlPatterns(native)?.serialized;
    if (field.nativeBoolean) {
        if (native === field.nativeBoolean.on) return true;
        if (native === field.nativeBoolean.off) return false;
        return;
    }
    if (field.nativeClockMinutes) return clockText(native);
    if (field.nativeNumericSelect) {
        if (typeof native !== "string") return;
        const number = Number(native);
        return String(number) === native && isPortableSettingValue(field, number) ? number : undefined;
    }
    return isPortableSettingValue(field, native) ? native : undefined;
}

function exportWasmRecoverySettings(plan: SunbirdWasmRestore) {
    const field = sharedPortableSettingFields.find(field => field.key === plan.key);
    if (!field) return;
    const previous = backupValue(field, plan.previous);
    if (previous === undefined) return;
    const options: Preferences[string] = {};
    writePortableSetting(options, field, previous);
    return { plugins: { [field.plugin]: options } };
}

export function registerCloudSettingsImport(
    host: Host,
    definitions: Partial<Record<string, SettingDefinition>>,
    settings: Record<string, Value | undefined>,
    nativeCloud?: ReturnType<typeof createSunbirdNativeCloud>,
    canPresentOnboarding?: () => boolean,
    readOnlySettings: ReadOnlySettings = {},
    prepareWasmRestore?: PrepareSunbirdWasmRestore,
    automaticWasmSettings?: SunbirdWasmAutomaticSettings,
    tagSettings?: SunbirdTagSettingsStore,
    pinDms?: SunbirdPinDmsCloudStore
) {
    let unloaded = false;
    let activeAccount: string | undefined;
    let pending: object | undefined;
    let pendingExport: { revoked: boolean; } | undefined;
    const cloudLocation = sunbirdAccountLocation(host);
    const hasCloudLocation = typeof cloudLocation.currentPlace === "function";
    const usesForegroundUser = typeof host.discord?.foregroundUser === "function";

    function isActiveAccount(userId: string | null) {
        return !unloaded && Boolean(userId && /^\d{17,20}$/.test(userId) && (activeAccount === undefined || activeAccount === userId)
            && (!usesForegroundUser || resolveSunbirdCommandAccount(cloudLocation, { currentUserId: userId }) === userId));
    }

    const tagDefinition: SettingDefinition = { title: tagField.label, default: "[]" };
    const pinDefinition: SettingDefinition = { title: pinDmsCloudField.label, default: emptyPinDmsCategories };
    const shouldReceivePins = (accountId?: string) => Boolean(accountId && isActiveAccount(accountId) && pinDms?.acceptsAutomaticReceive(accountId));
    const shouldSendPins = (accountId?: string) => Boolean(accountId && isActiveAccount(accountId) && pinDms?.acceptsAutomaticSend?.(accountId));
    function readLocalSetting(key: string, accountId?: string) {
        if (key === tagField.key) return accountId && isActiveAccount(accountId) ? tagSettings?.read(accountId) : undefined;
        if (key === pinDmsCloudField.key) return accountId && isActiveAccount(accountId) ? pinDms?.read(accountId) : undefined;
        return sharedSettingTitles.has(key) ? readOnlySettings[key]?.read() : settings[key] ?? readOnlySettings[key]?.read();
    }

    function exportLocalSettings(accountId: string | null) {
        const plugins: Preferences = {};
        for (const field of portableSettingFields) {
            const { plugin, key } = field;
            if (key === urlPatternField.key) continue;
            const value = backupValue(field, readLocalSetting(key));
            if (value !== undefined) writePortableSetting(plugins[plugin] ??= {}, field, value);
        }
        const textReplace: Record<string, unknown> = { ...plugins.TextReplace };
        for (const { option, key } of textRuleFields) {
            const rules = readNativeTextReplaceRules(readLocalSetting(key), option);
            if (rules) textReplace[option] = rules.rows;
        }
        const models = readNativeTagSettings(readLocalSetting(tagField.key, accountId ?? undefined));
        const patterns = readNativeUrlPatterns(readLocalSetting(urlPatternField.key));
        return {
            plugins: {
                ...plugins,
                ...(Object.keys(textReplace).length && { TextReplace: textReplace }),
                ...(models && { CustomCommands: { ...plugins.CustomCommands, tagsList: classicTagList(models.tags) } }),
                ...(patterns && { UrlHighlighter: { ...plugins.UrlHighlighter, patterns: patterns.rows } })
            }
        };
    }

    function exportLocalAbbreviations() {
        const caseSensitive = settings[abbreviationCaseKey];
        const saved = typeof caseSensitive === "boolean" && readNativeAbbreviationBackup(settings[abbreviationKey], caseSensitive);
        return saved ? { dataStore: [[abbreviationDataStoreKey, saved.entries]] } : {};
    }

    function plan(preferences: Preferences, wasmPlans: readonly SunbirdWasmRestore[] = [],
        textRules = textRuleFields.flatMap(({ option, key, label }) => {
            const value = preferences.TextReplace?.[option];
            return value === undefined ? [] : [{ kind: option, setting: key, label, incoming: readNativeTextReplaceRules(value, option) }];
        }), accountId?: string, automaticPins = false) {
        const changes: SettingChange[] = [];
        const unavailable = [];
        for (const field of portableSettingFields) {
            const { plugin, key } = field;
            const value = preferenceValue(preferences, field);
            if (value === undefined) continue;
            const wasmTitle = sharedSettingTitles.get(key);
            if (wasmTitle) {
                if (!wasmPlans.some(candidate => candidate.key === key)) unavailable.push(wasmTitle);
                continue;
            }
            const definition = definitions[key];
            const previous = settings[key];
            if (key === urlPatternField.key) {
                const incoming = readNativeUrlPatterns(value);
                if (!incoming) continue;
                const existing = readNativeUrlPatterns(previous);
                if (existing?.serialized === incoming.serialized) continue;
                if (!definition || typeof previous !== "string" || !Object.getOwnPropertyDescriptor(settings, key)?.set) {
                    unavailable.push(urlPatternField.label);
                    continue;
                }
                changes.push({
                    key, value: incoming.serialized, previous, comparable: existing?.serialized, definition,
                    preview: `${urlPatternField.label} · ${existing ? existing.rows.length : "Liste locale invalide"} → ${incoming.rows.length} motif(s)`
                });
                continue;
            }
            if (value === previous) continue;
            if (!definition || previous === undefined || !Object.getOwnPropertyDescriptor(settings, key)?.set) {
                unavailable.push(definition?.title ?? plugin);
                continue;
            }
            changes.push({ key, value, previous, definition });
        }
        for (const { kind, setting: key, label, incoming } of textRules) {
            const definition = definitions[key];
            const previous = settings[key];
            if (!incoming) {
                unavailable.push(label + " · liste invalide ou trop volumineuse");
                continue;
            }
            if (!definition || typeof previous !== "string" || !Object.getOwnPropertyDescriptor(settings, key)?.set) {
                unavailable.push(label);
                continue;
            }
            const existing = readNativeTextReplaceRules(previous, kind);
            if (existing?.serialized === incoming.serialized) continue;
            const size = incoming.rows.length;
            const before = existing ? String(existing.rows.length) : "Liste locale invalide";
            changes.push({
                key, value: incoming.serialized, previous, comparable: existing?.serialized, definition,
                preview: label + " · " + before + " → " + size + " règle(s)"
            });
        }
        const incomingTags = readNativeTagSettings(preferences[tagField.plugin]?.[tagField.option]);
        if (incomingTags) {
            const previous = readLocalSetting(tagField.key, accountId);
            const currentTags = readNativeTagSettings(previous);
            if (!tagSettings || !accountId || typeof previous !== "string" || !currentTags) {
                unavailable.push(tagField.label);
            } else if (incomingTags.serialized !== previous) {
                const local: LocalChange = {
                    read: () => readLocalSetting(tagField.key, accountId),
                    write(expected, next) {
                        if (typeof expected !== "string" || typeof next !== "string"
                            || !tagSettings.compareAndSet(accountId, expected, next)) throw new Error();
                    }
                };
                changes.push({
                    key: tagField.key, value: incomingTags.serialized, previous, definition: tagDefinition, local,
                    preview: tagField.label + " · " + currentTags.tags.length + " → " + incomingTags.tags.length + " modèle(s)"
                });
            }
        }
        const incomingPins = readCloudPinDmsSetting(preferences.PinDMs?.[pinDmsCloudField.option]);
        if (incomingPins && (!automaticPins || shouldReceivePins(accountId))) {
            const previous = readLocalSetting(pinDmsCloudField.key, accountId);
            const currentPins = readCloudPinDmsSetting(previous);
            if (!pinDms || !accountId || typeof previous !== "string" || !currentPins) {
                unavailable.push(pinDmsCloudField.label);
            } else if (incomingPins.serialized !== previous) {
                if (!pinDms.canApply(accountId, incomingPins.serialized)) {
                    unavailable.push(pinDmsLocalConflict);
                    return { changes, unavailable };
                }
                const authorized = () => !automaticPins || shouldReceivePins(accountId);
                const local: LocalChange = {
                    read: () => authorized() ? readLocalSetting(pinDmsCloudField.key, accountId) : undefined,
                    write(expected, next) {
                        if (!authorized() || typeof expected !== "string" || typeof next !== "string"
                            || !pinDms.compareAndSet(accountId, expected, next)) throw new Error();
                    }
                };
                const count = (categories: typeof incomingPins.categories) => categories.reduce((total, category) => total + category.ids.length, 0);
                changes.push({
                    key: pinDmsCloudField.key, value: incomingPins.serialized, previous, definition: pinDefinition, local,
                    preview: pinDmsCloudField.label + " · "
                        + (currentPins.categories.length - 1) + " → " + (incomingPins.categories.length - 1) + " catégorie(s) · "
                        + count(currentPins.categories) + " → " + count(incomingPins.categories) + " épingle(s)"
                });
            }
        }
        return { changes, unavailable };
    }

    function readPrevious(change: SettingChange) {
        return change.local ? change.local.read() : settings[change.key];
    }

    function apply(changes: ReturnType<typeof plan>["changes"]) {
        const attempted = [];
        try {
            for (const change of changes) {
                attempted.push(change);
                if (change.local) change.local.write(change.previous, change.value);
                else settings[change.key] = change.value;
                if (readPrevious(change) !== change.value) throw new Error();
            }
        } catch {
            for (const { key, previous, value, local } of attempted.reverse()) {
                try {
                    if (local) {
                        if (local.read() === value) local.write(value, previous);
                    } else if (settings[key] !== previous) settings[key] = previous;
                } catch { }
            }
            return { applied: false, needsRestart: false };
        }
        // Sunbird's programmatic setters do not invoke the settings callbacks.
        let needsRestart = false;
        for (const { definition, value } of changes) {
            try { definition.onChange?.(value); } catch { needsRestart = true; }
        }
        return { applied: true, needsRestart };
    }

    function previewPlan({ changes, unavailable }: ReturnType<typeof plan>) {
        return changes.map(({ previous, value, definition, preview }) =>
            preview ?? definition.title + " · " + choice(previous, definition) + " → " + choice(value, definition)
        ).join("\n") + (unavailable.length ? "\n\nRéglages indisponibles pour cet import\n" + unavailable.join("\n") : "");
    }

    function prepareSettingsDownload(preferences: Preferences, accountId: string) {
        const proposed = plan(preferences, [], undefined, accountId);
        const { changes } = proposed;
        if (!changes.length) {
            if (proposed.unavailable.includes(pinDmsLocalConflict)) host.ui.toast?.(pinDmsLocalConflict);
            return;
        }
        const isUnchanged = () => changes.every(change => readPrevious(change) === change.previous);
        return {
            preview: previewPlan(proposed),
            isUnchanged,
            apply() {
                if (!isUnchanged()) return { applied: false, needsRestart: false };
                const result = apply(changes);
                return { ...result, ...(result.applied && { settings: changes.map(({ key, value }) => ({ key, value })) }) };
            }
        };
    }

    function readSyncSetting(field: SettingField, uploadOnly: boolean, accountId?: string) {
        const { key } = field;
        if (field === pinDmsCloudField) {
            if (!shouldSendPins(accountId) && (uploadOnly || !shouldReceivePins(accountId))) return;
            const value = readLocalSetting(key, accountId);
            return typeof value === "string" ? { local: value, stored: value } : undefined;
        }
        if (field === tagField) {
            const value = readLocalSetting(key, accountId);
            return typeof value === "string" ? { local: value, stored: value } : undefined;
        }
        const outgoingOnly = uploadOnly || sharedSettingTitles.has(key);
        const property = Object.getOwnPropertyDescriptor(settings, key);
        if (outgoingOnly) {
            if ((!property || !Object.hasOwn(definitions, key) || !definitions[key]) && !readOnlySettings[key]) return;
        } else if (!property?.set) return;
        const local = outgoingOnly ? readLocalSetting(key) : settings[key];
        const stored = backupValue(field, local);
        if (local !== undefined && stored !== undefined) return { local: "textRules" in field || key === urlPatternField.key ? stored : local, stored };
    }

    function capture(uploadOnly: boolean, fields: readonly SettingField[], accountId?: string) {
        const baseline = new Map<string, Value>();
        for (const field of fields) {
            const value = readSyncSetting(field, uploadOnly, accountId);
            if (value) baseline.set(field.key, value.local);
        }
        return {
            accountId, fields, baseline, remote: null as Map<string, Value> | null, pins: { seenRemote: false, receiveEnabled: false },
            conflicts: new Set<string>(), wasmConsents: new Map<string, object>()
        };
    }

    function prepareInitialSettings(accountId: string) {
        const available: { field: SettingField; definition: SettingDefinition; local: Value; value: Value; }[] = [];
        for (const field of directSettingFields) {
            if (field === pinDmsCloudField && !shouldSendPins(accountId)) continue;
            const definition = field === tagField ? tagDefinition : field === pinDmsCloudField ? pinDefinition
                : definitions[field.key] ?? readOnlySettings[field.key];
            const local = readLocalSetting(field.key, accountId);
            const value = backupValue(field, local);
            if (definition && local !== undefined && value !== undefined) available.push({ field, definition, local, value });
        }

        function prepare(selected: typeof available) {
            if (!selected.length) return;
            const preferences: Preferences = {};
            for (const { field, value } of selected) {
                writePortableSetting(preferences[field.plugin] ??= {}, field, value);
            }
            return {
                preferences,
                preview: selected.map(({ field, definition, local }) => {
                    const value = "textRules" in field ? (readNativeTextReplaceRules(local, field.textRules)?.rows.length ?? 0) + " règle(s)"
                        : field === tagField ? (readNativeTagSettings(local)?.tags.length ?? 0) + " modèle(s)"
                        : "pinList" in field ? ((readCloudPinDmsSetting(local)?.categories.length ?? 1) - 1) + " catégorie(s) nommée(s)"
                        : field.key === urlPatternField.key ? (readNativeUrlPatterns(local)?.rows.length ?? 0) + " motif(s)"
                        : "nativeClockMinutes" in field && field.nativeClockMinutes ? clockText(local) : choice(local, definition);
                    return field.plugin + " · " + definition.title + " · " + value;
                }).join("\n"),
                isUnchanged: () => selected.every(({ field, local }) =>
                    (field !== pinDmsCloudField || shouldSendPins(accountId)) && readLocalSetting(field.key, accountId) === local)
            };
        }

        return {
            modified: prepare(available.filter(({ field, definition, local, value }) => definition.default !== undefined
                && ("textRules" in field || field.key === urlPatternField.key ? value !== backupValue(field, definition.default) : local !== definition.default))),
            all: prepare(available)
        };
    }

    function maySendSettings(sent: ReadonlyMap<SettingField, Value>, uploadOnly: boolean, accountId?: string) {
        return () => {
            try {
                for (const [field, value] of sent) {
                    if (field === pinDmsCloudField && !shouldSendPins(accountId)) return false;
                    if (readSyncSetting(field, uploadOnly, accountId)?.local !== value) return false;
                }
                return true;
            } catch {
                return false;
            }
        };
    }

    function queueWasmChange(
        queue: ((change: PendingWasmSetting) => void) | undefined,
        key: string, previous: Value, next: Value | null | undefined, consent: object, acknowledge: () => void, conflict: () => void
    ) {
        if (queue && (typeof previous === "number" || typeof previous === "boolean") && typeof next === typeof previous
            && (typeof next === "number" || typeof next === "boolean")) queue({ key, previous, next, consent, acknowledge, conflict });
    }

    function reconcileRemembered(
        preferences: Preferences, state: ReturnType<typeof capture>, { fresh, progress }: SunbirdUploadItem,
        canWrite: boolean, applyIncoming: boolean, queueWasm: ((change: PendingWasmSetting) => void) | undefined, unsupportedSettings: readonly string[]
    ) {
        const plugins: Preferences = {};
        const sent = new Map<SettingField, Value>();
        const received = new Set<string>();
        let changedBeforeVerification = false;
        let newConflict = false;
        let pinsConflict = false;
        for (const field of state.fields) {
            const { plugin, key } = field;
            if (unsupportedSettings.includes(key)) continue;
            const pins = field === pinDmsCloudField;
            const sendPins = pins && canWrite && shouldSendPins(state.accountId);
            const receivePins = pins && applyIncoming && shouldReceivePins(state.accountId);
            const beginningPinReceive = receivePins && !state.pins.receiveEnabled;
            if (pins) state.pins.receiveEnabled = receivePins;
            const value = readSyncSetting(field, !applyIncoming, state.accountId);
            if (!value || (pins && !sendPins && !receivePins)) {
                state.baseline.delete(key);
                state.wasmConsents.delete(key);
                if (field !== pinDmsCloudField) progress.omit(key);
                continue;
            }
            const { local, stored } = value;
            const remote = preferenceValue(preferences, field) ?? null;
            const baseline = state.baseline.get(key);
            if (pins && remote === null) {
                if (sendPins && !progress.has(key) && local !== emptyPinDmsCategories) {
                    if (baseline !== undefined && baseline !== local) {
                        progress.record(key, local, null, true);
                        changedBeforeVerification = true;
                    } else {
                        writePortableSetting(plugins[plugin] ??= {}, field, stored);
                        sent.set(field, local);
                    }
                }
                continue;
            }
            const shared = sharedSettingTitles.has(key);
            const consent = shared && applyIncoming && queueWasm ? automaticWasmSettings?.consentFor(key) : undefined;
            const canReceive = pins ? receivePins : applyIncoming && (!shared || Boolean(consent));
            const protectedDefault = field === tagField ? tagDefinition.default : field === pinDmsCloudField ? pinDefinition.default : undefined;
            if (protectedDefault !== undefined && (canReceive || sendPins) && !progress.has(key) && local !== protectedDefault
                && remote !== null && local !== remote) {
                progress.record(key, local, remote, true);
                state.baseline.set(key, local);
                newConflict = true;
                continue;
            }
            const freshConsent = Boolean(consent && state.wasmConsents.get(key) !== consent);
            const receivingToEmptyPins = field === pinDmsCloudField && !progress.has(key) && local === emptyPinDmsCategories
                && (baseline === undefined || baseline === emptyPinDmsCategories);
            const initial = freshConsent || receivingToEmptyPins ? baseline ?? local : fresh || !canReceive ? baseline : undefined;
            const action = progress.observe(key, local, remote, initial, canReceive, freshConsent || beginningPinReceive);
            state.baseline.set(key, local);
            if (!consent) state.wasmConsents.delete(key);
            else if (action !== "receive") state.wasmConsents.set(key, consent);
            if (action === "unverified") changedBeforeVerification = true;
            if (action === "conflict") newConflict = true;
            if (action === "receive") {
                if (pins && typeof remote === "string" && state.accountId && !pinDms?.canApply(state.accountId, remote)) {
                    progress.record(key, local, remote, true);
                    pinsConflict = true;
                } else if (consent && remote !== null) queueWasmChange(queueWasm, key, local, remote, consent, () => {
                    progress.record(key, remote);
                    state.baseline.set(key, remote);
                    state.wasmConsents.set(key, consent);
                }, () => {
                    progress.record(key, local, remote, true);
                    state.wasmConsents.set(key, consent);
                });
                else received.add(key);
            }
            if (action !== "send" || (pins && !sendPins)) continue;
            writePortableSetting(plugins[plugin] ??= {}, field, stored);
            sent.set(field, local);
        }
        if (received.size) {
            const changes = plan(preferences, [], undefined, state.accountId, true).changes.filter(({ key }) => received.has(key));
            const result = apply(changes);
            if (!result.applied) throw new Error("Impossible d’appliquer les réglages Cloud.");
            for (const { key, value } of changes) {
                progress.record(key, value);
                state.baseline.set(key, value);
            }
            if (result.needsRestart) host.ui.toast?.("Redémarre le plugin pour terminer l’application des réglages Cloud.");
        }
        if (changedBeforeVerification) host.ui.toast?.("Des réglages ont changé avant la première vérification. Vérifie leur aperçu avant de les envoyer.");
        if (newConflict) host.ui.toast?.("Des réglages ont été modifiés des deux côtés. Les valeurs en conflit ont été gardées sur chaque appareil.");
        if (pinsConflict) host.ui.toast?.(pinDmsLocalConflict);
        if (!sent.size) return;
        return {
            plugins,
            canSend: maySendSettings(sent, !applyIncoming, state.accountId),
            acknowledge() {
                for (const [field, value] of sent) progress.record(field.key, value);
            }
        };
    }

    function recordSettingsUpload(preferences: Preferences, progress: SunbirdUploadProgress, initial?: ReturnType<typeof capture>, historical = false) {
        for (const field of directSettingFields) {
            const remote = preferenceValue(preferences, field);
            if (field === pinDmsCloudField) {
                if (remote !== undefined && !historical) progress.record(field.key, remote);
                continue;
            }
            const local = initial ? initial.baseline.get(field.key) : remote;
            if (local !== undefined) {
                progress.record(field.key, local, remote ?? null);
            } else if (historical && remote !== undefined) {
                const current = readSyncSetting(field, false, initial?.accountId)?.local;
                if (current !== undefined) progress.record(field.key, current, remote, current !== remote);
            }
        }
    }

    function reconcile(
        preferences: Preferences, state: ReturnType<typeof capture>, canWrite: boolean,
        applyIncoming = true, checkpoint?: SunbirdUploadItem, queueWasm?: (change: PendingWasmSetting) => void,
        unsupportedSettings: readonly string[] = [], restoreHistory = false, pinDmsCheckpoint?: SunbirdUploadItem
    ) {
        if (checkpoint) return reconcileRemembered(preferences, state, checkpoint, canWrite, applyIncoming, queueWasm, unsupportedSettings);
        if (pinDmsCheckpoint) {
            reconcileRemembered(preferences, { ...state, fields: [pinDmsCloudField] }, pinDmsCheckpoint, false, applyIncoming, undefined, unsupportedSettings);
        }
        const { baseline, conflicts } = state;
        const incoming = new Map<string, Value>();
        const plugins: Preferences = {};
        const sent = new Map<SettingField, Value>();
        let newConflict = false;
        let changedBeforeVerification = false;
        let pinsConflict = false;
        let wasmLocalConflict = false;
        for (const field of state.fields) {
            const { plugin, key } = field;
            if (pinDmsCheckpoint && field === pinDmsCloudField) continue;
            if (unsupportedSettings.includes(key)) continue;
            const pins = field === pinDmsCloudField;
            const sendPins = pins && canWrite && shouldSendPins(state.accountId);
            const receivePins = pins && applyIncoming && shouldReceivePins(state.accountId);
            const remote = preferenceValue(preferences, field);
            if (remote !== undefined) incoming.set(key, remote);
            if (pins && remote !== undefined) state.pins.seenRemote = true;
            const shared = sharedSettingTitles.has(key);
            const consent = shared && applyIncoming && queueWasm ? automaticWasmSettings?.consentFor(key) : undefined;
            const canReceive = pins ? receivePins : applyIncoming && (!shared || Boolean(consent));
            if ((!shared && field !== pinDmsCloudField && applyIncoming && !baseline.has(key))
                || (applyIncoming && !canReceive && !canWrite)) continue;
            const value = readSyncSetting(field, !applyIncoming, state.accountId);
            if (!value || (pins && !sendPins && !receivePins)) {
                if (!shared || canWrite) baseline.delete(key);
                continue;
            }
            const { local, stored } = value;
            const knownBaseline = baseline.has(key);
            if (!knownBaseline) {
                // A newly available native setting is a baseline, not a local edit.
                baseline.set(key, local);
                if (!canReceive && !sendPins) continue;
            }
            if (local !== baseline.get(key) && (!canWrite || !state.remote)) {
                if (consent) {
                    baseline.set(key, local);
                    if (local === remote) conflicts.delete(key);
                    else if (!conflicts.has(key)) {
                        conflicts.add(key);
                        wasmLocalConflict = true;
                    }
                } else if (canReceive) {
                    baseline.delete(key);
                } else if (local === remote) {
                    baseline.set(key, local);
                } else {
                    changedBeforeVerification = true;
                    conflicts.add(key);
                }
                continue;
            }
            const protectedDefault = field === tagField ? tagDefinition.default : field === pinDmsCloudField ? pinDefinition.default : undefined;
            if (protectedDefault !== undefined && (applyIncoming || sendPins) && !restoreHistory
                && (state.remote === null || (field === pinDmsCloudField && !knownBaseline))
                && local !== protectedDefault && remote !== undefined && local !== remote) {
                conflicts.add(key);
                newConflict = true;
                continue;
            }
            if (local === remote) {
                conflicts.delete(key);
                baseline.set(key, local);
                continue;
            }
            if (conflicts.has(key)) continue;
            if (pins && remote === undefined) {
                if (sendPins && !state.pins.seenRemote && local !== emptyPinDmsCategories) {
                    writePortableSetting(plugins[plugin] ??= {}, field, stored);
                    sent.set(field, local);
                }
                continue;
            }
            if (local === baseline.get(key)) {
                if (consent && remote !== undefined) {
                    queueWasmChange(queueWasm, key, local, remote, consent, () => baseline.set(key, remote), () => conflicts.add(key));
                }
                if (receivePins && typeof remote === "string" && state.accountId && !pinDms?.canApply(state.accountId, remote)) {
                    conflicts.add(key);
                    pinsConflict = true;
                }
                continue;
            }
            if (state.remote?.get(key) !== remote) {
                conflicts.add(key);
                newConflict = true;
                continue;
            }
            if (pins && !sendPins) continue;
            writePortableSetting(plugins[plugin] ??= {}, field, stored);
            sent.set(field, local);
        }

        let needsRestart = false;
        if (applyIncoming) {
            const { changes } = plan(preferences, [], undefined, state.accountId, true);
            const eligible = changes.filter(({ key, previous, comparable }) =>
                (!pinDmsCheckpoint || key !== pinDmsCloudField.key)
                && baseline.get(key) === (comparable ?? previous) && !conflicts.has(key));
            const result = apply(eligible);
            if (!result.applied) throw new Error("Impossible d’appliquer les réglages Cloud.");
            needsRestart = result.needsRestart;
            for (const { key, value } of eligible) baseline.set(key, value);
        }
        state.remote = incoming;
        if (changedBeforeVerification) host.ui.toast?.("Des réglages ont changé avant la première vérification. Vérifie leur aperçu avant de les envoyer.");
        if (newConflict) host.ui.toast?.("Des réglages ont été modifiés des deux côtés. Les valeurs en conflit ont été gardées sur chaque appareil.");
        if (wasmLocalConflict) host.ui.toast?.("Un réglage Rust a été modifié. Sa valeur locale est conservée.");
        if (pinsConflict) host.ui.toast?.(pinDmsLocalConflict);
        if (needsRestart) host.ui.toast?.("Redémarre le plugin pour terminer l’application des réglages Cloud.");
        if (!sent.size) return;
        return {
            plugins,
            canSend: maySendSettings(sent, !applyIncoming, state.accountId),
            acknowledge() {
                for (const [field, value] of sent) {
                    baseline.set(field.key, value);
                    incoming.set(field.key, value);
                }
            }
        };
    }

    const cloudHost = host.fetch && host.sleep && host.ui.toast ? {
        commands: usesForegroundUser && typeof host.ui.currentPlace !== "function" ? undefined : host.commands,
        fetch: host.fetch.bind(host),
        sleep: host.sleep.bind(host),
        ui: {
            currentPlace: cloudLocation.currentPlace?.bind(cloudLocation),
            chooseLocalFile: host.ui.chooseLocalFile?.bind(host.ui),
            showSheet: host.ui.showSheet.bind(host.ui), toast: host.ui.toast.bind(host.ui), copy: host.ui.copy?.bind(host.ui),
            supportsRevocablePageInput: host.ui.supportsRevocablePageInput,
            supportsRevocablePageOnClose: host.ui.supportsRevocablePageOnClose,
            openRevocablePage: host.ui.openRevocablePage?.bind(host.ui)
        }
    } : undefined;
    let direct: ReturnType<typeof registerSunbirdCloudDirect> | undefined;
    let firstRun: ReturnType<typeof registerSunbirdCloudFirstRun>;
    const sync = cloudHost && (typeof cloudHost.commands?.register === "function" || supportsSunbirdCloudCompanion(cloudHost.ui))
        ? registerSunbirdCloudLoopback(cloudHost, isActiveAccount, accountId => capture(false, portableSettingFields, accountId), reconcile,
            () => !direct?.isActive() && !direct?.isSetupOpen() && !pending)
        : undefined;
    if (cloudHost) {
        const getAccount = usesForegroundUser
            ? async () => {
                const id = resolveSunbirdCommandAccount(cloudLocation, { currentUserId: null });
                return id && isActiveAccount(id) ? { id } : null;
            }
            : typeof host.discord?.me === "function" ? host.discord.me.bind(host.discord) : undefined;
        const remembered = nativeCloud && createSunbirdRememberedCloud(host.storage, nativeCloud, getAccount);
        direct = registerSunbirdCloudDirect(
            {
                ...cloudHost, themes: host.themes, prepareNonceSource: nativeCloud?.prepareNonceSource, createKey: nativeCloud?.createKey,
                fetchBytes: host.fetchBytes?.bind(host),
                remembered, prepareInitialSettings, prepareSettingsDownload, prepareWasmRestore, automaticWasmSettings,
                pinDmsReceiveEnabled: pinDms && shouldReceivePins,
                onConfigured: () => firstRun?.markHandled()
            },
            isActiveAccount, () => !sync?.isActive() && !pending,
            (uploadOnly, accountId) => capture(uploadOnly, directSettingFields, accountId), reconcile, recordSettingsUpload,
            (changes, state, progress, pinDmsProgress) => {
                const syncedKeys = new Set(state.fields.map(({ key }) => key));
                for (const { key, value } of changes) {
                    if (!syncedKeys.has(key)) continue;
                    state.baseline.set(key, value);
                    state.remote?.set(key, value);
                    state.conflicts.delete(key);
                    const settingProgress = key === pinDmsCloudField.key ? pinDmsProgress ?? progress : progress;
                    settingProgress?.record(key, value);
                }
            }
        );
        if (canPresentOnboarding && cloudHost.ui.currentPlace) {
            firstRun = registerSunbirdCloudFirstRun({ storage: host.storage, sleep: cloudHost.sleep, showSheet: cloudHost.ui.showSheet }, {
                canPresent: () => !unloaded && !pending && canPresentOnboarding(),
                foregroundAccount() {
                    const id = cloudHost.ui.currentPlace?.()?.currentUserId;
                    return id && isActiveAccount(id) ? id : undefined;
                },
                isCloudActive: () => Boolean(direct?.isSetupOpen() || direct?.isActive() || sync?.isActive()),
                hasIdentity: () => remembered?.anyConfigured() === true,
                openSettings: direct.openSetup
            });
        }
    }

    host.onAccountSwitch(userId => {
        sync?.stop();
        direct?.stop();
        activeAccount = userId;
        pending = undefined;
        if (pendingExport) pendingExport.revoked = true;
        void direct?.resumeOnStartup(userId);
        firstRun?.accountChanged();
    });
    host.onUnload(() => {
        sync?.stop();
        direct?.stop();
        firstRun?.stop();
        unloaded = true;
        pending = undefined;
        if (pendingExport) pendingExport.revoked = true;
    });
    void direct?.resumeOnStartup();
    void firstRun?.start();

    function beginRestore(accountId: string | null, reply: (message: string) => void, unavailableAccount: string) {
        if (unloaded) return;
        if (!isActiveAccount(accountId)) { reply(unavailableAccount); return; }
        if (pending) { reply("Une restauration est déjà en cours."); return; }
        if (pendingExport) { reply("Un enregistrement local est déjà en cours."); return; }
        if (sync?.isActive() || direct?.isActive()) { reply("Arrête la synchronisation Cloud avant de restaurer un fichier."); return; }
        function verifiedChannel() {
            try {
                const place = cloudLocation.currentPlace?.();
                if (isSnowflake(accountId) && place?.currentUserId === accountId
                    && (place.channelId == null || isSnowflake(place.channelId))) return place.channelId ?? null;
            } catch { }
        }
        const channelId = verifiedChannel();
        const ticket = pending = {};
        const active = () => pending === ticket && isActiveAccount(accountId)
            && resolveSunbirdCommandAccount(cloudLocation, { currentUserId: accountId }) === accountId;
        return {
            active,
            keywordScope: () => channelId !== undefined && active() && verifiedChannel() === channelId && pending === ticket,
            finish() { if (pending === ticket) pending = undefined; }
        };
    }

    async function restoreExport(data: unknown, accountId: string | null, location: RestoreLocation, reply: (message: string) => void, owned = false) {
        const { active } = location;
        let exportData: unknown;
        try {
            if (!active()) return;
            if (!(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > maxVencordExportBytes) {
                return reply("Sélectionne un export JSON Midnightcord ou Vencord de 8 Mio maximum.");
            }
            const text = decodeSunbirdCloudText(data).replace(/^\uFEFF/, "");
            exportData = JSON.parse(text);
        } catch {
            if (active()) reply("Le fichier de réglages est illisible.");
            return;
        } finally {
            if (owned && data instanceof Uint8Array) data.fill(0);
        }
        return restoreSettings(exportData, accountId, location, reply);
    }

    async function restoreSettings(exportData: unknown, accountId: string | null, { active, keywordScope }: RestoreLocation,
        reply: (message: string) => void, saveRecovery?: SaveLocalFile) {
        if (!active()) return;
        const quickCssOnly = isQuickCssOnlyExport(exportData);
        let preferences: Preferences;
        const suppliedAbbreviations = readClassicAbbreviationBackup(exportData);
        const suppliedKeywordRules = readClassicKeywordRulesBackup(exportData);
        const hasSettings = !quickCssOnly && !suppliedAbbreviations?.dataOnly && !suppliedKeywordRules?.dataOnly;
        try { preferences = hasSettings ? readSunbirdPreferencesFromObject(exportData, { preserveMissing: true }) : {}; }
        catch { return reply("Le fichier de réglages est illisible."); }

        const wasmIsActive = () => hasCloudLocation && active();
        const wasmPlans = hasSettings && wasmIsActive() ? prepareWasmRestore?.(preferences) ?? [] : [];
        const suppliedTags = readClassicTagSettings(exportData);
        if (suppliedTags?.incoming) (preferences[tagField.plugin] ??= {})[tagField.option] = suppliedTags.incoming.serialized;
        const suppliedPatterns = readClassicUrlPatternSetting(exportData);
        if (suppliedPatterns && !suppliedPatterns.incoming) delete preferences.UrlHighlighter?.patterns;
        const proposed = plan(preferences, wasmPlans, readTextReplaceFileSettings(exportData), accountId ?? undefined);
        if (suppliedTags && !suppliedTags.incoming) proposed.unavailable.push(tagField.label + " · liste invalide ou trop volumineuse");
        if (suppliedPatterns && !suppliedPatterns.incoming) proposed.unavailable.push(urlPatternField.label + " · liste invalide ou trop volumineuse");
        const { changes, unavailable } = proposed;
        const abbreviationCase = settings[abbreviationCaseKey];
        if (suppliedAbbreviations) {
            const incomingCase = changes.find(({ key }) => key === abbreviationCaseKey)?.value ?? abbreviationCase;
            const incoming = suppliedAbbreviations.entriesFor(incomingCase === true);
            const definition = definitions[abbreviationKey];
            const previous = settings[abbreviationKey];
            const before = typeof abbreviationCase === "boolean" && readNativeAbbreviationBackup(previous, abbreviationCase);
            if (!incoming) {
                unavailable.push(abbreviationLabel + " · sauvegarde invalide ou trop volumineuse");
            } else if (!before || typeof previous !== "string" || !definition
                || !Object.getOwnPropertyDescriptor(settings, abbreviationKey)?.set) {
                unavailable.push(abbreviationLabel + " · liste locale indisponible ou invalide");
            } else if (before.serialized !== incoming.serialized) {
                changes.push({
                    key: abbreviationKey, value: incoming.serialized, previous, definition,
                    preview: `${abbreviationLabel} · ${before.entries.length} → ${incoming.entries.length} abréviation(s). La liste du fichier remplacera la liste locale.`
                });
            }
        }
        let previousKeywordRules: ReturnType<typeof readNativeKeywordRulesBackup>;
        if (suppliedKeywordRules) {
            const { incoming } = suppliedKeywordRules;
            const definition = definitions[keywordRulesSettingKey];
            const setter = Object.getOwnPropertyDescriptor(settings, keywordRulesSettingKey)?.set;
            const current = () => !!setter && keywordScope() && definitions[keywordRulesSettingKey] === definition
                && Object.getOwnPropertyDescriptor(settings, keywordRulesSettingKey)?.set === setter;
            const read = () => current() ? settings[keywordRulesSettingKey] : undefined;
            const previous = read();
            const before = readNativeKeywordRulesBackup(previous);
            if (!incoming) {
                unavailable.push(keywordRulesLabel + " · sauvegarde invalide ou trop volumineuse");
            } else if (!before || typeof previous !== "string" || !definition || !setter) {
                unavailable.push(keywordRulesLabel + " · liste locale indisponible ou invalide");
            } else if (before.serialized !== incoming.serialized) {
                previousKeywordRules = before;
                changes.push({
                    key: keywordRulesSettingKey, value: incoming.serialized, previous, definition,
                    local: { read, write(expected, next) {
                        if (read() !== expected || !current()) throw new Error();
                        setter.call(settings, next);
                    } },
                    preview: `${keywordRulesLabel} · ${before.entries.length} → ${incoming.entries.length} règle(s). La liste locale de cet appareil sera remplacée.`
                });
            }
        }
        let cssPlan: ReturnType<typeof prepareVencordQuickCssImport> | undefined;
        let cssNotice = "";
        try {
            const css = readVencordExportQuickCss(exportData);
            if (css !== undefined) cssPlan = prepareVencordQuickCssImport(host.themes, css, active, accountId ?? undefined);
        } catch { cssNotice = "Le QuickCSS de l’export est invalide ou trop volumineux pour Sunbird."; }
        if (cssPlan?.kind === "unsupported") cssNotice = "L’import du QuickCSS nécessite une version Sunbird qui permet de le modifier.";
        if (cssPlan?.kind === "failed") cssNotice = "Impossible de vérifier le QuickCSS local.";
        const css = cssPlan?.kind === "ready" ? cssPlan : undefined;
        const themeSelection = hasSettings && !saveRecovery ? readVencordExportThemeSelection(exportData) : undefined;
        const themePlan = themeSelection && prepareVencordThemeImport(host.themes, themeSelection, active);
        const theme = themePlan?.kind === "ready" ? themePlan : undefined;
        const settingsPreview = previewPlan(proposed).trim();
        const notes = [settingsPreview, cssNotice, themePlan?.preview, wasmPlans.map(candidate => candidate.preview).join("\n")]
            .filter(Boolean).join("\n\n");
        if (!changes.length && !css && !theme && !wasmPlans.length) return reply([unavailable.length ? "Aucun réglage modifiable sur cette version." : "Aucun réglage à modifier.", notes].filter(Boolean).join("\n\n"));

        const actions: { label: string; settings?: true; css?: true; theme?: true; wasm?: SunbirdWasmRestore; }[] = [];
        if (changes.length) actions.push({ label: css || theme || wasmPlans.length ? "Appliquer les réglages" : "Appliquer", settings: true });
        if (changes.length && css) actions.push({ label: "Importer les réglages et le QuickCSS", settings: true, css: true });
        if (css) actions.push({ label: "Importer le QuickCSS", css: true });
        if (theme) actions.push({ label: "Choisir un thème installé", theme: true });
        for (const wasm of wasmPlans) actions.push({ label: wasm.label, wasm });
        if (!active()) return;
        const selected = actions[await host.ui.showSheet({
            title: saveRecovery ? "Migration Vencord" : title,
            text: [saveRecovery && "Enregistre une copie locale de récupération avant d’appliquer les réglages sélectionnés.",
                notes, css?.preview].filter(Boolean).join("\n\n"),
            options: [...actions.map(({ label }) => label), "Annuler"]
        })];
        if (!active() || !selected) return;
        if (selected.theme && theme) {
            const outcome = await theme.choose(host.ui.showSheet.bind(host.ui), active);
            if (!active() || outcome === "cancelled") return;
            if (outcome === "stale") return reply("Le thème actif ou le fichier choisi a changé pendant l’aperçu. Relance la restauration.");
            if (outcome === "failed") return reply("Impossible de confirmer le changement. Vérifie le thème actif dans Sunbird.");
            return reply("Le thème installé a été activé.");
        }
        const restoringAbbreviations = changes.some(({ key }) => key === abbreviationKey);
        const settingsUnchanged = () => (!restoringAbbreviations || settings[abbreviationCaseKey] === abbreviationCase)
            && changes.every(change => readPrevious(change) === change.previous);
        if (selected.settings && !settingsUnchanged()) {
            return reply("Les réglages ont changé pendant l’aperçu. Relance la restauration.");
        }
        if (!active()) return;

        if (saveRecovery) {
            if (selected.wasm) {
                const unchanged = selected.wasm.isUnchanged();
                if (!wasmIsActive()) return;
                if (!unchanged) return reply("Le réglage du module Rust a changé pendant l’aperçu. Relance la migration.");
            }
            if (selected.css && !css?.isUnchanged()) return reply("Le QuickCSS a changé pendant l’aperçu. Relance la migration.");
            const quickCss = selected.css ? host.themes?.quickCss?.() : undefined;
            if (selected.css && typeof quickCss !== "string") return reply("Impossible de sauvegarder le QuickCSS actuel.");
            const recoverySettings = selected.wasm ? exportWasmRecoverySettings(selected.wasm)
                : selected.settings ? exportLocalSettings(accountId) : { plugins: {} };
            if (!recoverySettings) return reply("Impossible de sauvegarder le réglage actuel du module Rust.");
            const dataStore = selected.settings ? [
                ...(exportLocalAbbreviations().dataStore ?? []),
                ...(previousKeywordRules ? [[keywordRulesDataStoreKey, previousKeywordRules.entries]] : [])
            ] : [];
            const backup = {
                settings: recoverySettings,
                ...(dataStore.length && { dataStore }),
                ...(quickCss !== undefined && { quickCss })
            };
            const bytes = encodeSunbirdText(JSON.stringify(backup, null, 2), maxVencordExportBytes);
            if (!bytes) return reply("La copie de récupération dépasse 8 Mio.");
            try {
                if (!active()) return;
                const outcome = await saveRecovery({ filename: "midnightcord-avant-migration-vencord.json", data: bytes });
                if (!active() || outcome === "cancelled") return;
                if (outcome !== "saved") return reply("Impossible d’enregistrer la copie de récupération.");
            } finally { bytes.fill(0); }
            if (selected.settings && !settingsUnchanged()) {
                return reply("Les réglages ont changé pendant l’enregistrement de la copie. Relance la migration.");
            }
        }

        if (selected.wasm) return await runWasmRestore(selected.wasm, wasmIsActive, reply);
        if (selected.css && css) {
            const outcome = css.apply();
            if (!active()) return;
            if (outcome === "stale") return reply("Le QuickCSS a changé pendant l’aperçu. Relance la restauration.");
            if (outcome === "failed") return reply("Impossible d’appliquer le QuickCSS.");
        }
        if (!selected.settings) return reply("Le QuickCSS a été appliqué.");

        const unchanged = settingsUnchanged();
        if (!active()) return;
        const { applied, needsRestart } = unchanged ? apply(changes) : { applied: false, needsRestart: false };
        if (!active()) return;
        if (!applied) {
            const reverted = selected.css ? css?.rollback() : undefined;
            if (!active()) return;
            const detail = reverted === "restored" ? " Le QuickCSS précédent a été rétabli."
                : reverted ? " Le QuickCSS doit être vérifié." : "";
            return reply((unchanged ? "La restauration a échoué. Vérifie les réglages Sunbird avant de réessayer."
                : "Les réglages ont changé pendant l’application. Relance la restauration.") + detail);
        }
        reply(changes.length + " réglage(s) appliqué(s)."
            + (selected.css ? " Le QuickCSS a été appliqué." : "")
            + (needsRestart ? " Redémarre le plugin pour terminer l’application." : ""));
    }

    const chooseLocalFile = typeof host.ui.chooseLocalFile === "function" && hasCloudLocation
        ? host.ui.chooseLocalFile.bind(host.ui) : undefined;
    const importExport = chooseLocalFile && async function () {
        if (unloaded) return;
        const reply = (message: string) => {
            try { host.ui.toast?.(message); } catch { }
        };
        const accountId = resolveSunbirdCommandAccount(cloudLocation, {});
        const restore = beginRestore(accountId, reply, "Compte Discord indisponible. Réessaie depuis le compte actif.");
        if (!restore) return;
        try {
            let data;
            try { data = await chooseLocalFile({ maxBytes: maxVencordExportBytes }); }
            catch {
                if (restore.active()) reply("Impossible d’ouvrir l’export JSON.");
                return;
            }
            if (data !== null) await restoreExport(data, accountId, restore, reply, true);
        } catch {
            if (restore.active()) reply("Impossible de terminer la restauration Cloud.");
        } finally {
            restore.finish();
        }
    };

    const selectVencordFiles = hasCloudLocation && host.ui.chooseLocalFiles?.bind(host.ui);
    const saveLocalFile = hasCloudLocation && host.ui.offerFileDownload?.bind(host.ui);
    const saveExport = saveLocalFile ? async function () {
        if (unloaded) return;
        const reply = (message: string) => {
            try { host.ui.toast?.(message); } catch { }
        };
        const accountId = resolveSunbirdCommandAccount(cloudLocation, {});
        if (!isActiveAccount(accountId)) return reply("Compte Discord indisponible. Réessaie depuis le compte actif.");
        if (pendingExport || pending) return reply("Une sauvegarde ou une restauration locale est déjà en cours.");

        const ticket = pendingExport = { revoked: false };
        const active = () => pendingExport === ticket && !ticket.revoked && isActiveAccount(accountId)
            && resolveSunbirdCommandAccount(cloudLocation, { currentUserId: accountId }) === accountId;
        let bytes: Uint8Array | undefined;
        try {
            const themes = host.themes;
            const canSaveQuickCss = typeof themes?.quickCss === "function" && themes.supported?.() === true;
            if (!active()) return;
            const choice = canSaveQuickCss ? await host.ui.showSheet({
                title: "Enregistrer une sauvegarde JSON",
                text: "Choisis les éléments à enregistrer dans le fichier local.",
                options: ["Réglages et QuickCSS", "Réglages des plugins uniquement", "QuickCSS uniquement", "Annuler"]
            }) : 1;
            if (!active() || (choice !== 0 && choice !== 1 && choice !== 2)) return;

            let quickCss: string | undefined;
            if (choice !== 1) {
                try {
                    const css = themes?.supported?.() ? themes.quickCss?.() : undefined;
                    if (typeof css !== "string") throw new Error();
                    quickCss = readVencordExportQuickCss({ quickCss: css });
                } catch {
                    if (active()) reply("Impossible d’enregistrer le QuickCSS local dans la sauvegarde.");
                    return;
                }
            }
            if (!active()) return;
            const backup = {
                ...(choice !== 2 && { settings: exportLocalSettings(accountId), ...exportLocalAbbreviations() }),
                ...(quickCss !== undefined && { quickCss })
            };

            bytes = encodeSunbirdText(JSON.stringify(backup, null, 2), maxVencordExportBytes);
            if (!active()) return;
            if (!bytes) return reply("La sauvegarde JSON dépasse 8 Mio.");

            const timestamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
            const scope = choice === 2 ? "quickcss" : "reglages";
            const outcome = await saveLocalFile({ filename: `midnightcord-${scope}-${timestamp}.json`, data: bytes });
            if (!active() || outcome === "cancelled") return;
            if (outcome === "saved") return reply("Sauvegarde JSON enregistrée.");
            if (outcome === "exists") return reply("Ce fichier existe déjà. Choisis un autre nom.");
            reply("Impossible d’enregistrer la sauvegarde JSON.");
        } catch {
            if (active()) reply("Impossible d’enregistrer la sauvegarde JSON.");
        } finally {
            bytes?.fill(0);
            if (pendingExport === ticket) pendingExport = undefined;
        }
    } : undefined;
    const installTheme = typeof host.themes?.installLocalCssForForeground === "function"
        ? host.themes.installLocalCssForForeground.bind(host.themes) : undefined;
    const migrateVencord = selectVencordFiles && saveLocalFile ? async function () {
        const reply = (message: string) => {
            try { host.ui.toast?.(message); } catch { }
        };
        const accountId = resolveSunbirdCommandAccount(cloudLocation, {});
        const restore = beginRestore(accountId, reply, "Compte Discord indisponible. Réessaie depuis le compte actif.");
        if (!restore || accountId === null) return;
        try {
            const picked = await host.ui.showSheet({ title: "Migration Vencord",
                text: "Sélectionne settings.json et, si tu veux importer ton QuickCSS, quickCss.css dans le dossier settings de Vencord.",
                options: ["Choisir les fichiers", ...(installTheme ? ["Installer des thèmes CSS"] : []), "Annuler"] });
            if (!restore.active()) return;
            if (picked === 1 && installTheme) {
                const files = await selectVencordFiles({ maxFiles: 16, maxBytes: maxVencordExportBytes });
                if (files) await installVencordLocalThemes(files, accountId, installTheme, host.ui.showSheet.bind(host.ui), restore.active, reply);
                return;
            }
            if (picked !== 0) return;
            const files = await selectVencordFiles({ maxFiles: 2, maxBytes: maxVencordExportBytes });
            if (!files) return;
            let source: unknown;
            try {
                if (!restore.active()) return;
                source = readVencordInstallationFiles(files);
            } catch {
                return reply("Sélectionne des fichiers settings.json et quickCss.css valides (8 Mio au total, 256 Kio pour le QuickCSS).");
            } finally {
                for (const file of files) if (file?.data instanceof Uint8Array) file.data.fill(0);
            }
            await restoreSettings(source, accountId, restore, reply, saveLocalFile);
        } catch {
            if (restore.active()) reply("Impossible de terminer la migration Vencord.");
        } finally { restore.finish(); }
    } : undefined;

    host.commands?.register?.({
        name: "midnightcord-restaurer",
        description: "Restaurer des réglages, du QuickCSS ou un thème déjà installé depuis un export JSON",
        options: [{ name: "fichier", type: "attachment", description: "Export JSON Midnightcord ou Vencord", required: true }],
        async execute(_args, context) {
            if (unloaded) return;
            const reply = (message: string) => {
                try { context.reply(message); } catch { }
            };
            const accountId = resolveSunbirdCommandAccount(cloudLocation, context);
            const restore = beginRestore(accountId, reply, "Compte Discord indisponible. Relance la commande depuis le compte actif.");
            if (!restore) return;
            try {
                const file = context.options?.fichier;
                const data = file && typeof file === "object" && "data" in file ? file.data : undefined;
                await restoreExport(data, accountId, restore, reply);
            } catch {
                if (restore.active()) reply("Impossible de terminer la restauration Cloud.");
            } finally {
                restore.finish();
            }
        }
    });

    return {
        title,
        description: importExport ? "Sélectionne Importer un export dans les paramètres Midnightcord pour restaurer un export JSON."
            : typeof host.commands?.register === "function"
                ? "Sélectionne /midnightcord-restaurer dans Sunbird pour ouvrir un export JSON Midnightcord ou Vencord."
                : "Ouvre les réglages Cloud ou copie les réglages compatibles de cette installation.",
        importExport,
        saveExport,
        migrateVencord,
        gifTeamsCloudAccess: direct?.gifTeamsCloudAccess,
        openCloudSettings: direct?.openNativeSettings,
        openCloudCompanion: sync?.openNativeSetup,
        readThemeSelection: direct?.readThemeSelection,
        get buttons() {
            return [{
                label: "Copier mes réglages",
                onPress() {
                    if (unloaded) return;
                    const accountId = resolveSunbirdCommandAccount(cloudLocation, { currentUserId: null });
                    host.ui.copy(JSON.stringify(exportLocalSettings(accountId), null, 2));
                    host.ui.toast?.("Réglages Midnightcord copiés.");
                }
            }, ...(saveExport ? [{ label: "Enregistrer une sauvegarde JSON", onPress: saveExport }] : []),
            ...(migrateVencord ? [{ label: "Migrer depuis Vencord", onPress: migrateVencord }] : []),
            ...(sync?.openNativeSetup ? [{ label: cloudCompanionLabel, onPress: sync.openNativeSetup }] : []),
            ...(sync ? [sync.stopButton] : []), ...(direct ? [
                { label: "Configurer le Cloud", onPress: direct.openSetup }, ...direct.manualButtons,
                direct.historyButton, ...direct.manageButtons, direct.stopButton
            ] : [])];
        }
    };
}

/* SPDX-License-Identifier: GPL-3.0-or-later */

export const wasmSettingsSuite = "org.midnightcord.display";

/** @typedef {{ type: "switch" } | { type: "number"; min: number; max: number }} SettingKind */
/** @typedef {{ option: string; key: string; title: string; default: number | boolean; kind: SettingKind; writable?: true; syncable?: true }} Setting */
/** @typedef {{ id: string; package: string; plugin: string; title: string; consentLabel: string; fields: Setting[] }} Provider */

/** @param {string} option @param {string} key @param {string} title @returns {Setting} */
function switchSetting(option, key, title) {
    return { option, key, title, default: true, kind: { type: "switch" }, writable: true, syncable: true };
}

/** @type {Provider} */
const notificationVolumeProvider = {
    id: "Midnightcord-NotificationVolume",
    package: "midnightcord-notification-volume",
    plugin: "NotificationVolume",
    title: "Volume des notifications",
    consentLabel: "le volume",
    fields: [{
        option: "notificationVolume", key: "sunbirdNotificationVolume", title: "Volume des notifications",
        default: 100, kind: { type: "number", min: 0, max: 100 }, writable: true, syncable: true
    }]
};

/** @type {Provider[]} */
export const wasmSettingsProviders = [
    notificationVolumeProvider,
    {
        id: "Midnightcord-VoiceChannelLog",
        package: "midnightcord-voice-channel-log",
        plugin: "VoiceChannelLog",
        title: "Journal vocal",
        consentLabel: "les filtres du journal vocal",
        fields: [
            switchSetting("logJoinLeave", "sunbirdVoiceLogJoinLeave", "Arrivées et départs observés"),
            switchSetting("logSoundboard", "sunbirdVoiceLogSoundboard", "Sons du soundboard"),
            switchSetting("logMuteDeafen", "sunbirdVoiceLogMuteDeafen", "Micro et son coupés côté serveur"),
            switchSetting("logVideo", "sunbirdVoiceLogVideo", "Caméras"),
            switchSetting("logStream", "sunbirdVoiceLogStream", "Partages d’écran")
        ]
    },
    {
        id: "Midnightcord-UserVoiceShow",
        package: "midnightcord-user-voice-show",
        plugin: "UserVoiceShow",
        title: "État vocal des membres",
        consentLabel: "les réglages de l’état vocal",
        fields: [
            switchSetting("showInMemberList", "sunbirdVoiceShowMembers", "Afficher dans la liste des membres"),
            switchSetting("showInMessages", "sunbirdVoiceShowMessages", "Afficher à côté des auteurs de messages")
        ]
    },
    {
        id: "Midnightcord-TypingIndicator",
        package: "midnightcord-typing-indicator",
        plugin: "TypingIndicator",
        title: "Indicateur de saisie",
        consentLabel: "les réglages de l’indicateur de saisie",
        fields: [switchSetting("includeCurrentChannel", "sunbirdTypingIncludeCurrentChannel", "Afficher dans le salon ouvert")]
    }
];

/** @param {SettingKind} kind @param {unknown} value @returns {value is boolean | number} */
export function isSharedSettingValue(kind, value) {
    if (kind.type === "switch") return typeof value === "boolean";
    return typeof value === "number" && Number.isFinite(value) && value >= kind.min && value <= kind.max;
}

export const sharedSettingTitles = new Map(wasmSettingsProviders.flatMap(({ fields }) => fields.map(({ key, title }) => [key, title])));

export const sharedPortableSettingFields = wasmSettingsProviders.flatMap(({ plugin, fields }) =>
    fields.map(({ option, key, kind }) => kind.type === "switch" ? { plugin, option, key } : {
        plugin, option, key, validateNumber: (/** @type {number} */ value) => isSharedSettingValue(kind, value)
    })
);

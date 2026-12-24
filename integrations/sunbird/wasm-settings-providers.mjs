/* SPDX-License-Identifier: GPL-3.0-or-later */

export const wasmSettingsSuite = "org.midnightcord.display";

/** @typedef {{ type: "switch" } | { type: "number"; min: number; max: number } | { type: "local-time" } | { type: "choice"; values: string[] }} SettingKind */
/** @typedef {{ option: string; key: string; title: string; default: number | boolean | string; kind: SettingKind; integerOnly?: true; unit?: string; labels?: Record<string, string>; numericChoices?: { portable: number; native: string }[]; writable?: true; syncable?: true }} Setting */
/** @typedef {{ id: string; package: string; plugin: string; title: string; consentLabel: string; fields: Setting[] }} Provider */

/** @param {string} option @param {string} key @param {string} title @returns {Setting} */
function switchSetting(option, key, title, defaultValue = true) {
    return { option, key, title, default: defaultValue, kind: { type: "switch" }, writable: true, syncable: true };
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
        default: 100, kind: { type: "number", min: 0, max: 100 }, unit: " %", writable: true, syncable: true
    }]
};

const messageClickActionLabels = {
    EDIT: "Modifier",
    REPLY: "Répondre",
    COPY_LINK: "Copier le lien du message",
    COPY_ID: "Copier l’identifiant du message",
    COPY_CONTENT: "Copier le texte",
    COPY_USER_ID: "Copier l’identifiant de l’auteur",
    NONE: "Aucune action"
};
const messageClickActions = Object.keys(messageClickActionLabels);
const serverListIndicatorModes = [
    { portable: 1, native: "servers" },
    { portable: 2, native: "friends" },
    { portable: 3, native: "both" }
];

/** @type {Provider[]} */
export const wasmSettingsProviders = [
    notificationVolumeProvider,
    {
        id: "Midnightcord-RoleColorEverywhere",
        package: "midnightcord-role-color-everywhere",
        plugin: "RoleColorEverywhere",
        title: "Couleurs des rôles",
        consentLabel: "les couleurs des rôles",
        fields: [
            switchSetting("chatMentions", "sunbirdRoleColorMentions", "Mentions et composeur"),
            switchSetting("memberList", "sunbirdRoleColorMembers", "En-têtes de rôles"),
            switchSetting("voiceUsers", "sunbirdRoleColorVoice", "Salons vocaux"),
            switchSetting("reactorsList", "sunbirdRoleColorReactors", "Réactions"),
            switchSetting("pollResults", "sunbirdRoleColorPolls", "Sondages")
        ]
    },
    {
        id: "Midnightcord-PlainFolderIcon",
        package: "midnightcord-plain-folder-icon",
        plugin: "PlainFolderIcon",
        title: "Dossiers de serveurs",
        consentLabel: "l’apparence des dossiers",
        fields: [switchSetting("enabled", "sunbirdPlainFolderIconEnabled", "Afficher une icône simple sur les dossiers fermés")]
    },
    {
        id: "Midnightcord-BetterFolders",
        package: "midnightcord-better-folders",
        plugin: "BetterFolders",
        title: "Navigation des dossiers",
        consentLabel: "les réglages de navigation des dossiers",
        fields: [
            switchSetting("sidebar", "sunbirdBetterFoldersSidebar", "Barre latérale des dossiers"),
            switchSetting("sidebarAnim", "sunbirdBetterFoldersSidebarAnimation", "Animer la barre des dossiers"),
            switchSetting("closeAllFolders", "sunbirdBetterFoldersCloseOutside", "Fermer les dossiers hors de leurs serveurs", false),
            switchSetting("closeAllHomeButton", "sunbirdBetterFoldersCloseOnHome", "Fermer les dossiers en cliquant sur Accueil", false),
            switchSetting("closeOthers", "sunbirdBetterFoldersCloseOthers", "Fermer les autres dossiers", false),
            switchSetting("closeServerFolder", "sunbirdBetterFoldersCloseSelected", "Fermer le dossier après avoir choisi un serveur", false),
            switchSetting("forceOpen", "sunbirdBetterFoldersForceOpen", "Ouvrir le dossier du serveur sélectionné", false)
        ]
    },
    {
        id: "Midnightcord-NoBlockedMessages",
        package: "midnightcord-no-blocked-messages",
        plugin: "NoBlockedMessages",
        title: "Messages bloqués",
        consentLabel: "les options de masquage des messages bloqués",
        fields: [
            switchSetting("alsoHideIgnoredUsers", "sunbirdAlsoHideIgnoredUsers", "Masquer aussi les utilisateurs ignorés"),
            switchSetting("allowAutoModMessages", "sunbirdAllowAutoModMessages", "Conserver les messages AutoMod"),
            switchSetting("hideBlockedUserReplies", "sunbirdHideBlockedUserReplies", "Masquer les réponses aux utilisateurs filtrés", false),
            switchSetting("defaultHideUsers", "sunbirdDefaultHideUsers", "Masquer les utilisateurs filtrés par défaut")
        ]
    },
    {
        id: "Midnightcord-IgnoreActivities",
        package: "midnightcord-ignore-activities",
        plugin: "IgnoreActivities",
        title: "Activités masquées",
        consentLabel: "les cinq catégories d’activités à masquer",
        fields: [
            switchSetting("ignorePlaying", "sunbirdIgnorePlaying", "Masquer les jeux", false),
            switchSetting("ignoreStreaming", "sunbirdIgnoreStreaming", "Masquer les diffusions", false),
            switchSetting("ignoreListening", "sunbirdIgnoreListening", "Masquer les écoutes", false),
            switchSetting("ignoreWatching", "sunbirdIgnoreWatching", "Masquer les vidéos", false),
            switchSetting("ignoreCompeting", "sunbirdIgnoreCompeting", "Masquer les compétitions", false)
        ]
    },
    {
        id: "Midnightcord-IrcColors",
        package: "midnightcord-irc-colors",
        plugin: "IrcColors",
        title: "Couleurs IRC",
        consentLabel: "les préférences de couleurs IRC",
        fields: [
            switchSetting("applyColorOnlyToUsersWithoutColor", "sunbirdIrcPreserveRoles", "Conserver les couleurs des rôles"),
            switchSetting("applyColorOnlyInDms", "sunbirdIrcPrivateOnly", "Limiter les couleurs aux messages privés", false),
            switchSetting("memberListColors", "sunbirdIrcMembers", "Pastilles dans la liste des membres"),
            {
                option: "lightness", key: "sunbirdIrcLightness", title: "Luminosité des couleurs IRC",
                default: 70, kind: { type: "number", min: 0, max: 100 }, unit: " %", writable: true, syncable: true
            }
        ]
    },
    {
        id: "Midnightcord-CharacterCounter",
        package: "midnightcord-character-counter",
        plugin: "CharacterCounter",
        title: "Compteur de caractères",
        consentLabel: "les couleurs du compteur de caractères",
        fields: [
            switchSetting("colorEffects", "sunbirdCounterColorEffects", "Colorer le compteur à l’approche de la limite", true)
        ]
    },
    {
        id: "Midnightcord-SpotifyActivityToggle",
        package: "midnightcord-spotify-activity-toggle",
        plugin: "SpotifyActivityToggle",
        title: "SpotifyActivityToggle",
        consentLabel: "Partager la visibilité du bouton Spotify",
        fields: [
            switchSetting("showAccountButton", "sunbirdSpotifyActivityToggleShowAccountButton", "Afficher le bouton Spotify près du micro", true)
        ]
    },
    {
        id: "Midnightcord-BetterActivities",
        package: "midnightcord-better-activities",
        plugin: "BetterActivities",
        title: "BetterActivities",
        consentLabel: "Partager les préférences de BetterActivities",
        fields: [
            switchSetting("memberList", "sunbirdBetterActivitiesMemberList", "Afficher des icônes dans la liste des membres", true),
            switchSetting("specialFirst", "sunbirdBetterActivitiesSpecialFirst", "Afficher Spotify et Twitch en premier", true),
            switchSetting("userPopout", "sunbirdBetterActivitiesUserPopout", "Proposer les détails dans le menu utilisateur", true)
        ]
    },
    {
        id: "Midnightcord-NoProfileThemes",
        package: "midnightcord-no-profile-themes",
        plugin: "NoProfileThemes",
        title: "Thèmes des profils",
        consentLabel: "le masquage des thèmes de profil",
        fields: [switchSetting("enabled", "sunbirdNoProfileThemesEnabled", "Masquer les thèmes des autres profils")]
    },
    {
        id: "Midnightcord-BlurNsfw",
        package: "midnightcord-blur-nsfw",
        plugin: "BlurNSFW",
        title: "Médias masqués",
        consentLabel: "les réglages de masquage des médias",
        fields: [
            switchSetting("enabled", "sunbirdBlurNsfwEnabled", "Masquer les médias des salons NSFW", false),
            switchSetting("blurAllChannels", "sunbirdBlurAllChannels", "Masquer dans tous les salons", false)
        ]
    },
    {
        id: "Midnightcord-QuietHoursSounds",
        package: "midnightcord-quiet-hours-sounds",
        plugin: "QuietHours",
        title: "Heures calmes",
        consentLabel: "les horaires du mode calme",
        fields: [
            {
                option: "quietHoursEnabled", key: "sunbirdQuietHoursEnabled", title: "Couper les sons",
                default: false, kind: { type: "switch" }, writable: true, syncable: true
            },
            {
                option: "quietStart", key: "sunbirdQuietStart", title: "Début",
                default: 1320, kind: { type: "local-time" }, writable: true, syncable: true
            },
            {
                option: "quietEnd", key: "sunbirdQuietEnd", title: "Fin",
                default: 480, kind: { type: "local-time" }, writable: true, syncable: true
            }
        ]
    },
    {
        id: "Midnightcord-VoiceChannelLog",
        package: "midnightcord-voice-channel-log",
        plugin: "VoiceChannelLog",
        title: "Journal vocal",
        consentLabel: "les réglages du journal vocal",
        fields: [
            switchSetting("logJoinLeave", "sunbirdVoiceLogJoinLeave", "Arrivées et départs observés"),
            switchSetting("logSoundboard", "sunbirdVoiceLogSoundboard", "Sons du soundboard"),
            switchSetting("logMuteDeafen", "sunbirdVoiceLogMuteDeafen", "Micro et son coupés côté serveur"),
            switchSetting("logVideo", "sunbirdVoiceLogVideo", "Caméras"),
            switchSetting("logStream", "sunbirdVoiceLogStream", "Partages d’écran"),
            switchSetting("ignoreBlockedUsers", "sunbirdVoiceLogIgnoreBlocked", "Ignorer les utilisateurs bloqués", false),
            {
                option: "soundboardVolume", key: "sunbirdVoiceLogVolume", title: "Volume de l’aperçu du soundboard",
                default: 0.5, kind: { type: "number", min: 0, max: 1 }, writable: true, syncable: true
            }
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
        id: "Midnightcord-CallTimer",
        package: "midnightcord-call-timer",
        plugin: "CallTimer",
        title: "Chronos de l’appel",
        consentLabel: "les options des chronos de l’appel",
        fields: [
            switchSetting("showSeconds", "sunbirdCallTimerSeconds", "Afficher les secondes"),
            switchSetting("allCallTimers", "sunbirdCallTimerParticipants", "Chronométrer les participants de mon appel serveur", false),
            switchSetting("trackSelf", "sunbirdCallTimerTrackSelf", "Me montrer dans les chronos des participants", false)
        ]
    },
    {
        id: "Midnightcord-TypingIndicator",
        package: "midnightcord-typing-indicator",
        plugin: "TypingIndicator",
        title: "Indicateur de saisie",
        consentLabel: "les réglages de l’indicateur de saisie",
        fields: [
            switchSetting("includeCurrentChannel", "sunbirdTypingIncludeCurrentChannel", "Afficher dans le salon ouvert"),
            switchSetting("includeBlockedUsers", "sunbirdTypingIncludeBlockedUsers", "Inclure les utilisateurs bloqués", false)
        ]
    },
    {
        id: "Midnightcord-AlwaysSuper",
        package: "midnightcord-always-super",
        plugin: "SuperReactionTweaks",
        title: "Super-réactions",
        consentLabel: "les super-réactions par défaut",
        fields: [switchSetting("superReactByDefault", "sunbirdSuperReactByDefault", "Utiliser les super-réactions par défaut")]
    },
    {
        id: "Midnightcord-MoreQuickReactions",
        package: "midnightcord-more-quick-reactions",
        plugin: "MoreQuickReactions",
        title: "Réactions rapides",
        consentLabel: "le nombre de réactions rapides",
        fields: [{
            option: "reactionCount", key: "sunbirdQuickReactionCount", title: "Nombre de réactions rapides",
            default: 5, kind: { type: "number", min: 1, max: 20 }, integerOnly: true, writable: true, syncable: true
        }]
    },
    {
        id: "Midnightcord-SilentTyping",
        package: "midnightcord-silent-typing",
        plugin: "SilentTyping",
        title: "Saisie silencieuse",
        consentLabel: "les réglages généraux de la saisie silencieuse",
        fields: [
            switchSetting("enabledGlobally", "sunbirdSilentTypingGlobal", "Activer la saisie silencieuse"),
            switchSetting("defaultHidden", "sunbirdSilentTypingDefaultHidden", "Masquer ma saisie par défaut")
        ]
    },
    {
        id: "Midnightcord-StreamingCodecDisabler",
        package: "midnightcord-streaming-codec-disabler",
        plugin: "StreamingCodecDisabler",
        title: "Codecs vidéo",
        consentLabel: "les exclusions de codecs vidéo",
        fields: [
            switchSetting("disableAv1Codec", "sunbirdDisableAv1Codec", "Exclure AV1", false),
            switchSetting("disableH265Codec", "sunbirdDisableH265Codec", "Exclure H.265 (HEVC)", false),
            switchSetting("disableH264Codec", "sunbirdDisableH264Codec", "Exclure H.264 (AVC)", false),
            switchSetting("disableVP8Codec", "sunbirdDisableVP8Codec", "Exclure VP8", false),
            switchSetting("disableVP9Codec", "sunbirdDisableVP9Codec", "Exclure VP9", false)
        ]
    },
    {
        id: "Midnightcord-MessageClickActions",
        package: "midnightcord-message-click-actions",
        plugin: "MessageClickActions",
        title: "Double-clic sur les messages",
        consentLabel: "les actions de double-clic",
        fields: [
            {
                option: "doubleClickAction", key: "sunbirdDoubleClickOwnAction", title: "Double-clic sur tes messages",
                default: "EDIT", kind: { type: "choice", values: messageClickActions }, labels: messageClickActionLabels, writable: true
            },
            {
                option: "doubleClickOthersAction", key: "sunbirdDoubleClickOthersAction", title: "Double-clic sur les messages des autres",
                default: "REPLY", kind: { type: "choice", values: messageClickActions.filter(value => value !== "EDIT") },
                labels: messageClickActionLabels, writable: true
            },
            {
                option: "doubleClickModifier", key: "sunbirdDoubleClickModifier", title: "Touche à maintenir",
                default: "NONE", kind: { type: "choice", values: ["NONE", "CTRL", "SHIFT"] },
                labels: { NONE: "Aucune", CTRL: "Ctrl / Cmd", SHIFT: "Maj" }, writable: true
            }
        ]
    },
    {
        id: "Midnightcord-ServerListIndicators",
        package: "midnightcord-server-list-indicators",
        plugin: "ServerListIndicators",
        title: "Compteurs de la liste des serveurs",
        consentLabel: "les réglages des compteurs de la liste des serveurs",
        fields: [
            {
                option: "mode", key: "sunbirdServerListIndicatorsMode", title: "Compteurs affichés",
                default: "friends", kind: { type: "choice", values: serverListIndicatorModes.map(({ native }) => native) },
                numericChoices: serverListIndicatorModes,
                labels: { servers: "Serveurs", friends: "Amis en ligne", both: "Amis en ligne et serveurs" }, writable: true
            },
            {
                option: "useCompact", key: "sunbirdServerListIndicatorsCompact", title: "Affichage compact",
                default: false, kind: { type: "switch" }, writable: true
            }
        ]
    }
];

/** @param {boolean} shareChoices */
export function selectWasmSettingsProviders(shareChoices) {
    return shareChoices ? wasmSettingsProviders
        : wasmSettingsProviders.filter(provider => provider.fields.every(field => field.kind.type !== "choice"));
}

/** @param {unknown} value */
export function clockMinutes(value) {
    if (typeof value !== "string" || value.length !== 5 || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
    return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

/** @param {unknown} value @returns {value is number} */
function isMinuteOfDay(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1439;
}

/** @param {unknown} value */
export function clockText(value) {
    if (!isMinuteOfDay(value)) return;
    return String(Math.floor(value / 60)).padStart(2, "0") + ":" + String(value % 60).padStart(2, "0");
}

/** @param {Setting} field @param {unknown} value @returns {value is boolean | number | string} */
export function isSharedSettingValue({ kind, integerOnly }, value) {
    if (kind.type === "switch") return typeof value === "boolean";
    if (kind.type === "local-time") return isMinuteOfDay(value);
    if (kind.type === "choice") return typeof value === "string" && kind.values.includes(value);
    return typeof value === "number" && Number.isFinite(value)
        && (!integerOnly || Number.isInteger(value)) && value >= kind.min && value <= kind.max;
}

/** @param {Setting} field @param {unknown} portable */
export function toSharedSettingValue(field, portable) {
    const native = field.numericChoices ? field.numericChoices.find(choice => choice.portable === portable)?.native
        : field.kind.type === "local-time" ? clockMinutes(portable) : portable;
    return isSharedSettingValue(field, native) ? native : undefined;
}

/** @param {Setting} field @param {number | boolean | string} native */
export function projectSharedSettingValue(field, native) {
    return field.numericChoices ? field.numericChoices.find(choice => choice.native === native)?.portable : native;
}

export const sharedSettingTitles = new Map(wasmSettingsProviders.flatMap(({ fields }) => fields.map(({ key, title }) => [key, title])));

export const sharedPortableSettingFields = wasmSettingsProviders.flatMap(({ plugin, fields }) =>
    fields.map(field => {
        const { option, key, kind } = field;
        if (kind.type === "switch") return { plugin, option, key };
        if (kind.type === "choice") return field.numericChoices
            ? { plugin, option, key, validateNumber: (/** @type {number} */ value) => toSharedSettingValue(field, value) !== undefined }
            : { plugin, option, key, choices: kind.values };
        if (kind.type === "local-time") return {
            plugin, option, key, nativeClockMinutes: /** @type {const} */ (true),
            validateText: (/** @type {unknown} */ value) => clockMinutes(value) !== undefined
        };
        return { plugin, option, key, validateNumber: (/** @type {number} */ value) => isSharedSettingValue(field, value) };
    })
);

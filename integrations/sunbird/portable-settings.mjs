/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isFilenameDateFormat, isFilenameMethod, isFilenameRandomLength, isSafeFilenameStem } from "./anonymise-file-names-options.mjs";
import { parseAutoZipperExtensions } from "./auto-zipper-options.mjs";
import { isEncryptedMessageIterations } from "./encrypted-message-options.mjs";
import { isGhostedAge } from "./ghosted-options.mjs";
import { globalBadgeModStyles, globalBadgeProviders } from "./global-badges-settings.mjs";
import { isMessageLoggerCacheLimit, isMessageLoggerPageSize } from "./message-logger-options.mjs";
import { isSignatureHeader, isSignatureName } from "./signature-options.mjs";
import { isPortableSmartPingKeywords } from "./smart-ping-rules.mjs";
import { isAuthorNameSeparator, isAuthorNameTemplate } from "./show-me-your-name-options.mjs";
import { readClassicUrlPatterns, readNativeUrlPatterns, urlPatternField } from "./url-highlighter-settings.mjs";
import { isWindowCaptionBrand } from "./window-title-options.mjs";
import { sharedPortableSettingFields } from "./wasm-settings-providers.mjs";

// The authenticated loopback companion and its client use the same bound for the full settings envelope.
export const maxPortableSettingsBytes = 48 * 1024;
export const roleMessageColorIntensities = Object.freeze([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);

/** @param {string} text */
export function isWithinPortableSettingsLimit(text) {
    if (text.length > maxPortableSettingsBytes) return false;
    let bytes = 0;
    for (const character of text) {
        const code = character.codePointAt(0) ?? 0;
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code <= 0xffff) bytes += 3;
        else bytes += 4;
        if (bytes > maxPortableSettingsBytes) return false;
    }
    return true;
}

const booleanSettingKeys = Object.freeze(/** @type {const} */ ({
    NormalizeMessageLinks: "normalizeMessageLinksEnabled",
    MessageReminders: "messageRemindersEnabled",
    MessageLogger: "messageLoggerEnabled",
    MemberCount: "memberCountEnabled",
    ChannelBadges: "channelBadgesEnabled",
    ChannelTabs: "channelTabsEnabled",
    PinDMs: "pinDmsEnabled",
    RecentDMSwitcher: "recentDmSwitcherEnabled",
    MessageNotifier: "messageNotifierEnabled",
    OnePingPerDM: "onePingPerDmEnabled",
    NoDMWhileStreaming: "noDmWhileStreamingEnabled",
    CleanChannelName: "cleanChannelNameEnabled",
    MessagePeek: "messagePeekEnabled",
    PrivacyShield: "privacyShieldEnabled",
    RelationshipNotifier: "relationshipNotifierEnabled",
    PingNotifications: "pingNotificationsEnabled",
    SmartPingFilters: "smartPingFiltersEnabled",
    ReplyPingControl: "replyPingControlEnabled",
    MutualGroupDMs: "mutualGroupDmsEnabled",
    FriendCodes: "friendCodesEnabled",
    FriendInvites: "friendInvitesEnabled",
    FriendTags: "friendTagsEnabled",
    FriendshipRanks: "friendshipRanksEnabled",
    FriendsSince: "friendsSinceEnabled",
    Ghosted: "ghostedEnabled",
    GlobalBadges: "globalBadgesEnabled",
    NewGuildSettings: "newGuildSettingsEnabled",
    MidnightcordAI: "midnightcordAIEnabled",
    AutoCorrect: "autoCorrectEnabled",
    Translate: "translateMessageEnabled",
    Timezones: "timezonesEnabled",
    MusicControls: "musicControlsEnabled",
    DynamicIslande: "dynamicIslandeEnabled",
    MicLoopbackTester: "micLoopbackTesterEnabled",
    VoiceDictation: "voiceDictationEnabled",
    DiscordBridge: "discordBridgeEnabled",
    FindReply: "findReplyEnabled",
    JumpTo: "jumpToEnabled",
    KeepCurrentChannel: "keepCurrentChannelEnabled",
    LastActive: "lastActiveEnabled",
    LastSeen: "lastSeenEnabled",
    FastPFP: "fastPfpEnabled",
    FastPing: "fastPingEnabled",
    FrequentQuickSwitcher: "frequentQuickSwitcherEnabled",
    KeywordNotify: "keywordNotifyEnabled",
    AnonymiseFileNames: "anonymiseFileNamesEnabled",
    AntiNickname: "antiNicknameEnabled",
    AutoZipper: "autoZipperEnabled",
    FixFileExtensions: "fixFileExtensionsEnabled",
    ForceOwnerCrown: "forceOwnerCrownEnabled",
    GuildPickerDumper: "guildPickerDumperEnabled",
    FavoriteGifSearch: "favoriteGifSearchEnabled",
    PreviewMessage: "previewMessageEnabled",
    PlatformIndicators: "platformIndicatorsEnabled",
    ProfileSets: "profileSetsEnabled",
    PermissionsViewer: "permissionsViewerEnabled",
    PauseInvitesForever: "pauseInvitesForeverEnabled",
    SecretGuard: "secretGuardEnabled",
    CopyEmojiMarkdown: "copyEmojiMarkdownEnabled",
    ExpressionCloner: "expressionPreviewEnabled",
    QuickMention: "quickMentionEnabled",
    SpotifyActivityToggle: "spotifyActivityToggleEnabled",
    SpotifyShareCommands: "spotifyShareCommandsEnabled",
    ShowSongName: "showSongNameEnabled",
    CopyStatusUrls: "copyStatusUrlsEnabled",
    BetterBanReasons: "betterBanReasonsEnabled",
    WhosWatching: "whosWatchingEnabled",
    FixImagesQuality: "fixImagesQualityEnabled",
    NoMosaic: "noMosaicEnabled",
    TypingTweaks: "typingTweaksEnabled",
    TidalEmbeds: "tidalEmbedsEnabled",
    ShowMessageEmbeds: "showMessageEmbedsEnabled",
    youtubePlayer: "youtubePlayerEnabled",
    MentionAvatars: "mentionAvatarsEnabled",
    UnlockedAvatarZoom: "unlockedAvatarZoomEnabled",
    DontRoundMyTimestamps: "dontRoundMyTimestampsEnabled",
    UniversalMention: "universalMentionEnabled",
    VencordToolbox: "toolboxEnabled",
    QuickReply: "quickReplyEnabled",
    NoReplyMention: "noReplyMentionEnabled",
    CopyFileContents: "copyFileContentsEnabled",
    CopyProfileColors: "copyProfileColorsEnabled",
    CustomUserColors: "customUserColorsEnabled",
    DownloadAllAttachments: "downloadAllAttachmentsEnabled",
    PetPet: "petPetEnabled",
    Quoter: "quoterEnabled",
    CopyUserMention: "copyUserMentionEnabled",
    CopyUserURLs: "copyUserUrlsEnabled",
    ShowID: "showIdEnabled",
    CopyStickerLinks: "copyStickerLinksEnabled",
    ViewRaw: "viewRawEnabled",
    ViewRawVariant: "viewRawVariantEnabled",
    VoiceDownload: "voiceDownloadEnabled",
    Unindent: "unindentEnabled",
    TalkInReverse: "talkInReverseEnabled",
    SilentMessageToggle: "silentMessageToggleEnabled",
    SendTimestamps: "sendTimestampsEnabled",
    MessageLatency: "messageLatencyEnabled",
    MessageFetchTimer: "messageFetchTimerEnabled",
    ReplyTimestamp: "replyTimestampEnabled",
    ReportServer: "reportServerEnabled",
    ReplaceGoogleSearch: "replaceGoogleSearchEnabled",
    ServerSearch: "serverSearchEnabled",
    RandomVoice: "randomVoiceEnabled",
    VoiceButtons: "voiceButtonsEnabled",
    VoiceChannelSearch: "voiceChannelSearchEnabled",
    VoiceChatUtilities: "voiceChatUtilitiesEnabled",
    WaitForSlot: "waitForSlotEnabled",
    ReviewDB: "reviewDbEnabled",
    WriteUpperCase: "writeUpperCaseEnabled",
    WhoReacted: "whoReactedEnabled",
    WordBomb: "wordBombEnabled",
    ClearURLs: "clearUrlsEnabled",
    ToneIndicators: "toneIndicatorsEnabled",
    Title: "titleEnabled",
    ViewIcons: "viewIconsEnabled",
    MoreCommands: "moreCommandsEnabled",
    MoreUserTags: "moreUserTagsEnabled",
    FontLoader: "fontLoaderEnabled",
    TextReplace: "textReplaceEnabled",
    UrlHighlighter: "urlHighlighterEnabled",
    ThemeLibrary: "themeLibraryEnabled",
    Signature: "signatureEnabled",
    SongLink: "songLinkEnabled",
    OpenInApp: "openInAppEnabled",
    StartupTimings: "startupTimingsEnabled",
    Streaks: "streaksEnabled",
    PinIcon: "pinIconEnabled",
    CustomCommands: "customCommandsEnabled",
    ClientDiagnostics: "clientDiagnosticsEnabled",
    ImageFilename: "imageFilenameEnabled",
    ImageOptimizer: "imageOptimizerEnabled",
    ImageZoom: "imageZoomEnabled",
    GifConvertor: "gifConvertorEnabled",
    UncompressedImages: "uncompressedImagesEnabled",
    UnsuppressEmbeds: "unsuppressEmbedsEnabled",
    ImageLink: "imageLinkEnabled",
    IRememberYou: "iRememberYouEnabled",
    BetterGifAltText: "betterGifAltTextEnabled",
    BetterGifPicker: "betterGifPickerEnabled",
    BetterInvites: "betterInvitesEnabled",
    BetterBlockedUsers: "betterBlockedUsersEnabled",
    BetterRoleDot: "betterRoleDotEnabled",
    ClickableRoles: "clickableRolesEnabled",
    BetterRoleContext: "betterRoleContextEnabled",
    BetterSessions: "betterSessionsEnabled",
    GameActivityToggle: "gameActivityToggleEnabled",
    BiggerStreamPreview: "biggerStreamPreviewEnabled",
    ShowConnections: "showConnectionsEnabled",
    GoogleThat: "googleThatEnabled",
    PolishWording: "polishWordingEnabled",
    LocalOCR: "localOcrEnabled",
    NoPendingCount: "noPendingCountEnabled",
    DisableCallIdle: "disableCallIdleEnabled",
    Declutter: "declutterEnabled",
    HideChatButtons: "hideChatButtonsEnabled",
    SaveThem: "saveThemEnabled",
    SaveFavoriteGIFs: "saveFavoriteGifsEnabled",
    ExportDM: "exportDmEnabled",
    SaveProfile: "saveProfileEnabled",
    SaveVideos: "saveVideosEnabled",
    SecureBookmarks: "secureBookmarksEnabled",
    EncryptedMessage: "encryptedMessageEnabled",
    RealtimeTimestamps: "realtimeTimestampsEnabled",
    CustomTimestamps: "customTimestampsEnabled",
    CommandPalette: "commandPaletteCalculatorEnabled",
    Ingtoninator: "ingtoninatorEnabled",
    ShowBadgesInChat: "showBadgesInChatEnabled",
    ShowMeYourName: "showMeYourNameEnabled",
    UserMessagesPronouns: "userMessagesPronounsEnabled",
    ShowTimeoutDuration: "showTimeoutDurationEnabled",
    Abbreviation: "abbreviationEnabled",
    MessageColors: "messageColorsEnabled",
    MarkdownTables: "markdownTablesEnabled",
    ShikiCodeblocks: "shikiCodeblocksEnabled",
    MessageLinkEmbeds: "messageLinkEmbedsEnabled",
    MessageLinkTooltip: "messageLinkTooltipEnabled",
    ZipPreview: "zipPreviewEnabled",
    RichMagnetLinks: "richMagnetLinksEnabled",
    RevealAllSpoilers: "revealAllSpoilersEnabled",
    ReverseImageSearch: "reverseImageSearchEnabled"
}));

export const slowCallThresholds = Object.freeze([8, 16, 33, 50, 100]);
export const polishPunctuationFrequencyBounds = Object.freeze({ min: 0, max: 100 });

export const portableChoices = Object.freeze(/** @type {const} */ ({
    UnitConverter: { myUnits: ["imperial", "metric"] },
    OnePingPerDM: { channelToAffect: ["both_dms", "user_dm", "group_dm"] },
    SilentMessageToggle: { persistState: ["none", "channels", "restarts"] },
    ServerInfo: { sorting: ["displayname", "username", "none"] },
    ViewIcons: { format: ["webp", "png", "jpg"], imgSize: ["128", "256", "512", "1024", "2048", "4096"] },
    FavoriteGifSearch: { searchOption: ["url", "path", "hostandpath"] },
    MusicControls: { lyricsPosition: ["above", "below"] },
    RealtimeTimestamps: { format: ["HH:mm:ss", "HH:mm:ss.SSS", "h:mm:ss A", "h:mm:ss.SSS A"] },
    ShowTimeoutDuration: { displayStyle: ["ssalggnikool", "tooltip"] },
    Abbreviation: { matchMode: ["word", "exact"] },
    AutoCorrect: { language: ["en", "fr", "es", "de", "it", "pt"], aggressiveness: ["low", "medium", "high"] },
    Translate: { receivedOutput: ["fr", "en", "es", "de", "it", "pt", "nl", "pl", "ja", "ko", "zh-CN", "zh"] },
    LastSeen: { language: ["en", "fr"] },
    UserMessagesPronouns: { pronounsFormat: ["LOWERCASE", "CAPITALIZED"] },
    ClientDiagnostics: { sortBy: ["cpu", "calls"] },
    Quoter: { quoteFont: ["M PLUS Rounded 1c", "Open Sans", "Momo Signature", "Lora", "Merriweather"] },
    GoogleThat: { defaultEngine: [
        "Google", "Bing", "Yahoo", "DuckDuckGo", "Baidu", "Yandex", "Ecosia", "Ask", "AOL", "LetMeGoogleThatForYou"
    ] },
    ReplaceGoogleSearch: { replacementEngine: [
        "off", "Google", "DuckDuckGo", "Brave", "Bing", "Yahoo", "Yandex", "GitHub", "Reddit", "Wikipedia", "Startpage"
    ] }
}));

/**
 * @typedef {{
 *     plugin: string,
 *     option: string,
 *     key: string,
 *     group?: string,
 *     legacyOption?: string,
 *     choices?: readonly string[],
 *     validateText?: (value: unknown) => boolean,
 *     validateNumber?: (value: number) => boolean,
 *     nativeNumericSelect?: boolean,
 *     nativeClockMinutes?: true,
 *     nativeBoolean?: { on: string, off: string }
 * }} PortableSettingField
 */

/** @param {unknown} value @returns {value is string} */
export function isPortableTimestampFormat(value) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= 80
        && !/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF\p{Bidi_Control}]/u.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isPortableToneIndicatorPrefix(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 16 && !/[\s\p{C}]/u.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isPortableUpperCaseBlockedWords(value) {
    return typeof value === "string" && value.length <= 128
        && /^[A-Za-z0-9._-]{1,24}(?:, [A-Za-z0-9._-]{1,24})*(?![\s\S])/.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isPortablePolishBlockedWords(value) {
    return typeof value === "string" && value.length <= 128 && (value === ""
        || /^[A-Za-z0-9_][A-Za-z0-9_'-]{0,23}(?:, ?[A-Za-z0-9_][A-Za-z0-9_'-]{0,23})*(?![\s\S])/.test(value));
}

/** @param {unknown} value @returns {value is number} */
export function isPolishPunctuationFrequency(value) {
    return typeof value === "number" && Number.isFinite(value)
        && value >= polishPunctuationFrequencyBounds.min && value <= polishPunctuationFrequencyBounds.max;
}

/** @param {unknown} value @returns {value is string} */
export function isSnowflake(value) {
    return typeof value === "string" && /^[1-9]\d{16,19}(?![\s\S])/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

/** @param {unknown} value @returns {Set<string> | undefined} */
export function parseReplyMentionIds(value) {
    if (typeof value !== "string" || value.length > 1024 || /[^\d, \t\r\n]/.test(value)) return;
    const ids = value.split(/[, \t\r\n]+/).filter(Boolean);
    if (ids.length <= 48 && ids.every(isSnowflake)) return new Set(ids);
}

/** @param {unknown} value @returns {value is string} */
function isPortableReplyMentionIds(value) {
    return parseReplyMentionIds(value) !== undefined;
}

/** @param {unknown} value @returns {value is string} */
export function isPortableMessageNotifierUsers(value) {
    if (typeof value !== "string" || value.length > 704 || /[^\d, ]/.test(value)) return false;
    if (value === "") return true;
    const ids = value.split(",");
    return ids.length <= 32 && ids.every(id => isSnowflake(id.trim()));
}

/** @param {unknown} value */
export function parseTranslationExclusions(value) {
    if (typeof value !== "string" || value.length > 1024 || /[^\d, \t\r\n]/.test(value)) return;
    const ids = value.split(",").map(id => id.trim()).filter(Boolean);
    if (ids.length <= 48 && ids.every(isSnowflake)) return new Set(ids);
}

/** @param {unknown} value @returns {value is string} */
function isPortableTranslationExclusions(value) { return parseTranslationExclusions(value) !== undefined; }

export const maxVoiceJoinListLength = 2500;

/** @param {unknown} value */
export function parseVoiceJoinFriends(value) {
    if (typeof value !== "string" || value.length > maxVoiceJoinListLength) return;
    const ids = value.split(/[\s,]+/u).filter(Boolean);
    if (ids.length <= 100 && ids.every(isSnowflake)) return new Set(ids);
}

/** @type {PortableSettingField[]} */
export const portableSettingFields = [
    { plugin: "ClientDiagnostics", option: "sortBy", key: "clientDiagnosticsOrder", choices: portableChoices.ClientDiagnostics.sortBy },
    { plugin: "ClientDiagnostics", option: "slowCallThresholdMs", key: "clientDiagnosticsSlowThreshold",
        validateNumber: value => slowCallThresholds.includes(value), nativeNumericSelect: true },
    { plugin: "UnitConverter", option: "enabled", key: "unitConverterEnabled" },
    { plugin: "UnitConverter", option: "myUnits", key: "unitConverterUnits", choices: portableChoices.UnitConverter.myUnits },
    ...Object.entries(booleanSettingKeys).map(([plugin, key]) => ({ plugin, option: "enabled", key })),
    { plugin: "PlatformIndicators", option: "list", key: "platformIndicatorsList" },
    { plugin: "PlatformIndicators", option: "messages", key: "platformIndicatorsMessages" },
    { plugin: "PlatformIndicators", option: "profiles", key: "platformIndicatorsProfiles" },
    { plugin: "PlatformIndicators", option: "showBots", key: "platformIndicatorsBots" },
    { plugin: "PlatformIndicators", option: "colorMobileIndicator", key: "platformIndicatorsMobileColor" },
    { plugin: "UniversalMention", option: "globalMention", key: "universalMentionGlobalMention" },
    { plugin: "UniversalMention", option: "onlyDMUsers", key: "universalMentionOnlyDMUsers" },
    { plugin: "VoiceButtons", option: "showChatButton", key: "voiceButtonsChat" },
    { plugin: "WhosWatching", option: "showPanel", key: "whosWatchingShowPanel" },
    { plugin: "TypingTweaks", option: "showAvatars", key: "typingTweaksShowAvatars" },
    { plugin: "TypingTweaks", option: "showRoleColors", key: "typingTweaksShowRoleColors" },
    { plugin: "TypingTweaks", option: "alternativeFormatting", key: "typingTweaksAlternativeFormatting" },
    { plugin: "TypingTweaks", option: "amITyping", key: "typingTweaksAmITyping" },
    { plugin: "MentionAvatars", option: "showAtSymbol", key: "mentionAvatarsShowAtSymbol" },
    { plugin: "UnlockedAvatarZoom", option: "zoomMultiplier", key: "unlockedAvatarZoomMultiplier", validateNumber: value => Number.isInteger(value) && value >= 2 && value <= 16 },
    { plugin: "VencordToolbox", option: "showPluginMenu", key: "toolboxShowPluginMenu" },
    { plugin: "DynamicIslande", option: "keepIslandVisible", key: "dynamicIslandeKeepVisible" },
    { plugin: "DynamicIslande", option: "showSpotifyIsland", key: "dynamicIslandeSpotify" },
    { plugin: "DynamicIslande", option: "showSpotifyPanel", key: "dynamicIslandeSpotifyPanel" },
    { plugin: "DynamicIslande", option: "showVoiceIsland", key: "dynamicIslandeVoice" },
    { plugin: "DynamicIslande", option: "showCallControls", key: "dynamicIslandeCallControls" },
    { plugin: "DynamicIslande", option: "showCallParticipants", key: "dynamicIslandeCallParticipants" },
    { plugin: "DynamicIslande", option: "showScreenShareIsland", key: "dynamicIslandeShare" },
    { plugin: "DynamicIslande", option: "morphNotifications", key: "dynamicIslandeNotifications" },
    { plugin: "UrlHighlighter", option: "boldUrls", key: "urlHighlighterBold" },
    { plugin: "UrlHighlighter", option: "highlightEmbeds", key: "urlHighlighterEmbeds" },
    urlPatternField,
    { plugin: "SpotifyActivityToggle", option: "showAccountButton", key: "spotifyActivityToggleShowAccountButton" },
    { plugin: "OpenInApp", option: "spotify", key: "openInAppSpotify" },
    { plugin: "OpenInApp", option: "steam", key: "openInAppSteam" },
    { plugin: "OpenInApp", option: "telegram", key: "openInAppTelegram" },
    { plugin: "ServerInfo", option: "sorting", key: "serverInfoFriendsSorting", choices: portableChoices.ServerInfo.sorting },
    { plugin: "FriendshipRanks", option: "showFriendsInChat", key: "friendshipRanksShowFriendsInChat" },
    { plugin: "ImageZoom", option: "saveZoomValues", key: "imageZoomSaveValues" },
    { plugin: "ImageZoom", option: "invertScroll", key: "imageZoomInvertScroll" },
    { plugin: "ImageZoom", option: "square", key: "imageZoomSquare" },
    { plugin: "ImageZoom", option: "nearestNeighbour", key: "imageZoomNearestNeighbour" },
    { plugin: "ImageZoom", option: "zoom", key: "imageZoomFactor", validateNumber: value => value >= 1 && value <= 50 },
    { plugin: "ImageZoom", option: "size", key: "imageZoomDiameter", validateNumber: value => value >= 50 && value <= 1000 },
    { plugin: "ImageZoom", option: "zoomSpeed", key: "imageZoomSpeed", validateNumber: value => value >= 0.1 && value <= 5 },
    { plugin: "ImageFilename", option: "showFullUrl", key: "imageFilenameShowAddress" },
    { plugin: "QuietHours", option: "quietDigest", key: "quietHoursAlertsDigest" },
    { plugin: "ViewIcons", option: "format", key: "viewIconsFormat", choices: portableChoices.ViewIcons.format },
    { plugin: "ViewIcons", option: "imgSize", key: "viewIconsImgSize", choices: portableChoices.ViewIcons.imgSize },
    { plugin: "RealtimeTimestamps", option: "format", key: "realtimeTimestampsFormat", choices: portableChoices.RealtimeTimestamps.format },
    ...["cozyFormat", "sameDayFormat", "lastDayFormat", "lastWeekFormat", "sameElseFormat"].map(option => ({
        plugin: "CustomTimestamps", group: "formats", option,
        key: "customTimestamps" + option[0].toUpperCase() + option.slice(1),
        validateText: isPortableTimestampFormat
    })),
    { plugin: "ShowTimeoutDuration", option: "displayStyle", key: "showTimeoutDurationDisplayStyle", choices: portableChoices.ShowTimeoutDuration.displayStyle },
    { plugin: "Abbreviation", option: "matchMode", key: "abbreviationMatchMode", choices: portableChoices.Abbreviation.matchMode },
    { plugin: "AutoCorrect", option: "language", key: "autoCorrectLanguage", choices: portableChoices.AutoCorrect.language },
    { plugin: "AutoCorrect", option: "aggressiveness", key: "autoCorrectAggressiveness", choices: portableChoices.AutoCorrect.aggressiveness },
    { plugin: "Translate", option: "autoTranslateReceived", key: "translateReceivedEnabled" },
    { plugin: "Translate", option: "receivedOutput", key: "translateReceivedLanguage", choices: portableChoices.Translate.receivedOutput },
    { plugin: "MessageTranslate", option: "skipOwnMessages", key: "translateReceivedSkipOwn" },
    { plugin: "MessageTranslate", option: "skipBotMessages", key: "translateReceivedSkipBots" },
    { plugin: "MessageTranslate", option: "showIndicator", key: "translateReceivedShowIndicator" },
    { plugin: "MessageTranslate", option: "ignoredUsers", key: "translateReceivedIgnoredUsers", validateText: isPortableTranslationExclusions },
    { plugin: "MessageTranslate", option: "ignoredChannels", key: "translateReceivedIgnoredChannels", validateText: isPortableTranslationExclusions },
    { plugin: "MessageTranslate", option: "ignoredGuilds", key: "translateReceivedIgnoredGuilds", validateText: isPortableTranslationExclusions },
    { plugin: "LastSeen", option: "language", key: "lastSeenLanguage", choices: portableChoices.LastSeen.language },
    { plugin: "VoiceJoinMessages", option: "friendDirectMessagesSelf", key: "voiceJoinMessagesSameRoom" },
    { plugin: "VoiceJoinMessages", option: "friendDirectMessagesShowMembers", key: "voiceJoinMessagesShowMembers" },
    { plugin: "VoiceJoinMessages", option: "friendDirectMessagesShowMemberCount", key: "voiceJoinMessagesShowMemberCount" },
    { plugin: "VcNarratorCustom", option: "announceOthersMute", key: "announceOthersMute" },
    { plugin: "VcNarratorCustom", option: "announceOthersDeafen", key: "announceOthersDeafen" },
    { plugin: "VcNarratorCustom", option: "announceOthersStream", key: "announceOthersStream" },
    { plugin: "VcNarratorCustom", option: "announceSelfStream", key: "announceSelfStream" },
    { plugin: "VcNarratorCustom", option: "stateChangeCooldownMs", key: "stateChangeCooldownMs",
        validateNumber: isPortableNarratorStateCooldownMs },
    { plugin: "FastPing", option: "trailingSpace", key: "fastPingTrailingSpace" },
    { plugin: "GoogleThat", option: "defaultEngine", key: "googleThatEngine", choices: portableChoices.GoogleThat.defaultEngine },
    { plugin: "ReplaceGoogleSearch", option: "replacementEngine", key: "replaceGoogleSearchEngine",
        choices: portableChoices.ReplaceGoogleSearch.replacementEngine },
    { plugin: "Abbreviation", option: "caseSensitive", key: "abbreviationCaseSensitive" },
    { plugin: "MessageColors", option: "enableShortHexCodes", key: "messageColorsEnableShortHexCodes" },
    { plugin: "RoleColorEverywhere", option: "messageSaturation", key: "roleColorEverywhereIntensity",
        validateNumber: value => roleMessageColorIntensities.includes(value), nativeNumericSelect: true },
    { plugin: "ShowMeYourName", option: "discriminators", key: "showMeYourNameDiscriminators" },
    { plugin: "ShowMeYourName", option: "removeDuplicates", key: "showMeYourNameRemoveDuplicates" },
    { plugin: "ShowMeYourName", option: "includedNames", key: "showMeYourNameIncludedNames", validateText: isAuthorNameTemplate },
    { plugin: "ShowMeYourName", option: "nameSeparator", key: "showMeYourNameNameSeparator", validateText: isAuthorNameSeparator },
    { plugin: "UserMessagesPronouns", option: "pronounsFormat", key: "userMessagesPronounsFormat", choices: portableChoices.UserMessagesPronouns.pronounsFormat },
    { plugin: "UserMessagesPronouns", option: "showSelf", key: "userMessagesPronounsShowSelf" },
    { plugin: "CustomUserColors", option: "colorInServers", key: "customUserColorsInServers" },
    { plugin: "MarkdownTables", option: "hideToggle", key: "markdownTablesHideToggle" },
    { plugin: "Declutter", option: "removeGiftButton", key: "declutterRemoveGiftButton" },
    { plugin: "Declutter", option: "removeShopAboveDms", key: "declutterRemoveShopAboveDms", legacyOption: "removeShopAboveDM" },
    { plugin: "Declutter", option: "removeQuestsAboveDms", key: "declutterRemoveQuestsAboveDms", legacyOption: "removeQuestsAboveDM" },
    { plugin: "NoPendingCount", option: "hideFriendRequestsCount", key: "noPendingCountFriendRequests" },
    { plugin: "NoPendingCount", option: "hideMessageRequestsCount", key: "noPendingCountMessageRequests" },
    { plugin: "MessageLatency", option: "showMillis", key: "messageLatencyShowMillis" },
    { plugin: "MessageLatency", option: "ignoreSelf", key: "messageLatencyIgnoreSelf" },
    { plugin: "MessageLatency", option: "detectDiscordKotlin", key: "messageLatencyDetectLegacy" },
    { plugin: "MessageLatency", option: "latency", key: "messageLatencyThreshold", validateNumber: value => value >= 0 },
    ...sharedPortableSettingFields,
    { plugin: "Quoter", option: "quoteFont", key: "quoterFont", choices: portableChoices.Quoter.quoteFont },
    { plugin: "Quoter", option: "grayscale", key: "quoterGrayscale" },
    { plugin: "Quoter", option: "showWatermark", key: "quoterShowWatermark" },
    { plugin: "Quoter", option: "watermark", key: "quoterWatermark",
        validateText: value => typeof value === "string" && value.length <= 32 && !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value) },
    { plugin: "Quoter", option: "saveAsGif", key: "quoterSaveAsGif" },
    { plugin: "SendTimestamps", option: "replaceMessageContents", key: "sendTimestampsReplace" },
    { plugin: "PolishWording", option: "quickDisable", key: "polishWordingQuickDisable" },
    { plugin: "PolishWording", option: "blockedWords", key: "polishWordingBlockedWords", validateText: isPortablePolishBlockedWords },
    { plugin: "PolishWording", option: "fixApostrophes", key: "polishWordingFixApostrophes" },
    { plugin: "PolishWording", option: "expandContractions", key: "polishWordingExpandContractions" },
    { plugin: "PolishWording", option: "fixCapitalization", key: "polishWordingFixCapitalization" },
    { plugin: "PolishWording", option: "fixPunctuation", key: "polishWordingFixPunctuation" },
    { plugin: "PolishWording", option: "fixPunctuationFrequency", key: "polishWordingFixPunctuationFrequency",
        validateNumber: isPolishPunctuationFrequency },
    { plugin: "ToneIndicators", option: "prefix", key: "toneIndicatorsPrefix", validateText: isPortableToneIndicatorPrefix },
    { plugin: "WriteUpperCase", option: "blockedWords", key: "writeUpperCaseBlockedWords", validateText: isPortableUpperCaseBlockedWords },
    { plugin: "MessageLogger", option: "logEdits", key: "messageLoggerLogEdits" },
    { plugin: "MessageLogger", option: "logDeletes", key: "messageLoggerLogDeletes" },
    { plugin: "MessageLogger", option: "ignoreBots", key: "messageLoggerIgnoreBots" },
    { plugin: "MessageLoggerEnhanced", option: "ignoreWebhooks", key: "messageLoggerIgnoreWebhooks" },
    { plugin: "MessageLogger", option: "ignoreSelf", key: "messageLoggerIgnoreSelf" },
    { plugin: "MessageLogger", option: "ignoreSelfEdits", key: "messageLoggerIgnoreSelfEdits" },
    { plugin: "MessageLogger", option: "inlineEdits", key: "messageLoggerInlineEdits" },
    { plugin: "MessageLogger", option: "showEditDiffs", key: "messageLoggerShowEditDiffs" },
    { plugin: "MessageLogger", option: "separatedDiffs", key: "messageLoggerSeparatedDiffs" },
    { plugin: "MessageLoggerEnhanced", option: "ShowWhereMessageIsFrom", key: "messageLoggerShowOrigin" },
    { plugin: "MessageLoggerEnhanced", option: "sortNewest", key: "messageLoggerSortNewest" },
    { plugin: "MessageLoggerEnhanced", option: "cacheLimit", key: "messageLoggerCacheLimit",
        validateNumber: isMessageLoggerCacheLimit, nativeNumericSelect: true },
    { plugin: "MessageLoggerEnhanced", option: "messagesToDisplayAtOnceInLogs", key: "messageLoggerPageSize",
        validateNumber: isMessageLoggerPageSize, nativeNumericSelect: true },
    { plugin: "NoReplyMention", option: "userList", key: "noReplyMentionUserList", validateText: isPortableReplyMentionIds },
    { plugin: "NoReplyMention", option: "roleList", key: "noReplyMentionRoleList", validateText: isPortableReplyMentionIds },
    { plugin: "NoReplyMention", option: "shouldPingListed", key: "noReplyMentionShouldPingListed" },
    { plugin: "NoReplyMention", option: "inverseShiftReply", key: "noReplyMentionInverseShiftReply" },
    { plugin: "PermissionsViewer", option: "permissionsSortOrder", key: "permissionsViewerSortOrder",
        validateNumber: value => value === 0 || value === 1, nativeNumericSelect: true },
    { plugin: "QuickReply", option: "ignoreBlockedAndIgnored", key: "quickReplyIgnoreBlockedAndIgnored" },
    { plugin: "QuickReply", option: "shouldMention", key: "quickReplyShouldMention",
        validateNumber: value => Number.isInteger(value) && value >= 0 && value <= 2, nativeNumericSelect: true },
    { plugin: "MessageNotifier", option: "users", key: "messageNotifierUsers", validateText: isPortableMessageNotifierUsers },
    { plugin: "OnePingPerDM", option: "channelToAffect", key: "onePingPerDmMode", choices: portableChoices.OnePingPerDM.channelToAffect },
    { plugin: "FixImagesQuality", option: "originalImagesInChat", key: "fixImagesQualityChat" },
    { plugin: "SilentMessageToggle", option: "persistState", key: "silentMessagePersistence", choices: portableChoices.SilentMessageToggle.persistState },
    { plugin: "SilentMessageToggle", option: "autoDisable", key: "silentMessageAutoDisable" },
    { plugin: "OnePingPerDM", option: "allowMentions", key: "onePingPerDmMentions" },
    { plugin: "NoDMWhileStreaming", option: "hideGroups", key: "noDmWhileStreamingGroups" },
    { plugin: "OnePingPerDM", option: "allowEveryone", key: "onePingPerDmEveryone" },
    { plugin: "OnePingPerDM", option: "ignoreUsers", key: "onePingPerDmIgnoreUsers", validateText: isPortableReplyMentionIds },
    { plugin: "MessagePeek", option: "hideMuted", key: "messagePeekHideMuted" },
    { plugin: "RelationshipNotifier", option: "notices", key: "relationshipNotifierNotices" },
    { plugin: "RelationshipNotifier", option: "friends", key: "relationshipNotifierFriends" },
    { plugin: "RelationshipNotifier", option: "friendRequestCancels", key: "relationshipNotifierFriendRequestCancels" },
    { plugin: "RelationshipNotifier", option: "servers", key: "relationshipNotifierServers" },
    { plugin: "RelationshipNotifier", option: "groups", key: "relationshipNotifierGroups" },
    { plugin: "MemberCount", option: "toolTip", key: "memberCountToolTip" },
    { plugin: "MemberCount", option: "memberList", key: "memberCountMemberList" },
    { plugin: "MemberCount", option: "voiceActivity", key: "memberCountVoiceActivity" },
    { plugin: "ChannelTabs", option: "enableNumberKeySwitching", key: "channelTabsNumberSwitching" },
    { plugin: "ChannelTabs", option: "openInNewTabAutoSwitch", key: "channelTabsOpenInNewTabAutoSwitch" },
    { plugin: "ChannelTabs", option: "bookmarksIndependentFromTabs", key: "channelTabsBookmarksIndependent" },
    { plugin: "PinDMs", option: "pinOrder", key: "pinDmsPinOrder",
        validateNumber: value => value === 0 || value === 1, nativeNumericSelect: true },
    { plugin: "RecentDMSwitcher", option: "amountOfUsers", key: "recentDmSwitcherHistoryLimit",
        validateNumber: value => [10, 20, 30, 40, 50].includes(value), nativeNumericSelect: true },
    { plugin: "ChannelBadges", option: "oneBadgePerChannel", key: "channelBadgesOneBadgePerChannel" },
    { plugin: "ChannelBadges", option: "showTextBadge", key: "channelBadgesShowText" },
    { plugin: "ChannelBadges", option: "showVoiceBadge", key: "channelBadgesShowVoice" },
    { plugin: "ChannelBadges", option: "showCategoryBadge", key: "channelBadgesShowCategory" },
    { plugin: "ChannelBadges", option: "showAnnouncementBadge", key: "channelBadgesShowAnnouncement" },
    { plugin: "ChannelBadges", option: "showAnnouncementThreadBadge", key: "channelBadgesShowAnnouncementThread" },
    { plugin: "ChannelBadges", option: "showPublicThreadBadge", key: "channelBadgesShowPublicThread" },
    { plugin: "ChannelBadges", option: "showPrivateThreadBadge", key: "channelBadgesShowPrivateThread" },
    { plugin: "ChannelBadges", option: "showStageBadge", key: "channelBadgesShowStage" },
    { plugin: "ChannelBadges", option: "showDirectoryBadge", key: "channelBadgesShowDirectory" },
    { plugin: "ChannelBadges", option: "showForumBadge", key: "channelBadgesShowForum" },
    { plugin: "ChannelBadges", option: "showMediaBadge", key: "channelBadgesShowMedia" },
    { plugin: "ChannelBadges", option: "showNSFWBadge", key: "channelBadgesShowNsfw" },
    { plugin: "ChannelBadges", option: "showLockedBadge", key: "channelBadgesShowLocked" },
    { plugin: "ChannelBadges", option: "showRulesBadge", key: "channelBadgesShowRules" },
    { plugin: "CopyEmojiMarkdown", option: "copyUnicode", key: "copyEmojiMarkdownUnicode" },
    { plugin: "FindReply", option: "includePings", key: "findReplyIncludePings" },
    { plugin: "FindReply", option: "includeAuthor", key: "findReplyIncludeAuthor" },
    { plugin: "FindReply", option: "hideButtonIfNoReply", key: "findReplyHideButtonIfNoReply" },
    { plugin: "BetterRoleContext", option: "roleIconFileFormat", key: "betterRoleContextIconFormat", choices: ["png", "webp", "jpg"] },
    { plugin: "BetterSessions", option: "backgroundCheck", key: "betterSessionsBackgroundCheck" },
    { plugin: "GameActivityToggle", option: "oldIcon", key: "gameActivityToggleOldIcon" },
    { plugin: "BetterSessions", option: "checkInterval", key: "betterSessionsCheckInterval",
        validateNumber: value => value >= 5 && value <= 1440 },
    { plugin: "Ghosted", option: "showIndicator", key: "ghostedShowIndicator" },
    { plugin: "Ghosted", option: "ignoreGroupDms", key: "ghostedIgnoreGroupDms" },
    { plugin: "Ghosted", option: "ignoreBots", key: "ghostedIgnoreBots" },
    { plugin: "Ghosted", option: "maxInactiveTimeMs", key: "ghostedMaxInactiveTimeMs",
        validateNumber: isGhostedAge, nativeNumericSelect: true },
    ...globalBadgeProviders.map(({ option, key }) => ({ plugin: "GlobalBadges", option, key })),
    { plugin: "GlobalBadges", option: "showModStyle", key: "globalBadgesModStyle", choices: globalBadgeModStyles.map(({ value }) => value) },
    { plugin: "NewGuildSettings", option: "guild", key: "newGuildSettingsMute" },
    { plugin: "NewGuildSettings", option: "everyone", key: "newGuildSettingsEveryone" },
    { plugin: "NewGuildSettings", option: "role", key: "newGuildSettingsRoles" },
    { plugin: "NewGuildSettings", option: "highlights", key: "newGuildSettingsHighlights" },
    { plugin: "NewGuildSettings", option: "events", key: "newGuildSettingsEvents" },
    { plugin: "NewGuildSettings", option: "mobilePush", key: "newGuildSettingsMobilePush" },
    { plugin: "NewGuildSettings", option: "messages", key: "newGuildSettingsMessages",
        validateNumber: value => [0, 1, 2, 3].includes(value), nativeNumericSelect: true },
    { plugin: "KeywordNotify", option: "ignoreBots", key: "keywordNotifyIgnoreBots" },
    { plugin: "PrivacyShield", option: "hideNotificationPreviews", key: "privacyShieldHideNotificationPreviews" },
    { plugin: "KeywordNotify", option: "amountToKeep", key: "keywordNotifyAmount",
        validateNumber: value => Number.isInteger(value) && value >= 1 && value <= 200 },
    { plugin: "AnonymiseFileNames", option: "method", key: "anonymiseFileNamesMethod",
        validateNumber: isFilenameMethod, nativeNumericSelect: true },
    { plugin: "AnonymiseFileNames", option: "randomisedLength", key: "anonymiseFileNamesRandomisedLength", validateNumber: isFilenameRandomLength },
    { plugin: "AnonymiseFileNames", option: "consistent", key: "anonymiseFileNamesConsistent", validateText: isSafeFilenameStem },
    { plugin: "AnonymiseFileNames", option: "dateFormat", key: "anonymiseFileNamesDateFormat", validateText: isFilenameDateFormat },
    { plugin: "AnonymiseFileNames", option: "spoilerMessages", key: "anonymiseFileNamesSpoilerMessages" },
    { plugin: "AntiNickname", option: "showToast", key: "antiNicknameShowToast" },
    { plugin: "MidnightcordAI", option: "temperature", key: "midnightcordAITemperature",
        validateNumber: value => [0, 0.2, 0.5, 0.7, 1].includes(value), nativeNumericSelect: true },
    { plugin: "Signature", option: "isEnabled", key: "signatureActive" },
    { plugin: "Signature", option: "showIcon", key: "signatureShowIcon" },
    { plugin: "Signature", option: "name", key: "signatureName", validateText: isSignatureName },
    { plugin: "Signature", option: "textHeader", key: "signatureHeader", validateText: isSignatureHeader },
    { plugin: "Title", option: "title", key: "titleWindowBrand", validateText: isWindowCaptionBrand },
    { plugin: "Timezones", option: "showOwnTimezone", key: "timezonesShowOwnTimezone" },
    { plugin: "Timezones", option: "twentyFourHourFormat", key: "timezonesTwentyFourHourFormat" },
    { plugin: "Timezones", option: "showTimezoneInfo", key: "timezonesShowTimezoneInfo" },
    { plugin: "Timezones", option: "showMessageHeaderTime", key: "timezonesShowMessageHeaderTime" },
    { plugin: "PingNotifications", option: "mentions", key: "pingNotificationsMentions" },
    { plugin: "PingNotifications", option: "dms", key: "pingNotificationsDms" },
    { plugin: "PingNotifications", option: "showInActive", key: "pingNotificationsShowInActive" },
    { plugin: "PingNotifications", option: "ignoreMuted", key: "pingNotificationsIgnoreMuted" },
    { plugin: "SmartPingFilters", option: "blockedKeywords", key: "smartPingFiltersBlockedKeywords", validateText: isPortableSmartPingKeywords },
    { plugin: "SmartPingFilters", option: "blockedUsers", key: "smartPingFiltersBlockedUsers", validateText: isPortableReplyMentionIds },
    { plugin: "SmartPingFilters", option: "blockEveryone", key: "smartPingFiltersBlockEveryone" },
    { plugin: "ToastNotifications", option: "timeout", key: "toastNotificationsTimeout", validateNumber: value => Number.isInteger(value) && value >= 1 && value <= 15 },
    { plugin: "ToastNotifications", option: "maxNotifications", key: "toastNotificationsMax", validateNumber: value => Number.isInteger(value) && value >= 1 && value <= 5 },
    { plugin: "ToastNotifications", option: "directMessages", key: "toastNotificationsDirect" },
    { plugin: "ToastNotifications", option: "respectDoNotDisturb", key: "toastNotificationsDnd" },
    { plugin: "ToastNotifications", option: "disableInStreamerMode", key: "toastNotificationsStreamer" },
    { plugin: "ToastNotifications", option: "groupMessages", key: "toastNotificationsGroups" },
    { plugin: "ToastNotifications", option: "friendServerNotifications", key: "toastNotificationsFriends" },
    { plugin: "ToastNotifications", option: "ignoreUsers", key: "toastNotificationsIgnoreUsers", validateText: isPortableReplyMentionIds },
    { plugin: "ToastNotifications", option: "notifyFor", key: "toastNotificationsChannels", validateText: isPortableReplyMentionIds },
    { plugin: "ReplyPingControl", option: "alwaysPingOnReply", key: "replyPingControlAlwaysPingOnReply" },
    { plugin: "ReplyPingControl", option: "replyPingWhitelist", key: "replyPingControlWhitelist", validateText: isPortableReplyMentionIds },
    { plugin: "ReplyPingControl", option: "replyPingBlacklist", key: "replyPingControlBlacklist", validateText: isPortableReplyMentionIds },
    { plugin: "MusicControls", option: "showSpotifyControls", key: "musicControlsSpotify" },
    { plugin: "MusicControls", option: "showTidalControls", key: "musicControlsTidal" },
    { plugin: "MusicControls", option: "previousButtonRestartsTrack", key: "musicControlsRestartPrevious" },
    { plugin: "MusicControls", option: "showSpotifyLyrics", key: "musicControlsSpotifyLyrics" },
    { plugin: "MusicControls", option: "showTidalLyrics", key: "musicControlsTidalLyrics" },
    { plugin: "MusicControls", option: "showMusicNoteOnNoLyrics", key: "musicControlsLyricsNote" },
    { plugin: "MusicControls", option: "showFailedToasts", key: "musicControlsLyricsErrors" },
    { plugin: "MusicControls", option: "lyricDelay", key: "musicControlsLyricsDelay", validateNumber: isMusicLyricDelay },
    { plugin: "MusicControls", option: "lyricsPosition", key: "musicControlsLyricsPosition", choices: portableChoices.MusicControls.lyricsPosition },
    { plugin: "AutoZipper", option: "extensions", key: "autoZipperExtensions",
        validateText: value => parseAutoZipperExtensions(value) !== undefined },
    { plugin: "FavoriteGifSearch", option: "searchOption", key: "favoriteGifSearchOption", choices: portableChoices.FavoriteGifSearch.searchOption },
    { plugin: "BetterGifPicker", option: "keepOpen", key: "betterGifPickerKeepOpen" },
    { plugin: "SaveFavoriteGIFs", option: "showToolboxButton", key: "saveFavoriteGifsShowToolboxButton" },
    { plugin: "EncryptedMessage", option: "pbkdf2Iterations", key: "encryptedMessageIterations",
        validateNumber: isEncryptedMessageIterations, nativeNumericSelect: true },
    { plugin: "EncryptedMessage", option: "urlSafeBase64", key: "encryptedMessageUrlSafeBase64" },
    { plugin: "EncryptedMessage", option: "acceptLegacyPayloads", key: "encryptedMessageAcceptLegacy" },
    { plugin: "HideChatButtons", option: "open", key: "hideChatButtonsOpen", legacyOption: "Open" },
    { plugin: "HideChatButtons", option: "color", key: "hideChatButtonsColor", legacyOption: "Color" },
    { plugin: "MidnightcordHelper", option: "noBulletPoints", key: "midnightcordHelperNoBulletPoints" },
    { plugin: "Ingtoninator", option: "showIcon", key: "ingtoninatorShowIcon" },
    { plugin: "Ingtoninator", option: "isEnabled", key: "ingtoninatorMode", nativeBoolean: { on: "active", off: "paused" } },
    { plugin: "MoreUserTags", option: "showWebhookTagFully", key: "moreUserTagsShowWebhookTagFully" },
    { plugin: "MoreUserTags", option: "dontShowForBots", key: "moreUserTagsHideRolesForBots" },
    { plugin: "MessageFetchTimer", option: "showIcon", key: "messageFetchTimerShowIcon" },
    { plugin: "MessageFetchTimer", option: "showMs", key: "messageFetchTimerShowMs" },
    { plugin: "MessageFetchTimer", option: "iconColor", key: "messageFetchTimerIconColor", validateText: isMessageFetchTimerColor },
    { plugin: "MessageLinkTooltip", option: "onReply", key: "messageLinkTooltipOnReply" },
    { plugin: "MessageLinkTooltip", option: "onForward", key: "messageLinkTooltipOnForward" },
    { plugin: "ShowBadgesInChat", option: "showDiscordProfile", key: "showBadgesInChatShowDiscordProfile" },
    { plugin: "WhoReacted", option: "avatarClick", key: "whoReactedAvatarClick" }
];

/** @param {unknown} value @returns {value is string} */
export function isMessageFetchTimerColor(value) {
    return typeof value === "string" && /^#(?:[\da-f]{3}|[\da-f]{6})(?![\s\S])/i.test(value);
}

const narratorStateCooldownMarkers = [0, 250, 500, 1000, 1500, 2500, 5000, 10_000];

/** @param {unknown} value @returns {value is number} */
export function isPortableNarratorStateCooldownMs(value) {
    return typeof value === "number" && narratorStateCooldownMarkers.includes(value);
}

/** @param {unknown} value @returns {value is number} */
export function isMusicLyricDelay(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= -2500 && value <= 2500 && value % 250 === 0;
}

/**
 * @param {PortableSettingField} field
 * @param {unknown} value
 * @returns {value is boolean | number | string}
 */
export function isPortableSettingValue(field, value) {
    if (field.validateText) return typeof value === "string" && field.validateText(value);
    if (field.validateNumber) return typeof value === "number" && Number.isFinite(value) && field.validateNumber(value);
    return field.choices ? typeof value === "string" && field.choices.includes(value) : typeof value === "boolean";
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} settings @param {PortableSettingField} field */
export function readPortableSetting(settings, field) {
    if (!isRecord(settings)) return;
    if (field.group && !Object.hasOwn(settings, field.group)) return;
    const source = field.group ? settings[field.group] : settings;
    if (!isRecord(source)) return;
    if (field.key === "spotifyActivityToggleShowAccountButton" && !Object.hasOwn(source, field.option)
        && Object.hasOwn(source, "location") && (source.location === "PANEL" || source.location === "TOOLBOX"))
        return source.location === "PANEL";
    const raw = Object.hasOwn(source, field.option) ? source[field.option]
        : field.legacyOption && Object.hasOwn(source, field.legacyOption) ? source[field.legacyOption] : undefined;
    return field.key === urlPatternField.key ? (readNativeUrlPatterns(raw) ?? readClassicUrlPatterns(raw))?.serialized : raw;
}

/** @param {Record<string, unknown>} settings @param {PortableSettingField} field @param {boolean | number | string} value */
export function writePortableSetting(settings, field, value) {
    if (!field.group) {
        settings[field.option] = value;
        return;
    }
    const group = Object.hasOwn(settings, field.group) ? settings[field.group] : undefined;
    if (isRecord(group)) {
        group[field.option] = value;
    } else {
        settings[field.group] = { [field.option]: value };
    }
}

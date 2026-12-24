/*
 * Midnightcord integration for the Sunbird plugin API
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerAbbreviation } from "./abbreviation.mts";
import { localizeMidnightcordSettings, readMidnightcordLanguage, registerAutoTranslateMidnightcord } from "./auto-translate-midnightcord.mts";
import { registerAvatarViewer } from "./avatar-viewer.mts";
import { registerBackpack } from "./backpack.mjs";
import { registerBetterGifAltText } from "./better-gif-alt-text.mts";
import { registerClearUrls } from "./clear-urls.mts";
import { registerClientDiagnostics } from "./client-diagnostics.mts";
import { createClientPerformance } from "./client-performance.mts";
import { cloudCompanionLabel, supportsSunbirdCloudCompanion } from "./cloud-loopback-sync.mts";
import { createSunbirdNativeCloud } from "./cloud-native-entropy.mts";
import { registerCloudSettingsImport } from "./cloud-settings-import.mts";
import { sunbirdAccountLocation } from "./command-account.mts";
import { registerCommandPaletteCalculator } from "./command-palette-calculator.mts";
import { commandPaletteActions, registerCommandPalette } from "./command-palette.mts";
import { registerToolbox } from "./toolbox.mts";
import { registerCompactMode } from "./compact-mode.mts";
import { registerCopyEmojiMarkdown } from "./copy-emoji-markdown.mts";
import { registerCopyFileContents } from "./copy-file-contents.mts";
import { registerCustomCommands } from "./custom-commands.mts";
import { registerCustomTimestamps } from "./custom-timestamps.mts";
import { registerDearrow } from "./dearrow.mts";
import { registerDeclutter } from "./declutter.mts";
import { registerDisableCallIdle } from "./disable-call-idle.mts";
import { registerFontLoader } from "./font-loader.mts";
import { registerFrequentQuickSwitcher } from "./frequent-quick-switcher.mts";
import { registerGifConvertor } from "./gif-convertor.mts";
import { registerGifTeams } from "./gif-teams.mts";
import { registerGoogleThat } from "./google-that.mts";
import { registerHideChatButtons } from "./hide-chat-buttons.mts";
import { registerImageLink } from "./image-link.mts";
import { registerImageFilename } from "./image-filename.mts";
import { registerIngtoninator } from "./ingtoninator.mts";
import { registerImageOptimizer } from "./image-optimizer.mts";
import { createLocalImageOptimizer } from "./image-optimizer-local.mts";
import { registerLocalOcr } from "./local-ocr.mts";
import { registerMarkdownTables } from "./markdown-tables.mts";
import { registerMessageColors } from "./message-colors.mts";
import { registerMessageInspection } from "./message-inspection.mts";
import { registerMessageLatency } from "./message-latency.mts";
import { registerMessageLinkTooltip } from "./message-link-tooltip.mts";
import { registerMessageReminders } from "./message-reminders.mts";
import { registerMoreCommands } from "./more-commands.mts";
import { registerMoreUserTags } from "./more-user-tags.mts";
import { createNativeMessageAccessoryCache, withNativeMessageAccessory } from "./native-message-accessory-cache.mts";
import { registerNoBulletPoints } from "./no-bullet-points.mts";
import { registerNoPendingCount } from "./no-pending-count.mts";
import { registerNormalizeMessageLinks } from "./normalize-message-links.mts";
import { registerOutgoingTextTools } from "./outgoing-text.mts";
import { registerPinIcon } from "./pin-icon.mts";
import { registerPolishWording } from "./polish-wording.mts";
import { portableSettingFields, slowCallThresholds } from "./portable-settings.mjs";
import { registerQuickCss } from "./quick-css.mts";
import { registerQuickCssEditor } from "./quick-css-editor.mts";
import { registerRealtimeTimestamps } from "./realtime-timestamps.mts";
import { registerRevealAllSpoilers } from "./reveal-all-spoilers.mts";
import { registerReplyTimestamp } from "./reply-timestamp.mts";
import { registerReportServer } from "./report-server.mts";
import { registerReleaseNotes } from "./release-notes.mts";
import { registerReverseImageSearch } from "./reverse-image-search.mts";
import { registerRichMagnetLinks } from "./rich-magnet-links.mts";
import { registerSaveThem } from "./save-them.mts";
import { createSecureBookmarksStore } from "./secure-bookmarks-store.mts";
import { registerSecureBookmarks } from "./secure-bookmarks.mts";
import { registerEncryptedMessage } from "./encrypted-message.mts";
import { parseEncryptedMessage } from "./encrypted-message-codec.mts";
import { registerSecretGuard } from "./secret-guard.mts";
import { registerSendTimestamps } from "./send-timestamps.mts";
import { registerShikiCodeblocks } from "./shiki-codeblocks.mts";
import { registerShowBadgesInChat } from "./show-badges-in-chat.mts";
import { registerShowMeYourName } from "./show-me-your-name.mts";
import { registerShowTimeoutDuration } from "./show-timeout-duration.mts";
import { registerSignature } from "./signature.mts";
import { registerSilentMessageToggle } from "./silent-message-toggle.mts";
import { registerSpotifyIdleActivity, registerSpotifyVoicePlayback } from "./spotify-idle-activity.mts";
import { registerStealthMode } from "./stealth-mode.mts";
import { registerVoiceDownload } from "./voice-download.mts";
import { registerTextReplaceEditor } from "./text-replace-editor.mts";
import { registerTextReplaceRegex } from "./text-replace-regex.mts";
import { registerTextReplace } from "./text-replace.mts";
import { registerThemeLibrary } from "./theme-library.mts";
import { registerToneIndicators } from "./tone-indicators.mts";
import { registerUncompressedImages } from "./uncompressed-images.mts";
import { registerUnitConverter } from "./unit-converter.mjs";
import { registerUserContextTools } from "./user-context.mts";
import { registerViewIcons } from "./view-icons.mts";
import { registerWindowTitle } from "./window-title.mts";
import { registerWriteUpperCase } from "./write-upper-case.mts";
import { registerZipPreview } from "./zip-preview.mts";
import { createNativeZipInflator } from "./zip-preview-native.mts";

// Text fields explicitly writable from native editors or settings restoration.
const programmaticallyWritableText = new Set([
    "abbreviationEntries", "keywordNotifyRules", "textReplaceStringRules", "textReplaceRegexRules", "urlHighlighterPatterns",
    "translateReceivedIgnoredUsers", "translateReceivedIgnoredChannels", "translateReceivedIgnoredGuilds", "titleWindowBrand",
    "customTimestampsCozyFormat", "customTimestampsSameDayFormat", "customTimestampsLastDayFormat",
    "customTimestampsLastWeekFormat", "customTimestampsSameElseFormat",
    "showMeYourNameIncludedNames", "showMeYourNameNameSeparator", "quoterWatermark", "messageFetchTimerIconColor",
    "polishWordingBlockedWords", "toneIndicatorsPrefix", "writeUpperCaseBlockedWords",
    "anonymiseFileNamesConsistent", "anonymiseFileNamesDateFormat", "autoZipperExtensions",
    "noReplyMentionUserList", "noReplyMentionRoleList"
]);
const programmaticallyWritableSwitches = new Set(["messageLoggerSortNewest"]);

// Mirrors the desktop TextReplace exceptions for support and rule-sharing channels.
const textReplaceExemptChannels = new Set(["1102784112584040479", "1419347113745059961", "1297590739911573585", "1026515880080842772"]);
const classicPluginNames = new Map(portableSettingFields.filter(field => field.option === "enabled")
    .map(({ key, plugin }) => [key, plugin]));

export function startMidnightcord(host, preferences = {}, nativeEntropy = null, enableNativeGifSharing = false, registerDesktopTools, installedVersion,
    nativeImageViewer, companionModules) {
    if (typeof host?.ui?.addComposerButton !== "function"
        || typeof host.ui.openPage !== "function"
        || typeof host.ui.addMessageAction !== "function"
        || typeof host.ui.showSheet !== "function"
        || typeof host.ui.copy !== "function"
        || typeof host.settings?.define !== "function") {
        throw new Error("Cette version de Sunbird ne fournit pas les interfaces requises par Midnightcord.");
    }

    // Sunbird exposes a single settings page per plugin. Modules contribute to
    // that page and keep live access to their own settings after registration.
    let openModuleSettings;
    let openCloudSettings;
    let openCloudCompanion;
    let importExport;
    let saveExport;
    let migrateVencord;
    let openGifTeams;
    let commandPalette;
    const canRegisterCloud = typeof host.onAccountSwitch === "function" && typeof host.onUnload === "function";
    const canRegisterGifTeams = canRegisterCloud && typeof host.fetch === "function" && typeof host.ui.toast === "function";
    const cloudLocation = sunbirdAccountLocation(host);
    const hasCloudLocation = typeof cloudLocation.currentPlace === "function";
    const canRegisterCloudSync = canRegisterCloud && typeof host.fetch === "function" && typeof host.sleep === "function"
        && hasCloudLocation && typeof host.ui.toast === "function";
    const definitions = {
        midnightcordPlugins: {
            type: "button", title: "Plugins Midnightcord",
            onPress() { openModuleSettings?.(); }
        },
        ...(canRegisterGifTeams && {
            midnightcordGifTeams: {
                type: "button", title: "Teams GIF",
                onPress() { openGifTeams?.(); }
            }
        }),
        ...(canRegisterCloud && typeof host.ui.chooseLocalFile === "function" && hasCloudLocation && {
            midnightcordImportExport: {
                type: "button", title: "Importer un export",
                onPress() { void importExport?.(); }
            }
        }),
        ...(canRegisterCloud && typeof host.ui.offerFileDownload === "function" && hasCloudLocation && {
            midnightcordSaveExport: {
                type: "button", title: "Enregistrer une sauvegarde JSON",
                onPress() { void saveExport?.(); }
            }
        }),
        ...(canRegisterCloud && typeof host.ui.chooseLocalFiles === "function" && typeof host.ui.offerFileDownload === "function"
            && hasCloudLocation && {
            midnightcordVencordMigration: {
                type: "button", title: "Migrer depuis Vencord",
                onPress() { void migrateVencord?.(); }
            }
        }),
        ...(canRegisterCloudSync && {
            midnightcordCloud: {
                type: "button", title: "Cloud Midnightcord",
                onPress() { void openCloudSettings?.(); }
            }
        }),
        ...(canRegisterCloudSync && supportsSunbirdCloudCompanion(host.ui) && {
            midnightcordCloudCompanion: {
                type: "button", title: cloudCompanionLabel,
                onPress() { return openCloudCompanion?.(); }
            }
        })
    };
    let storedSettings;
    let profilingAvailable = true;
    const performance = createClientPerformance(
        () => profilingAvailable && storedSettings?.clientDiagnosticsEnabled === true && storedSettings?.clientDiagnosticsMeasureCalls === true,
        () => slowCallThresholds.find(value => String(value) === storedSettings?.clientDiagnosticsSlowThreshold) ?? 16
    );
    host.onUnload?.(() => { profilingAvailable = false; });
    let settingsLanguage;
    const defaultLanguage = readMidnightcordLanguage(preferences.AutoTranslateMidnightcord?.language) ?? "fr";
    const writableSettings = new Map();
    const pluginHost = {
        ui: host.ui,
        messages: host.messages,
        storage: host.storage,
        commands: host.commands,
        fetch: typeof host.fetch === "function" ? host.fetch.bind(host) : undefined,
        fetchBytes: typeof host.fetchBytes === "function" ? host.fetchBytes.bind(host) : undefined,
        supportsDiscordBannerBytes: host.supportsDiscordBannerBytes === true,
        platform: host.platform,
        themes: host.themes,
        spotify: host.spotify,
        fonts: host.fonts,
        sleep: typeof host.sleep === "function" ? milliseconds => host.sleep(milliseconds) : undefined,
        onUnload: typeof host.onUnload === "function" ? cleanup => host.onUnload(cleanup) : undefined,
        onAccountSwitch: typeof host.onAccountSwitch === "function" ? handler => host.onAccountSwitch(handler) : undefined,
        settings: {
            requestSidecarRead: typeof host.settings.requestSidecarRead === "function"
                ? host.settings.requestSidecarRead.bind(host.settings) : undefined,
            requestSidecarWrite: typeof host.settings.requestSidecarWrite === "function"
                ? host.settings.requestSidecarWrite.bind(host.settings) : undefined,
            requestSidecarSync: typeof host.settings.requestSidecarSync === "function"
                ? host.settings.requestSidecarSync.bind(host.settings) : undefined,
            define(schema) {
                const accessors = {};
                for (const [key, spec] of Object.entries(schema)) {
                    if (Object.hasOwn(definitions, key)) throw new Error("Réglage Sunbird défini plusieurs fois : " + key);
                    const writableText = spec.type === "text" && programmaticallyWritableText.has(key);
                    const writable = writableText || spec.type === "switch" && programmaticallyWritableSwitches.has(key);
                    definitions[key] = writableText ? { ...spec, writable: true } : spec;
                    if (writable) writableSettings.set(key, accessors);
                    Object.defineProperty(accessors, key, {
                        enumerable: true,
                        configurable: writable,
                        get: () => storedSettings ? storedSettings[key] : spec.default,
                        ...(spec.type === "select" && {
                            set: value => { storedSettings[key] = value; }
                        })
                    });
                }
                return accessors;
            }
        }
    };
    const locale = registerAutoTranslateMidnightcord(pluginHost, undefined, { defaultLanguage, onChange: defineNativeSettings });
    pluginHost.readLocale = locale;

    function defineNativeSettings(language) {
        if (settingsLanguage === language) return;
        try {
            storedSettings = host.settings.define(localizeMidnightcordSettings(definitions, language));
            settingsLanguage = language;
        } catch (error) {
            if (!storedSettings) throw error;
        }
    }

    const stealthMode = registerStealthMode(pluginHost);
    if (stealthMode) pluginHost.ui = stealthMode.ui;
    const hideChatButtons = registerHideChatButtons(pluginHost, preferences.HideChatButtons);
    if (hideChatButtons) pluginHost.ui = hideChatButtons.ui;
    const compactMode = registerCompactMode(pluginHost);
    if (compactMode) pluginHost.ui = compactMode.ui;

    const modules = [];
    const moduleStates = new Map();
    function readModuleState(module) {
        const binding = moduleStates.get(module);
        if (!binding) return;
        const { setting, enabledValue } = binding;
        const value = storedSettings?.[setting];
        return typeof value === typeof enabledValue ? value === enabledValue : undefined;
    }

    function moduleToggle(module) {
        const binding = moduleStates.get(module);
        if (!binding || !storedSettings) return;
        const { setting, enabledValue } = binding;
        const definition = definitions[setting];
        const slot = Object.getOwnPropertyDescriptor(storedSettings, setting);
        if (!slot?.set && slot?.writable !== true) return;
        const disabledValue = definition.type === "switch" && typeof enabledValue === "boolean" ? !enabledValue
            : definition.type === "select" && definition.options?.length === 2
                && definition.options.some(option => option.value === enabledValue)
                ? definition.options.find(option => option.value !== enabledValue)?.value : undefined;
        if (disabledValue === undefined) return;
        return enabled => {
            if (typeof enabled !== "boolean" || readModuleState(module) === undefined) return false;
            const value = enabled ? enabledValue : disabledValue;
            if (storedSettings[setting] === value) return true;
            try {
                storedSettings[setting] = value;
                if (storedSettings[setting] !== value) return false;
            } catch { return false; }
            try { definition.onChange?.(value); } catch { }
            return true;
        };
    }

    function addModule(module, setting = module?.enabledSetting, enabledValue = true) {
        if (!module) return;
        modules.push(module);
        if (typeof setting !== "string" || !Object.hasOwn(definitions, setting)) return;
        moduleStates.set(module, { setting, enabledValue });
    }

    const nativeMessageCache = registerDesktopTools && createNativeMessageAccessoryCache(host);
    const settingEnabled = key => storedSettings?.[key] === true;
    function withMessage(target, key, projection) {
        if (!registerDesktopTools) return target;
        const enabled = () => settingEnabled(key);
        const name = classicPluginNames.get(key);
        return withNativeMessageAccessory(target, nativeMessageCache, enabled, projection,
            name ? render => performance.wrap(name, "Rendu des messages", render, enabled) : undefined);
    }
    const desktopTools = registerDesktopTools?.(pluginHost, () => {
        if (storedSettings?.viewIconsEnabled !== true) return;
        return { format: storedSettings.viewIconsFormat, imgSize: storedSettings.viewIconsImgSize };
    }, withMessage) ?? [];
    for (const [module, setting] of desktopTools) addModule(module, setting);

    const unitConverterHost = withMessage({
        ...pluginHost, gateway: host.gateway,
        on: typeof host.on === "function" ? host.on.bind(host) : undefined
    }, "unitConverterEnabled", "body");
    addModule(registerUnitConverter(unitConverterHost, preferences.UnitConverter), "unitConverterEnabled");
    addModule(registerNormalizeMessageLinks(pluginHost, preferences.NormalizeMessageLinks), "normalizeMessageLinksEnabled");
    addModule(registerCopyEmojiMarkdown({ ...pluginHost, discord: host.discord }, preferences.CopyEmojiMarkdown), "copyEmojiMarkdownEnabled");
    addModule(registerImageFilename(pluginHost, preferences.ImageFilename), "imageFilenameEnabled");
    for (const module of registerUserContextTools(pluginHost, preferences)) addModule(module);
    for (const module of registerMessageInspection(pluginHost, preferences, () => storedSettings?.viewRawVariantEnabled === true)) addModule(module);
    addModule(compactMode?.module, "compactModeLayout", "compact");
    addModule(hideChatButtons?.module, "hideChatButtonsEnabled");
    const toolbox = registerToolbox(pluginHost, preferences.VencordToolbox ?? preferences.EquicordToolbox,
        showPlugins => commandPaletteActions(definitions, showPlugins), () => !stealthMode?.isHidden());
    addModule(toolbox, "toolboxEnabled");
    if (stealthMode) {
        addModule(stealthMode.module, "stealthModeVisibility", "hidden");
        stealthMode.onVisibilityChange(hidden => {
            commandPalette?.refresh();
            toolbox?.refresh();
            if (hidden) compactMode?.invalidateContext();
        });
    }
    const latency = registerMessageLatency(withMessage(pluginHost, "messageLatencyEnabled", "header"), preferences.MessageLatency);
    addModule(latency, "messageLatencyEnabled");
    const replyTimestamp = registerReplyTimestamp(withMessage(pluginHost, "replyTimestampEnabled", "reply"), preferences.ReplyTimestamp);
    addModule(replyTimestamp, "replyTimestampEnabled");
    const realtimeTimestamps = registerRealtimeTimestamps(withMessage(pluginHost, "realtimeTimestampsEnabled", "header"), preferences.RealtimeTimestamps);
    addModule(realtimeTimestamps, "realtimeTimestampsEnabled");
    const customTimestamps = registerCustomTimestamps(withMessage(pluginHost, "customTimestampsEnabled", "header"), preferences.CustomTimestamps);
    addModule(customTimestamps, "customTimestampsEnabled");
    const showBadgesInChat = registerShowBadgesInChat(withMessage(pluginHost, "showBadgesInChatEnabled", "header"), preferences.ShowBadgesInChat);
    addModule(showBadgesInChat, "showBadgesInChatEnabled");
    const showMeYourName = registerShowMeYourName({
        ...pluginHost, ...(registerDesktopTools && { stores: host.stores })
    }, preferences.ShowMeYourName);
    addModule(showMeYourName, "showMeYourNameEnabled");
    const showTimeoutDuration = registerShowTimeoutDuration(withMessage(pluginHost, "showTimeoutDurationEnabled", "header"), preferences.ShowTimeoutDuration);
    addModule(showTimeoutDuration, "showTimeoutDurationEnabled");
    const dearrow = registerDearrow(pluginHost, preferences.Dearrow);
    addModule(dearrow, "dearrowEnabled");
    const messageColors = registerMessageColors(withMessage(pluginHost, "messageColorsEnabled", "body"), preferences.MessageColors);
    addModule(messageColors, "messageColorsEnabled");
    const markdownTables = registerMarkdownTables(pluginHost, preferences.MarkdownTables);
    addModule(markdownTables, "markdownTablesEnabled");
    const shikiCodeblocks = registerShikiCodeblocks(pluginHost, preferences.ShikiCodeblocks, () => storedSettings?.unindentEnabled === true);
    addModule(shikiCodeblocks, "shikiCodeblocksEnabled");
    const messageLinkTooltip = registerMessageLinkTooltip(pluginHost, preferences.MessageLinkTooltip);
    addModule(messageLinkTooltip, "messageLinkTooltipEnabled");
    const zipPreview = registerZipPreview(pluginHost, preferences.ZipPreview, createNativeZipInflator(host, nativeImageViewer));
    addModule(zipPreview, "zipPreviewEnabled");
    const copyFileContents = registerCopyFileContents(pluginHost, preferences.CopyFileContents);
    addModule(copyFileContents, "copyFileContentsEnabled");
    const voiceDownload = registerVoiceDownload({ ...pluginHost, stores: host.stores }, preferences.VoiceDownload);
    addModule(voiceDownload, "voiceDownloadEnabled");
    const richMagnetLinks = registerRichMagnetLinks(withMessage(pluginHost, "richMagnetLinksEnabled", "body"), preferences.RichMagnetLinks);
    addModule(richMagnetLinks, "richMagnetLinksEnabled");
    const reverseImageSearch = registerReverseImageSearch(pluginHost, preferences.ReverseImageSearch);
    addModule(reverseImageSearch, "reverseImageSearchEnabled");
    const revealAllSpoilers = registerRevealAllSpoilers(pluginHost, preferences.RevealAllSpoilers);
    addModule(revealAllSpoilers, "revealAllSpoilersEnabled");
    const moreUserTags = registerMoreUserTags(withMessage({ ...pluginHost, stores: host.stores }, "moreUserTagsEnabled", "header"), preferences.MoreUserTags);
    addModule(moreUserTags, "moreUserTagsEnabled");
    const pinIcon = registerPinIcon(withMessage(pluginHost, "pinIconEnabled", "header"), preferences.PinIcon);
    addModule(pinIcon, "pinIconEnabled");
    const quickCssHost = { ...pluginHost, discord: host.discord };
    const quickCss = registerQuickCss(quickCssHost);
    const quickCssEditor = registerQuickCssEditor(quickCssHost);
    if (quickCss && quickCssEditor) quickCss.buttons.unshift(quickCssEditor);
    addModule(quickCss);
    let readCloudThemeSelection;
    const themeLibrary = registerThemeLibrary(pluginHost, preferences.ThemeLibrary, () => readCloudThemeSelection?.());
    addModule(themeLibrary, "themeLibraryEnabled");
    const spotifyIdleActivity = registerSpotifyIdleActivity(pluginHost, preferences.SpotifyCrack);
    addModule(spotifyIdleActivity, "spotifyActivityWhenIdleEnabled");
    const spotifyVoicePlayback = registerSpotifyVoicePlayback(pluginHost, preferences.SpotifyCrack);
    addModule(spotifyVoicePlayback, "spotifyVoicePlaybackEnabled");
    const toneIndicators = registerToneIndicators(withMessage(pluginHost, "toneIndicatorsEnabled", "body"), preferences.ToneIndicators);
    addModule(toneIndicators, "toneIndicatorsEnabled");
    const viewIcons = registerViewIcons(pluginHost, preferences.ViewIcons);
    addModule(viewIcons, "viewIconsEnabled");
    const imageLink = registerImageLink(withMessage(pluginHost, "imageLinkEnabled", "media"), preferences.ImageLink);
    addModule(imageLink, "imageLinkEnabled");
    const uncompressedImages = registerUncompressedImages({
        ...pluginHost, discord: host.discord, gateway: host.gateway,
        on: typeof host.on === "function" ? host.on.bind(host) : undefined
    }, preferences.UncompressedImages);
    addModule(uncompressedImages, "uncompressedImagesEnabled");
    const betterGifAltText = registerBetterGifAltText(withMessage(pluginHost, "betterGifAltTextEnabled", "media"), preferences.BetterGifAltText);
    addModule(betterGifAltText, "betterGifAltTextEnabled");
    const avatarViewer = registerAvatarViewer(pluginHost, preferences.ViewIcons);
    addModule(avatarViewer, "viewIconsNativeViewerEnabled");
    const windowTitle = registerWindowTitle(pluginHost, preferences.Title);
    addModule(windowTitle);
    const frequentQuickSwitcher = typeof registerDesktopTools === "function" ? registerFrequentQuickSwitcher({
        ...pluginHost, discord: host.discord, stores: host.stores
    }, preferences.FrequentQuickSwitcher) : undefined;
    addModule(frequentQuickSwitcher, "frequentQuickSwitcherEnabled");
    const moreCommands = registerMoreCommands({
        ...pluginHost, ...(enableNativeGifSharing && { discord: host.discord, stores: host.stores })
    }, preferences.MoreCommands);
    addModule(moreCommands, "moreCommandsEnabled");
    const calculator = registerCommandPaletteCalculator(pluginHost, preferences.CommandPalette, () => commandPalette?.refresh());
    if (calculator) {
        commandPalette = registerCommandPalette(pluginHost, calculator.isEnabled, () => commandPaletteActions(definitions),
            () => !stealthMode?.isHidden());
        if (commandPalette) definitions.commandPaletteCalculatorEnabled.title = "Activer la palette de commandes";
        addModule(commandPalette ? {
            ...calculator,
            title: "Palette de commandes",
            description: "Recherche et ouvre les outils Midnightcord depuis une vue native.",
            get buttons() {
                if (calculator.isEnabled()) return [commandPalette, ...(calculator.buttons ?? [])];
                return [];
            }
        } : calculator, "commandPaletteCalculatorEnabled");
    }
    const googleThat = registerGoogleThat(pluginHost, preferences.GoogleThat);
    addModule(googleThat, "googleThatEnabled");
    const localImageOptimizer = createLocalImageOptimizer(host, nativeImageViewer);
    addModule(registerImageOptimizer(pluginHost, preferences.ImageOptimizer, localImageOptimizer), "imageOptimizerEnabled");
    addModule(registerGifConvertor(pluginHost, preferences.GifConvertor), "gifConvertorEnabled");
    const localOcr = registerLocalOcr(pluginHost, preferences.LocalOCR);
    addModule(localOcr, "localOcrEnabled");
    const noPendingCount = registerNoPendingCount(pluginHost, preferences.NoPendingCount);
    addModule(noPendingCount, "noPendingCountEnabled");
    const disableCallIdle = registerDisableCallIdle(pluginHost, preferences.DisableCallIdle);
    addModule(disableCallIdle, "disableCallIdleEnabled");
    const declutter = registerDeclutter(pluginHost, preferences.Declutter);
    addModule(declutter, "declutterEnabled");
    const saveThem = registerSaveThem({ ...pluginHost, stores: host.stores }, preferences.SaveThem);
    addModule(saveThem?.module, "saveThemEnabled");
    const nativeCloud = host.platform === "windows" ? createSunbirdNativeCloud(host.native, nativeEntropy) : undefined;
    const encryptedMessage = nativeCloud && registerEncryptedMessage(pluginHost,
        () => nativeCloud.prepareEncryptedMessageCrypto(), preferences.EncryptedMessage);
    addModule(encryptedMessage);
    if (nativeCloud && typeof host.discord?.me === "function"
        && typeof host.storage?.get === "function" && typeof host.storage.set === "function") {
        const getUser = host.discord.me.bind(host.discord);
        addModule(registerSecureBookmarks({ ...pluginHost, stores: host.stores, currentAccount: async () => (await getUser())?.id }, async () => {
            const crypto = await nativeCloud.prepareBookmarksCrypto();
            return createSecureBookmarksStore({ storage: host.storage, ...crypto });
        }, preferences.SecureBookmarks), "secureBookmarksEnabled");
    }
    const customCommands = registerCustomCommands(pluginHost, preferences.CustomCommands);
    addModule(customCommands, "customCommandsEnabled");
    const fontLoader = registerFontLoader(pluginHost, preferences.FontLoader);
    addModule(fontLoader, "fontLoaderEnabled");
    const diagnostics = registerClientDiagnostics(pluginHost, preferences.ClientDiagnostics, () => modules, readModuleState, performance);
    addModule(diagnostics, "clientDiagnosticsEnabled");
    addModule(registerReportServer(pluginHost, preferences.ReportServer), "reportServerEnabled");

    let outgoingText;
    let silent;
    let timestamps;
    let signature;
    let ingtoninator;
    if (typeof host.messages?.onSend === "function") {
        outgoingText = registerOutgoingTextTools(pluginHost, preferences);
        silent = registerSilentMessageToggle(pluginHost, preferences.SilentMessageToggle);
        addModule(silent?.module, "silentMessageToggleEnabled");
        timestamps = registerSendTimestamps(pluginHost, preferences.SendTimestamps);
        const upperCase = registerWriteUpperCase(pluginHost, preferences.WriteUpperCase);
        const clearUrls = registerClearUrls(pluginHost, preferences.ClearURLs);
        const textReplace = registerTextReplace(pluginHost, preferences.TextReplace);
        const regexReplace = registerTextReplaceRegex(pluginHost, preferences.TextReplace ?? {}, textReplace.enabled);
        const textReplaceEditor = registerTextReplaceEditor(pluginHost, {
            stringRules: textReplace.ruleList, regexRules: regexReplace.ruleList
        }, textReplace.enabled, value => regexReplace.testAllRules(textReplace.testAllRules(value)));
        const abbreviation = registerAbbreviation(pluginHost, preferences.Abbreviation);
        const noBulletPoints = registerNoBulletPoints(pluginHost, preferences.MidnightcordHelper ?? preferences.EquicordHelper);
        const polishWording = registerPolishWording(pluginHost, preferences.PolishWording);
        const ington = registerIngtoninator(pluginHost, preferences.Ingtoninator);
        ingtoninator = ington;
        signature = registerSignature(pluginHost, preferences.Signature);
        const measureText = (key, callback, enabled = () => settingEnabled(key), name = classicPluginNames.get(key)) =>
            name ? performance.wrap(name, "Texte sortant", callback, enabled) : callback;
        const replaceText = measureText("textReplaceEnabled", text => regexReplace.transform(textReplace.transform(text)));
        const expandText = measureText("abbreviationEnabled", abbreviation.transform);
        const polishText = measureText("polishWordingEnabled", polishWording.transform);
        const uppercaseText = measureText("writeUpperCaseEnabled", upperCase.transform);
        const applyTimestamps = measureText("sendTimestampsEnabled", timestamps.transform);
        const formatCode = measureText("unindentEnabled", outgoingText.transform,
            () => settingEnabled("unindentEnabled") || settingEnabled("talkInReverseEnabled"), "Unindent / TalkInReverse");
        const applyIngton = measureText("ingtoninatorEnabled", ington.transform);
        const signText = measureText("signatureEnabled", signature.transform);
        const cleanLinks = measureText("clearUrlsEnabled", clearUrls.transform);
        const applyBullets = measureText("midnightcordHelperNoBulletPoints", noBulletPoints.transform,
            () => settingEnabled("midnightcordHelperNoBulletPoints"), "MidnightcordHelper");
        const transform = (text, context) => {
            if (encryptedMessage && parseEncryptedMessage(text)) return text;
            const replaced = textReplaceExemptChannels.has(context?.channelId) ? text : replaceText(text);
            const formatted = applyTimestamps(uppercaseText(polishText(expandText(replaced))));
            const outgoing = applyIngton(formatCode(formatted, context));
            return applyBullets(cleanLinks(signText(outgoing, context)));
        };
        for (const module of outgoingText.modules) addModule(module);
        addModule(timestamps.module, "sendTimestampsEnabled");
        addModule(upperCase.module, "writeUpperCaseEnabled");
        addModule(clearUrls.module, "clearUrlsEnabled");
        addModule({ ...textReplace.module, ...textReplaceEditor }, "textReplaceEnabled");
        addModule(abbreviation.module, "abbreviationEnabled");
        addModule(polishWording.module, "polishWordingEnabled");
        addModule(signature.module, "signatureEnabled");
        addModule(noBulletPoints.module, "midnightcordHelperNoBulletPoints");
        addModule(ington.module, "ingtoninatorEnabled");
        const accepted = (text, context) => {
            if (!silent || (encryptedMessage && parseEncryptedMessage(text))) return text;
            return silent.apply(text, context);
        };
        if (typeof host.ui.toast === "function") {
            addModule(registerSecretGuard(pluginHost, preferences.SecretGuard, transform, accepted), "secretGuardEnabled");
        } else {
            host.messages.onSend((text, context) => {
                if (typeof text !== "string") return;
                const next = accepted(transform(text, context), context);
                if (next !== text) return next;
            });
        }
    }
    let messageReminders;
    if (typeof host.ui.notify === "function"
        && typeof host.storage?.get === "function" && typeof host.storage.set === "function"
        && pluginHost.sleep && pluginHost.onAccountSwitch && pluginHost.onUnload) {
        const reminderHost = {
            ...pluginHost, gateway: host.gateway,
            on: typeof host.on === "function" ? host.on.bind(host) : undefined,
            ...(typeof registerDesktopTools === "function" && { stores: host.stores })
        };
        messageReminders = registerMessageReminders(reminderHost, preferences.MessageReminders);
        addModule(messageReminders, "messageRemindersEnabled");
    }
    defineNativeSettings(defaultLanguage);
    defineNativeSettings(locale().language);
    for (const [key, accessors] of writableSettings) {
        if (Object.getOwnPropertyDescriptor(storedSettings, key)?.set) {
            Object.defineProperty(accessors, key, {
                configurable: false,
                set(value) { storedSettings[key] = value; }
            });
        }
    }
    messageReminders?.refresh();
    for (const [module] of desktopTools) module?.refresh?.();
    compactMode?.refresh();
    hideChatButtons?.refresh();
    stealthMode?.refresh();
    toolbox?.refresh();
    outgoingText?.refresh();
    silent?.refresh();
    timestamps?.refresh?.();
    signature?.refresh();
    encryptedMessage?.refresh();
    customCommands?.refresh();
    ingtoninator?.refresh();
    pinIcon?.refresh();
    realtimeTimestamps?.refresh();
    customTimestamps?.refresh();
    showBadgesInChat?.refresh();
    showMeYourName?.refresh();
    showTimeoutDuration?.refresh();
    spotifyIdleActivity?.refresh();
    spotifyVoicePlayback?.refresh();
    avatarViewer?.refresh();
    windowTitle?.refresh();
    frequentQuickSwitcher?.refresh();
    messageColors?.refresh();
    imageLink?.refresh();
    betterGifAltText?.refresh();
    markdownTables?.refresh();
    zipPreview?.refresh();
    copyFileContents?.refresh();
    richMagnetLinks?.refresh();
    moreUserTags?.refresh();
    calculator?.refresh();
    noPendingCount?.refresh();
    disableCallIdle?.refresh();
    declutter?.refresh();
    saveThem?.refresh();
    toneIndicators?.refresh?.();
    fontLoader?.refresh();
    let teamsCloudAccess;
    if (canRegisterCloud) {
        const readOnlySettings = Object.assign({}, ...desktopTools.map(([module]) => module?.readOnlySettings));
        const wasmModule = desktopTools.find(([module]) => module?.automaticWasmSettings || module?.prepareWasmRestore)?.[0];
        const pinDms = desktopTools.find(([module]) => module?.cloudPins)?.[0]?.cloudPins;
        const cloud = registerCloudSettingsImport(
            host, definitions, storedSettings, nativeCloud, () => !stealthMode?.isHidden(), readOnlySettings,
            wasmModule?.prepareWasmRestore, wasmModule?.automaticWasmSettings, customCommands?.cloudTags, pinDms
        );
        teamsCloudAccess = cloud.gifTeamsCloudAccess;
        openCloudSettings = cloud.openCloudSettings;
        openCloudCompanion = cloud.openCloudCompanion;
        importExport = cloud.importExport;
        saveExport = cloud.saveExport;
        migrateVencord = cloud.migrateVencord;
        readCloudThemeSelection = cloud.readThemeSelection;
        addModule(cloud);
    }
    if (canRegisterGifTeams) {
        const gifTeams = registerGifTeams(host, teamsCloudAccess, enableNativeGifSharing);
        openGifTeams = gifTeams.openFromSettings;
        addModule(gifTeams);
    }
    if (typeof installedVersion === "string") addModule(registerReleaseNotes(pluginHost, installedVersion));
    registerBackpack({ ...pluginHost, ui: stealthMode?.ui ?? host.ui, discord: host.discord }, modules, stealthMode, readModuleState, {
        connect(open) { openModuleSettings = open; },
        classicNameFor(module) { return classicPluginNames.get(moduleStates.get(module)?.setting); },
        locale,
        toggleFor: moduleToggle,
        companionModules,
        packedShortcuts: compactMode?.packedShortcuts,
        subscribePackedCount: compactMode?.subscribePackedCount
    });
}

/*
 * Midnightcord integration for the Sunbird plugin API
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerAbbreviation } from "./abbreviation.mts";
import { registerAvatarViewer } from "./avatar-viewer.mts";
import { registerBackpack } from "./backpack.mjs";
import { registerBetterGifAltText } from "./better-gif-alt-text.mts";
import { registerClearUrls } from "./clear-urls.mts";
import { registerClientDiagnostics } from "./client-diagnostics.mts";
import { createSunbirdNativeCloud } from "./cloud-native-entropy.mts";
import { registerCloudSettingsImport } from "./cloud-settings-import.mts";
import { registerCommandPaletteCalculator } from "./command-palette-calculator.mts";
import { registerCompactMode } from "./compact-mode.mts";
import { registerCopyEmojiMarkdown } from "./copy-emoji-markdown.mts";
import { registerCopyFileContents } from "./copy-file-contents.mts";
import { registerCustomCommands } from "./custom-commands.mts";
import { registerCustomTimestamps } from "./custom-timestamps.mts";
import { registerDearrow } from "./dearrow.mts";
import { registerDeclutter } from "./declutter.mts";
import { registerDisableCallIdle } from "./disable-call-idle.mts";
import { registerFontLoader } from "./font-loader.mts";
import { registerGifTeams } from "./gif-teams.mts";
import { registerGoogleThat } from "./google-that.mts";
import { registerHideChatButtons } from "./hide-chat-buttons.mts";
import { registerImageLink } from "./image-link.mts";
import { registerImageFilename } from "./image-filename.mts";
import { registerIngtoninator } from "./ingtoninator.mts";
import { registerLocalOcr } from "./local-ocr.mts";
import { registerMarkdownTables } from "./markdown-tables.mts";
import { registerMessageColors } from "./message-colors.mts";
import { registerMessageInspection } from "./message-inspection.mts";
import { registerMessageLatency } from "./message-latency.mts";
import { registerMessageLinkTooltip } from "./message-link-tooltip.mts";
import { registerMessageReminders } from "./message-reminders.mts";
import { registerMoreCommands } from "./more-commands.mts";
import { registerMoreUserTags } from "./more-user-tags.mts";
import { registerNoBulletPoints } from "./no-bullet-points.mts";
import { registerNoPendingCount } from "./no-pending-count.mts";
import { registerNormalizeMessageLinks } from "./normalize-message-links.mts";
import { registerOutgoingTextTools } from "./outgoing-text.mts";
import { registerPinIcon } from "./pin-icon.mts";
import { registerPolishWording } from "./polish-wording.mts";
import { registerQuickCss } from "./quick-css.mts";
import { registerRealtimeTimestamps } from "./realtime-timestamps.mts";
import { registerRevealAllSpoilers } from "./reveal-all-spoilers.mts";
import { registerReplyTimestamp } from "./reply-timestamp.mts";
import { registerReverseImageSearch } from "./reverse-image-search.mts";
import { registerRichMagnetLinks } from "./rich-magnet-links.mts";
import { registerSaveThem } from "./save-them.mts";
import { registerSecretGuard } from "./secret-guard.mts";
import { registerSendTimestamps } from "./send-timestamps.mts";
import { registerShikiCodeblocks } from "./shiki-codeblocks.mts";
import { registerShowBadgesInChat } from "./show-badges-in-chat.mts";
import { registerShowMeYourName } from "./show-me-your-name.mts";
import { registerShowTimeoutDuration } from "./show-timeout-duration.mts";
import { registerSignature } from "./signature.mts";
import { registerSpotifyIdleActivity } from "./spotify-idle-activity.mts";
import { registerStealthMode } from "./stealth-mode.mts";
import { registerVoiceDownload } from "./voice-download.mts";
import { registerTextReplace } from "./text-replace.mts";
import { registerThemeLibrary } from "./theme-library.mts";
import { registerToneIndicators } from "./tone-indicators.mts";
import { registerUncompressedImages } from "./uncompressed-images.mts";
import { registerUnitConverter } from "./unit-converter.mjs";
import { registerUserContextTools } from "./user-context.mts";
import { registerViewIcons } from "./view-icons.mts";
import { registerWriteUpperCase } from "./write-upper-case.mts";
import { registerZipPreview } from "./zip-preview.mts";

// Mirrors the desktop TextReplace exceptions for support and rule-sharing channels.
const textReplaceExemptChannels = new Set(["1102784112584040479", "1419347113745059961", "1297590739911573585", "1026515880080842772"]);

export function startMidnightcord(host, preferences = {}, nativeEntropy = null, enableNativeGifSharing = false) {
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
    const definitions = {};
    let storedSettings;
    const pluginHost = {
        ui: host.ui,
        messages: host.messages,
        storage: host.storage,
        commands: host.commands,
        fetch: typeof host.fetch === "function" ? host.fetch.bind(host) : undefined,
        platform: host.platform,
        themes: host.themes,
        spotify: host.spotify,
        fonts: host.fonts,
        sleep: typeof host.sleep === "function" ? milliseconds => host.sleep(milliseconds) : undefined,
        onUnload: typeof host.onUnload === "function" ? cleanup => host.onUnload(cleanup) : undefined,
        onAccountSwitch: typeof host.onAccountSwitch === "function" ? handler => host.onAccountSwitch(handler) : undefined,
        settings: {
            define(schema) {
                const accessors = {};
                for (const [key, spec] of Object.entries(schema)) {
                    if (Object.hasOwn(definitions, key)) throw new Error("Réglage Sunbird défini plusieurs fois : " + key);
                    definitions[key] = spec;
                    Object.defineProperty(accessors, key, {
                        enumerable: true,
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
    const stealthMode = registerStealthMode(pluginHost);
    if (stealthMode) pluginHost.ui = stealthMode.ui;
    const hideChatButtons = registerHideChatButtons(pluginHost, preferences.HideChatButtons);
    if (hideChatButtons) pluginHost.ui = hideChatButtons.ui;
    const compactMode = registerCompactMode(pluginHost);
    if (compactMode) pluginHost.ui = compactMode.ui;

    const modules = [
        registerUnitConverter(pluginHost, preferences.UnitConverter),
        registerNormalizeMessageLinks(pluginHost, preferences.NormalizeMessageLinks),
        registerCopyEmojiMarkdown(pluginHost, preferences.CopyEmojiMarkdown),
        registerImageFilename(pluginHost, preferences.ImageFilename),
        ...registerUserContextTools(pluginHost, preferences),
        ...registerMessageInspection(pluginHost, preferences)
    ];
    if (compactMode) modules.push(compactMode.module);
    if (hideChatButtons) modules.push(hideChatButtons.module);
    if (stealthMode) {
        modules.push(stealthMode.module);
        stealthMode.onVisibilityChange(hidden => {
            if (hidden) compactMode?.invalidateContext();
        });
    }
    const latency = registerMessageLatency(pluginHost, preferences.MessageLatency);
    if (latency) modules.push(latency);
    const replyTimestamp = registerReplyTimestamp(pluginHost, preferences.ReplyTimestamp);
    if (replyTimestamp) modules.push(replyTimestamp);
    const realtimeTimestamps = registerRealtimeTimestamps(pluginHost, preferences.RealtimeTimestamps);
    if (realtimeTimestamps) modules.push(realtimeTimestamps);
    const customTimestamps = registerCustomTimestamps(pluginHost, preferences.CustomTimestamps);
    if (customTimestamps) modules.push(customTimestamps);
    const showBadgesInChat = registerShowBadgesInChat(pluginHost, preferences.ShowBadgesInChat);
    if (showBadgesInChat) modules.push(showBadgesInChat);
    const showMeYourName = registerShowMeYourName(pluginHost, preferences.ShowMeYourName);
    if (showMeYourName) modules.push(showMeYourName);
    const showTimeoutDuration = registerShowTimeoutDuration(pluginHost, preferences.ShowTimeoutDuration);
    if (showTimeoutDuration) modules.push(showTimeoutDuration);
    const dearrow = registerDearrow(pluginHost, preferences.Dearrow);
    if (dearrow) modules.push(dearrow);
    const messageColors = registerMessageColors(pluginHost, preferences.MessageColors);
    if (messageColors) modules.push(messageColors);
    const markdownTables = registerMarkdownTables(pluginHost, preferences.MarkdownTables);
    if (markdownTables) modules.push(markdownTables);
    const shikiCodeblocks = registerShikiCodeblocks(pluginHost, preferences.ShikiCodeblocks);
    if (shikiCodeblocks) modules.push(shikiCodeblocks);
    const messageLinkTooltip = registerMessageLinkTooltip(pluginHost, preferences.MessageLinkTooltip);
    if (messageLinkTooltip) modules.push(messageLinkTooltip);
    const zipPreview = registerZipPreview(pluginHost, preferences.ZipPreview);
    if (zipPreview) modules.push(zipPreview);
    const copyFileContents = registerCopyFileContents(pluginHost, preferences.CopyFileContents);
    if (copyFileContents) modules.push(copyFileContents);
    const voiceDownload = registerVoiceDownload(pluginHost, preferences.VoiceDownload);
    if (voiceDownload) modules.push(voiceDownload);
    const richMagnetLinks = registerRichMagnetLinks(pluginHost, preferences.RichMagnetLinks);
    if (richMagnetLinks) modules.push(richMagnetLinks);
    const reverseImageSearch = registerReverseImageSearch(pluginHost, preferences.ReverseImageSearch);
    if (reverseImageSearch) modules.push(reverseImageSearch);
    const revealAllSpoilers = registerRevealAllSpoilers(pluginHost, preferences.RevealAllSpoilers);
    if (revealAllSpoilers) modules.push(revealAllSpoilers);
    const moreUserTags = registerMoreUserTags(pluginHost, preferences.MoreUserTags);
    if (moreUserTags) modules.push(moreUserTags);
    const pinIcon = registerPinIcon(pluginHost, preferences.PinIcon);
    if (pinIcon) modules.push(pinIcon);
    const quickCss = registerQuickCss(pluginHost);
    if (quickCss) modules.push(quickCss);
    let readCloudThemeSelection;
    const themeLibrary = registerThemeLibrary(pluginHost, preferences.ThemeLibrary, () => readCloudThemeSelection?.());
    if (themeLibrary) modules.push(themeLibrary);
    const spotifyIdleActivity = registerSpotifyIdleActivity(pluginHost, preferences.SpotifyCrack);
    if (spotifyIdleActivity) modules.push(spotifyIdleActivity);
    const toneIndicators = registerToneIndicators(pluginHost, preferences.ToneIndicators);
    if (toneIndicators) modules.push(toneIndicators);
    const viewIcons = registerViewIcons(pluginHost, preferences.ViewIcons);
    if (viewIcons) modules.push(viewIcons);
    const imageLink = registerImageLink(pluginHost, preferences.ImageLink);
    if (imageLink) modules.push(imageLink);
    const uncompressedImages = registerUncompressedImages(pluginHost, preferences.UncompressedImages);
    if (uncompressedImages) modules.push(uncompressedImages);
    const betterGifAltText = registerBetterGifAltText(pluginHost, preferences.BetterGifAltText);
    if (betterGifAltText) modules.push(betterGifAltText);
    const avatarViewer = registerAvatarViewer(pluginHost, preferences.ViewIcons);
    if (avatarViewer) modules.push(avatarViewer);
    const moreCommands = registerMoreCommands(pluginHost, preferences.MoreCommands);
    if (moreCommands) modules.push(moreCommands);
    const calculator = registerCommandPaletteCalculator(pluginHost, preferences.CommandPalette);
    if (calculator) modules.push(calculator);
    const googleThat = registerGoogleThat(pluginHost, preferences.GoogleThat);
    if (googleThat) modules.push(googleThat);
    const localOcr = registerLocalOcr(pluginHost, preferences.LocalOCR);
    if (localOcr) modules.push(localOcr);
    const noPendingCount = registerNoPendingCount(pluginHost, preferences.NoPendingCount);
    if (noPendingCount) modules.push(noPendingCount);
    const disableCallIdle = registerDisableCallIdle(pluginHost, preferences.DisableCallIdle);
    if (disableCallIdle) modules.push(disableCallIdle);
    const declutter = registerDeclutter(pluginHost, preferences.Declutter);
    if (declutter) modules.push(declutter);
    const saveThem = registerSaveThem(pluginHost, preferences.SaveThem);
    if (saveThem) modules.push(saveThem.module);
    const customCommands = registerCustomCommands(pluginHost, preferences.CustomCommands);
    if (customCommands) modules.push(customCommands);
    const fontLoader = registerFontLoader(pluginHost, preferences.FontLoader);
    if (fontLoader) modules.push(fontLoader);
    const diagnostics = registerClientDiagnostics(pluginHost, preferences.ClientDiagnostics, () => modules.map(({ title }) => title));
    if (diagnostics) modules.push(diagnostics);

    let outgoingText;
    let signature;
    let ingtoninator;
    if (typeof host.messages?.onSend === "function") {
        outgoingText = registerOutgoingTextTools(pluginHost, preferences);
        const timestamps = registerSendTimestamps(pluginHost, preferences.SendTimestamps);
        const upperCase = registerWriteUpperCase(pluginHost, preferences.WriteUpperCase);
        const clearUrls = registerClearUrls(pluginHost, preferences.ClearURLs);
        const textReplace = registerTextReplace(pluginHost, preferences.TextReplace);
        const abbreviation = registerAbbreviation(pluginHost, preferences.Abbreviation);
        const noBulletPoints = registerNoBulletPoints(pluginHost, preferences.MidnightcordHelper ?? preferences.EquicordHelper);
        const polishWording = registerPolishWording(pluginHost, preferences.PolishWording);
        const ington = registerIngtoninator(pluginHost, preferences.Ingtoninator);
        ingtoninator = ington;
        signature = registerSignature(pluginHost, preferences.Signature);
        const transform = (text, context) => {
            const replaced = textReplaceExemptChannels.has(context?.channelId) ? text : textReplace.transform(text);
            const expanded = abbreviation.transform(replaced);
            const formatted = timestamps.transform(upperCase.transform(polishWording.transform(expanded)));
            const outgoing = ington.transform(outgoingText.transform(formatted, context));
            const signed = signature.transform(outgoing, context);
            return noBulletPoints.transform(clearUrls.transform(signed));
        };
        modules.push(...outgoingText.modules, timestamps.module, upperCase.module, clearUrls.module, textReplace.module,
            abbreviation.module, polishWording.module, signature.module, noBulletPoints.module, ington.module);
        if (typeof host.ui.toast === "function") {
            modules.push(registerSecretGuard(pluginHost, preferences.SecretGuard, transform));
        } else {
            host.messages.onSend((text, context) => {
                if (typeof text !== "string") return;
                const next = transform(text, context);
                if (next !== text) return next;
            });
        }
    }
    if (typeof host.ui.notify === "function"
        && typeof host.storage?.get === "function" && typeof host.storage.set === "function"
        && pluginHost.sleep && pluginHost.onAccountSwitch && pluginHost.onUnload) {
        modules.push(registerMessageReminders(pluginHost, preferences.MessageReminders));
    }
    storedSettings = host.settings.define(definitions);
    compactMode?.refresh();
    hideChatButtons?.refresh();
    stealthMode?.refresh();
    outgoingText?.refresh();
    signature?.refresh();
    ingtoninator?.refresh();
    pinIcon?.refresh();
    realtimeTimestamps?.refresh();
    customTimestamps?.refresh();
    showBadgesInChat?.refresh();
    showTimeoutDuration?.refresh();
    spotifyIdleActivity?.refresh();
    avatarViewer?.refresh();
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
    if (typeof host.commands?.register === "function" && pluginHost.onAccountSwitch && pluginHost.onUnload) {
        const nativeCloud = host.platform === "windows" ? createSunbirdNativeCloud(host.native, nativeEntropy) : undefined;
        const cloud = registerCloudSettingsImport(host, definitions, storedSettings, nativeCloud);
        teamsCloudAccess = cloud.gifTeamsCloudAccess;
        readCloudThemeSelection = cloud.readThemeSelection;
        modules.push(cloud);
    }
    if (typeof host.fetch === "function" && typeof host.commands?.register === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function") {
        modules.push(registerGifTeams(host, teamsCloudAccess, enableNativeGifSharing));
    }
    registerBackpack({ ...pluginHost, ui: stealthMode?.ui ?? host.ui }, modules, stealthMode);
}

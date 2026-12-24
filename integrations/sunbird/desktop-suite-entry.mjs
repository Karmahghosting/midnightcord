/*
 * Midnightcord desktop suite and its shared Cloud settings.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import moment from "moment-timezone";

import { registerAnonymiseFileNames } from "./anonymise-file-names.mts";
import { registerAntiNickname } from "./anti-nickname.mts";
import { registerAutoCorrect } from "./auto-correct.mts";
import { registerAutoZipper } from "./auto-zipper.mts";
import { registerBetterBlockedUsers } from "./better-blocked-users.mts";
import { registerBetterInvites } from "./better-invites.mts";
import { registerBetterRoleDot } from "./better-role-dot.mts";
import { registerClickableRoles } from "./clickable-roles.mts";
import { registerBetterRoleContext } from "./better-role-context.mts";
import { registerBetterSessions } from "./better-sessions.mts";
import { registerBiggerStreamPreview } from "./bigger-stream-preview.mts";
import { registerChannelBadges } from "./channel-badges.mts";
import { registerChannelTabs } from "./channel-tabs.mts";
import { registerCleanChannelName } from "./clean-channel-name.mts";
import { registerCopyProfileColors } from "./copy-profile-colors.mts";
import { registerCustomUserColors } from "./custom-user-colors.mts";
import { registerDownloadAllAttachments } from "./download-all-attachments.mts";
import { registerDiscordBridge } from "./discord-bridge.mts";
import { registerDynamicIslande } from "./dynamic-islande.mts";
import { registerEventLogsMentions } from "./event-logs-mentions.mts";
import { registerEventLogsMembers } from "./event-logs-members.mts";
import { registerEventLogsModeration } from "./event-logs-moderation.mts";
import { registerEventLogsRelationships } from "./event-logs-relationships.mts";
import { registerEventLogsTimeouts } from "./event-logs-timeouts.mts";
import { registerEventLogsVoice } from "./event-logs-voice.mts";
import { registerEventLogsTimeline } from "./event-logs-timeline.mts";
import { registerExportDm } from "./export-dm.mts";
import { registerExpressionPreview } from "./expression-preview.mts";
import { registerFavoriteGifSearch } from "./favorite-gif-search.mts";
import { registerFastPfp } from "./fast-pfp.mts";
import { registerFastPing } from "./fast-ping.mts";
import { registerFindReply } from "./find-reply.mts";
import { registerFixFileExtensions } from "./fix-file-extensions.mts";
import { registerForceOwnerCrown } from "./force-owner-crown.mts";
import { registerFriendCodes } from "./friend-codes.mts";
import { registerFriendInvites } from "./friend-invites.mts";
import { registerFriendTags } from "./friend-tags.mts";
import { registerFriendshipRanks } from "./friendship-ranks.mts";
import { registerFriendsSince } from "./friends-since.mts";
import { registerGhosted } from "./ghosted.mts";
import { registerGlobalBadges } from "./global-badges.mts";
import { registerGuildPickerDumper } from "./guild-picker-dumper.mts";
import { startMidnightcord } from "./index.mjs";
import { registerIRememberYou } from "./i-remember-you.mts";
import { registerImageZoom } from "./image-zoom.mts";
import { registerJumpTo } from "./jump-to.mts";
import { registerKeepCurrentChannel } from "./keep-current-channel.mts";
import { registerKeywordNotify } from "./keyword-notify.mts";
import { registerLastActive } from "./last-active.mts";
import { registerLastSeen } from "./last-seen.mts";
import { registerMemberCount } from "./member-count.mts";
import { registerMessageFetchTimer } from "./message-fetch-timer.mts";
import { registerMessageLinkEmbeds } from "./message-link-embeds.mts";
import { registerMessageLogger } from "./message-logger.mts";
import { registerMessageNotifier } from "./message-notifier.mts";
import { registerOnePingPerDm } from "./one-ping-per-dm.mts";
import { registerPrivateNotifications } from "./private-notifications.mts";
import { registerNoDmWhileStreaming } from "./no-dm-while-streaming.mts";
import { registerMessagePeek } from "./message-peek.mts";
import { registerMicLoopbackTester } from "./mic-loopback-tester.mts";
import { registerMidnightcordAI } from "./midnightcord-ai.mts";
import { registerMusicControls } from "./music-controls.mts";
import { registerNewGuildSettings } from "./new-guild-settings.mts";
import { registerMutualGroupDms } from "./mutual-group-dms.mts";
import { registerPauseInvitesForever } from "./pause-invites-forever.mts";
import { registerPermissionsViewer } from "./permissions-viewer.mts";
import { registerPetPet } from "./petpet.mts";
import { registerPingNotifications } from "./ping-notifications.mts";
import { registerPinDms } from "./pin-dms.mts";
import { registerPlatformIndicators } from "./platform-indicators.mts";
import { registerPreviewMessage } from "./preview-message.mts";
import { registerProfileSets } from "./profile-sets.mts";
import { registerPrivacyShield } from "./privacy-shield.mts";
import { registerNoReplyMention } from "./no-reply-mention.mts";
import { registerOpenInApp } from "./open-in-app.mts";
import { registerQuickMention } from "./quick-mention.mts";
import { registerQuickReply } from "./quick-reply.mts";
import { registerQuietHoursAlerts } from "./quiet-hours-alerts.mts";
import { registerQuoter } from "./quoter.mts";
import { registerRecentDmSwitcher } from "./recent-dm-switcher.mts";
import { registerRepeatAndReply } from "./repeat-and-reply.mts";
import { registerRelationshipNotifier } from "./relationship-notifier.mts";
import { registerReplaceGoogleSearch } from "./replace-google-search.mts";
import { registerReviewDb } from "./review-db.mts";
import { registerRoleColorEverywhere } from "./role-color-everywhere.mts";
import { registerSaveFavoriteGifs } from "./save-favorite-gifs.mts";
import { registerSaveProfile } from "./save-profile.mts";
import { registerSaveVideos } from "./save-videos.mts";
import { registerServerInfoFriends } from "./server-info-friends.mts";
import { registerServerSearch } from "./server-search.mts";
import { registerShowConnections } from "./show-connections.mts";
import { registerSmartPingFilters } from "./smart-ping-filters.mts";
import { registerSongLink } from "./song-link.mts";
import { registerStartupTimings } from "./startup-timings.mts";
import { registerStreaks } from "./streaks.mts";
import { registerStreamProof } from "./stream-proof.mts";
import { registerTimezones } from "./timezones.mts";
import { registerToastNotifications } from "./toast-notifications.mts";
import { registerOwnUnsuppressEmbeds } from "./unsuppress-embeds.mts";
import { registerTranslateMessage } from "./translate-message.mts";
import { registerTranslateReceived } from "./translate-received.mts";
import { registerSpotifyActivityToggle } from "./spotify-activity-toggle.mts";
import { registerSpotifyShareCommands } from "./spotify-share-commands.mts";
import { registerShowSongName } from "./show-song-name.mts";
import { registerCopyStatusUrls } from "./copy-status-urls.mts";
import { registerBetterBanReasons } from "./better-ban-reasons.mts";
import { registerWhosWatching } from "./whos-watching.mts";
import { withMenuPlace } from "./message-menu-place.mts";
import { registerFixImagesQuality } from "./fix-images-quality.mts";
import { registerNoMosaic } from "./no-mosaic.mts";
import { registerTypingTweaks } from "./typing-tweaks.mts";
import { registerTidalEmbeds } from "./tidal-embeds.mts";
import { registerShowMessageEmbeds } from "./show-message-embeds.mts";
import { registerYoutubePlayer } from "./youtube-player.mts";
import { registerMentionAvatars } from "./mention-avatars.mts";
import { registerUnlockedAvatarZoom } from "./unlocked-avatar-zoom.mts";
import { registerDontRoundMyTimestamps } from "./dont-round-my-timestamps.mts";
import { registerUniversalMention } from "./universal-mention.mts";
import { registerUrlHighlighter } from "./url-highlighter.mts";
import { registerUserMessagesPronouns } from "./user-messages-pronouns.mts";
import { registerVcNarrator } from "./vc-narrator.mts";
import { registerViewIconsMenus } from "./view-icons-menus.mts";
import { registerViewRawVariant } from "./view-raw-variant.mts";
import { registerRandomVoice } from "./random-voice.mts";
import { registerVoiceButtons } from "./voice-buttons.mts";
import { registerVoiceChannelSearch } from "./voice-channel-search.mts";
import { registerVoiceChatUtilities } from "./voice-chat-utilities.mts";
import { registerVoiceDictation } from "./voice-dictation.mts";
import { registerVoiceJoinMessages } from "./voice-join-messages.mts";
import { registerWaitForSlot } from "./wait-for-slot.mts";
import { registerWasmSettingsBackup } from "./wasm-settings-backup.mts";
import { registerWhoReacted } from "./who-reacted.mts";
import { registerWordBomb } from "./word-bomb.mts";

const imageViewer = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_IMAGE_VIEWER !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_IMAGE_VIEWER : null;

function registerDesktopTools(pluginHost, readViewIconOptions, withMessage) {
    const host = {
        ...pluginHost,
        native: phoenix.native,
        startupTimings: typeof phoenix.startupTimings === "function" ? phoenix.startupTimings.bind(phoenix) : undefined,
        fetchLoopback: typeof phoenix.fetchLoopback === "function" ? phoenix.fetchLoopback.bind(phoenix) : undefined,
        fetchJsonStrict: typeof phoenix.fetchJsonStrict === "function" ? phoenix.fetchJsonStrict.bind(phoenix) : undefined,
        supportsFetchBytesUserAgent: phoenix.supportsFetchBytesUserAgent === true,
        discord: phoenix.discord,
        gateway: phoenix.gateway,
        stores: phoenix.stores,
        on: typeof phoenix.on === "function" ? phoenix.on.bind(phoenix) : undefined,
        hook: typeof phoenix.hook === "function" ? phoenix.hook.bind(phoenix) : undefined
    };
    const preferences = MIDNIGHTCORD_SUNBIRD_PREFERENCES;
    const menuHost = withMenuPlace(host);
    const mediaLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_MEDIA !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_MEDIA : null;
    const streamProofLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF : null;
    const vcNarratorLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR : null;
    const micLoopbackLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_MIC_LOOPBACK !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_MIC_LOOPBACK : null;
    const voiceDictationLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_VOICE_DICTATION !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_VOICE_DICTATION : null;
    const discordBridgeLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_DISCORD_BRIDGE !== "undefined" ? MIDNIGHTCORD_SUNBIRD_NATIVE_DISCORD_BRIDGE : null;
    registerViewIconsMenus(host, readViewIconOptions);
    const ai = registerMidnightcordAI(host, preferences.MidnightcordAI);
    const island = registerDynamicIslande(host, preferences.DynamicIslande);
    const musicControls = registerMusicControls(host, mediaLibrary, preferences.MusicControls, installedVersion, island);
    if (musicControls) island?.onPlaybackPresentationChange(musicControls.refreshPresentation);
    const privacyShield = registerPrivacyShield(host, preferences.PrivacyShield, island);
    const quietHours = registerQuietHoursAlerts(host, undefined, { quietDigest: preferences.QuietHours?.quietDigest });
    const smartPing = registerSmartPingFilters(host, preferences.SmartPingFilters);
    const onePing = registerOnePingPerDm(host, preferences.OnePingPerDM);
    const channelNames = registerCleanChannelName(host, preferences.CleanChannelName);
    const streamDms = registerNoDmWhileStreaming(host, preferences.NoDMWhileStreaming, privacyShield?.isSharing, privacyShield?.onSharingChange);
    registerPrivateNotifications(host, onePing?.native, streamDms?.native, smartPing?.native);
    const suppressAlert = async (scope, message, author, channelKind) =>
        Boolean(await smartPing?.suppressAlert(scope, message, author) || await onePing?.suppress(scope, message, author)
            || streamDms?.suppress(scope, channelKind));
    const messageNotificationsHost = privacyShield ? { ...host, ui: privacyShield.ui } : host;
    const pingNotifications = registerPingNotifications(messageNotificationsHost, preferences.PingNotifications,
        preferences.ReplyPingControl, quietHours?.allowAlert, suppressAlert);
    const noReplyMention = registerNoReplyMention(host, preferences.NoReplyMention);
    const favorites = registerFavoriteGifSearch(host, preferences.FavoriteGifSearch, preferences.BetterGifPicker);
    const friendCodes = registerFriendCodes(host, preferences.FriendCodes);
    const desktopTools = [
        [registerAnonymiseFileNames(host, preferences.AnonymiseFileNames), "anonymiseFileNamesEnabled"],
        [registerAntiNickname(host, preferences.AntiNickname), "antiNicknameEnabled"],
        [ai && registerAutoCorrect(host, ai.getCorrectionCompanion, preferences.AutoCorrect), "autoCorrectEnabled"],
        [registerAutoZipper(host, preferences.AutoZipper), "autoZipperEnabled"],
        [registerBetterBlockedUsers(host, preferences.BetterBlockedUsers), "betterBlockedUsersEnabled"],
        [favorites?.picker, "betterGifPickerEnabled"],
        [registerBetterInvites(host, preferences.BetterInvites), "betterInvitesEnabled"],
        [registerBetterRoleContext(host, preferences.BetterRoleContext), "betterRoleContextEnabled"],
        [registerBetterRoleDot(host, preferences.BetterRoleDot), "betterRoleDotEnabled"],
        [registerBetterSessions(host, preferences.BetterSessions), "betterSessionsEnabled"],
        [registerBiggerStreamPreview(host, preferences.BiggerStreamPreview), "biggerStreamPreviewEnabled"],
        [registerChannelBadges(host, preferences.ChannelBadges), "channelBadgesEnabled"],
        [registerChannelTabs(host, preferences.ChannelTabs, channelNames.format), "channelTabsEnabled"],
        [channelNames.module, "cleanChannelNameEnabled"],
        [registerClickableRoles(host, preferences.ClickableRoles), "clickableRolesEnabled"],
        [registerCopyProfileColors(host, preferences.CopyProfileColors), "copyProfileColorsEnabled"],
        [registerCustomUserColors(withMessage(host, "customUserColorsEnabled", "header"), preferences.CustomUserColors), "customUserColorsEnabled"],
        [registerDiscordBridge(host, discordBridgeLibrary, preferences.DiscordBridge, privacyShield?.mayShowMessagePreviews), "discordBridgeEnabled"],
        [registerDownloadAllAttachments(host, preferences.DownloadAllAttachments), "downloadAllAttachmentsEnabled"],
        [island, "dynamicIslandeEnabled"],
    ];
    const eventLogs = [
        [registerEventLogsMembers(host), "eventLogsMembersEnabled"],
        [registerEventLogsMentions(host), "eventLogsMentionsEnabled"],
        [registerEventLogsModeration(host)],
        [registerEventLogsRelationships(host), "eventLogsRelationshipsEnabled"],
        [registerEventLogsTimeouts(host), "eventLogsTimeoutsEnabled"],
        [registerEventLogsVoice(host), "eventLogsVoiceEnabled"]
    ];
    const messageLogger = registerMessageLogger(host, {
        ...preferences.MessageLogger,
        ignoreWebhooks: preferences.MessageLoggerEnhanced?.ignoreWebhooks,
        cacheLimit: preferences.MessageLoggerEnhanced?.cacheLimit,
        showOrigin: preferences.MessageLoggerEnhanced?.ShowWhereMessageIsFrom,
        sortNewest: preferences.MessageLoggerEnhanced?.sortNewest,
        pageSize: preferences.MessageLoggerEnhanced?.messagesToDisplayAtOnceInLogs
    });
    const eventSources = eventLogs.flatMap(([module]) => module?.timeline ? [module.timeline] : []);
    if (messageLogger?.timeline) eventSources.push(messageLogger.timeline);
    return [
        ...desktopTools,
        ...eventLogs,
        [registerEventLogsTimeline(host, eventSources)],
        [registerExportDm(host, preferences.ExportDM), "exportDmEnabled"],
        [registerExpressionPreview(host, preferences.ExpressionCloner), "expressionPreviewEnabled"],
        [favorites, "favoriteGifSearchEnabled"],
        [registerFastPfp(host, preferences.FastPFP), "fastPfpEnabled"],
        [registerFastPing(host, preferences.FastPing), "fastPingEnabled"],
        [registerFindReply(host, preferences.FindReply), "findReplyEnabled"],
        [registerFixFileExtensions(host, preferences.FixFileExtensions), "fixFileExtensionsEnabled"],
        [registerForceOwnerCrown(host, preferences.ForceOwnerCrown), "forceOwnerCrownEnabled"],
        [friendCodes, "friendCodesEnabled"],
        [registerFriendInvites(host, preferences.FriendInvites, friendCodes?.panel), "friendInvitesEnabled"],
        [registerFriendTags(host, preferences.FriendTags), "friendTagsEnabled"],
        [registerFriendshipRanks(host, preferences.FriendshipRanks), "friendshipRanksEnabled"],
        [registerFriendsSince(host, preferences.FriendsSince), "friendsSinceEnabled"],
        [registerGhosted(host, preferences.Ghosted), "ghostedEnabled"],
        [registerGlobalBadges(host, preferences.GlobalBadges), "globalBadgesEnabled"],
        [registerGuildPickerDumper(host, preferences.GuildPickerDumper), "guildPickerDumperEnabled"],
        [registerIRememberYou(host, preferences.IRememberYou), "iRememberYouEnabled"],
        [registerImageZoom(host, imageViewer, preferences.ImageZoom), "imageZoomEnabled"],
        [registerJumpTo(host, preferences.JumpTo), "jumpToEnabled"],
        [registerKeepCurrentChannel(host, preferences.KeepCurrentChannel), "keepCurrentChannelEnabled"],
        [registerKeywordNotify(messageNotificationsHost, preferences.KeywordNotify, quietHours?.allowAlert, suppressAlert), "keywordNotifyEnabled"],
        [registerToastNotifications(messageNotificationsHost, preferences.ToastNotifications,
            quietHours?.allowAlert, suppressAlert, privacyShield?.mayShowMessagePreviews, streamDms), "toastNotificationsEnabled"],
        [registerLastActive(host, preferences.LastActive), "lastActiveEnabled"],
        [registerLastSeen(host, preferences.LastSeen), "lastSeenEnabled"],
        [registerMemberCount(host, preferences.MemberCount, Date.now, true), "memberCountEnabled"],
        [registerNewGuildSettings(host, preferences.NewGuildSettings), "newGuildSettingsEnabled"],
        [registerMessageFetchTimer(host, preferences.MessageFetchTimer), "messageFetchTimerEnabled"],
        [registerMessageLinkEmbeds(withMessage(host, "messageLinkEmbedsEnabled", "body"), preferences.MessageLinkEmbeds), "messageLinkEmbedsEnabled"],
        [messageLogger, "messageLoggerEnabled"],
        [registerMessageNotifier(messageNotificationsHost, preferences.MessageNotifier, quietHours?.allowAlert, suppressAlert), "messageNotifierEnabled"],
        [onePing?.module, "onePingPerDmEnabled"],
        [streamDms?.module, "noDmWhileStreamingEnabled"],
        [registerMessagePeek(host, preferences.MessagePeek, privacyShield?.mayShowMessagePreviews), "messagePeekEnabled"],
        [registerMicLoopbackTester(host, micLoopbackLibrary, preferences.MicLoopbackTester), "micLoopbackTesterEnabled"],
        [ai, "midnightcordAIEnabled"],
        [musicControls, "musicControlsEnabled"],
        [registerMutualGroupDms(host, preferences.MutualGroupDMs), "mutualGroupDmsEnabled"],
        [registerPauseInvitesForever(host, preferences.PauseInvitesForever), "pauseInvitesForeverEnabled"],
        [registerPermissionsViewer(host, { ...preferences.PermissionsViewer, enabled: preferences.PermissionsViewer?.enabled === true }), "permissionsViewerEnabled"],
        [registerPetPet(host, preferences.PetPet), "petPetEnabled"],
        [pingNotifications, "pingNotificationsEnabled"],
        [pingNotifications?.reply, "replyPingControlEnabled"],
        [registerPinDms(host, preferences.PinDMs), "pinDmsEnabled"],
        [registerPlatformIndicators(host, preferences.PlatformIndicators), "platformIndicatorsEnabled"],
        [registerPreviewMessage(host, preferences.PreviewMessage), "previewMessageEnabled"],
        [privacyShield?.module, "privacyShieldEnabled"],
        [registerProfileSets(host, preferences.ProfileSets ?? {}), "profileSetsEnabled"],
        [registerQuickMention(host, preferences.QuickMention), "quickMentionEnabled"],
        [registerQuickReply(host, preferences.QuickReply, noReplyMention?.defaultMention), "quickReplyEnabled"],
        [quietHours?.module, "quietHoursAlertsEnabled"],
        [noReplyMention, "noReplyMentionEnabled"],
        [registerOpenInApp(host, preferences.OpenInApp), "openInAppEnabled"],
        [registerQuoter(host, preferences.Quoter), "quoterEnabled"],
        [registerRecentDmSwitcher(host, preferences.RecentDMSwitcher), "recentDmSwitcherEnabled"],
        [registerRepeatAndReply(host), "repeatAndReplyEnabled"],
        [registerRelationshipNotifier(host, preferences.RelationshipNotifier), "relationshipNotifierEnabled"],
        [registerReplaceGoogleSearch(host, preferences.ReplaceGoogleSearch), "replaceGoogleSearchEnabled"],
        [registerReviewDb(host, preferences.ReviewDB), "reviewDbEnabled"],
        [registerRoleColorEverywhere(host, preferences.RoleColorEverywhere), "roleColorEverywhereEnabled"],
        [registerSaveFavoriteGifs(host, preferences.SaveFavoriteGIFs), "saveFavoriteGifsEnabled"],
        [registerSaveProfile(host, preferences.SaveProfile), "saveProfileEnabled"],
        [registerSaveVideos(host, preferences.SaveVideos), "saveVideosEnabled"],
        [registerServerInfoFriends(host, { sorting: preferences.ServerInfo?.sorting }), "serverInfoFriendsEnabled"],
        [registerServerSearch(host, preferences.ServerSearch), "serverSearchEnabled"],
        [registerShowConnections(host, preferences.ShowConnections), "showConnectionsEnabled"],
        [smartPing?.module, "smartPingFiltersEnabled"],
        [registerSongLink(host, preferences.SongLink), "songLinkEnabled"],
        [registerStartupTimings(host, preferences.StartupTimings), "startupTimingsEnabled"],
        [registerStreaks(host, preferences.Streaks), "streaksEnabled"],
        [registerStreamProof(host, streamProofLibrary)],
        [registerTimezones(withMessage(host, "timezonesEnabled", "header"), moment.tz, preferences.Timezones), "timezonesEnabled"],
        [ai && registerTranslateMessage(host, ai.getTranslationCompanion, preferences.Translate), "translateMessageEnabled"],
        [ai && registerTranslateReceived(withMessage(host, "translateReceivedEnabled", "translation"), ai.getTranslationCompanion,
            { ...preferences.Translate, filters: preferences.MessageTranslate }), "translateReceivedEnabled"],
        [registerSpotifyActivityToggle(host, preferences.SpotifyActivityToggle), "spotifyActivityToggleEnabled"],
        [registerSpotifyShareCommands(host, preferences.SpotifyShareCommands), "spotifyShareCommandsEnabled"],
        [registerShowSongName(host, preferences.ShowSongName), "showSongNameEnabled"],
        [registerCopyStatusUrls(host, preferences.CopyStatusUrls), "copyStatusUrlsEnabled"],
        [registerBetterBanReasons(host, preferences.BetterBanReasons), "betterBanReasonsEnabled"],
        [registerWhosWatching(host, preferences.WhosWatching), "whosWatchingEnabled"],
        [registerFixImagesQuality(menuHost, preferences.FixImagesQuality), "fixImagesQualityEnabled"],
        [registerNoMosaic(menuHost, preferences.NoMosaic), "noMosaicEnabled"],
        [registerTypingTweaks(host, preferences.TypingTweaks), "typingTweaksEnabled"],
        [registerTidalEmbeds(withMessage(menuHost, "tidalEmbedsEnabled", "body"), preferences.TidalEmbeds), "tidalEmbedsEnabled"],
        [registerShowMessageEmbeds(withMessage(menuHost, "showMessageEmbedsEnabled", "linkEmbeds"), preferences.ShowMessageEmbeds), "showMessageEmbedsEnabled"],
        [registerYoutubePlayer(menuHost, preferences.youtubePlayer), "youtubePlayerEnabled"],
        [registerMentionAvatars(host, preferences.MentionAvatars), "mentionAvatarsEnabled"],
        [registerUnlockedAvatarZoom(host, imageViewer, preferences.UnlockedAvatarZoom), "unlockedAvatarZoomEnabled"],
        [registerDontRoundMyTimestamps(withMessage(host, "dontRoundMyTimestampsEnabled", "body"), preferences.DontRoundMyTimestamps), "dontRoundMyTimestampsEnabled"],
        [registerUniversalMention(host, preferences.UniversalMention), "universalMentionEnabled"],
        [registerViewRawVariant(host, preferences.ViewRawVariant), "viewRawVariantEnabled"],
        [registerUrlHighlighter(withMessage(host, "urlHighlighterEnabled", "body"), preferences.UrlHighlighter,
            withMessage(host, "urlHighlighterEnabled", "linkEmbeds").ui), "urlHighlighterEnabled"],
        [registerOwnUnsuppressEmbeds(host, preferences.UnsuppressEmbeds), "unsuppressEmbedsEnabled"],
        [registerUserMessagesPronouns(withMessage(host, "userMessagesPronounsEnabled", "header"),
            preferences.UserMessagesPronouns), "userMessagesPronounsEnabled"],
        [registerVcNarrator(host, vcNarratorLibrary, preferences.VcNarratorCustom)],
        [registerRandomVoice(host, preferences.RandomVoice), "randomVoiceEnabled"],
        [registerVoiceButtons(host, preferences.VoiceButtons), "voiceButtonsEnabled"],
        [registerVoiceChannelSearch(host, preferences.VoiceChannelSearch, channelNames.format), "voiceChannelSearchEnabled"],
        [registerVoiceJoinMessages(host, preferences.VoiceJoinMessages), "voiceJoinMessagesEnabled"],
        [registerVoiceChatUtilities(host, preferences.VoiceChatUtilities), "voiceChatUtilitiesEnabled"],
        [registerVoiceDictation(host, voiceDictationLibrary, preferences.VoiceDictation), "voiceDictationEnabled"],
        [registerWaitForSlot(host, preferences.WaitForSlot), "waitForSlotEnabled"],
        [registerWhoReacted(host, preferences.WhoReacted), "whoReactedEnabled"],
        [registerWordBomb(host, preferences.WordBomb), "wordBombEnabled"],
        [typeof MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS !== "undefined" && MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS
            ? registerWasmSettingsBackup(host, typeof MIDNIGHTCORD_SUNBIRD_SHARE_CHOICE_SETTINGS !== "undefined"
                && MIDNIGHTCORD_SUNBIRD_SHARE_CHOICE_SETTINGS) : undefined]
    ];
}

const installedVersion = typeof MIDNIGHTCORD_SUNBIRD_VERSION === "string" ? MIDNIGHTCORD_SUNBIRD_VERSION : undefined;
const companionModules = typeof MIDNIGHTCORD_SUNBIRD_COMPANION_MODULES !== "undefined" ? MIDNIGHTCORD_SUNBIRD_COMPANION_MODULES : undefined;
startMidnightcord(phoenix, MIDNIGHTCORD_SUNBIRD_PREFERENCES, MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY, true, registerDesktopTools, installedVersion,
    imageViewer, companionModules);

# Suivi du portage de Midnightcord

Comparaison avec le [catalogue classique](https://github.com/Karmahghosting/midnightcord/tree/5abb05f584dc040204e292dc0f0691016769b929/src) après le commit `4b96609`. Le relevé compte une fois chaque nom de plugin de bureau, y compris les modules renommés pour Sunbird. Il exclut les modules internes et les cibles réservées au Web ou à Equibop.

| Origine | À intégrer | Partiels identifiés | À vérifier | Total |
| --- | ---: | ---: | ---: | ---: |
| Midnightcord | 74 | 9 | 55 | 138 |
| Hérités | 125 | 32 | 121 | 278 |
| Total | 199 | 41 | 176 | 416 |

Le relevé initial comptait 209 noms sans intégration repérée. Dix ont maintenant un point d’entrée dans DesktopSuite ou un composant WASM. Les 176 plugins à vérifier ont au moins une fonction ou un réglage repris. La parité avec Classic dans Discord reste à établir pour chacun. Le nombre de composants Rust diffère du nombre de plugins car plusieurs fonctions sont regroupées dans la suite de bureau.

## Dernières intégrations

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| KeepCurrentChannel | [`ed0c0f9`](https://github.com/Karmahghosting/midnightcord/commit/ed0c0f94935da15846bcd7ec7ee00e3265f606f5) | Rouvre le dernier salon vérifié du compte actif. Tester un redémarrage suivi d’un changement manuel de salon. |
| PlatformIndicators | [`5cd8154`](https://github.com/Karmahghosting/midnightcord/commit/5cd815443b52aba1a5d1633ab90f99b8d32fa110) | Affiche les plateformes dans les messages, la liste des membres et les profils. Il manque un état initial avant les premiers événements de présence. |
| UniversalMention | [`d9a35b8`](https://github.com/Karmahghosting/midnightcord/commit/d9a35b82096a2cee8f6c51b652d319b8ec708b6c) | Recherche depuis la barre de saisie ou Backpack et insertion dans le brouillon. L’autocomplétion intégrée au champ Discord reste à porter. |
| VencordToolbox | [`d504c18`](https://github.com/Karmahghosting/midnightcord/commit/d504c18353cfd0588d90c5d59082e0da11e19e19) | Menu des actions rapides dans l’en-tête du salon. Les actions de l’ancien client qui dépendent d’Electron restent à adapter. |
| BetterGifPicker | [`fba052f`](https://github.com/Karmahghosting/midnightcord/commit/fba052fb039ff13f490a6170e17db085cbb9f53c) | Ouvre les favoris par un raccourci et peut conserver le panneau après insertion. Le bouton GIF de Discord garde son onglet par défaut. |
| SuperReactionTweaks | [`5e7c0ae`](https://github.com/Karmahghosting/midnightcord/commit/5e7c0ae57bbc63e04f549a8c198bc2815bfe0225) | Préférence Nitro par défaut avec partage Cloud autorisé. Le réglage du nombre d’animations simultanées manque. |
| BlockKeywords | [`5e57fd4`](https://github.com/Karmahghosting/midnightcord/commit/5e57fd4e5954e5a779ea81a58cb3e89fe2764bfc) | Filtre local des textes et aperçus par mots ou expressions Rust. Les mises à jour sans auteur sont conservées. Il manque le testeur d’expressions du client classique. |
| StickerBlocker | [`b7085ca`](https://github.com/Karmahghosting/midnightcord/commit/b7085caa9fd252eedeca554ba62c3f6ec4465829) | Masquage par identifiant dans les messages reçus et l’historique chargé. Il reste le menu contextuel et le déblocage direct. |
| ClientSideBlock | [`d53086b`](https://github.com/Karmahghosting/midnightcord/commit/d53086b9370cde5058387a0cddc863e3c5f66781) | Masquage par personne, avec exceptions par serveur. Les membres, les rôles et les salons vocaux restent à traiter. |
| NoBlockedMessages | [`4b96609`](https://github.com/Karmahghosting/midnightcord/commit/4b966099c3a1a006544f271b2e1bcc07efb9cdbc) | Prend en compte les blocages et les comptes ignorés. Les notifications ne se règlent pas séparément. L’historique conserve un repère. |

## Points à valider sur le client

- Vérifier les interrupteurs, le rangement de Backpack et la persistance des préférences sur Windows avec Discord Rust 2.0.101321. Utiliser un profil de test pour le paquet de développement.
- Pour Teams GIF, comparer la collection d’un autre membre aux favoris, puis filtrer les GIF manquants. Le [SDK Sunbird ciblé](https://github.com/Karmahghosting/sunbird/blob/05f43ce4298c37a6512a1b17c2fe42b3826dacc5/crates/runtime/phoenix.d.ts#L1388-L1391) expose la lecture des favoris. L’écriture native doit confirmer l’ajout sur le même compte, sans doublon et après consentement. Tant qu’elle manque, le bouton d’ajout automatique est absent.
- Pour le Cloud, le [test Windows](README.md#vérifier-la-synchro-windows-hors-de-discord) couvre association, fusion et deux relances avec l’API locale et une clé fictive. Refaire le scénario dans une session de test réelle, y compris une connexion tardive, la mise en pause et un changement de compte.

## Plugins à intégrer

Pour chaque port, vérifier le comportement Classic, ajouter l’accès par les réglages et des tests, créer un commit isolé puis rejouer les tests sur ce commit. Retirer le nom de la liste quand le paquet charge le module et préciser les écarts connus. Conserver les changements de progression séparés des corrections techniques.

### Plugins Midnightcord (74)

- [ ] AlwaysTrust
- [ ] AntiDeleteMessage
- [ ] AntiMoveDeco
- [ ] AudioLimiter
- [ ] AudioProfiles
- [ ] AutoAFK
- [ ] AutoCallRecorder
- [ ] AutoClaim
- [ ] AutoDeco
- [ ] AutoMute
- [ ] AutoReply
- [ ] AutoResponder
- [ ] AutoUnmute
- [ ] BigFileUpload
- [ ] BulkFriendRemove
- [ ] CancelFriendRequest
- [ ] ChannelWallpaper
- [ ] ClearDMs
- [ ] ClearGroups
- [ ] CrashHandler
- [ ] CustomProfile
- [ ] DMBomb
- [ ] DoubleEmoji
- [ ] EquicordToolbox
- [ ] FakeDM
- [ ] FakeFriends
- [ ] FakeNitro
- [ ] FakePerm
- [ ] FakeSwitcher
- [ ] FakeVoice
- [ ] FixScreenshare
- [ ] FloodPanel
- [ ] FollowMe
- [ ] FollowUser
- [ ] HideMedia
- [ ] HypeSquadChanger
- [ ] LeaveAllServers
- [ ] LiveWallpaper
- [ ] LockGroup
- [ ] MacOsButtons
- [ ] MassDM
- [ ] MessageCleaner
- [ ] MidnightcordUpdater
- [ ] MidnightType
- [ ] MultiInstance
- [ ] MuteAllServers
- [ ] MutualScanner
- [ ] NoDMWhileStreaming
- [ ] NoUnblockToJump
- [ ] PasscodeLock
- [ ] PrivateBrowser
- [ ] Questify
- [ ] QxChat
- [ ] SecureDNS
- [ ] SelfDestruct
- [ ] ServerCloner
- [ ] SharePerms
- [ ] ShowHiddenChannels
- [ ] ShowHiddenThings
- [ ] SilentDelete
- [ ] SilentEdit
- [ ] SmoothType
- [ ] SoundboardMic
- [ ] SoundCordPlayer
- [ ] StatusCycler
- [ ] StereoInstaller
- [ ] Surveillance
- [ ] TokenImporter
- [ ] UI Optimisations
- [ ] UnlimitedAccounts
- [ ] VoiceMessages
- [ ] VolumeBooster
- [ ] WhosWatching
- [ ] youtubePlayer

### Plugins hérités (125)

- [ ] AltKrispSwitch
- [ ] AlwaysAnimate
- [ ] BannersEverywhere
- [ ] BetterActivities
- [ ] BetterBanReasons
- [ ] BetterCommands
- [ ] BetterPlusReacts
- [ ] BetterSettings
- [ ] BetterUploadButton
- [ ] BlockKrisp
- [ ] BypassPinPrompt
- [ ] BypassStatus
- [ ] CharacterCounter
- [ ] CleanChannelName
- [ ] CleanerChannelGroups
- [ ] ClipsEnhancements
- [ ] ColorSighted
- [ ] ConsoleJanitor
- [ ] ConsoleShortcuts
- [ ] ContentWarning
- [ ] CopyStatusUrls
- [ ] CursorBuddy
- [ ] CustomIdle
- [ ] CustomRPC
- [ ] CustomSounds
- [ ] CustomStatusTimeouts
- [ ] Decor
- [ ] DisableCameras
- [ ] DiscordDevBanner
- [ ] DontRoundMyTimestamps
- [ ] DragFavoriteEmotes
- [ ] Dragify
- [ ] Equissant
- [ ] ExitSounds
- [ ] Experiments
- [ ] F8Break
- [ ] FastDeleteChannels
- [ ] FileUpload
- [ ] FixCodeblockGap
- [ ] FixImagesQuality
- [ ] ForwardAnywhere
- [ ] FriendInvites
- [ ] FullSearchContext
- [ ] FullUserInChatbox
- [ ] FullVCPFP
- [ ] GreetStickerPicker
- [ ] HideMessages
- [ ] HideServers
- [ ] HopOn
- [ ] Husk
- [ ] IdleAutoRestart
- [ ] IgnoreActivities
- [ ] ILoveSpam
- [ ] ImplicitRelationships
- [ ] InstantScreenshare
- [ ] InvisibleChat
- [ ] InviteDefaults
- [ ] IrcColors
- [ ] Jumpscare
- [ ] LastFMRichPresence
- [ ] LoadingQuotes
- [ ] LoginWithQR
- [ ] MentionAvatars
- [ ] MessageBurst
- [ ] MiddleClickTweaks
- [ ] MoreStickers
- [ ] Moyai
- [ ] NeverPausePreviews
- [ ] NoDevtoolsWarning
- [ ] NoMaskedUrlPaste
- [ ] NoMiddleClickPaste
- [ ] NoMosaic
- [ ] NoOnboardingDelay
- [ ] NoPushToTalk
- [ ] NoRoleHeaders
- [ ] NoRPC
- [ ] NoServerEmojis
- [ ] NoSystemBadge
- [ ] NoTypingAnimation
- [ ] OnePingPerDM
- [ ] OrbolayBridge
- [ ] OverrideForumDefaults
- [ ] PartyMode
- [ ] PermissionFreeWill
- [ ] PictureInPicture
- [ ] RandomVoice
- [ ] ReactErrorDecoder
- [ ] RemixRevived
- [ ] RichPresence
- [ ] RPCEditor
- [ ] RPCStats
- [ ] ScheduledMessages
- [ ] SearchFix
- [ ] SecretRingToneEnabler
- [ ] SekaiStickers
- [ ] SelfForward
- [ ] ShowAllMessageButtons
- [ ] ShowMessageEmbeds
- [ ] ShowResourceChannels
- [ ] ShowSongName
- [ ] SilenceUsers
- [ ] Snowfall
- [ ] Soggy
- [ ] SpotifyActivityToggle
- [ ] SpotifyShareCommands
- [ ] StatusPresets
- [ ] SteamStatusSync
- [ ] StickerPaste
- [ ] StreamerModeOn
- [ ] Summaries
- [ ] ThemeAttributes
- [ ] TidalEmbeds
- [ ] TiktokTTS
- [ ] ToggleVideoBind
- [ ] TypingTweaks
- [ ] UnlockedAvatarZoom
- [ ] UnreadCountBadge
- [ ] UserPFP
- [ ] USRBG
- [ ] VCPanelSettings
- [ ] VoiceButtons
- [ ] WebpackTarball
- [ ] WhitelistedEmojis
- [ ] WigglyText
- [ ] XSOverlay

## Autres portages partiels

Les neuf portages partiels du dernier lot sont détaillés dans le tableau des dernières intégrations.

- **BetterFolders** — Animation de la barre et placement des icônes à terminer.
- **BetterRoleContext** — Il manque la liste des membres et le menu depuis une pastille de rôle.
- **BiggerStreamPreview** — L’aperçu au survol et l’accès depuis le menu du partage restent à porter.
- **CopyEmojiMarkdown** — Copie depuis un message. Il manque le menu du sélecteur d’émojis.
- **DynamicIslande** — Panneau Spotify et état des appels. Les commandes vocales et SoundCord restent à ajouter.
- **EncryptedMessage** — Aperçu disponible. Il manque le chiffrement à l’envoi et celui des pièces jointes.
- **ExpressionCloner** — Clonage depuis le message. Il reste à l’ajouter au sélecteur d’expressions.
- **FastPing** — Insertion dans le brouillon. Il manque le double-clic dans le composeur.
- **FavoriteEmojiFirst** — Alias Unicode repris. Le tri des favoris en tête du sélecteur reste à vérifier.
- **FriendCodes** — Consultation et copie des liens. Création et révocation à ajouter.
- **FriendshipRanks** — Rang dans le menu utilisateur. Le badge manque sur le profil.
- **GifTeams** — Lecture et comparaison des favoris du compte actif, partage par dossier. Il manque l’écriture des favoris dans le SDK pour les ajouts automatiques.
- **GlobalBadges** — Badges consultables depuis le menu utilisateur. Affichage à ajouter au profil.
- **ImageZoom** — Loupe accessible depuis un message. Il reste à l’intégrer dans la visionneuse Discord.
- **MemberCount** — Le compteur dans la liste des membres reste à intégrer.
- **MessagePeek** — Aperçu disponible hors de la liste des messages privés. Reste à l’y intégrer.
- **NewGuildSettings** — Préférences appliquées à l’arrivée sur un serveur. Il manque le menu serveur et certaines options mobiles, vocales et de visibilité.
- **NotificationTitle** — Une partie du titre des notifications est reprise par ToastNotifications.
- **ProfileSets** — Nom, bio et statut du profil global à compléter.
- **QuickReply** — Modification au clavier et défilement vers le message à ajouter.
- **RelationshipNotifier** — Suivi pendant la session. Rattrapage hors connexion et distinction des motifs de départ à compléter.
- **ReviewDB** — Lecture des avis. Connexion, publication et votes à porter.
- **RoleColorEverywhere** — Coloration du texte disponible. Les mentions, listes de membres, réactions et sondages restent à faire.
- **Signature** — Dans la version WASM, insertion manuelle. L’ajout automatique à l’envoi reste à porter.
- **SilentMessageToggle** — Préfixe silencieux disponible. Il manque le mode persistant et la remise à zéro après envoi.
- **SmartPingFilters** — Filtrage des alertes Midnightcord. Les sons et badges Discord restent à intégrer.
- **ToastNotifications** — Filtres liés au mode Streamer, au statut Discord et au niveau de notification du serveur à compléter.
- **UrlHighlighter** — Domaines affichés sous le message. La couleur directement dans le texte reste à intégrer.
- **VcNarrator** — DLL Windows recompilée avec gestion des sessions. Les conférences restent à prendre en charge.
- **VoiceChannelSearch** — Recherche et ouverture du salon. La connexion à l’appel depuis les résultats reste à porter.
- **VoiceJoinMessages** — Alerte disponible. Il manque la ligne intégrée au fil des messages privés.
- **WaitForSlot** — Notification de place libre disponible. Il manque la connexion automatique.

# Suivi du portage de Midnightcord

Comparaison avec le [catalogue classique](https://github.com/Karmahghosting/midnightcord/tree/5abb05f584dc040204e292dc0f0691016769b929/src) après le commit `0b50a7b`. Le relevé compte une fois chaque nom de plugin de bureau, y compris les modules renommés pour Sunbird. Il exclut les modules internes et les cibles réservées au Web ou à Equibop.

| Origine | À intégrer | Partiels identifiés | À vérifier | Total |
| --- | ---: | ---: | ---: | ---: |
| Midnightcord | 72 | 11 | 55 | 138 |
| Hérités | 115 | 42 | 121 | 278 |
| Total | 187 | 53 | 176 | 416 |

Le relevé initial comptait 209 noms sans intégration repérée. Les deux derniers lots ont apporté 22 intégrations, dont douze dans le dernier lot. Ces douze portages restent partiels. Leurs tests automatisés couvrent des scénarios simulés. Les 176 plugins à vérifier ont au moins une fonction ou un réglage repris. La parité avec Classic dans Discord reste à établir pour chacun. Le nombre de composants Rust diffère du nombre de plugins car plusieurs fonctions sont regroupées dans la suite de bureau.

## Dernières intégrations

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| IgnoreActivities | [`eadca98`](https://github.com/Karmahghosting/midnightcord/commit/eadca989980eaba0fe074da77feb4799492e8b33) | Filtre les prochaines mises à jour de présence par catégorie et application. La connexion initiale et les boutons de jeux enregistrés restent hors du filtre. |
| HideMedia | [`4c8876b`](https://github.com/Karmahghosting/midnightcord/commit/4c8876bf2657e4d96e4f6e11df42bb018a900234) | Le menu d’un message masque ses médias au prochain chargement. Les choix sont locaux et propres au compte. Le rendu déjà en cache ne se rafraîchit pas immédiatement. |
| SpotifyShareCommands | [`2b4c119`](https://github.com/Karmahghosting/midnightcord/commit/2b4c1196e250072e0b87535e17af357154a72909) | Ajoute au brouillon le lien du morceau, de l’album ou du premier artiste. Les choix dépendent des métadonnées transmises par Discord. |
| ShowSongName | [`8e690d6`](https://github.com/Karmahghosting/midnightcord/commit/8e690d6ba738b1adaa9f1395ee3f06bb55f3d41d) | Affiche le titre reçu dans les présences, sur les profils et dans la liste des membres. Le libellé natif de l’artiste reste visible. |
| HideMessages | [`2f0044d`](https://github.com/Karmahghosting/midnightcord/commit/2f0044dab3ce8cb06c02e31be5177f2557582580) | Masque temporairement les messages reçus et leurs citations au prochain chargement. Pas de bouton au survol ni de masquage de la liste des MP. |
| CopyStatusUrls | [`792cc47`](https://github.com/Karmahghosting/midnightcord/commit/792cc478e67853a4a94577bdf20ccb147cf02f76) | Permet de vérifier puis copier un lien d’activité depuis le menu utilisateur. Seuls les liens fournis par les présences récentes sont disponibles. |
| IrcColors | [`a895774`](https://github.com/Karmahghosting/midnightcord/commit/a895774cb075c89ec9eaf743230c3ad997b91f84) | Attribue une couleur stable par utilisateur. Le SDK teinte également le texte du message. La liste des membres affiche une pastille. |
| SilenceUsers | [`e1f06ca`](https://github.com/Karmahghosting/midnightcord/commit/e1f06ca7ff05e275493a3cabf5ad826db09e105c) | Neutralise les mentions reçues de certains auteurs en serveur. Les notifications indépendantes et les mises à jour sans auteur restent à traiter. |
| ContentWarning | [`04ce1dc`](https://github.com/Karmahghosting/midnightcord/commit/04ce1dc238f0b3a599f4d181db02537ee28390c8) | Applique les spoilers Discord aux messages simples qui contiennent une expression choisie. Le contenu enrichi et le dévoilement au survol restent à traiter. |
| BetterBanReasons | [`dccd167`](https://github.com/Karmahghosting/midnightcord/commit/dccd16715df51c9a339c2590409ec98c699ad142) | Édite des motifs locaux par compte et les copie depuis le menu membre. Le formulaire de bannissement reste à remplir manuellement. |
| WhosWatching | [`6024f40`](https://github.com/Karmahghosting/midnightcord/commit/6024f40b4ca0fde3f3054a35272d769106d7d48b) | Affiche les spectateurs de son propre stream si le client fournit les événements et les identifiants. Le panneau se trouve dans l’en-tête du salon, sans survol. |
| CharacterCounter | [`0b50a7b`](https://github.com/Karmahghosting/midnightcord/commit/0b50a7bb072aca1a973abc2e9c46edae2324f6ba) | Compte en direct dans une fenêtre du composeur, avec couleur et limite Nitro. Le SDK ne fournit pas le brouillon natif déjà saisi. |

## Lot précédent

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
- Dans DesktopSuite, vérifier **Retrouver ce GIF dans le salon** sur un GIF reçu dont le lien exact figure dans les 100 derniers messages en cache. Windows ouvre le client associé au protocole `discord://`. Vérifier l’étoile sur le média, l’ajout manuel puis la comparaison. Les [dossiers locaux](README.md) fonctionnent indépendamment de l’étoile.
- Pour Teams GIF, comparer la collection d’un autre membre aux favoris, puis filtrer les GIF manquants. Le [SDK Sunbird ciblé](https://github.com/Karmahghosting/sunbird/blob/05f43ce4298c37a6512a1b17c2fe42b3826dacc5/crates/runtime/phoenix.d.ts#L1388-L1391) expose la lecture des favoris. L’écriture native doit confirmer l’ajout sur le même compte, sans doublon et après consentement. Tant qu’elle manque, le bouton d’ajout automatique est absent.
- Pour le Cloud, le [test Windows](README.md#vérifier-la-synchro-windows-hors-de-discord) couvre association, fusion et deux relances avec l’API locale et une clé fictive. Refaire le scénario dans une session de test réelle, y compris une connexion tardive, la mise en pause et un changement de compte.

## Plugins à intégrer

Pour chaque port, vérifier le comportement Classic, ajouter l’accès par les réglages et des tests, créer un commit isolé puis rejouer les tests sur ce commit. Retirer le nom de la liste quand le paquet charge le module et préciser les écarts connus. Conserver les changements de progression séparés des corrections techniques.

### Plugins Midnightcord (72)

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
- [ ] youtubePlayer

### Plugins hérités (115)

- [ ] AltKrispSwitch
- [ ] AlwaysAnimate
- [ ] BannersEverywhere
- [ ] BetterActivities
- [ ] BetterCommands
- [ ] BetterPlusReacts
- [ ] BetterSettings
- [ ] BetterUploadButton
- [ ] BlockKrisp
- [ ] BypassPinPrompt
- [ ] BypassStatus
- [ ] CleanChannelName
- [ ] CleanerChannelGroups
- [ ] ClipsEnhancements
- [ ] ColorSighted
- [ ] ConsoleJanitor
- [ ] ConsoleShortcuts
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
- [ ] HideServers
- [ ] HopOn
- [ ] Husk
- [ ] IdleAutoRestart
- [ ] ILoveSpam
- [ ] ImplicitRelationships
- [ ] InstantScreenshare
- [ ] InvisibleChat
- [ ] InviteDefaults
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
- [ ] Snowfall
- [ ] Soggy
- [ ] SpotifyActivityToggle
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

Les deux tableaux précédents détaillent 21 portages partiels. Les 32 autres figurent ci-dessous.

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
- **GifTeams** — Comparaison avec les favoris Discord, export local vers Mes dossiers GIF et ouverture d’un message du salon pour utiliser son étoile native. L’ajout automatique exige une API d’écriture absente du SDK.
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

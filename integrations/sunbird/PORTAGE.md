# Suivi du portage de Midnightcord

Comparaison avec le [catalogue classique](https://github.com/Karmahghosting/midnightcord/tree/5abb05f584dc040204e292dc0f0691016769b929/src) après le commit `6cf8202`. Le relevé compte une fois chaque nom de plugin de bureau, y compris les modules renommés pour Sunbird. Il exclut les modules internes et les cibles réservées au Web ou à Equibop.

| Origine | À intégrer | Partiels identifiés | À vérifier | Total |
| --- | ---: | ---: | ---: | ---: |
| Midnightcord | 69 | 14 | 55 | 138 |
| Hérités | 102 | 55 | 121 | 278 |
| Total | 171 | 69 | 176 | 416 |

Le relevé initial comptait 209 noms sans intégration repérée. Depuis, 38 ont reçu une première intégration. Les tests utilisent des comptes fictifs. Les 176 plugins à vérifier ont au moins une fonction ou un réglage repris. La parité avec Classic dans Discord reste à établir pour chacun. Plusieurs plugins partagent le même composant dans la suite de bureau.

## Dernières intégrations

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| OnePingPerDM | [`c34f04e`](https://github.com/Karmahghosting/midnightcord/commit/c34f04e4f086c5d61928deda3ef876d455db5a58) | Une alerte par MP non lu, avec exceptions par personne ou mention. Le fork demande à Discord de traiter les suivants comme silencieux sur ce client. Vérifier le son et les bannières. Aucun son forcé pour les exceptions. |
| CleanChannelName | [`9433515`](https://github.com/Karmahghosting/midnightcord/commit/9433515c9216400f3336b2322783a69c7ff45572) | Noms simplifiés dans les onglets, les favoris, la recherche vocale et les libellés de la barre latérale compatible. Le nom original reste accessible. Vérifier le rendu et le changement de serveur. |
| NoDMWhileStreaming | [`78c56fd`](https://github.com/Karmahghosting/midnightcord/commit/78c56fd35d6c8ce2e84a8e53371910baba31da36) | Alertes des MP et, au choix, des groupes filtrées pendant le partage ou en mode manuel Midnightcord. Option séparée pour masquer la liste privée entière. Vérifier les lignes natives, le retour après partage et les alertes Discord. Le réglage manuel de Discord n’est pas observé. |

## Lot de 13 plugins

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| FixImagesQuality | [`89282c5`](https://github.com/Karmahghosting/midnightcord/commit/89282c52d458f94b23ad58752fc7b1e794bd648f) | Ouvre depuis le menu la source d’une image jointe, dans la limite de 16 mégapixels et 16 Mio. Les vignettes dans le fil ne changent pas. |
| NoMosaic | [`1760f91`](https://github.com/Karmahghosting/midnightcord/commit/1760f91e09c55a4a26765bb1d1e4a2f289c8c430) | Affiche les images jointes dans une galerie verticale au clic, deux par page. La mosaïque native du fil et les vidéos restent inchangées. |
| TypingTweaks | [`e69ac95`](https://github.com/Karmahghosting/midnightcord/commit/e69ac9599923ac40eb6817a315d526d6e01322c6) | Affiche les personnes en train d’écrire près du salon actif du serveur, avec avatars, couleurs et compteur. La zone de saisie d’origine reste inchangée. |
| TidalEmbeds | [`dc20ee2`](https://github.com/Karmahghosting/midnightcord/commit/dc20ee2159da9d2aada775f33dfe7201b305bc8d) | Reconnaît les liens TIDAL et ouvre le lecteur officiel au clic dans le navigateur. La lecture intégrée reste à porter. |
| SpotifyActivityToggle | [`1be06fe`](https://github.com/Karmahghosting/midnightcord/commit/1be06fee3d47acb31b532439d00d8578a9c166cf) | Interrupteur près du micro pour les prochaines présences Spotify envoyées par le client. Il concerne tous ses comptes et n’efface pas une présence déjà publiée. |
| ShowMessageEmbeds | [`583d1fa`](https://github.com/Karmahghosting/midnightcord/commit/583d1fa420c20becc41c77ef81834985fadad024) | Affiche un aperçu local à la demande à partir des métadonnées reçues ou de liens GitHub et Wikipédia compatibles. Aucun enrichissement distant. |
| youtubePlayer | [`316af07`](https://github.com/Karmahghosting/midnightcord/commit/316af0758d21213b302000b2b0e4eabc62645cae) | Bouton de barre des serveurs, saisie de lien et accès depuis les messages. La vidéo s’ouvre dans le navigateur avec le décalage choisi. |
| BetterActivities | [`863b5f5`](https://github.com/Karmahghosting/midnightcord/commit/863b5f50befc85255bff8f4aa19bcb3131ecb11c) | Jusqu’à trois icônes dans la liste des membres et détails au menu. Limité aux présences récentes du serveur actif. Le carrousel de profil reste à porter. |
| MentionAvatars | [`a15d693`](https://github.com/Karmahghosting/midnightcord/commit/a15d69389aa0b4b47e6fc718136c56174e7d661a) | Galerie au clic pour douze mentions au plus, avec avatars et icônes de rôle disponibles. Les images ne sont pas insérées dans le texte ou le composeur. |
| UnlockedAvatarZoom | [`fbe68d6`](https://github.com/Karmahghosting/midnightcord/commit/fbe68d609058e1689967a2d35be38a9beff72888) | Recadrage local d’un PNG éligible dans Backpack et export carré, jusqu’à 16×. Le curseur Discord et le profil restent inchangés. |
| DontRoundMyTimestamps | [`a1dc5e0`](https://github.com/Karmahghosting/midnightcord/commit/a1dc5e08ed1f2c859eebf7ca30f9d37034cc20fe) | Affiche sous le message jusqu’à trois balises relatives en unités complètes. Ne remplace pas l’horodatage natif. |
| RPCEditor | [`5e4e814`](https://github.com/Karmahghosting/midnightcord/commit/5e4e814decfe9ebda5dd21f2f74d4905e49e7e74) | Règle par application appliquée pour la session à toutes les prochaines présences du client, hors activités synchronisées et statuts personnalisés. Images masquables et légendes personnalisables. Le remplacement des images et des liens reste à porter. |
| DoubleEmoji | [`c630ae4`](https://github.com/Karmahghosting/midnightcord/commit/c630ae41ddbb3d9256c3a67a45844bd294a89912) | Palette Unicode personnalisable dans le composeur. Les insertions successives la gardent ouverte. Le sélecteur natif et les émojis des serveurs restent à porter. |

## Lot précédent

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

## Premier lot

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| KeepCurrentChannel | [`ed0c0f9`](https://github.com/Karmahghosting/midnightcord/commit/ed0c0f94935da15846bcd7ec7ee00e3265f606f5) | Rouvre le dernier salon vérifié du compte actif. Tester un redémarrage suivi d’un changement manuel de salon. |
| PlatformIndicators | [`5cd8154`](https://github.com/Karmahghosting/midnightcord/commit/5cd815443b52aba1a5d1633ab90f99b8d32fa110) | Affiche les plateformes dans les messages, la liste des membres et les profils. Il manque un état initial avant les premiers événements de présence. |
| UniversalMention | [`d9a35b8`](https://github.com/Karmahghosting/midnightcord/commit/d9a35b82096a2cee8f6c51b652d319b8ec708b6c) | Recherche depuis la barre de saisie ou Backpack et insertion dans le brouillon. L’autocomplétion intégrée au champ Discord reste à porter. |
| VencordToolbox | [`d504c18`](https://github.com/Karmahghosting/midnightcord/commit/d504c18353cfd0588d90c5d59082e0da11e19e19) | Menu des actions rapides dans l’en-tête du salon. Les actions de l’ancien client qui dépendent d’Electron restent à adapter. |
| BetterGifPicker | [`fba052f`](https://github.com/Karmahghosting/midnightcord/commit/fba052fb039ff13f490a6170e17db085cbb9f53c) | Ouvre les favoris par un raccourci et peut conserver le panneau après insertion. Le bouton GIF de Discord garde son onglet par défaut. |
| SuperReactionTweaks | [`5e7c0ae`](https://github.com/Karmahghosting/midnightcord/commit/5e7c0ae57bbc63e04f549a8c198bc2815bfe0225) | Préférence Nitro par défaut avec partage Cloud autorisé. Le réglage du nombre d’animations simultanées manque. |
| BlockKeywords | [`427f71b`](https://github.com/Karmahghosting/midnightcord/commit/427f71b1e1b79a9e1ab24b8995259d6a858b5d8b) | Filtre local des textes et aperçus par mots ou expressions Rust avec testeur dans les réglages. Les mises à jour sans auteur sont conservées. Vérifier le testeur dans le client. |
| StickerBlocker | [`14ff1d3`](https://github.com/Karmahghosting/midnightcord/commit/14ff1d3124e2d7a5c1f55d544641cf180737ab96) | Masquage et déblocage depuis un message ou les réglages, au prochain chargement. Le sélecteur d’autocollants et les boutons directement dans le message restent à porter. Lottie est exclu du menu. |
| ClientSideBlock | [`d53086b`](https://github.com/Karmahghosting/midnightcord/commit/d53086b9370cde5058387a0cddc863e3c5f66781) | Masquage par personne, avec exceptions par serveur. Les membres, les rôles et les salons vocaux restent à traiter. |
| NoBlockedMessages | [`4b96609`](https://github.com/Karmahghosting/midnightcord/commit/4b966099c3a1a006544f271b2e1bcc07efb9cdbc) | Prend en compte les blocages et les comptes ignorés. Les notifications ne se règlent pas séparément. L’historique conserve un repère. |

## Points à valider sur le client

Le [fork Windows x64](https://github.com/Karmahghosting/sunbird/tree/3773e06507374bc94cec81b03f3fd056b52f74ed) fournit les fonctions natives supplémentaires. Le ZIP contient les plugins. L’hôte Sunbird doit être compilé séparément. Les essais QuickJS, SQLite et WASM utilisent des comptes fictifs. Ils ne valident ni le démarrage de Discord Rust 2.0.102170 ni le rendu des éléments. Les 12 plugins modifiés dans ce lot restent donc au suivi des portages partiels.

- Tester un premier MP, un deuxième avant lecture, puis une mention autorisée. Vérifier séparément le son et la bannière. Réessayer après lecture.
- Vérifier les salons décorés après chargement, renommage et désactivation. Contrôler que la recherche par nom d’origine fonctionne.
- Tester le partage et le mode manuel avec des MP et des groupes. Vérifier le masquage et le rétablissement de la liste à la fin du partage, en changeant de compte et après désactivation.

- Vérifier les interrupteurs, le rangement de Backpack et la persistance des préférences sur Windows avec Discord Rust 2.0.101321 et 2.0.102170. Utiliser un profil de test pour le paquet de développement.
- Dans DesktopSuite, vérifier **Retrouver ce GIF dans le salon** sur un GIF reçu dont le lien exact figure dans les 100 derniers messages en cache. Windows ouvre le client associé au protocole `discord://`. Vérifier l’étoile sur le média, l’ajout manuel puis la comparaison. Les [dossiers locaux](README.md) fonctionnent indépendamment de l’étoile.
- Dans [Teams GIF](https://github.com/Karmahghosting/midnightcord/commit/df6e57bbb7d691860018e584b02ca3f0b4596552), associer le compte Cloud puis autoriser l’import. Tester l’ajout individuel et automatique, le refus des doublons et l’arrêt. Le [fork Windows x64](https://github.com/Karmahghosting/sunbird/tree/3773e06507374bc94cec81b03f3fd056b52f74ed) fournit l’[API d’écriture](https://github.com/Karmahghosting/sunbird/blob/3773e06507374bc94cec81b03f3fd056b52f74ed/docs/gif-favorites.md). Le scénario QuickJS couvre l’ajout, la relecture et les changements de compte avec un transport simulé. Vérifier la persistance dans Discord après redémarrage.
- Pour le Cloud, le [test Windows](README.md#vérifier-la-synchro-windows-hors-de-discord) couvre association, fusion et deux relances avec l’API locale et une clé fictive. Refaire le scénario dans une session de test réelle, y compris une connexion tardive, la mise en pause et un changement de compte.

## Plugins à intégrer

Pour chaque port, vérifier le comportement Classic, ajouter l’accès par les réglages et des tests, créer un commit isolé puis rejouer les tests sur ce commit. Retirer le nom de la liste quand le paquet charge le module et préciser les écarts connus. Conserver les changements de progression séparés des corrections techniques.

### Plugins Midnightcord (69)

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

### Plugins hérités (102)

- [ ] AltKrispSwitch
- [ ] AlwaysAnimate
- [ ] BannersEverywhere
- [ ] BetterCommands
- [ ] BetterPlusReacts
- [ ] BetterSettings
- [ ] BetterUploadButton
- [ ] BlockKrisp
- [ ] BypassPinPrompt
- [ ] BypassStatus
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
- [ ] DragFavoriteEmotes
- [ ] Dragify
- [ ] Equissant
- [ ] ExitSounds
- [ ] Experiments
- [ ] F8Break
- [ ] FastDeleteChannels
- [ ] FileUpload
- [ ] FixCodeblockGap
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
- [ ] MessageBurst
- [ ] MiddleClickTweaks
- [ ] MoreStickers
- [ ] Moyai
- [ ] NeverPausePreviews
- [ ] NoDevtoolsWarning
- [ ] NoMaskedUrlPaste
- [ ] NoMiddleClickPaste
- [ ] NoOnboardingDelay
- [ ] NoPushToTalk
- [ ] NoRoleHeaders
- [ ] NoRPC
- [ ] NoServerEmojis
- [ ] NoSystemBadge
- [ ] NoTypingAnimation
- [ ] OrbolayBridge
- [ ] OverrideForumDefaults
- [ ] PartyMode
- [ ] PermissionFreeWill
- [ ] PictureInPicture
- [ ] RandomVoice
- [ ] ReactErrorDecoder
- [ ] RemixRevived
- [ ] RichPresence
- [ ] RPCStats
- [ ] ScheduledMessages
- [ ] SearchFix
- [ ] SecretRingToneEnabler
- [ ] SekaiStickers
- [ ] SelfForward
- [ ] ShowAllMessageButtons
- [ ] ShowResourceChannels
- [ ] Snowfall
- [ ] Soggy
- [ ] StatusPresets
- [ ] SteamStatusSync
- [ ] StickerPaste
- [ ] StreamerModeOn
- [ ] Summaries
- [ ] ThemeAttributes
- [ ] TiktokTTS
- [ ] ToggleVideoBind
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

Les quatre tableaux précédents détaillent 37 portages partiels. Les 32 autres figurent ci-dessous.

- **BetterFolders** — Animation de la barre et placement des icônes à terminer.
- **BetterRoleContext** — Il manque la liste des membres et le menu depuis une pastille de rôle.
- **BiggerStreamPreview** — L’aperçu au survol et l’accès depuis le menu du partage restent à porter.
- **CopyEmojiMarkdown** — Copie depuis un message. Il manque le menu du sélecteur d’émojis.
- **DynamicIslande** ([`37846d2`](https://github.com/Karmahghosting/midnightcord/commit/37846d2cd7c3ef68a4312fff224d55a4956f67c1)) — Dans le panneau vocal développé, couper ou réactiver le micro et le son, ou quitter l’appel. SoundCord, la liste des participants et l’arrêt du partage restent à porter.
- **EncryptedMessage** — Aperçu disponible. Il manque le chiffrement à l’envoi et celui des pièces jointes.
- **ExpressionCloner** — Clonage depuis le message. Il reste à l’ajouter au sélecteur d’expressions.
- **FastPing** — Insertion dans le brouillon. Il manque le double-clic dans le composeur.
- **FavoriteEmojiFirst** — Alias Unicode repris. Le tri des favoris en tête du sélecteur reste à vérifier.
- **FriendCodes** — Consultation et copie des liens. Création et révocation à ajouter.
- **FriendshipRanks** — Rang dans le menu utilisateur. Le badge manque sur le profil.
- **GifTeams** — Le fork Windows ajoute aux vrais favoris un GIF reçu ou un lot de douze après accord. L’API vérifie la version et relit les favoris du compte actif. La confirmation en conditions réelles et le rafraîchissement du sélecteur restent à vérifier.
- **GlobalBadges** — Badges consultables depuis le menu utilisateur. Affichage à ajouter au profil.
- **ImageZoom** — Loupe accessible depuis un message. Il reste à l’intégrer dans la visionneuse Discord.
- **MemberCount** — Le compteur dans la liste des membres reste à intégrer.
- **MessagePeek** — Aperçu disponible hors de la liste des messages privés. Reste à l’y intégrer.
- **NewGuildSettings** ([`ee26f0e`](https://github.com/Karmahghosting/midnightcord/commit/ee26f0e1d7f12faebab988e73ca9db39883875f7)) — Le menu permet de réappliquer les préférences dans les deux minutes après une adhésion vérifiée. Les serveurs antérieurs et certaines options mobiles, vocales et de visibilité restent à couvrir.
- **NotificationTitle** ([`fe12a6e`](https://github.com/Karmahghosting/midnightcord/commit/fe12a6e0c0d7d125887feab09c61c92f2749556c)) — Sur les bannières Midnightcord avec aperçu, options locales pour afficher le salon, le serveur et le destinataire des réponses vérifiées. Reste à intégrer aux titres de Discord et aux fils.
- **ProfileSets** — Nom, bio et statut du profil global à compléter.
- **QuickReply** — Modification au clavier et défilement vers le message à ajouter.
- **RelationshipNotifier** — Suivi pendant la session. Rattrapage hors connexion et distinction des motifs de départ à compléter.
- **ReviewDB** — Lecture des avis. Connexion, publication et votes à porter.
- **RoleColorEverywhere** — Coloration du texte disponible. Les mentions, listes de membres, réactions et sondages restent à faire.
- **Signature** — Dans la version WASM, insertion manuelle. L’ajout automatique à l’envoi reste à porter.
- **SilentMessageToggle** ([`6cf8202`](https://github.com/Karmahghosting/midnightcord/commit/6cf82020c29478b33d85863450294621e26662b1)) — Bouton dans le composeur et Backpack, trois modes de persistance et désactivation automatique après validation du texte. Vérifier la réinitialisation en changeant de salon puis en revenant sans envoyer de message.
- **SmartPingFilters** ([`62b7cd9`](https://github.com/Karmahghosting/midnightcord/commit/62b7cd946a6be2145903d196fb2bc4df11ee7449)) — Filtres Midnightcord et demande de silence des mentions privées sur le fork. Les alertes natives des serveurs et le contrôle des badges restent à porter.
- **ToastNotifications** ([`1459ea2`](https://github.com/Karmahghosting/midnightcord/commit/1459ea29cf9e4a0a9a3495393e1777970af0602d)) — Suspension des bannières pendant un partage, en mode Streamer Midnightcord et, sur demande, en statut Ne pas déranger observé. Les niveaux de notification du serveur restent à reprendre.
- **UrlHighlighter** — Domaines affichés sous le message. La couleur directement dans le texte reste à intégrer.
- **VcNarrator** — DLL Windows recompilée avec gestion des sessions. Les conférences restent à prendre en charge.
- **VoiceChannelSearch** — Recherche et ouverture du salon. La connexion à l’appel depuis les résultats reste à porter.
- **VoiceJoinMessages** — Alerte disponible. Il manque la ligne intégrée au fil des messages privés.
- **WaitForSlot** — Notification de place libre disponible. Il manque la connexion automatique.

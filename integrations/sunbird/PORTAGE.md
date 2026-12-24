# Suivi du portage de Midnightcord

Comparaison avec le [catalogue classique](https://github.com/Karmahghosting/midnightcord/tree/5abb05f584dc040204e292dc0f0691016769b929/src) sur la branche `dev/rust`. Le relevé compte une fois chaque nom de plugin de bureau, y compris les modules renommés pour Sunbird. Il exclut les modules internes et les cibles réservées au Web ou à Equibop.

| Origine | À intégrer | Partiels identifiés | À vérifier | Total |
| --- | ---: | ---: | ---: | ---: |
| Midnightcord | 69 | 12 | 57 | 138 |
| Hérités | 98 | 50 | 130 | 278 |
| Total | 167 | 62 | 187 | 416 |

La jauge de [midnightcord.fr](https://midnightcord.fr/) mesure la part des plugins dont au moins une fonction a été portée. Elle additionne les colonnes « Partiels identifiés » et « À vérifier » et divise le résultat par le total. Pour chaque nouveau portage, déplacer le plugin dans sa ligne d’origine et actualiser la ligne Total au même commit. Le site relit ce tableau automatiquement.

Le relevé initial comptait 209 noms sans intégration repérée. Depuis, 42 ont reçu une première intégration. Les tests utilisent des comptes fictifs. Les 187 plugins à vérifier ont au moins une fonction ou un réglage repris. La parité avec Classic dans Discord reste à établir pour chacun. Plusieurs plugins partagent le même composant dans la suite de bureau.

Le paquet [`6cfa6391`](https://github.com/Karmahghosting/midnightcord/commit/6cfa6391270ecad36af3d3023c07d3eed67bad42) contient 81 composants WASM. Chacun a réussi un cycle d’activation, de désactivation et de réactivation dans le simulateur Windows de Sunbird. Plusieurs plugins utilisent le même composant. Le nombre de composants ne sert donc pas au calcul de la jauge.

## Portages en attente de vérification dans Discord

Les essais isolés couvrent les fonctions indiquées. Le rendu et le fonctionnement en session restent à vérifier.

- **[SilentMessageToggle](silent-message-toggle.mts)** — Le bouton se réinitialise dès qu’un changement de salon est détecté, même sans envoi. Trois modes de persistance et désactivation automatique testés. Sunbird lit le salon toutes les 150 ms pendant l’armement local. Un aller-retour plus rapide peut lui échapper.
- **[CleanChannelName](clean-channel-name.mts)** — Noms simplifiés dans la liste native compatible, les favoris, les onglets et la recherche vocale. Après un renommage, attend la concordance du cache. Le nom stocké et le formulaire d’édition restent intacts.
- **[FriendCodes](friend-codes.mts)** — Création, copie et révocation confirmée, liste paginée et actualisable avec durée restante et échéance UTC. Le raccourci se trouve sous Accueil, l’onglet Ajouter un ami restant inaccessible à Sunbird.
- **[KeepCurrentChannel](keep-current-channel.mts)** — Restauration immédiate du dernier salon vérifié de chaque compte, au démarrage ou au changement de compte. Les réponses tardives ne remplacent plus une navigation manuelle.
- **[SpotifyShareCommands](spotify-share-commands.mts)** — Les commandes /track, /album et /artist rendent le lien au client avec le texte facultatif. Le bouton du composeur et Backpack préparent un brouillon. Le compte, le salon et la validité de l’écoute sont revérifiés.
- **[VcNarrator](vc-narrator.mts)** — Sept modèles prévisualisables. Les déplacements annoncent la destination si elle est visible. Les conférences peuvent exclure les auditeurs. La restitution vocale Windows reste à écouter en session.
- **[FriendInvites](friend-invites.mts)** — Consultation des liens privés, de leurs échéances et utilisations. Les boutons de création et de révocation demandent confirmation et utilisent les opérations natives disponibles. Activation indépendante de FriendCodes.
- **[GifTeams](gif-teams.mts)** — Sur les teams avec import autorisé, chaque page reçue compare les favoris du compte actif. Une confirmation d’écriture ne suffit pas pour afficher une étoile. Le sélecteur natif et la persistance après redémarrage restent à vérifier dans Discord.
- **[WhosWatching](whos-watching.mts)** — Survol et compteur dans l’en-tête du salon. La liste de spectateurs s’actualise par pages de huit et donne accès aux profils avec les avatars du compte. Le rendu pendant un partage reste à vérifier.
- **[CopyStatusUrls](copy-status-urls.mts)** — Le menu utilisateur présente les liens d’activité avant copie et peut demander à Discord les liens absents sur action explicite. L’accès dépend de la présence et des métadonnées communiquées pour le compte actif.
- **[ShowSongName](show-song-name.mts)** — Le titre Spotify est demandé sur les présences entrantes sans modifier les envois ni écraser l’artiste. Affichage de secours à la connexion. Le rendu du mode DETAILS reste à confirmer dans Discord.
- **[RoleColorEverywhere](role-color-everywhere/src/plugin.rs)** — Le composant Windows contrôle séparément les mentions, les en-têtes de rôles, le vocal, les réactions et les sondages. Ces cinq réglages complètent la teinte des messages et peuvent se synchroniser sur autorisation.

## Dernières intégrations

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| OnePingPerDM | [`c34f04e`](https://github.com/Karmahghosting/midnightcord/commit/c34f04e4f086c5d61928deda3ef876d455db5a58) | Une alerte par MP non lu, avec exceptions par personne ou mention. Le fork demande à Discord de traiter les suivants comme silencieux sur ce client. Vérifier le son et les bannières. Aucun son forcé pour les exceptions. |
| NoDMWhileStreaming | [`78c56fd`](https://github.com/Karmahghosting/midnightcord/commit/78c56fd35d6c8ce2e84a8e53371910baba31da36) | Alertes des MP et, au choix, des groupes filtrées pendant le partage ou en mode manuel Midnightcord. Option séparée pour masquer la liste privée entière. Vérifier les lignes natives, le retour après partage et les alertes Discord. Le réglage manuel de Discord n’est pas observé. |

## Médias, messages et activités

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| FixImagesQuality | [`ce27906`](https://github.com/Karmahghosting/midnightcord/commit/ce27906cb628780332209cacdb210aa0d9d8c8a6) | Option pour afficher l’original des nouvelles images PNG et JPEG légères du salon actif. Budget cumulé de 4 Mio et 2,4 mégapixels. Les grands fichiers restent accessibles au clic. |
| NoMosaic | [`d42245a`](https://github.com/Karmahghosting/midnightcord/commit/d42245a04b8cf53641d09b500b687757a60fb3cf) | Sépare les galeries des composants V2 à la réception dans le fil actif. Les pièces jointes ordinaires, l’historique et les vidéos restent gérés par Discord. |
| TypingTweaks | [`c34957c`](https://github.com/Karmahghosting/midnightcord/commit/c34957c353eec8d256d8c59c434b29bf72411eb4) | Indicateur facultatif dans le composeur et accès aux profils des personnes qui écrivent. Le libellé de saisie natif ne change pas. |
| TidalEmbeds | [`44f5f9a9`](https://github.com/Karmahghosting/midnightcord/commit/44f5f9a94e14671ccced01fbd8ea0557c3ac5b90) | Pistes et albums ouverts au clic dans une fenêtre du lecteur officiel. Vérifier la lecture chez le fournisseur. |
| SpotifyActivityToggle | [`4aa0e49f`](https://github.com/Karmahghosting/midnightcord/commit/4aa0e49f297bf043e81d60526b8a0f906026e6fa) | Le bouton et les réglages de la suite Windows modifient la visibilité du compte actif et la relisent. Sans bouton près du micro, l’action passe dans les outils Midnightcord. L’état est relu à la connexion du compte. Vérifier la propagation de la présence. Désactiver le module WASM de filtrage global si la suite gère déjà ce réglage. |
| ShowMessageEmbeds | [`a6fea57`](https://github.com/Karmahghosting/midnightcord/commit/a6fea577a98508588baba27bb852d9a9d72aa270) | Sur demande, relit le message Discord vérifié pour retrouver ses aperçus manquants. Reconnaît aussi des variantes de liens YouTube, X et TikTok. |
| youtubePlayer | [`362b347d`](https://github.com/Karmahghosting/midnightcord/commit/362b347d4954f3e4d736cbda237587a046f51055) | Ouverture d’une fenêtre dédiée depuis la barre des serveurs ou un message, avec décalage. Vérifier la lecture chez le fournisseur. |
| BetterActivities | [`2814910`](https://github.com/Karmahghosting/midnightcord/commit/28149108bd83fa9ba9b06f6a6dbdee61ecce0e67) | Carrousel des activités depuis le menu utilisateur avec navigation et filtre des jeux. Intégration dans le profil Discord à faire. |
| MentionAvatars | [`e4439f5`](https://github.com/Karmahghosting/midnightcord/commit/e4439f5232560d03afa20e33bfa1db285d4f861e) | La galerie privilégie le profil du serveur et isole les mentions visibles des blocs de code, liens et spoilers. Les avatars ne sont pas insérés dans le texte. |
| UnlockedAvatarZoom | [`e24d82b`](https://github.com/Karmahghosting/midnightcord/commit/e24d82be11b32874a445848db3781bad85942a69) | Recadrage carré PNG jusqu’à 16×, export et application au compte actif après confirmation avec un SDK compatible. Limite de 190 Kio pour l’application. Pas de curseur natif. |
| DontRoundMyTimestamps | [`6c7d3a5`](https://github.com/Karmahghosting/midnightcord/commit/6c7d3a539e51ac6852ebdd702958b9c6aa888359) | Les horodatages visibles de messages mixtes sont traités sans dévoiler les spoilers. La durée reste sous le message, sans remplacement de la balise native. |
| RPCEditor | [`5e4e814`](https://github.com/Karmahghosting/midnightcord/commit/5e4e814decfe9ebda5dd21f2f74d4905e49e7e74) | Jusqu’à huit règles par application avec images par clé ou URL, légendes et liens Twitch ou YouTube. S’applique aux prochaines présences de tous les comptes hors statuts personnalisés et activités synchronisées. Les applications des activités envoyées par le client, hors Spotify, s’affichent dans les réglages avec un bouton pour copier leur identifiant. La liste se remplit à la prochaine mise à jour de présence après le démarrage. |
| DoubleEmoji | [`03c4cac`](https://github.com/Karmahghosting/midnightcord/commit/03c4caceb0839d6ecc3ccc0826f93c9db205e893) | Palette persistante avec Unicode et codes d’émojis de serveur statiques ou animés. Pas de maintien du sélecteur Discord d’origine. |

## Lot précédent

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| IgnoreActivities | [`d643599`](https://github.com/Karmahghosting/midnightcord/commit/d64359924a21e7ee6a5b7fd795ed67e6a95a5e13) | Filtre des jeux détectés sur les futures présences. Détection facultative, 24 jeux récents en mémoire et 64 sélections locales, exceptions prioritaires. La connexion initiale et l’onglet natif des jeux enregistrés restent hors du filtre. |
| HideMedia | [`eba0bc0`](https://github.com/Karmahghosting/midnightcord/commit/eba0bc03a358a582fdcb0bf071ec7ab17c02246c) | Masque aussi les galeries, fichiers et miniatures des composants V2 en préservant les boutons et le texte. Les messages en cache doivent être rechargés. |
| HideMessages | [`86de243`](https://github.com/Karmahghosting/midnightcord/commit/86de24366a7cfed30907bf4b567ada89217e336c) | Masquage temporaire du contenu des MP d’un correspondant dans la conversation choisie au prochain chargement. La ligne de la liste et le survol ne changent pas. |
| IrcColors | [`4708b5e`](https://github.com/Karmahghosting/midnightcord/commit/4708b5e6f9ad3ce5ca6bfd154c8169a005743b99) | Les pastilles des membres peuvent respecter les couleurs des rôles. La teinte appliquée au message touche aussi le corps du texte. |
| SilenceUsers | [`d8566f2`](https://github.com/Karmahghosting/midnightcord/commit/d8566f2d0e78fa4aa61087c10a432aea2ac70e75) | Les modifications sans auteur sont reconnues pour les messages récemment filtrés. Silence local si les indicateurs sont disponibles. Les notifications indépendantes restent hors de portée. |
| ContentWarning | [`65d587c`](https://github.com/Karmahghosting/midnightcord/commit/65d587c9384ab9d4e25063ed1da7abe153159dc9) | Les fichiers joints reçoivent aussi un spoiler local si le texte correspond. Une option masque localement les aperçus du message, sans pouvoir les révéler avant rechargement. La révélation au survol reste à traiter. |
| BetterBanReasons | [`6668bb4`](https://github.com/Karmahghosting/midnightcord/commit/6668bb4db7447a92bd5784c340d0ef0cfd143734) | Motif ponctuel et choix de durée par motif. Copie et rappel de la durée, sans remplissage du formulaire de bannissement. |
| CharacterCounter | [Module](character-counter/src/plugin.rs) | Compteur natif sur les versions compatibles avec `composer-count`. Fenêtre de secours si l’hôte refuse la décoration. Compteur reconnu sur la 2.0.102170. Affichage à vérifier en session. |

## Premier lot

| Plugin Classic | Commit | Fonction et limite actuelle |
| --- | --- | --- |
| PlatformIndicators | [`2711e16`](https://github.com/Karmahghosting/midnightcord/commit/2711e161ce6bd421b57019cd87b4cbf210d12129) | Initialisation depuis les présences de connexion, du serveur et des événements de membres disponibles. Contrôler les plateformes dans le client. |
| UniversalMention | [`fa628e6`](https://github.com/Karmahghosting/midnightcord/commit/fa628e61d7c2444129c79bbde1881ab6b4942efc) | Suggestions en direct dans un champ ancré au composeur. Insertion après vérification. Pas d’autocomplétion sur le caractère @ du champ natif. |
| VencordToolbox | [`fb31e09`](https://github.com/Karmahghosting/midnightcord/commit/fb31e09daea4bb1f008bd6a076d12071a2c03b03) | Raccourcis QuickCSS, catalogue de thèmes, dossier local et rechargement selon les capacités disponibles. Les sous-menus Electron ne sont pas repris. |
| BetterGifPicker | [`8e40eeb`](https://github.com/Karmahghosting/midnightcord/commit/8e40eebb8561b6114945e07b406483edf4df8825) | Accès aux favoris depuis le menu contextuel natif d’un GIF, insertion dans le brouillon et maintien facultatif du panneau. L’onglet initial appartient à Discord. |
| SuperReactionTweaks | [Module](always-super/src/plugin.rs) | Détection Nitro avec identifiants texte ou entiers. Réglage Discord commun aux animations des émojis et super-réactions après confirmation sur les versions compatibles. Commande reconnue sur la 2.0.102170. Effet à vérifier en session. Le plafond simultané et le mode illimité restent indisponibles. |
| BlockKeywords | [`427f71b`](https://github.com/Karmahghosting/midnightcord/commit/427f71b1e1b79a9e1ab24b8995259d6a858b5d8b) | Filtre local des textes et aperçus par mots ou expressions Rust avec testeur dans les réglages. Les mises à jour sans auteur sont conservées. Vérifier le testeur dans le client. |
| StickerBlocker | [`14ff1d3`](https://github.com/Karmahghosting/midnightcord/commit/14ff1d3124e2d7a5c1f55d544641cf180737ab96) | Masquage et déblocage depuis un message ou les réglages, au prochain chargement. Le sélecteur d’autocollants et les boutons directement dans le message restent à porter. Lottie est exclu du menu. |
| ClientSideBlock | [`8d0414d`](https://github.com/Karmahghosting/midnightcord/commit/8d0414db8457b44aa10849539f5ddf5c32a5b744) | Contrôle des citations et filtrage des messages, des épingles et de la recherche dans un contexte vérifié. L’indicateur de saisie des personnes masquées est ignoré localement. Les listes de membres, les rôles et le vocal restent à traiter. |
| NoBlockedMessages | [`0afceca`](https://github.com/Karmahghosting/midnightcord/commit/0afceca69aa26abe215eb7480c2b49d5f72540d5) | Option de silence local pour les messages filtrés laissés visibles et prise en compte des auteurs de débuts de fil. Les bannières indépendantes restent gérées par Discord. |

## Points à valider sur le client

Le [fork Windows x64](https://github.com/Karmahghosting/sunbird/tree/2505a3f48d746749b659148516ddff7226025aca) fournit les fonctions natives supplémentaires. Le ZIP contient les plugins. L’hôte Sunbird doit être compilé séparément. Les essais QuickJS, SQLite et WASM utilisent des comptes fictifs. Ils ne valident ni le démarrage de Discord Rust 2.0.102170 ni le rendu des éléments. Les lignes de salons visibles exigent le SDK du fork, notamment pour MemberCount, VoiceChannelSearch et WaitForSlot.

Après intégration de la [préversion Windows de Sunbird](https://github.com/sunbird-tools/sunbird/commit/8c0f8bf4c0f4344cbe4790bcf64fe4f213938b2a), le contrôle hors ligne de Discord Windows x64 2.0.102170 réussit sur les 184 points examinés. Les 52 points auparavant en échec sont tous reconnus, y compris les favoris, le compteur du composeur et les paramètres. Ce contrôle lit l’exécutable sans démarrer le client.

Les tests du fork couvrent 703 tests unitaires et sept scénarios isolés. Le coordinateur compilé reçoit les API du moteur Windows. Les scénarios GIF vérifient la relecture, l’ordre, la déduplication et la révocation des opérations lors d’un changement de compte. Le scénario Cloud vérifie l’accord, la synchronisation avec le composant WASM et la révocation. Les transports utilisent des données fictives. Il reste à observer les favoris dans le sélecteur après redémarrage et la restauration Cloud dans une vraie session.

### Vérification du lot [`e258d51`](https://github.com/Karmahghosting/midnightcord/commit/e258d5121141894b8e8190e175a33c87ffd1bae2) à [`b338b6e`](https://github.com/Karmahghosting/midnightcord/commit/b338b6e06f86858ea41c49b3f038f560102e1811)

À cette étape, le relevé comptait 70 portages partiels, dont 12 repris dans le lot précédent. Les 58 autres ont été examinés. Les 50 changements de plugins ont chacun leur commit et des tests ciblés. Les limites connues figurent dans les tableaux et la liste ci-dessous.

Le paquet de développement contient 81 composants WASM. Les 3 548 tests Node passent, dont 8 tests optionnels rejoués séparément avec les DLL et fichiers de test locaux. Les 93 tests Rust de 16 composants, le typage strict des 43 fichiers TypeScript modifiés et les 5 tests ciblés du SDK passent. Les scénarios GIF et Cloud utilisent un transport simulé avec le paquet compilé et les numéros de version 2.0.101321 et 2.0.102170. Aucun compte réel n’a servi à ces essais.

### Extension des API Windows du fork

Les huit commits de plugins vont de [BetterFolders](https://github.com/Karmahghosting/midnightcord/commit/70aa7011094c877c4835a16fc65dbfd8430b6014) à [SpotifyActivityToggle](https://github.com/Karmahghosting/midnightcord/commit/4aa0e49f297bf043e81d60526b8a0f906026e6fa). Le [fork Windows](https://github.com/Karmahghosting/sunbird/compare/acaa3810d6...42602211f0) contient cinq commits. Les lecteurs YouTube et TIDAL utilisent la même API.

Le lot suivant étend six des huit modules restés inchangés, ainsi que DynamicIslande et ToastNotifications. À ce stade, CharacterCounter ne recevait pas la longueur du brouillon principal. SuperReactionTweaks ne disposait pas du contrôle des animations simultanées. Les contrôles hors ligne ne permettent pas de conclure à une parité complète.

Le ZIP vérifié contient 81 composants WASM. Les contrôles hors ligne couvrent 3580 tests Node réussis, 16 tests Rust des modules, 22 tests ciblés de Sunbird et le typage strict des huit fichiers TypeScript modifiés. Les essais QuickJS du bundle vérifient les boutons de FriendCodes et Spotify sur un service fictif. Les deux scénarios de favoris GIF et de synchronisation Cloud passent avec les versions simulées 2.0.101321 et 2.0.102170.

### Vérifications en session de test

- Vérifier les changements de compte et les affichages de FriendCodes et ReviewDB. La révocation supprime tous les liens d’ami du compte. Contrôler le refus de publication et de vote après fermeture du panneau.
- Comparer le réglage de visibilité Spotify à celui de Discord. Désactiver le module WASM de filtrage global pendant cet essai. Confirmer que le deuxième compte garde sa préférence.
- Essayer le [lecteur facultatif](https://github.com/Karmahghosting/sunbird/tree/42602211f00024e8aba4df3c2ebf48746b484184/tools/official-player) avec un contenu autorisé à l’intégration. Vérifier la fermeture au changement de compte, le décalage YouTube et la sélection d’une piste et d’un album TIDAL.
- Activer puis désactiver l’animation des dossiers. Contrôler les noms du panneau vocal avant et pendant un partage, puis les exceptions et sourdines des notifications.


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

### Plugins hérités (98)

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
- [ ] WebpackTarball
- [ ] WhitelistedEmojis
- [ ] WigglyText
- [ ] XSOverlay

## Autres portages partiels

Les quatre tableaux précédents détaillent 32 portages partiels. Les 30 autres figurent ci-dessous.

- **BetterFolders** ([`70aa7011`](https://github.com/Karmahghosting/midnightcord/commit/70aa7011094c877c4835a16fc65dbfd8430b6014)) — Animation de la colonne incluse dans les sept réglages synchronisables sur autorisation. Le placement des icônes en haut du dossier et le maintien des icônes des serveurs restent à porter.
- **BetterRoleContext** ([`14fed49`](https://github.com/Karmahghosting/midnightcord/commit/14fed49ab73e521c3a4ae5e7df2bf4166e8a20be)) — Accès depuis le serveur, le menu d’un membre, les réglages et Backpack. Filtrage des rôles et copie des identifiants même sans couleur. L’édition et le clic sur les pastilles de rôle restent dépendants du SDK.
- **BiggerStreamPreview** ([`b7d94e9`](https://github.com/Karmahghosting/midnightcord/commit/b7d94e9947747ff02414335185238fbe28111b9c)) — Menu utilisateur ou salon vocal, choix du partage et demande d’aperçu en 1 280 × 720. Pas de survol direct du stream.
- **CopyEmojiMarkdown** ([`1937316`](https://github.com/Karmahghosting/midnightcord/commit/19373166f4df8039b1add0050a79e21b8d6278ba)) — Sélecteur paginé depuis le menu du serveur actif pour copier le code d’un émoji. Le sélecteur Discord ne fournit pas son propre menu contextuel.
- **DynamicIslande** ([`7452e885`](https://github.com/Karmahghosting/midnightcord/commit/7452e885804d5bea346ed709a8e40dbc54aaddcf)) — Commandes du micro, du son et de sortie. Nombre de participants et cinq noms maximum en vocal ou conférence. Les noms sont masqués pendant le partage. SoundCord et l’arrêt du partage restent à porter.
- **EncryptedMessage** ([module](encrypted-message.mts)) — Cadenas facultatif dans le composeur pour la session locale et protection des messages chiffrés contre la signature WASM. Chiffrement automatique facultatif à l’envoi dans les salons dont la session est ouverte, avec annulation si le texte dépasse 1 400 octets ou si le chiffrement échoue. Le déchiffrement passe par le menu du message. Classic ne chiffre pas non plus les pièces jointes.
- **ExpressionCloner** ([`a5d460a`](https://github.com/Karmahghosting/midnightcord/commit/a5d460aacac043886a1d2f3058cbb5874ccd2b55)) — Sélecteur d’émojis et de stickers depuis un serveur source avec recherche et confirmation vers le serveur courant. Le sélecteur natif ne fournit pas cette action.
- **FastPing** ([`20e5e15`](https://github.com/Karmahghosting/midnightcord/commit/20e5e156156fc39f1e6bed62eeea03ff6b553482)) — Panneau ancré au bouton du composeur, validation de l’identifiant puis insertion unique dans le brouillon. Pas de double-clic dans le champ principal.
- **FavoriteEmojiFirst** ([`dccc061`](https://github.com/Karmahghosting/midnightcord/commit/dccc0615960888027167a0329bbd36c5bbd18de4)) — Alias Unicode et personnalisés en autocomplétion, renommage par identifiant et suppression groupée avec confirmation. Le tri du sélecteur Discord reste indisponible.
- **FriendshipRanks** ([`56454a5`](https://github.com/Karmahghosting/midnightcord/commit/56454a533b1c148dc2844cb8fa1ddeac2007c4af)) — Sept rangs d’amitié avec consultation depuis les menus et le texte du profil Windows. Lecture locale par lots et purge au retrait d’un ami. L’illustration et le clic sur le badge restent à porter.
- **GlobalBadges** ([module](global-badges.mts)) — Consultation depuis le menu de l’auteur ou les réglages, avec recherche par identifiant et actualisation manuelle de l’annuaire. Nombre de badges près du nom dans la liste des membres et les MP après chargement. Les icônes des badges ne sont pas affichées, l’annuaire ne fournissant pas d’image exploitable par le SDK.
- **ImageZoom** ([`d7b34bc`](https://github.com/Karmahghosting/midnightcord/commit/d7b34bc2ab3f45fb68936ca3a3904532df8bf3d0)) — Retrouve l’original vérifié même si le message contient une miniature redimensionnée. Loupe depuis le menu, hors visionneuse native.
- **MemberCount** ([`dc15fd7`](https://github.com/Karmahghosting/midnightcord/commit/dc15fd77ec07c7462ec42d502d5512c80c4bc569)) — Bouton près de la liste des membres, panneau actualisable dans les réglages et Backpack. Total et présence approximatifs du serveur, voix des salons visibles vérifiés. Dans un fil, effectif du fil près du salon actif et dans le panneau, plafonné à 50 comme dans Discord. L’insertion dans la liste et le nombre de membres en ligne du fil restent à porter.
- **MessagePeek** ([`e258d51`](https://github.com/Karmahghosting/midnightcord/commit/e258d5121141894b8e8190e175a33c87ffd1bae2)) — Aperçu ciblé depuis le menu d’un MP ou de son correspondant, avec contrôle du compte et du partage en cours. Pas d’aperçu au survol de la liste.
- **NewGuildSettings** ([`ee26f0e`](https://github.com/Karmahghosting/midnightcord/commit/ee26f0e1d7f12faebab988e73ca9db39883875f7)) — Sur un signal d’admission, vérifie le compte et l’adhésion récente avant d’appliquer les préférences une seule fois. La fenêtre de deux minutes du SDK subsiste. Avec le [fork](https://github.com/Karmahghosting/sunbird/commit/f4deb467c2), la sourdine des notifications mobiles s’applique aussi, activée par défaut comme dans Classic. Les anciens serveurs, options vocales et de visibilité restent à couvrir.
- **NotificationTitle** ([`fe12a6e`](https://github.com/Karmahghosting/midnightcord/commit/fe12a6e0c0d7d125887feab09c61c92f2749556c)) — Sur les bannières Midnightcord avec aperçu, options locales pour afficher le salon, le serveur et le destinataire des réponses vérifiées. Reste à intégrer aux titres de Discord et aux fils.
- **ProfileSets** ([`9ff0ef4`](https://github.com/Karmahghosting/midnightcord/commit/9ff0ef4128dba72fa8b1b3805e0c7e44e2e92783)) — Relecture d’un export Classic et copie individuelle du nom, de la bio, des pronoms et du texte du statut, sans les sauvegarder. Le profil global accepte uniquement l’application directe d’images.
- **QuickReply** ([`26b7a69`](https://github.com/Karmahghosting/midnightcord/commit/26b7a69c1b6992673f86d5c3728fbc0173d7e53c)) — Navigation facultative vers les messages vérifiés avec Ctrl+↑/↓. Les réponses natives exigent les API de brouillon absentes de ce fork. L’édition clavier reste à faire.
- **RelationshipNotifier** ([module](relationship-notifier.mts)) — Sur accord, comparaison des identifiants d’amis et d’invitations à la reconnexion, avec concordance entre READY et cache. Instantané de moins de sept jours, sans noms. Comme dans Classic, les retraits demandés depuis ce client (ami retiré, serveur ou groupe quitté) ne déclenchent pas d’alerte. Le motif d’un départ imposé (exclusion ou bannissement) n’est pas précisé.
- **ReviewDB** ([`5f9c6bb5`](https://github.com/Karmahghosting/midnightcord/commit/5f9c6bb5ac5240db8503d796d8a84e77a4eb6cf9)) — Connexion Discord sur accord pour le panneau actif, avis sur une ligne, modification, vote et retrait du vote. À vérifier avec le service.
- **Signature** ([`9e4a351`](https://github.com/Karmahghosting/midnightcord/commit/9e4a3510caaa09430af79183bb83e15c1ed87031)) — Insertion manuelle ou signature automatique facultative en WASM, commune aux comptes. Respecte la pause, les messages chiffrés et la limite de 2 000 unités UTF-16. Éviter de cumuler les deux versions automatiques.
- **SmartPingFilters** ([`62b7cd9`](https://github.com/Karmahghosting/midnightcord/commit/62b7cd946a6be2145903d196fb2bc4df11ee7449)) — Filtres Midnightcord et demande de silence des mentions privées sur le fork. Les alertes natives des serveurs et le contrôle des badges restent à porter.
- **ToastNotifications** ([`99a0708a`](https://github.com/Karmahghosting/midnightcord/commit/99a0708a746610be84771b6f8d1c75e72c2494b5)) — Niveaux et sourdines du salon, de la catégorie et du serveur dans le cache vérifié. Les exceptions des amis et salons sélectionnés restent prioritaires. Suspension pendant le partage et en mode Streamer Midnightcord.
- **UrlHighlighter** ([`1228f04`](https://github.com/Karmahghosting/midnightcord/commit/1228f04884c7d63d1121c592e288eb48e64e33fc)) — Couleur du texte facultative pour un message composé uniquement d’un lien correspondant. Pour les messages mixtes, le SDK ne sait pas isoler le lien et le domaine reste sous le texte.
- **VoiceChannelSearch** ([`d289e7d`](https://github.com/Karmahghosting/midnightcord/commit/d289e7d5957b30cecb0aa510ffbb168881e5d46e)) — Recherche facultative dans les salons visibles des serveurs récents, avec contrôle des droits à la recherche et au clic. Les effectifs restent limités au serveur actif. Le résultat ouvre le salon sans rejoindre l’appel.
- **VoiceJoinMessages** ([`4a550a3`](https://github.com/Karmahghosting/midnightcord/commit/4a550a3aae6aff345c39978e407e74aa54e54c80)) — Option pour conserver une arrivée pendant cinq minutes, puis l’afficher localement dans le MP ouvert si l’amitié, la présence et les droits sont toujours confirmés. Le drapeau silencieux de Classic manque au SDK.
- **WaitForSlot** ([`8c1b44d`](https://github.com/Karmahghosting/midnightcord/commit/8c1b44daff0df0506b66f32615e1cd401ece904d)) — Annulation dans le menu du salon. L’alerte expire après 15 secondes et revérifie l’accès au clic. Avec le [fork](https://github.com/Karmahghosting/sunbird/commit/76cce56407), l’alerte rejoint le salon, et l’option `autoJoin` s’y connecte sans alerte. Un échec repasse par l’alerte et le lien. Le son et l’interception du clic sur un salon complet restent indisponibles.
- **VoiceButtons** ([module](voice-buttons.mts)) — Accès au MP existant d’un participant depuis son menu. Le menu du salon rejoint permet de couper son propre micro et son. Les boutons sur les lignes des membres et le contrôle audio des autres participants restent à porter.
- **RandomVoice** ([module](random-voice.mts)) — Choix d’un salon vocal accessible du serveur actif selon sa capacité, les places libres et les participants. Ouverture via les réglages, Backpack ou un raccourci facultatif. Avec le [fork](https://github.com/Karmahghosting/sunbird/commit/76cce56407), le salon tiré est rejoint directement, et ouvert en plus sur option comme `autoNavigate`. Sinon le salon s’ouvre comme avant. Les préférences amis, vidéo et stream, la sourdine et la caméra automatiques restent à porter.
- **CustomIdle** ([module](custom-idle/src/plugin.rs)) — Le module Windows peut désactiver le passage automatique en inactif ou définir un délai de 10 à 60 minutes. Les durées de 1 à 9 minutes et la confirmation du retour en ligne restent indisponibles.

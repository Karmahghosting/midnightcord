# Midnightcord pour Sunbird

Ce build compile un plugin pour l’API native de Sunbird. Dans les paramètres Discord, ouvre **Sunbird → Midnightcord** pour utiliser les interrupteurs de chaque module et le catalogue **Plugins Midnightcord**. Le catalogue peut modifier les interrupteurs quand Sunbird autorise cette écriture. Backpack ouvre les outils depuis le composeur et affiche le même catalogue en lecture. Les composants distribués séparément s’activent dans la liste des plugins de Sunbird. Les modules distribués à part se gèrent dans la liste des plugins de Sunbird.

## Modules en test

- **MessageReminders** ajoute des rappels au menu des messages. La suite de bureau vérifie aussi le message affiché dans le cache du compte actif avant de programmer un rappel dans un DM ou un groupe privé. Gère-les dans les réglages Midnightcord ou Backpack et reporte-les d’une heure ou à demain 9 h. Pour une date précise, sélectionne **Choisir une date…**. Le champ natif est disponible avec le SDK qui prend en charge la saisie dans les vues révocables. Sur les autres hôtes, utilise `/midnightcord-rappel-date` dans le même salon. Les rappels sont stockés par compte avec les identifiants du message et son échéance. Ils sont traités quand Sunbird identifie le compte actif. Si le compte n’est pas encore connu au démarrage, ouvre Backpack ou utilise l’action de rappel.
- **SecretGuard** vérifie localement le texte des nouveaux messages avant et après les transformations du composeur. Le dialogue masque les valeurs détectées. Si tu confirmes, tu peux réessayer manuellement le même envoi dans le même salon. Chaque confirmation vaut pour un seul envoi.
- **CopyEmojiMarkdown** copie le code des émojis personnalisés présents dans le texte du message sélectionné, statiques ou animés. **Copier les émojis Unicode** reprend aussi les émojis du message actif, y compris les drapeaux et les séquences composées. L’action écarte les liens, le code et les spoilers.

Ces modules sont désactivés par défaut. Le paquet déclare le droit Sunbird « messages » utilisé par SecretGuard.

Le fichier optionnel *dist/sunbird/Midnightcord-SecretGuardEdits.js* applique la même détection locale au texte des messages modifiés. Il vérifie les modifications JSON et bloque celles qu’il ne peut pas lire, y compris les formulaires multipart. Il nécessite le droit Sunbird `discord-write` pour annuler une modification détectée avant son envoi.

## Profils, messages et apparence

Sur Discord pour Windows, la suite complète les accessoires avec les champs nécessaires du message dans le cache du compte actif. Elle se limite au salon affiché et écarte les messages masqués ou supprimés. Les modules qui se placent dans l’en-tête exigent que le SDK fournisse cet emplacement.

- **CopyUserMention**, **CopyUserURLs** et **ShowID** ajoutent des actions au menu utilisateur. ShowID affiche aussi l’identifiant dans l’onglet principal du profil quand le SDK le fournit.
- **ForceOwnerCrown** identifie le propriétaire du serveur par une couronne sur ses messages, à partir du cache local du compte actif. Son emplacement dépend du rendu natif de l’hôte.
- **MutualGroupDMs** ajoute l’onglet **Groupes en commun** au profil. Son bouton ouvre les groupes de DM partagés visibles dans le cache du compte actif. La copie du lien vérifie à nouveau le groupe.
- **ReviewDB** ouvre les avis publics du profil sélectionné depuis le panneau natif proposé par Sunbird. Après confirmation, ReviewDB reçoit l’identifiant Discord de ce profil. Les avis s’affichent sans enregistrement local. La connexion, la publication, les votes et les réponses restent à porter. [Conditions de ReviewDB](https://github.com/StupidityDB/Legal/blob/master/TERMS_OF_SERVICE.md)
- **Expressions du message** reprend la sélection d’ExpressionCloner. Active le module dans les paramètres, puis ouvre son entrée dans le menu d’un message pour lister les émojis personnalisés visibles, les réactions et les stickers. La vue permet de copier le lien de l’élément ou de l’ouvrir dans le navigateur. Le menu du sélecteur d’expressions et l’import dans un serveur restent à porter.
- **CopyStickerLinks** et **ViewRaw** s’ouvrent depuis le menu d’un message. Le premier donne accès aux stickers visibles. ViewRaw affiche les métadonnées et le texte du message chargé. Les signatures d’URL sont retirées et les secrets détectés sont masqués.
- **Unindent**, **TalkInReverse**, **WriteUpperCase** et **SendTimestamps** traitent le texte au moment de l’envoi. TalkInReverse se contrôle depuis la zone de saisie. `/midnightcord-horodatage` permet aussi de copier un horodatage complet. SecretGuard vérifie le texte initial comme le texte transformé.
- **MessageLogger** ouvre un journal local des modifications et suppressions dans un salon textuel de serveur. Active le module dans les paramètres, sélectionne **Ouvrir le journal des messages** dans les paramètres ou dans Backpack, puis confirme le salon. Le menu d’un message permet de suivre aussi un message déjà visible, d’afficher son historique ou de l’effacer. La vue du salon filtre les modifications et suppressions. Le champ de recherche combine le texte, l’identifiant Discord de l’auteur (`from:ID`), celui du message (`message:ID`) et des dates UTC au format `AAAA-MM-JJ` (`after:` inclut ce jour, `before:` l’exclut, `around:` cherche à moins de 24 heures de minuit). Les différences peuvent être affichées en ligne ou dans deux vues séparées depuis les paramètres. Celui-ci reste en mémoire et s’efface après 30 minutes, au changement de salon ou de compte, ou avec `/midnightcord-journal effacer`. Il vérifie les messages dans le cache du compte actif et masque les textes sensibles détectés. Les options Classic de modification, de suppression et d’exclusion des bots, de ses propres messages ou modifications sont portables. Le journal natif ignore les bots par défaut. Désactive **Ignorer les messages des bots** pour consigner leurs messages visibles dans le salon actif. **Exclusions du journal** permet d’écarter des auteurs, salons, catégories ou serveurs par leur identifiant Discord. Ajoute l’identifiant d’une catégorie aux exclusions de salons pour écarter ses salons. Les listes sont locales et propres au compte. Modifier une liste arrête le journal en cours. Les champs et la recherche depuis la page demandent le SDK qui fournit la saisie dans les vues révocables.
- **MessageLoggerEnhanced** ajoute aux réglages du journal les actions **Enregistrer**, **Ouvrir** et **Effacer** pour l’historique du salon actif. Après confirmation, un instantané des modifications et suppressions affichables reste en clair sur cet appareil dans le stockage de Sunbird. Il est consultable pendant 24 heures et les copies expirées sont purgées au prochain accès vérifié aux historiques du compte. Chaque salon peut conserver une copie. Dans la copie, **Effacer ce message de la copie** retire les lignes de ce seul message après confirmation. **Effacer les messages affichés** retire en une fois l’historique des messages présents sur la page filtrée courante. Si Sunbird fournit le sélecteur d’enregistrement, **Exporter la copie en JSON** enregistre les lignes de l’instantané dans un fichier local en clair au format Midnightcord pour Sunbird. Le fichier exporté reste disponible au-delà de l’expiration de la copie. Le filtre par auteur fonctionne sur les copies qui contiennent l’identifiant vérifié de l’auteur. Active **Repérer les mentions supprimées** pour identifier les mentions directes, `@everyone` et `@here` dans les suppressions vérifiées du salon. Le filtre **Mentions supprimées** s’applique à l’historique actif et aux copies enregistrées. Le tri par date se règle dans les paramètres et depuis le journal, avec le plus récent en premier par défaut. Le journal conserve ce marqueur localement avec l’événement. Dans les réglages de MessageLogger, active **Filtrer par type de pièce jointe ou d’aperçu** pour rechercher `has:attachment`, `has:image`, `has:video` et `has:embed` dans les nouvelles entrées du salon. Le filtre `has:link` trouve les liens HTTP(S) et `www.` dans le texte visible conservé. Le réglage **Événements par page dans le journal** propose 3, 5, 10 ou 20 lignes pour les journaux actifs et sauvegardés. Le journal enregistre uniquement les types vérifiés. Dans le journal actif, tu peux effacer après confirmation les versions d’un message ou les historiques affichés sur la page filtrée. Le suivi continue et les copies enregistrées restent consultables et la recherche par média utilise les types déjà enregistrés. Le menu utilisateur **Historique de cet auteur dans ce salon** applique le filtre à un auteur déjà présent dans le journal actif ou dans la copie consultée. La vue se ferme au changement de salon ou de compte.
- **EventLogs** reprend le journal des mentions directes dans un salon textuel de serveur. Active le module dans les paramètres. Ouvre le journal des mentions depuis les paramètres ou Backpack, puis confirme le salon. Le journal garde l’heure et le lien des mentions en mémoire pendant la session. Les filtres **Nouveaux messages** et **Messages modifiés** distinguent les mentions selon la façon dont elles ont été repérées. Le bouton de copie vérifie que le message est encore disponible dans le salon actif. **Voir l’aperçu** relit le texte du message vérifié à la demande. Les spoilers, liens et données sensibles détectées sont masqués. L’aperçu se ferme au bout de 30 secondes ou en quittant le salon. Sur un SDK qui fournit le sélecteur d’enregistrement, **Exporter les mentions** écrit les heures et les liens encore vérifiés du filtre affiché dans un fichier texte. **Journal de mes exclusions temporaires** suit pendant 30 minutes les exclusions appliquées à ton compte, leurs changements d’échéance et leurs levées dans le serveur actif. Il s’ouvre depuis les réglages ou Backpack et les entrées restent en mémoire pendant la session.
- **MessageFetchTimer** est disponible dans le paquet optionnel *dist/sunbird/Midnightcord-MessageFetchTimer.js*. Active le module dans les paramètres de Sunbird. Son bouton près du composeur affiche à la demande la dernière durée réseau mesurée pour le chargement de l’historique dans le salon actif. La mesure exclut le rendu des messages et les chargements déjà servis par le cache. Avec le SDK qui fournit la durée de transport, elle exclut aussi le traitement des autres modules.
- **NoReplyMention** ajoute **Répondre avec mes règles de mention** au menu d’un message. Active le module dans les réglages Midnightcord et choisis les comptes ou rôles à mentionner ou à exclure. Le menu propose la règle normale et la variante Maj. Il prépare un brouillon natif dans le salon actif. Le bouton Répondre de Discord garde son comportement habituel.
- **QuickReply** sélectionne une réponse native à un message récent du salon affiché avec **Ctrl+↑/↓**, sur un SDK Windows qui fournit les brouillons de réponse et les raccourcis natifs. Active-le dans les réglages Midnightcord pour choisir la mention et le filtre des auteurs bloqués ou ignorés. L’édition par raccourci et le défilement vers le message restent à porter.
- **MessageLatency** affiche le délai estimé dans l’en-tête quand Discord fournit un nonce exploitable. Les sauvegardes incluent le seuil en secondes et l’option de détection des anciens clients Android. Le SDK Sunbird candidat permet de restaurer le seuil numérique en cours de session. **ReplyTimestamp** ajoute l’heure du message cité à l’en-tête de la réponse quand l’original est en cache.
- **QuickCSS** copie la feuille enregistrée depuis Backpack. **Importer une feuille QuickCSS** dans les paramètres Midnightcord ou Backpack ouvre le fichier avec le sélecteur natif disponible. `/midnightcord-quickcss` reste disponible. L’import nécessite l’API `themes.setQuickCss`, qui applique la feuille au-dessus du thème de base après confirmation.
- **ThemeLibrary** liste les thèmes installés dans les réglages Midnightcord et Backpack. Le **Catalogue de thèmes Equicord** permet de parcourir et de rechercher les thèmes et extraits publics, puis d’enregistrer le fichier CSS choisi via le sélecteur. L’activation d’un thème installé reste une action distincte. [Catalogue Equicord](https://themes.equicord.org/)
- **ClearURLs** retire les paramètres de suivi courants avant l’envoi à partir d’une liste locale. Les blocs de code et les liens authentifiés restent intacts.
- **ToneIndicators** explique les marqueurs comme `/srs` et `/j` sous le message, avec un préfixe et des définitions personnalisables.
- **ViewIcons** ouvre ou copie l’avatar global de l’auteur depuis le menu de son message. La suite de bureau ajoute les menus des images du profil et du serveur et l’icône du groupe privé à partir du cache. Les menus proposent aussi la bannière et l’avatar propre au serveur quand ils sont disponibles. Une option ajoute les actions Copier et Enregistrer à la visionneuse native d’avatars si Sunbird la prend en charge.
- **WordBomb** ouvre une recherche de mots français depuis les réglages Midnightcord ou Backpack. Saisis la syllabe, puis copie un mot proposé pour suivre les lettres restantes. La vue propose aussi d’écarter un mot ou de renouveler les suggestions. Tu peux utiliser le dictionnaire inclus ou importer un fichier texte UTF-8 ou JSON pour la session. [Source du dictionnaire français](https://github.com/words/an-array-of-french-words/tree/24a6b29562cd0f8c4090262dbe303413f68aafe9)
- **MoreCommands** propose **Ouvrir les outils locaux** depuis les réglages Midnightcord ou Backpack avec la saisie native. Le catalogue réunit onze outils, dont le tirage au sort, le comptage de mots, le morse et `echo`. Le compte à rebours de 1 à 10 secondes s’affiche en notifications locales et peut s’annuler. `/midnightcord-outils` et `/midnightcord-compte-a-rebours` restent disponibles.
- **FontLoader** utilise les polices installées pour le texte de Discord et les blocs de code lorsque Sunbird prend en charge les polices natives.
- **TextReplace** propose **Gérer les règles de remplacement** dans les réglages et Backpack avec la saisie native. Tu peux ajouter, modifier ou supprimer les règles littérales et les expressions régulières compatibles RE2. Les champs JSON `stringRules` et `regexRules` restent disponibles pour les valeurs longues ou multilignes. Les règles locales s’appliquent dans leur ordre, d’abord les règles littérales, puis les expressions régulières. Le code, les liens et les mentions sont préservés. `/midnightcord-restaurer` permet d’importer les deux listes depuis un export JSON Classic après confirmation. **Copier mes réglages** les inclut dans l’export local. La synchronisation Cloud directe transmet aussi les deux listes dans le format Classic, avec les mêmes vérifications de conflit que pour les autres réglages.
- **Signature** reprend le texte, le préfixe, l’état de départ et la visibilité du bouton de Classic. Le bouton du composeur ou `/midnightcord-signature` met la signature en pause pour la session.
- **PinIcon** ajoute une épingle aux messages signalés comme épinglés par le client.
- **CustomCommands** ouvre **Gérer mes modèles** dans les réglages Midnightcord ou Backpack avec la saisie native. Tu peux y créer, modifier, renommer et supprimer les modèles du compte. Le sélecteur de fichiers natif permet aussi de reprendre les modèles d’un export JSON Classic. La suppression et le remplacement demandent une confirmation. Pour utiliser un modèle dans le composeur, saisis `/mc-tag-<nom>` ou `/midnightcord-tags send`. L’option `ephemeral` affiche le résultat à toi seul. `/midnightcord-tags importer` reste disponible.
- **ClientDiagnostics** affiche à la demande les interfaces Sunbird et les modules du paquet Midnightcord, avec leur état d’activation lorsqu’un interrupteur est disponible. La vérification des thèmes et des polices utilise les déclarations de l’hôte.
- **Notes de version** ouvre les nouveautés au premier démarrage qui suit une mise à jour du paquet. Backpack permet aussi de consulter la version installée et la v1.32.4. La lecture des notes publiées sur GitHub utilise l’API native `fetchBytes`.
- **ReportServer** ajoute **Aide au signalement d’un serveur** au menu du serveur. L’action permet de copier son identifiant ou d’ouvrir les instructions de signalement. [Guide officiel Discord](https://discord.com/safety/360044103651-reporting-abusive-behavior-to-discord)
- **AnonymiseFileNames** crée une copie locale d’un fichier de 8 Mio maximum sous un nom aléatoire, fixe, horodaté ou formaté, avec le préfixe `SPOILER_` en option. Avec le sélecteur natif compatible, ouvre **Choisir un fichier à anonymiser…** dans les réglages ou Backpack, puis enregistre la copie avant de la joindre. `/midnightcord-anonymiser-fichier` reste disponible. Les réglages sont portables entre Classic et la suite de bureau.
- **FixFileExtensions** enregistre une copie locale avec l’extension attendue lorsque la signature du fichier la confirme. Choisis **Corriger un fichier local** dans les réglages ou Backpack avec le sélecteur natif compatible. Le fichier peut peser jusqu’à 8 Mio. Le module conserve le contenu et le nom de base. Tu peux joindre la copie depuis le composeur. `/midnightcord-corriger-extension` reste disponible.
- **ImageFilename** affiche les noms des images visibles et les adresses des GIF depuis le menu des messages. Les adresses sont affichées sans leurs paramètres.
- **UncompressedImages** ouvre à la demande l’image jointe originale depuis le menu d’un message. Les miniatures restent dans la conversation et les pièces jointes masquées sont exclues.
- **UnsuppressEmbeds** est disponible dans le paquet optionnel *dist/sunbird/Midnightcord-UnsuppressEmbeds.js*. Le SDK Windows x64 doit pouvoir envoyer la modification au nom du compte actif vérifié. Active le module dans les paramètres de Sunbird pour masquer ou réafficher les aperçus de tes messages depuis leur menu. L’action de modération peut aussi être activée séparément. Elle demande confirmation avant la modification et Discord exige l’autorisation Gérer les messages. [Modification des messages et de leurs drapeaux](https://docs.discord.com/developers/resources/message#edit-message)
- **ImageLink** affiche sous un message composé d’un seul lien vers une image intégrée l’adresse sans ses paramètres. Le menu du message permet de la copier.
- **BetterGifAltText** affiche sous les GIF visibles les libellés lisibles qu’il peut déduire du cache, en préservant les descriptions renseignées et les spoilers.
- **Ingtoninator** ajoute sa terminaison à un mot à l’envoi. Le bouton du composeur met le module en pause si l’option d’affichage du bouton est activée.
- **MidnightcordHelper** préserve les puces en texte à l’envoi lorsque l’option correspondante est activée.
- **GoogleThat** propose **Préparer un lien de recherche** dans les réglages Midnightcord et Backpack quand le SDK fournit la saisie native. Saisis ta recherche, vérifie le lien et copie-le. Le module reprend les dix moteurs prédéfinis et les quatre formats. La commande `/midnightcord-googlethat` reste accessible.
- **PolishWording** rétablit les apostrophes de contractions anglaises à l’envoi, avec des options pour les développer et ajuster les majuscules et la ponctuation. Tu peux mettre la mise en forme en pause et renseigner les mots à laisser en minuscules en début de phrase. Le code et les liens reconnus sont préservés.
- **NoPendingCount** masque indépendamment les compteurs des demandes d’amis et de messages. Les demandes restent accessibles. Le compteur des offres Nitro nécessite une autre API.
- **HideChatButtons** regroupe les boutons Midnightcord du composeur derrière une icône œil. Backpack reste accessible directement, et le module propose d’afficher les boutons par défaut ou de colorer l’icône en rouge lorsqu’ils sont affichés.
- **DisableCallIdle** désactive le raccrochage automatique d’un appel privé en solo ainsi que le déplacement et la déconnexion pour inactivité en vocal de serveur, lorsque Sunbird expose le contrôle natif.
- **Declutter** propose trois options sur bureau pour masquer le bouton Cadeau dans le composeur ainsi que Nitro, Boutique et Quêtes dans la liste des messages privés.
- **SaveThem** garde jusqu’à 32 notes locales par compte depuis le profil natif ou la commande `/midnightcord-contacts`. Ce port sauvegarde la note et l’identifiant Discord du contact.
- **SecureBookmarks** enregistre des messages dans un coffre chiffré par compte sur la variante Windows avec bibliothèque native. Crée, ouvre ou verrouille le coffre avec **Gérer le coffre des favoris chiffrés** dans les paramètres Midnightcord. Pour l’ouvrir, sélectionne un fichier texte local contenant le mot de passe. Sur les hôtes dépourvus de sélecteur de fichiers, la commande `/midnightcord-favoris` reste disponible. Choisis ensuite la durée dans le menu d’un message. Backpack affiche les échéances et permet de copier le texte ou, lorsqu’il est disponible, d’ouvrir ou de copier le lien du message. L’aperçu dans l’application exige la capacité Sunbird `ui.openRevocablePage`, qui permet de le fermer au verrouillage même sous un autre dialogue.
- **EncryptedMessage** utilise le format Classic sur la variante Windows avec la bibliothèque native à jour. Depuis le salon voulu, ouvre une session depuis les paramètres Midnightcord et sélectionne un fichier texte local contenant le mot de passe. La session dure dix minutes dans ce salon. **Composer un message chiffré** dans les réglages ou Backpack ouvre la saisie native sur une ligne. Pour plusieurs lignes, utilise **Chiffrer un fichier texte pour le salon actif**. Copie le résultat chiffré, puis colle-le dans le composeur Discord. La commande locale `/midnightcord-message-secret` reste disponible sur les hôtes dépourvus de sélecteur natif. Le menu d’un message compatible ouvre un aperçu qui se ferme au bout de 30 secondes, à la fermeture de la session ou au changement de compte. Le chiffrement à l’envoi et le chiffrement des pièces jointes Discord restent à porter.
- **RealtimeTimestamps** affiche l’heure précise à côté de l’horodatage Discord avec les quatre formats d’origine, dont ceux avec millisecondes.
- **CustomTimestamps** ajoute dans l’en-tête du message une date au format choisi. Les modes calendrier et relatif sont aussi disponibles.
- **ShowBadgesInChat** affiche les libellés des badges de profil Discord publics fournis par le cache de Sunbird dans l’en-tête du message.
- **ShowMeYourName** affiche les noms de l’auteur depuis le menu du message. Le surnom du serveur apparaît si le client l’a mis en cache et peut l’afficher dans une vue liée au compte actif. Le format, le séparateur, le suffixe des bots et le masquage des doublons sont portables.
- **MessageColors** affiche sous le message un aperçu de sa première couleur visible en HEX, RGB, RGBA ou HSL.
- **MarkdownTables** ouvre un tableau aligné depuis le menu du message, avec une option pour consulter le Markdown brut.
- **ShikiCodeblocks** ouvre les blocs de code complets depuis le menu du message dans le lecteur coloré de Sunbird. Avec Unindent, l’aperçu retire l’indentation commune et permet de copier aussi le code original.
- **MessageLinkTooltip** ouvre un aperçu local d’un message cité ou transféré déjà présent dans le cache. Les spoilers restent masqués.
- **WhoReacted** ouvre la liste des personnes qui ont réagi depuis le menu d’un message. Sélectionne une réaction pour afficher jusqu’à cinq comptes et leurs avatars. Ce module nécessite le SDK Windows qui fournit la lecture des réactions et les images natives. La consultation se fait avec la session vérifiée du compte actif. [API des réactions Discord](https://docs.discord.com/developers/resources/message#get-reactions)
- **MessageLinkEmbeds** affiche jusqu’à deux extraits sous les liens qui renvoient à des messages déjà en cache dans le salon textuel actif. Active **Aperçus des liens de messages** dans les réglages de la suite bureau. Le module ignore les spoilers, les extraits qui contiennent des liens et les secrets détectés. Il n’effectue aucune requête réseau.
- **ServerSearch** ajoute **Rechercher un serveur** à la liste des serveurs, aux réglages de la suite bureau et à Backpack. Cherche un nom ou un identifiant dans le cache du compte actif. Quand tu choisis un résultat, Windows l’ouvre avec l’application enregistrée pour les liens Discord.
- **LastActive** ajoute **Aller à mon dernier message en cache** au menu du salon actif et **Aller à son dernier message en cache** au menu d’un utilisateur. Le module cherche parmi les 128 derniers messages conservés en cache dans ce salon. Il ouvre le résultat avec l’application enregistrée pour les liens Discord.
- **BetterBlockedUsers** ajoute **Rechercher dans les utilisateurs bloqués** aux réglages Midnightcord et à Backpack. Saisis un nom ou un identifiant pour rechercher dans le cache du compte actif. Ouvre un résultat pour copier son nom ou son identifiant après vérification.
- **BetterInvites** ouvre les détails d’une invitation Discord depuis le menu d’un message. Sélectionne le lien à consulter pour afficher le serveur, son salon, l’auteur, l’expiration et les effectifs disponibles. Le SDK effectue la consultation avec la session du compte actif vérifié. La consultation n’entraîne aucune adhésion au serveur. [API des invitations Discord](https://docs.discord.com/developers/resources/invite#get-invite)
- **ClickableRoles** ajoute **Membres par rôle** au menu utilisateur. Choisis l’un des rôles attribués au membre pour voir jusqu’à 20 personnes du serveur actif dont l’attribution figure dans le cache. La vue dépend des données disponibles sur cet appareil.
- **BetterRoleDot** ajoute **Couleurs des rôles du membre** au menu utilisateur du serveur actif. Les couleurs affichées sont celles des rôles attribués à ce membre et vérifiés dans le cache du compte actif. La copie revérifie l’attribution et la couleur. L’apparence des pastilles de rôle suit Discord.
- **BetterRoleContext** ajoute **Couleurs et icônes de rôles** au menu du serveur actif. Choisis un rôle pour copier sa couleur HEX ou afficher son icône. Le SDK lit les rôles après le clic avec le compte actif vérifié. L’édition d’un rôle, la liste de ses membres et le menu depuis une pastille de rôle restent à porter.
- **BiggerStreamPreview** affiche un aperçu de 512 × 288 pixels depuis **Agrandir l’aperçu du partage** dans le menu utilisateur. Le module attend d’observer la présence du compte actif et le partage de l’utilisateur choisi dans le même salon vocal affiché. Il demande l’image après le clic et ferme l’aperçu quand le partage s’arrête ou que le compte quitte l’appel. L’aperçu au survol et l’action depuis le menu du partage restent à porter.
- **BetterSessions** ouvre **Appareils et sessions** dans les réglages Midnightcord et Backpack. Le compte actif peut consulter ses appareils et leur donner un nom enregistré sur ce poste. Active la vérification en arrière-plan pour recevoir un avis quand une nouvelle session apparaît. Le premier relevé établit la liste actuelle. La consultation utilise le SDK Windows qui vérifie le compte avant sa requête.
- **FriendshipRanks** ajoute **Rang d’amitié** au menu utilisateur. Le module calcule les sept rangs de Classic à partir de la date d’amitié présente dans le cache du compte actif. Le badge dans les messages et sur le profil reste à porter.
- **FriendsSince** ajoute **Date d’amitié** au menu utilisateur. Le module affiche la date de la relation quand Discord l’a fournie dans le cache du compte actif.
- **ShowConnections** ouvre **Afficher les comptes liés** dans le menu utilisateur. L’action consulte le profil public sélectionné avec le compte actif et permet de copier le nom affiché d’un compte lié.
- **IRememberYou** conserve jusqu’à 200 fiches locales par compte pour les contacts que tu as mentionnés ou auxquels tu as répondu. Ouvre **Contacts mentionnés et réponses** dans les réglages ou Backpack pour consulter ou effacer cet historique. Le module enregistre les identifiants et le contexte, sans copier le contenu des messages.
- **SongLink** ajoute une action au menu des messages pour retrouver un morceau sur d’autres plateformes. Vérifie le morceau proposé dans le menu du message, puis confirme l’ouverture de sa page publique Songlink dans le navigateur.
- **Streaks** ajoute le nombre de jours consécutifs d’échanges réciproques à l’en-tête des messages récents du contact dans le DM ouvert si le SDK prend ce placement en charge. Active **Séries locales de messages privés** dans les réglages Midnightcord. Le compteur utilise au plus 256 messages disponibles dans le cache du compte actif et des journées UTC.
- **Ghosted** repère les conversations privées dont le dernier message vient d’un autre participant. Active **Messages privés sans réponse** dans les réglages Midnightcord. Le compteur sous Accueil et Backpack ouvrent la liste locale. Dans celle-ci, copie le lien d’une conversation ou ignore-la jusqu’au prochain message. Les exclusions par identifiant restent sur cet appareil.
- **FavoriteGifSearch** recherche dans les favoris du compte actif. Active **Rechercher dans les GIF favoris** dans les réglages Midnightcord, puis ouvre **Parcourir mes GIF favoris** dans les réglages ou Backpack. La recherche sans commande exige la lecture des favoris et la saisie native du SDK. La commande locale `/midnightcord-chercher-gif` reste disponible. Les résultats proposent de copier le lien ou d’ouvrir l’aperçu public disponible. Le mode URL, chemin ou hôte et chemin est inclus dans les réglages portables.
- **JumpTo** utilise la recherche Discord à la demande dans le salon actif d’un serveur. Le menu d’un message permet de retrouver le lien du premier ou dernier message indexé de son auteur. Le menu du salon actif propose aussi le lien du dernier message, y compris dans les messages privés. Le résultat s’affiche avant la copie.
- **CompactMode** regroupe les boutons de Midnightcord derrière **Ouvrir les actions regroupées** dans Backpack, avec un réglage pour réafficher les boutons séparément.
- **StealthMode** masque les boutons Midnightcord, Backpack compris. Le raccourci Ctrl+Maj+H ou le réglage **Mode discret Midnightcord** réaffiche les boutons. Les commandes et les modules restent actifs.
- **ZipPreview** affiche la liste des fichiers d’une archive ZIP et leurs tailles sans l’extraire. Ouvre **Ouvrir une archive ZIP** depuis les réglages Midnightcord ou Backpack. Le menu d’un message peut aussi ouvrir l’aperçu d’une archive jointe si le SDK prend en charge les téléchargements bornés depuis le CDN Discord. Les actions natives acceptent jusqu’à 8 Mio. La commande locale `/midnightcord-zip` accepte jusqu’à 16 Mio.
- **GuildPickerDumper** exporte les émojis non restreints ou les stickers disponibles du serveur actif. Choisis l’export dans le menu du serveur et confirme la lecture des médias sur Discord avant de choisir où enregistrer le ZIP. L’export accepte jusqu’à 120 expressions et 8 Mio par archive. [Émojis Discord](https://docs.discord.com/developers/resources/emoji#list-guild-emojis) · [Stickers Discord](https://docs.discord.com/developers/resources/sticker#list-guild-stickers)
- **AutoZipper** ouvre **Préparer une archive ZIP** depuis les réglages ou Backpack avec le sélecteur natif compatible. Choisis jusqu’à trois fichiers et 8 Mio au total. Le mode **Extensions configurées** applique ta liste Classic. Enregistre le ZIP dans le sélecteur Windows, puis joins-le si tu veux l’envoyer. `/midnightcord-zipper` reste disponible.
- **CopyFileContents** ouvre **Prévisualiser un fichier texte local** dans les réglages et Backpack avec le sélecteur natif compatible. Le texte UTF-8 peut faire jusqu’à 24 Kio. La vue permet de le copier sur demande. Le menu d’un message propose aussi cette action pour les pièces jointes visibles si le SDK fournit leur téléchargement. `/midnightcord-copier-fichier` reste disponible.
- **VoiceDownload** propose **Enregistrer le message vocal** dans le menu d’un vocal Ogg ou Opus de 8 Mio maximum si le SDK fournit le téléchargement borné et le sélecteur d’enregistrement. L’ouverture dans le navigateur reste accessible depuis le menu.
- **RichMagnetLinks** affiche le nom des liens magnet visibles et permet leur copie depuis le menu du message.
- **ReverseImageSearch** propose une recherche inversée depuis le menu d’une image externe visible. Choisis le moteur avant de lui transmettre l’adresse.
- **RevealAllSpoilers** affiche les spoilers texte du message sélectionné dans une vue locale accessible depuis son menu.
- **MoreUserTags** affiche un libellé personnalisé pour les messages envoyés par webhook, avec un réglage pour les annonces suivies.
- **ShowTimeoutDuration** affiche la fin du timeout fournie avec le message, dans son en-tête ou dans son menu.
- **DeArrow** compare le titre YouTube original au titre communautaire depuis le menu d’un message. DeArrow reçoit uniquement l’identifiant sélectionné.
- **SpotifyCrack** propose deux réglages indépendants selon les capacités Sunbird. Tu peux conserver l’activité Spotify pendant l’inactivité si elle est visible dans Discord, ou poursuivre la lecture quand tu parles pendant un appel vocal.
- **Abbreviation** développe les abréviations par mot ou pour le message entier. **Gérer les abréviations** dans les réglages Midnightcord ou Backpack permet d’ajouter et de retirer des raccourcis quand le SDK fournit des champs de saisie natifs et des réglages texte modifiables. La commande locale `/midnightcord-abreviations` reste disponible.
- **CommandPalette** ajoute **Ouvrir la palette de commandes** dans les réglages Midnightcord et dans Backpack. **Ctrl+Maj+P** ouvre la recherche quand le SDK fournit la saisie et les raccourcis natifs. Recherche les actions Midnightcord disponibles, dont les modules, la recherche de serveurs, le Cloud, Teams GIF, les thèmes et la calculatrice. Les actions ouvrent leurs vues habituelles. Le raccourci peut être désactivé dans les réglages. La calculatrice locale reste accessible séparément.

### Contrôles de lecture sous Windows

MusicControls affiche le titre, l’artiste, l’album et la progression publiés par le lecteur choisi dans Backpack. Les boutons natifs permettent de lancer, mettre en pause ou changer de morceau quand le lecteur les expose. Le réglage Classic du bouton Précédent peut revenir au début du morceau si la position dépasse trois secondes et que le lecteur autorise le déplacement.

Compile la bibliothèque depuis une invite Rust x64 avec les outils MSVC et publie le fichier à une adresse HTTPS. Le bundle vérifie l’empreinte de la bibliothèque avant son chargement. Ajoute aussi les options Cloud de ton build habituel pour garder les deux fonctions dans la même suite de bureau.

    .\integrations\sunbird\native-media\build.ps1 -OutputDirectory .\dist\sunbird\native
    corepack pnpm buildSunbird --native-media-library-url "https://ton-hebergement.example/Midnightcord-Media-x64.dll"

Active **Contrôles de lecture** et les options Spotify ou TIDAL que tu utilises, puis choisis le lecteur Windows dans Backpack. Le choix reste limité à la session du compte actif. La bibliothèque s’appuie sur les contrôles multimédias locaux de l’OS. [Contrôles multimédias Windows](https://learn.microsoft.com/en-us/uwp/api/windows.media.control.globalsystemmediatransportcontrolssession?view=winrt-26100)

Avec un SDK qui fournit les requêtes HTTPS bornées avec identification du client, active **Paroles Spotify via LRCLIB** ou **Paroles TIDAL via LRCLIB**, puis choisis **Paroles** sur le lecteur. Tu peux autoriser une recherche ou les morceaux suivants jusqu’à la fin de la session sur ce lecteur. LRCLIB reçoit le titre, l’artiste, l’album et la durée disponibles. Les paroles synchronisées suivent la lecture, gardent le décalage Classic de −2500 à +2500 ms et s’affichent avant ou après l’artiste. Le réglage et les paroles s’utilisent indépendamment du Cloud. [API LRCLIB](https://lrclib.net/docs)

### Étiquettes et fuseaux horaires

**FriendTags** permet de ranger les contacts dans des étiquettes depuis le menu utilisateur. **Gérer les étiquettes de contacts**, dans les réglages Midnightcord ou Backpack, permet de créer, renommer et supprimer des étiquettes, de modifier les contacts d’une liste et de rechercher par étiquette. Les fonctions de saisie nécessitent un SDK qui fournit des pages révocables avec champs natifs. Les étiquettes sont locales et séparées par compte. `/midnightcord-etiquettes` reste disponible.

**Timezones** permet d’attribuer un fuseau IANA depuis le menu utilisateur et d’afficher l’heure locale de l’auteur à la date d’envoi d’un message. Les associations restent locales, séparées par compte.

### Midnightcord AI

Le panneau s’ouvre depuis les paramètres Midnightcord ou Backpack avec le SDK Windows qui fournit `fetchLoopback` et les pages révocables. Démarre le compagnon avec `corepack pnpm exec tsx integrations/sunbird/ai-companion.mjs --provider ollama --model NOM_DU_MODÈLE`, puis saisis le code affiché dans le terminal via **Ouvrir Midnightcord AI**. Sur un SDK sans champ révocable, utilise `/midnightcord-ai connecter`. Pour Groq, OpenAI, NanoGPT, Mistral ou un fournisseur personnalisé, configure `MIDNIGHTCORD_AI_API_KEY` dans le terminal du compagnon. Le mode personnalisé prend aussi `--base-url` avec l’URL HTTPS de base de l’API compatible OpenAI. Le choix du modèle et la configuration du fournisseur déterminent où le calcul a lieu.

Le fournisseur reçoit le texte que tu saisis ou confirmes dans le menu d’un message ainsi que l’historique de cette conversation. La conservation de l’historique sur l’appareil est facultative et séparée par compte, salon et fournisseur. Le réglage de créativité peut suivre la sauvegarde Cloud. Les réponses se consultent et se copient dans le panneau Midnightcord AI.

### Traduction de messages

Après avoir connecté le compagnon Ollama depuis les paramètres, active **Traduire un message avec le compagnon Ollama**, puis choisis **Traduire le message** dans le menu d’un message. Sélectionne la langue et confirme l’envoi du texte affiché au modèle Ollama configuré. Le résultat s’ouvre dans une vue privée et peut être copié. La traduction automatique reste à porter. Pour une inférence hors ligne, utilise un modèle installé avec le mode local d’Ollama. [Configurer le mode local Ollama](https://docs.ollama.com/faq#how-do-i-disable-ollama-s-cloud-features)

### Alertes par mention ou DM

**PingNotifications** affiche des notifications locales pour les mentions directes, les DM individuels et les DM de groupe vérifiés dans le cache du compte actif. Règle séparément les mentions, les DM et le salon déjà ouvert. Les alertes affichent un libellé générique.

Le SDK actuel ne fournit pas les sourdines de tous les salons ni le statut Ne pas déranger. Le réglage **Exiger la vérification des sourdines et du statut Discord** suspend donc ces alertes tant que tu ne choisis pas de le désactiver. Les messages silencieux et les fils explicitement en sourdine dans le cache restent exclus.

### Alertes par mot-clé

Active **KeywordNotify** dans les réglages Midnightcord. Avec la saisie native du SDK candidat, ouvre **Gérer les règles de mots-clés** depuis les réglages ou Backpack pour créer, modifier et supprimer des règles. Tu peux aussi saisir ou importer un tableau dans **Règles de mots-clés au format JSON**. Par exemple, `[{"regex":"livraison|colis","ignoreCase":true,"ignoreBots":true}]` détecte ces deux mots dans les nouveaux messages visibles. Les listes `whitelist` et `blacklist` acceptent des identifiants Discord de salons, de serveurs ou d’utilisateurs au format texte. Pour utiliser des règles de Classic, copie leur tableau JSON dans ce champ. Le moteur rejette les références arrière et les assertions de contexte.

Ouvre l’historique des alertes depuis Backpack ou une notification pour consulter le texte disponible et copier le lien du message. Les notifications ne montrent aucun extrait. Les règles et l’historique restent sur cet appareil.

### OCR hors ligne

Active **LocalOCR** dans les réglages Midnightcord. Lance le compagnon depuis le dépôt pour utiliser les modèles français et anglais déjà fournis par la compilation bureau.

    node --import tsx integrations/sunbird/ocr-companion.mjs

Choisis **Lire le texte d’un PNG** dans les réglages Midnightcord ou Backpack si le SDK fournit un sélecteur de fichiers natif. Avec le téléchargement CDN borné, **Extraire le texte de l’image PNG** est aussi disponible dans le menu d’un message qui contient une image PNG visible. Saisis le code du compagnon, sélectionne la langue, puis lance la lecture du PNG de 4 Mio et 12 mégapixels maximum. Le texte reste dans la fenêtre jusqu’à ce que tu le copies. La commande locale `/midnightcord-ocr` reste disponible. Le compagnon écoute sur `127.0.0.1:43920` et expire au bout de 30 minutes.

### Optimisation d’images

Active **ImageOptimizer** dans les réglages Midnightcord et démarre le compagnon avec un dossier de destination existant. Il utilise un navigateur Chromium sans fenêtre et travaille sur cet appareil.

    node --import tsx integrations/sunbird/image-optimizer-companion.mjs "<dossier-de-sortie>"

Choisis **Optimiser une image locale** dans les réglages Midnightcord ou Backpack avec un sélecteur natif compatible. Depuis un message, **Optimiser une copie de l’image** lit la pièce jointe visible que tu choisis si le SDK fournit le téléchargement CDN borné. Les entrées natives acceptent 8 Mio. La commande locale **/midnightcord-optimiser-image** reste disponible et accepte jusqu’à 20 Mio. Saisis le code temporaire du compagnon, puis règle la taille, le format PNG, JPEG ou WebP, la qualité et le fond JPEG. Le dialogue affiche les dimensions et le poids de la copie avant l’enregistrement. Sous Windows, le SDK Sunbird candidat permet de choisir la destination dans un dialogue natif pour les copies allant jusqu’à 8 Mio. Tu peux joindre la copie depuis le composeur après l’avoir enregistrée. Le compagnon écoute sur 127.0.0.1:43921 pendant 30 minutes.

Le fichier doit être statique et respecter les limites de 20 Mio et 16 mégapixels. La taille de sortie est limitée à 4 096 px sur le côté le plus long.

### Conversion en GIF

Active **GifConvertor** dans les réglages Midnightcord, puis démarre le compagnon. Avec Sunbird stable, indique un dossier de sortie existant. Le SDK candidat propose aussi le sélecteur d’enregistrement Windows.

    node --import tsx integrations/sunbird/gif-convertor-companion.mjs "<dossier-de-sortie>"

Choisis **Convertir un fichier local en GIF** dans les réglages ou Backpack si le SDK prend en charge la saisie et le sélecteur natifs. Avec le téléchargement CDN borné, **Convertir une pièce jointe en GIF** apparaît aussi dans le menu d’un message qui contient un fichier compatible. Saisis le code temporaire du compagnon pour lancer la conversion. La commande locale **/midnightcord-convertir-gif** reste disponible. La conversion accepte les images PNG, JPEG ou WebP statiques et les vidéos MP4 ou WebM de 15 secondes maximum. Le résultat conserve la durée de lecture à environ 10 images par seconde pour une vidéo, jusqu’à 320 px sur son plus grand côté. Une image statique peut atteindre 512 px. Le fichier d’origine et la copie GIF sont limités à 8 Mio. Vérifie l’aperçu avant d’enregistrer la copie, que tu peux ensuite joindre dans le composeur. Le sélecteur natif qui fournit le nom propose un fichier terminé par `-converti.gif`. Le compagnon tourne sans fenêtre sur 127.0.0.1:43922 pendant 30 minutes.

### PetPet

Active **PetPet** dans les réglages de la suite de bureau Sunbird, puis démarre le compagnon local.

    node --import tsx integrations/sunbird/petpet-companion.mjs

Choisis **Animer une image locale** dans les réglages Midnightcord ou Backpack si le SDK prend en charge la saisie et les sélecteurs natifs. Saisis le code temporaire du compagnon, puis choisis une image locale PNG, JPEG ou WebP de 4 Mio maximum. La commande locale **/petpet** reste disponible. Le GIF utilise les dix images originales de la main, avec une taille de 128 px et un délai de 20 ms par défaut. Tu peux modifier ces deux valeurs. Le compagnon tourne hors ligne côté rendu et le sélecteur Sunbird permet d’enregistrer le GIF sur Windows. [Crédits des images](./petpet-frames/ATTRIBUTION.md)

### Citations

Active **Quoter** dans les réglages de la suite de bureau Sunbird, puis démarre le compagnon local.

    node --import tsx integrations/sunbird/quoter-companion.mjs

Associe le code du compagnon avec **/midnightcord-quoter-local**. Le menu d’un message affiche l’aperçu du texte et du crédit, puis propose un PNG ou un GIF de 1200 × 600. L’option **Portrait de citation en noir et blanc** règle le portrait. Les textes sensibles et les spoilers sont filtrés avant le rendu et le compagnon traite l’image sur cet appareil.

## Compilation et tests

Compiler et vérifier depuis la racine du dépôt.

    corepack pnpm buildSunbird
    corepack pnpm test:sunbird

Pour compiler en plus tous les composants Rust dans *dist/sunbird*, rends Cargo et wasm-tools accessibles dans le PATH, installe la cible **wasm32-unknown-unknown**, puis lance la compilation complète.

    rustup target add wasm32-unknown-unknown
    corepack pnpm buildSunbird --wasm

La commande valide les composants WASM avant de les copier dans *dist/sunbird*. Pour exécuter les tests de logique Rust sur ta machine, utilise la commande suivante.

    cargo test --manifest-path integrations/sunbird/Cargo.toml --locked --workspace

**SendTimestamps** retrouve son sélecteur dans le composeur après activation de `Midnightcord-TimestampPicker.wasm` dans Sunbird. Renseigne la date et l’heure locales au format AAAA-MM-JJ HH:MM, choisis un des dix formats et confirme l’insertion au curseur après avoir vérifié l’aperçu. [Formats Discord](https://docs.discord.com/developers/reference#message-formatting)

**VoiceChatDoubleClick** utilise une version de Sunbird qui expose le contrôle des demandes de connexion vocale. [Compatibilité du composant](./voice-chat-double-click/README.md)

Le fichier produit est *dist/sunbird/Midnightcord.js*. Il s’importe comme fichier de plugin dans une installation Sunbird compatible et s’active dans ses réglages. La compilation et les tests automatisés fonctionnent sans ouvrir Discord. Les manifestes Sunbird stable et préversion listent Phoenix Windows 2.0.100825. Un essai sur Stable 2.0.101321 sous Windows signale des pannes du composeur, des réglages et des menus GIF. La validation des correctifs sur ce build reste nécessaire. [Manifeste stable](https://assets.sunbird.tools/discord.json) · [Manifeste préversion](https://assets.sunbird.tools/prerelease/discord.json) · [Rapport Windows](https://github.com/sunbird-tools/sunbird/issues/606)

Pour réunir ChannelBadges, FindReply, MemberCount, MessageNotifier, PermissionsViewer et PreviewMessage dans Backpack avec leurs réglages Cloud, importe le fichier *dist/sunbird/Midnightcord-DesktopSuite.js*. C’est la variante de bureau sous Windows, avec les autorisations Sunbird **gateway** et **discord-read**. Active les modules dans ses réglages et utilise cette variante seule pour éviter d’afficher les mêmes actions deux fois.

Si tu as déjà associé le Cloud dans *Midnightcord-CloudBidirectional.js*, compile avec **--desktop-suite** en plus de **--native-cloud-library-url**. Le nouveau fichier garde le nom **Midnightcord-CloudBidirectional.js** pour réutiliser l’identité et les réglages de cette installation. Donne l’accès **gateway** dans les réglages Sunbird pour activer les outils qui lisent le cache.

Avec **--wasm** et le SDK candidat, Backpack peut inclure le volume des notifications, les heures calmes, les filtres du journal vocal et les deux placements de l’état vocal dans les exports locaux et les modes Cloud qui envoient les modifications. Sunbird demande un accord par module pour la session en cours. Le journal et l’état vocal restent limités à l’appel actif sur Sunbird.

Pendant une session Cloud en réception ou en mode bidirectionnel, **Synchroniser automatiquement** dans Backpack demande une autorisation Sunbird distincte pour chaque module. Les changements reçus sont comparés à la valeur locale et à la révision Cloud avant leur application. Arrêter la session, retirer l’autorisation ou changer de compte désactive ce droit. Il faut l’accorder à nouveau après un redémarrage de Sunbird.

Pour restaurer le volume, les heures calmes, les filtres du journal vocal ou l’affichage de l’état vocal, autorise la lecture du module dans Backpack. Choisis ensuite **Réglages Rust** lors d’une réception Cloud manuelle, ou sélectionne le réglage dans l’import JSON. Sunbird affiche l’ancienne et la nouvelle valeur avant de confirmer leur application sur l’appareil, réglage par réglage.

**SaveFavoriteGIFs** exporte les liens des favoris Discord au format texte Classic, compatible avec l’import Teams GIF. Active le module puis sélectionne **Exporter mes GIF favoris** dans les réglages Midnightcord ou dans Backpack. `/midnightcord-exporter-gifs` reste disponible. L’enregistrement local demande un SDK qui fournit à la suite la lecture des vrais favoris Discord et le sélecteur d’enregistrement.

**ExportDM** enregistre jusqu’à 100 messages texte récents du cache du DM ouvert. Active le module puis ouvre **Choisir un format d’export DM** dans les réglages ou **Exporter le DM en cache** dans Backpack pour choisir Texte, JSON, Markdown, CSV ou HTML autonome. Le bouton d’en-tête est optionnel sur les hôtes qui le proposent. `/midnightcord-exporter-dm` reste disponible. Les messages contenant des spoilers ou des secrets détectés sont masqués.

**ViewRawVariant** ouvre une vue JSON du cache depuis le menu d’un utilisateur, du salon actif ou du serveur actif. Le menu des messages utilise le même aperçu que ViewRaw. La copie des données de profil, de salon ou de serveur revérifie le cache et le compte actif.

**CopyProfileColors** copie les deux couleurs du profil global depuis le menu utilisateur lorsque Sunbird peut lire le profil du compte sélectionné.

**SaveProfile** permet de nommer, consulter, renommer et supprimer des sauvegardes locales depuis **Gérer mes profils sauvegardés** dans les paramètres et depuis Backpack. Compare une sauvegarde au profil actif ou exporte-la en JSON si le sélecteur d’enregistrement est disponible. **Importer un profil** permet de vérifier et d’enregistrer un export Sunbird du même compte. Le remplacement d’une sauvegarde locale demande confirmation. Les sauvegardes contiennent le nom d’affichage, les empreintes des images et la couleur d’accent lorsqu’ils sont disponibles. Depuis le gestionnaire, l’export avec images enregistre un ZIP avec le profil JSON et l’avatar personnalisé. La bannière personnalisée est incluse si le SDK prend en charge sa lecture. Les images du profil actif sont téléchargées après confirmation. `/midnightcord-sauvegarder-profil` exporte directement le profil actif en JSON. La réapplication d’un profil dépend des capacités natives de Sunbird.

**SaveVideos** enregistre une vidéo MP4 ou WebM jointe au message sélectionné, jusqu’à 8 Mio. Le menu du message ouvre le choix de la pièce jointe, puis le sélecteur d’enregistrement de Sunbird.

**DownloadAllAttachments** enregistre les pièces jointes visibles d’un message en une archive ZIP via le sélecteur Sunbird. L’archive peut contenir jusqu’à 25 pièces jointes et occuper 8 Mio au total. Le module attend d’avoir reçu tous les fichiers avant de proposer l’enregistrement.

Le fichier optionnel *dist/sunbird/Midnightcord-ServerListIndicators.js* ajoute sous Accueil les compteurs d’amis en ligne et de serveurs. Sunbird v0.8.1 demande l’autorisation `discord-write` pour accéder aux commandes du cache natif. Ce plugin appelle uniquement les deux lectures locales utilisées par l’exemple officiel de Sunbird. [Exemple ServerListIndicators](https://github.com/sunbird-tools/sunbird/blob/v0.8.1/plugins/server-list-indicators/src/lib.rs)

Le fichier optionnel *dist/sunbird/Midnightcord-ChannelBadges.js* affiche les types de salons et les badges NSFW, Règlement et fils verrouillés. Le badge Règlement apparaît quand le cache local associe le salon visible au règlement du serveur. Les réglages permettent de choisir chaque badge et reprennent les interrupteurs d’une sauvegarde Classic.

Le fichier optionnel *dist/sunbird/Midnightcord-MessageNotifier.js* affiche une notification native quand un contact choisi écrit dans un autre salon et que le cache du compte actif contient le message. Renseigne ses identifiants Discord dans les paramètres du plugin. Les identifiants d’une sauvegarde Classic peuvent servir de valeurs initiales à la compilation. Cette variante utilise l’autorisation Sunbird `gateway` et nécessite `ui.currentPlace().currentUserId` dans le SDK local.

Le fichier optionnel *dist/sunbird/Midnightcord-GameActivityToggle.js* ajoute un bouton près du micro sur un SDK Windows qui fournit le réglage de visibilité de l’activité de jeu. Active-le dans les réglages Sunbird. Le bouton relit le réglage du compte actif avant de le modifier et affiche l’état confirmé. Le réglage Classic de l’icône est repris.

Le fichier optionnel *dist/sunbird/Midnightcord-FastPFP.js* ajoute une action au menu d’un message pour choisir une image jointe et l’utiliser comme avatar ou bannière. Active le module dans Sunbird. Le SDK vérifie l’image du message affiché et demande une confirmation avant de modifier le profil actif. Les pièces jointes PNG et JPEG statiques sont prises en charge jusqu’à 190 Kio.

Le fichier optionnel *dist/sunbird/Midnightcord-PauseInvitesForever.js* ajoute une action au menu du serveur actif. Active son réglage dans Sunbird, puis choisis **Suspendre les invitations sans limite**. Le module vérifie tes droits, demande une confirmation et relit les réglages avant d’appliquer la pause. La réactivation est disponible dans les réglages du serveur Discord. [Fonctionnalités modifiables d’un serveur Discord](https://docs.discord.com/developers/resources/guild#mutable-guild-features)

Le fichier optionnel *dist/sunbird/Midnightcord-FindReply.js* ajoute **Aller à la réponse** au menu des messages. Il vérifie le compte, le salon affiché et les messages dans le cache, y compris dans les DM, où les réponses restent locales à la conversation. Il ouvre la réponse la plus ancienne par lien Discord et affiche une liste pour naviguer entre plusieurs résultats. Les réglages reprennent les options Classic de mentions et de réponses à d’autres messages de l’auteur. Si le masquage est actif, le menu peut masquer une action sans résultat une fois sa vérification terminée.

Le fichier optionnel *dist/sunbird/Midnightcord-PermissionsViewer.js* présente les permissions déclarées des rôles et les autorisations ou refus du salon ouvert. Sur le SDK Windows qui fournit les requêtes liées au compte actif, **Permissions du membre** présente aussi les permissions déclarées pour les rôles qui lui sont attribués, avec le rôle qui accorde chacune. Le réglage choisit le rôle le plus haut ou le plus bas comme source. Le module demande le droit **discord-read** et effectue ces lectures quand tu ouvres la vue depuis le menu. [Rôles du serveur](https://docs.discord.com/developers/resources/guild#get-guild-roles) · [Membre du serveur](https://docs.discord.com/developers/resources/guild#get-guild-member) · [Données d’un salon](https://docs.discord.com/developers/resources/channel#get-channel)

Le fichier optionnel *dist/sunbird/Midnightcord-PreviewMessage.js* ouvre **Aperçu de la conversation** depuis le menu d’un salon visible du serveur actif. Il affiche jusqu’à cinq messages texte déjà en cache, avec les spoilers masqués. Il nécessite le droit Sunbird **gateway**, la lecture de l’emplacement actif et les pages révocables du SDK candidat. La page se ferme au changement de compte, à la désactivation du module ou après vingt secondes. La compilation peut reprendre l’interrupteur depuis une sauvegarde Classic.

Le fichier optionnel *dist/sunbird/Midnightcord-MemberCount.js* affiche les nombres approximatifs de membres et de personnes en ligne dans l’infobulle du serveur survolé. La compilation peut reprendre le réglage de l’infobulle depuis une sauvegarde Classic. Cette variante utilise l’autorisation Sunbird `discord-read` et nécessite `ui.currentPlace().currentUserId` dans le SDK local. Le compteur de la liste des membres et celui des salons vocaux nécessitent d’autres interfaces.

Le composant optionnel *dist/sunbird/Midnightcord-NotificationVolume.wasm* ajoute le réglage de volume des sons de notification, de 0 à 100 %, depuis les paramètres Sunbird.

Le composant optionnel *dist/sunbird/Midnightcord-BlurNsfw.wasm* masque les aperçus des images et vidéos reçues dans les salons signalés NSFW. Active **Masquer les aperçus des salons NSFW** dans les paramètres du composant. Clique sur l’aperçu pour afficher le média. L’option **Masquer les aperçus dans tous les salons** étend le masquage. Ces deux réglages peuvent être inclus dans une sauvegarde chiffrée avec ton accord. [Réglages et compatibilité](./blur-nsfw/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-QuietHoursSounds.wasm* coupe les sons et les sonneries de Discord sur la plage horaire choisie. Le volume habituel revient à la fin de la plage. [Compilation et réglages](./quiet-hours/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-NoF1.wasm* désactive le raccourci F1 qui ouvre l’aide de Discord.

Le composant optionnel *dist/sunbird/Midnightcord-IconViewer.wasm* ajoute un catalogue d’icônes natives dans les réglages Sunbird. Ouvre **IconViewer → Ouvrir le catalogue d’icônes** pour chercher parmi les icônes prises en charge et copier leur nom. La liste est limitée aux noms vérifiés.

Le composant optionnel *dist/sunbird/Midnightcord-SilentMessagePrefix.wasm* ajoute un bouton au composeur. Active-le dans les réglages natifs et place le curseur au début du brouillon pour insérer `@silent ` avant d’envoyer ton message. Le mode persistant et la réinitialisation de SilentMessageToggle après un envoi restent à porter.

Le composant optionnel *dist/sunbird/Midnightcord-SilentTyping.wasm* masque ton indicateur de saisie. Active-le dans la liste des plugins de Sunbird, puis choisis le comportement par défaut et les exceptions par identifiant de salon ou de DM dans ses paramètres natifs.

Le composant optionnel *dist/sunbird/Midnightcord-GifPaste.wasm* insère le lien d’un GIF dans le brouillon pour le modifier avant de l’envoyer.

Le composant optionnel *dist/sunbird/Midnightcord-MoreQuickReactions.wasm* règle de 1 à 20 le nombre d’émojis de réaction rapide dans la barre au survol des messages.

Le composant optionnel *dist/sunbird/Midnightcord-EmojiAliases.wasm* reprend les alias Unicode de **FavEmojiFirst** dans l’autocomplétion du composeur. Utilise `/midnightcord-emoji-alias ajouter`, `lister` ou `retirer` pour gérer les alias de ton compte. Tape `:` suivi du nom pour choisir un émoji à insérer dans le brouillon. [Compilation et utilisation](./emoji-aliases/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-QuickMention.wasm* ajoute **Mentionner l’auteur** au menu d’un message du salon ouvert. L’action insère la mention dans le brouillon pour que tu puisses l’envoyer quand tu le souhaites.

Le composant optionnel *dist/sunbird/Midnightcord-RepeatMessages.wasm* ajoute **Répéter dans le brouillon** au menu d’un message texte visible dans le salon actif. Tu peux relire le brouillon avant de l’envoyer.

Le composant optionnel *dist/sunbird/Midnightcord-FavouriteAnything.wasm* affiche l’étoile native de favoris GIF sur les images, les liens d’images et les vidéos, sur Windows et Linux x86-64.

Le composant optionnel *dist/sunbird/Midnightcord-ValidUser.wasm* permet d’ouvrir le profil natif d’une mention Discord encore inconnue au clic, lorsque Sunbird expose cette option sur le client de bureau.

Le composant optionnel *dist/sunbird/Midnightcord-MessageClickActions.wasm* reprend les actions de double-clic classiques. Il ouvre l’éditeur pour tes messages et un brouillon de réponse pour les autres. Le réglage peut demander Ctrl/Cmd ou Maj.

Le composant optionnel *dist/sunbird/Midnightcord-CustomFolderIcons.wasm* personnalise les dossiers de serveurs repliés. Ajoute dans les réglages l’identifiant du dossier et une adresse d’image PNG du CDN Discord, une paire par ligne. Retirer une ligne rétablit l’icône du dossier.

Le composant optionnel *dist/sunbird/Midnightcord-CallTimer.wasm* affiche la durée de ton appel dans le panneau Sunbird. Il propose les formats chronomètre et texte, avec les secondes en option. Le suivi commence quand le module reçoit la connexion de ton compte Discord.

Le composant optionnel *dist/sunbird/Midnightcord-TypingIndicator.wasm* affiche des points animés près des salons visibles du serveur actif quand quelqu’un écrit. **Afficher dans le salon ouvert** règle l’affichage dans le salon sélectionné.

Le composant optionnel *dist/sunbird/Midnightcord-VoiceChannelSearch.wasm* ouvre le sélecteur natif des salons vocaux et des conférences du serveur actif avec **/midnightcord-vocaux**. La validation affiche l’identifiant sélectionné dans une réponse locale. [Compilation et utilisation](./voice-channel-search/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-VoiceChannelLog.wasm* ouvre un journal local des changements observés pendant ton appel. Il conserve jusqu’à 48 événements en mémoire et utilise le panneau natif au-dessus de la zone du compte. Il distingue le changement de salon de la déconnexion pour les participants déjà observés dans l’appel. Il accepte aussi les lots d’états vocaux du serveur de l’appel lorsque Sunbird expose cet événement. Le réglage du micro et du son distingue les changements locaux des actions de modération. Pour ton compte, le journal suit les changements locaux de la session vocale confirmée. L’option **Sons du soundboard** consigne les sons reçus dans le salon vocal du serveur lorsque le client expose l’événement vocal correspondant. **Ignorer les utilisateurs bloqués** vérifie le cache et retire leurs événements du journal local. Si la liste est indisponible, seuls les événements du compte actif sont consignés. Ce réglage est portable avec les autres filtres du journal. [Compilation et comportement](./voice-channel-log/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-VoiceStats.wasm* affiche le temps passé en vocal avec chaque personne dans l’onglet natif **Temps vocal**. Les durées observées sont enregistrées localement par compte. [Compilation et comportement](./voice-stats/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-UserVoiceShow.wasm* affiche le micro coupé, le son coupé ou la présence en vocal pour les participants de l’appel du compte actif. Comme dans Classic, tu peux choisir séparément la liste des membres et les en-têtes de messages. [Compilation et comportement](./user-voice-show/README.md)

Le composant optionnel *dist/sunbird/Midnightcord-ServerInfo.wasm* ouvre les informations du serveur sélectionné depuis son menu. La fiche affiche les données disponibles dans le cache du compte actif, dont la date de création, la date d’arrivée en UTC, le code d’invitation personnalisé, les rôles en cache sans `@everyone`, l’identifiant du propriétaire et le niveau de vérification. Elle ouvre aussi un aperçu de l’icône ou de la bannière sur demande. Le composant utilise l’autorisation Sunbird `gateway` pour accéder au cache en lecture seule.

Le composant optionnel *dist/sunbird/Midnightcord-VoiceChatDoubleClick.wasm* laisse Discord rejoindre un salon vocal après deux sélections du même salon en 500 ms. L’interface native traite les demandes de la même façon quelle que soit leur méthode de saisie. Ce composant exige la nouvelle interface **hook-voice-join-requests**, absente de v0.8.1. [Révision Sunbird utilisée](https://github.com/sunbird-tools/sunbird/commit/e97acae83b985a7ac5d8018110741623c130ecea)

Pour compiler un composant WASM avec Rust et `wasm-tools`, installe la cible `wasm32-unknown-unknown`, puis compile et convertis son module. Exemple pour QuickMention.

    rustup target add wasm32-unknown-unknown
    cargo build --manifest-path integrations/sunbird/quick-mention/Cargo.toml --release --target wasm32-unknown-unknown
    wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_quick_mention.wasm -o dist/sunbird/Midnightcord-QuickMention.wasm
    wasm-tools validate --features component-model dist/sunbird/Midnightcord-QuickMention.wasm

## Import de réglages

À partir d’une sauvegarde JSON exportée par Midnightcord, le build peut reprendre l’activation des modules pris en charge ainsi que des options comme les unités, le format des horodatages et des avatars ou le moteur GoogleThat prédéfini.

    corepack pnpm buildSunbird --settings "chemin/vers/sauvegarde.json"

Les valeurs importées servent de valeurs initiales. Sunbird conserve les choix déjà enregistrés dans le plugin. Le fichier compilé contient uniquement les valeurs prises en charge. Garde le build personnalisé dans ton profil et utilise la commande sans *--settings* pour un build de distribution.

La construction peut aussi lire une sauvegarde Cloud existante avec `corepack pnpm buildSunbird --cloud-key-stdin`. Transmets la clé par l’entrée standard depuis un gestionnaire de secrets. Le script vérifie la version et l’intégrité, déchiffre la sauvegarde en mémoire et conserve uniquement les préférences prises en charge.

Le mode `--cloud-key-stdin --cloud-json` utilise le transport JSON sur un serveur Cloud qui le prend en charge. La sauvegarde reste chiffrée, son format et sa révision sont vérifiés, et le déchiffrement s’effectue localement.

Pour mettre à jour une sauvegarde Cloud existante depuis un export JSON, transmets la clé par l’entrée standard comme pour la restauration.

    corepack pnpm buildSunbird --cloud-key-stdin --cloud-json --cloud-json-update-settings "chemin/vers/sauvegarde.json"

La commande applique les préférences présentes et prises en charge. Elle chiffre les modifications localement, conserve les autres données de la sauvegarde et refuse l’écriture si un autre appareil a modifié la révision entre-temps. En cas de conflit, récupère la version récente avant de relancer.

### Restaurer les réglages dans Sunbird

L’option `--restore-json` fournit un fichier contenant les préférences prises en charge. Avec PowerShell, tu peux produire ce fichier depuis un export local.

    corepack pnpm --silent run buildSunbird --settings "sauvegarde.json" --restore-json |
        Set-Content -Encoding utf8 -LiteralPath ".\midnightcord-sunbird.json"

Pour lire une sauvegarde Cloud, fournis la clé sur l’entrée standard de `corepack pnpm --silent run buildSunbird --cloud-key-stdin --restore-json` depuis ton gestionnaire de secrets, et enregistre la sortie JSON de la même façon. Le fichier contient uniquement les préférences sélectionnées.

Si le SDK fournit le sélecteur d’ouverture local, choisis **Importer un export** dans les paramètres Midnightcord. La commande locale `/midnightcord-restaurer` reste accessible depuis le composeur. Choisis le fichier et vérifie l’aperçu avant de confirmer l’application à cette installation. Sunbird v0.8.1 permet de restaurer les listes de choix prises en charge. L’import des interrupteurs est disponible sur les builds Sunbird qui incluent le changement intégré dans `main`. [Changement Sunbird pour les interrupteurs](https://github.com/sunbird-tools/sunbird/commit/94f3940)

Le sélecteur et la commande acceptent chacun un export Vencord de 8 Mio maximum. Si Sunbird permet de modifier le QuickCSS, tu peux choisir dans l’aperçu d’importer les réglages, la feuille QuickCSS ou les deux. L’aperçu indique quand la feuille sélectionnée remplacera celle qui est enregistrée. Avec **Choisir un thème installé**, tu peux activer un fichier de thème déjà présent dans Sunbird et référencé dans l’export. Sunbird applique un seul thème de base à la fois.

Les formats de date de **CustomTimestamps** sont repris depuis `formats` dans la sauvegarde. Le build peut les utiliser comme valeurs initiales. L’import en direct et la synchronisation nécessitent un hôte Sunbird qui expose un setter pour les champs texte. Les autres champs de date restent conservés dans la sauvegarde Cloud.

Le bouton **Copier mes réglages** dans Backpack produit un JSON compatible avec `--cloud-json-update-settings`. Enregistre-le dans un fichier pour envoyer ces valeurs dans une sauvegarde Cloud existante via la commande de mise à jour.

### Restaurer le QuickCSS du Cloud

Fournis la clé par l’entrée standard de `corepack pnpm buildSunbird --cloud-key-stdin --cloud-quickcss "quickcss-restaure.css"`. Le compagnon vérifie et déchiffre la feuille QuickCSS existante, jusqu’à 256 Kio, puis l’écrit dans un nouveau fichier local. Une sauvegarde absente ou vide laisse le CSS actif en place. Avec l’API `themes.setQuickCss`, choisis ce fichier avec `/midnightcord-quickcss`, puis confirme pour l’appliquer.

Après la lecture d’une sauvegarde par la synchro Cloud directe, **Voir mes thèmes Cloud** dans Backpack affiche les thèmes de cette sauvegarde déjà installés dans Sunbird. Sélectionne celui que tu veux activer. Sunbird applique un thème de base à la fois, avec le QuickCSS par-dessus.

### Synchroniser automatiquement les réglages Cloud

À la première ouverture, Midnightcord propose de configurer le Cloud. Dans **Paramètres → Sunbird → Midnightcord → Cloud Midnightcord**, tu peux reprendre la configuration ou accéder à l’historique, aux transferts et à la gestion des sauvegardes du compte actif. **Configurer le Cloud** reste également accessible depuis Backpack. Si la clé enregistrée sur ce PC n’a pas pu être ouverte au démarrage, **Reprendre la synchronisation** relance son ouverture depuis les réglages.

**Mettre la synchronisation en pause** arrête les transferts et l’ajout automatique de GIF sur cet appareil en gardant la clé enregistrée, les points de synchronisation et les choix Teams GIF. La pause persiste au redémarrage. **Reprendre la synchronisation** réactive ce compte, et **Dissocier cet appareil** retire sa clé de ce PC.

Avec un SDK qui fournit un sélecteur d’ouverture local, choisis **Associer une clé existante** pour sélectionner le fichier directement depuis les réglages. Sur les autres versions, la commande locale `/midnightcord-cloud-direct` ouvre le sélecteur depuis le composeur. Le fichier doit contenir uniquement la clé de récupération Cloud. Tu peux inclure le QuickCSS si Sunbird fournit `themes.setQuickCss`. Le fichier de récupération est lu sur cet appareil.

La réception directe vérifie les nouvelles révisions environ chaque minute. Elle préserve les réglages modifiés sur cet appareil pendant la session. Les modèles **CustomCommands** du compte actif sont inclus dans la sauvegarde chiffrée, au format Classic. Si une liste locale existe déjà et diffère de la première sauvegarde lue, les deux listes sont conservées. Les transferts manuels permettent de confirmer celle que tu veux appliquer. Si tu modifies le QuickCSS, sa réception s’arrête pour cette session. Une révision QuickCSS vide efface uniquement la feuille enregistrée. La session se termine après 30 minutes, après un changement de compte, ou via **Arrêter la synchro Cloud directe** dans les réglages Cloud ou Backpack.

Choisis **Transferts manuels** dans `/midnightcord-cloud-direct` pour ouvrir une session de 30 minutes et lancer les échanges depuis les réglages Cloud ou Backpack. **Télécharger du Cloud** présente les changements locaux avant application. Le bouton **Envoyer vers le Cloud**, disponible avec la variante bidirectionnelle, présente la sélection locale et la version distante avant l’envoi. Tu peux choisir les réglages ou le QuickCSS selon les interfaces du client. Une nouvelle révision sur un autre appareil annule la confirmation en cours.

**Historique Cloud** liste les révisions disponibles pour les réglages et, si la session l’inclut, pour le QuickCSS. En mode bidirectionnel, tu peux restaurer une ancienne révision après confirmation. Toute la sauvegarde sélectionnée devient la nouvelle version du Cloud. Sunbird applique les réglages pris en charge sur cet appareil. Si un autre appareil modifie la sauvegarde pendant la confirmation, la restauration s’arrête.

Si l’espace Cloud est vide pour les réglages, **Historique Cloud** peut créer la première sauvegarde en mode bidirectionnel. Choisis les réglages modifiés ou tous les réglages compatibles, puis confirme l’aperçu. Les valeurs sont chiffrées dans le format Classic. Si un autre appareil a déjà créé une sauvegarde, elle est conservée.

**Gérer les sauvegardes Cloud** présente les versions en cours. Tu peux retirer les réglages, le QuickCSS ou toutes les sauvegardes avec leur historique après confirmation. Chaque retrait vérifie la version choisie. **Supprimer l’espace Cloud** efface les données de cet espace et déconnecte cet appareil en retirant la clé enregistrée. Si les sauvegardes changent pendant le retrait, la gestion affiche le résultat avant une nouvelle confirmation.

### Envoyer et recevoir les réglages directement sous Windows x64

La variante **Midnightcord-CloudBidirectional.js** utilise une bibliothèque native pour tirer les nonces du chiffrement et protéger la clé si tu choisis de la garder sur ce PC. Depuis Developer PowerShell pour Visual Studio configuré en x64, compile la DLL, rends-la disponible à une adresse HTTPS de publication et construis la variante avec cette adresse.

    .\integrations\sunbird\native-entropy\build.ps1 -OutputDirectory .\dist\sunbird\native
    corepack pnpm buildSunbird --native-cloud-library-url "https://ton-hebergement.example/Midnightcord-CloudEntropy-x64.dll"

Le bundle fixe la somme SHA-256 de la DLL compilée. Pour cette variante, importe **Midnightcord-CloudBidirectional.js** après avoir retiré le bundle Midnightcord standard de Sunbird, puis accepte l’autorisation native proposée par Sunbird. Dans `/midnightcord-cloud-direct`, sélectionne **Envoyer et recevoir les réglages** ou **Envoyer et recevoir avec QuickCSS** si le SDK prend ce réglage en charge. Après la première lecture, les éléments compatibles modifiés sur cet appareil sont envoyés. Un conflit conserve les deux valeurs. Un envoi déjà reçu par le serveur peut se terminer après l’arrêt de la session.

Dans **Configurer le Cloud**, la variante Windows permet de créer une clé de récupération. Copie-la sur demande, conserve-la dans ton gestionnaire de mots de passe et choisis le mode de synchronisation. Midnightcord présente les réglages à inclure dans la première sauvegarde avant de les envoyer.

**Reprendre sur ce PC** est une option à confirmer séparément. Windows protège la clé et la lie au compte Discord et au mode de synchronisation choisi. Sunbird enregistre cette clé protégée avec le mode choisi. La variante utilise l’autorisation `discord-read` pour identifier le compte courant dans le cache de Discord. La synchronisation reprend au lancement ou au retour sur ce compte. **Arrêter la synchro Cloud directe** retire la clé enregistrée du compte actif. **Pour cette session** ouvre une session temporaire de 30 minutes.

En mode bidirectionnel, la reprise compare chaque valeur locale et distante à sa dernière version vérifiée. Une modification locale est envoyée et une modification distante est appliquée si elle est la seule sur ce réglage. Si les deux valeurs divergent, elles sont conservées jusqu’à ce qu’elles correspondent ou qu’un envoi manuel remplace la valeur distante. Pour une ancienne association sans point de reprise, la première lecture établit cette référence en conservant les valeurs présentes. **Envoyer vers le Cloud** permet aussi de recréer une sauvegarde après confirmation.

**Envoyer uniquement les réglages** et **Envoyer uniquement, avec QuickCSS** prennent les modifications faites sur cet appareil après la première vérification, y compris les interrupteurs que Sunbird expose en lecture seule aux plugins. **Reprendre sur ce PC** compare aussi les réglages et le QuickCSS modifiés pendant que Discord était fermé. Le point de reprise contient des empreintes authentifiées et rattachées au compte. Les anciennes reprises restent lisibles. Un format compact prend le relais quand le catalogue complet dépasse la place disponible. Si un réglage change pendant la préparation de son envoi, la synchronisation revérifie les valeurs au prochain passage. Un conflit reste en pause jusqu’à ce que les deux valeurs correspondent ou qu’un envoi manuel remplace la valeur distante. Lorsque l’espace Cloud est vide ou qu’une sauvegarde a été supprimée, utilise **Envoyer vers le Cloud** dans Backpack pour créer un élément après confirmation. La reprise pour ces deux modes nécessite la variante Cloud avec la DLL recompilée.

### Synchroniser avec le compagnon local

Fournis la clé Cloud sur l’entrée standard de `corepack pnpm --silent run buildSunbird --cloud-key-stdin --cloud-loopback` depuis ton gestionnaire de secrets. Garde le compagnon ouvert. Il écoute sur `127.0.0.1:43919` et affiche un code temporaire.

Sélectionne la commande locale `/midnightcord-cloud-demarrer` dans la section Sunbird, saisis le code du compagnon, puis confirme. Le plugin vérifie les réglages environ chaque minute. Il ignore les réglages non modifiables et préserve les changements locaux qu’il détecte pendant la session. Le compagnon déchiffre la sauvegarde en mémoire et transmet seulement les préférences prises en charge au plugin.

Pour recevoir et envoyer, ajoute `--cloud-loopback-write` à la commande du compagnon et confirme le mode bidirectionnel dans Sunbird. La première lecture applique les réglages compatibles de la sauvegarde existante. Ensuite, le compagnon chiffre et envoie uniquement les champs modifiés dans Sunbird. Si le même réglage diverge entre les deux appareils, la synchro conserve les deux valeurs et signale le conflit. Les autres réglages continuent à se synchroniser.

La session dure jusqu’à 30 minutes. Le bouton **Arrêter la synchro Cloud**, un changement de compte ou la fermeture du compagnon arrête les nouveaux échanges. Une écriture que le serveur a déjà reçue peut se terminer. Avec Sunbird v0.8.1, le mode automatique couvre les listes prises en charge, dont les unités, le format et la taille des avatars, le format des horodatages, la portée des abréviations et le moteur GoogleThat prédéfini. Les builds qui incluent les interrupteurs modifiables peuvent aussi appliquer leurs valeurs lors de la synchronisation. [Changement Sunbird pour les interrupteurs](https://github.com/sunbird-tools/sunbird/commit/94f3940)

## Teams GIF natif

Avec une session Cloud directe déjà active, ouvre **Paramètres → Sunbird → Midnightcord → Teams GIF** ou Teams GIF dans Backpack, puis choisis **Associer avec le Cloud**. Tu peux aussi utiliser la commande locale `/midnightcord-teams-cloud`. Choisis le niveau d’accès souhaité. Midnightcord associe le même compte Discord au moyen d’une autorisation Teams GIF valable vingt minutes. Les pages Teams associées se ferment lorsque la session Cloud prend fin. Avec les pages révocables du SDK, cette fermeture s’applique aussi aux pages masquées par un autre dialogue.

Si tu as choisi **Reprendre sur ce PC** pour le Cloud, tu peux aussi choisir **Reprendre automatiquement** pour Teams GIF. Le même accès reprend avec le même compte et se renouvelle lorsque sa session expire. **Dissocier Teams GIF** retire le choix automatique. Si aucune session Teams ne s’ouvre, utilise **Oublier l’association automatique**.

Avec l’API Cloud mise à niveau, `corepack pnpm buildSunbird --cloud-key-stdin --teams-discord-id <id> --teams-code` génère un code à usage unique valable cinq minutes. Transmets la clé Cloud de la même façon que pour l’import. Sélectionne **Associer avec un code** dans Teams GIF si le SDK prend en charge les champs de saisie natifs. Sur les autres versions, saisis le code dans la commande locale `/midnightcord-teams`. La session en mémoire dure vingt minutes. La page Teams GIF du Backpack liste les éléments partagés. Elle permet de copier le lien de la page ou, lorsqu’elle est disponible, l’adresse directe du média. Le serveur vérifie l’appartenance à l’équipe à chaque lecture.

Ajoute `--teams-membership` à cette commande de génération pour autoriser aussi la création et l’adhésion. Une fois associé, choisis **Créer une team** ou **Rejoindre une team** dans Teams GIF, saisis ton pseudo, puis confirme. Les commandes locales `/midnightcord-team-creer` et `/midnightcord-team-rejoindre` restent disponibles si le SDK ne fournit pas les champs de saisie natifs. Avec `--teams-invitations`, le propriétaire peut aussi créer et révoquer les invitations depuis la page de sa team. La session lie les actions au compte Discord qui a saisi le code.

La rubrique **GIF reçus** liste les collections des autres membres par dernière mise à jour. Elle ouvre chaque collection directement et permet de revenir aux pages déjà parcourues. Si le SDK prend en charge les images dans les pages révocables, sélectionne un GIF partagé pour afficher son aperçu quand un fichier image direct est disponible, dont les WebP de FxTwitter. **Copier les liens de cette collection** copie les liens publics du membre sélectionné au format texte SaveFavoriteGIFs, après confirmation. Ce format est accepté par l’import Teams GIF.

Avec `--teams-sharing`, ouvre la team depuis **Paramètres → Sunbird → Midnightcord → Teams GIF**, puis choisis **Partager un fichier de GIF** si Sunbird fournit le sélecteur de fichiers natif. Sélectionne un export texte **SaveFavoriteGIFs** ou un export JSON **GifCollections** et choisis le dossier à publier dans le cas du JSON. Après confirmation, seuls les liens publics et les métadonnées d’aperçu de la sélection sont envoyés. La commande locale `/midnightcord-team-partager` reste disponible. Le bouton **Désactiver mon partage** retire ta collection de la team après confirmation. Chaque mise à jour vérifie la révision actuelle pour préserver les modifications faites sur un autre appareil.

La variante **Midnightcord-TeamsGifNative.js** remplace le bundle standard et utilise `discord-read` pour lire les favoris du compte Discord actif. La variante Cloud bidirectionnelle inclut aussi cette option. Le bouton **Partager automatiquement mes favoris** demande une confirmation dans chaque team avec un accès de partage. Le plugin publie les liens admissibles et vérifie les changements une fois par minute. Si le serveur ne confirme pas une mise à jour, la vérification suivante compare le contenu et la révision avant de reprendre ou de s’arrêter en cas de conflit. Avec une association Cloud enregistrée, le partage reprend après le renouvellement de la session Teams GIF si le compte et l’autorisation correspondent toujours.

**Arrêter la publication automatique** conserve le dernier partage. Avec un code temporaire, la publication s’arrête à son expiration. Avec une session Cloud enregistrée sur ce PC et l’association Teams GIF en reprise automatique, tu peux choisir **Partager et reprendre sur ce PC**. Les mises à jour de ce partage enregistrent leur empreinte avant l’envoi. Après un redémarrage, la reprise vérifie le compte, la team et la révision pour retrouver une mise à jour dont la confirmation s’est perdue. Un changement de compte suspend les mises à jour. La révocation du Cloud ou une modification du partage depuis un autre appareil annule la reprise de la publication.

Avec cette variante, **Mes dossiers GIF** permet de créer et renommer des dossiers à partir des champs natifs de Sunbird, puis d’y ranger tes favoris Discord, de les déplacer et de supprimer un dossier après confirmation. Un partage existant reste disponible après la suppression du dossier local. Le bouton **Importer un dossier GIF** propose de recréer un dossier à partir d’un export GifCollections si Sunbird fournit le sélecteur de fichiers natif. Dans un dossier, **Exporter ce dossier GIF** prépare un fichier réimportable avec les GIF partageables encore présents dans les favoris du compte actif. Vérifie la sélection avant d’enregistrer le fichier. Les commandes locales `/midnightcord-dossier-*` restent disponibles.

Dans une team où tu as l’accès de partage, **Partager un dossier GIF** publie la sélection après confirmation. **Récupérer mon partage en dossier GIF** recrée un dossier local à partir de ton propre partage publié. L’import et la récupération conservent uniquement les GIF déjà présents dans tes favoris Discord.

Avec l’API JavaScript `ui.addGifAction` du SDK local, **Ranger dans un dossier GIF** apparaît au clic droit dans le sélecteur. L’action vérifie que le GIF fait partie de tes favoris et demande le dossier à modifier.

**Synchroniser un dossier GIF** suit uniquement le dossier choisi pour cette team. Les changements apportés à sa sélection et les retraits de favoris sont répercutés dans le même partage. Renommer un dossier conserve son association à la team. Supprimer le dossier arrête les mises à jour et conserve la dernière collection publiée.

Le Cloud enregistre ce partage comme une sélection manuelle. Discord classique lit ce mode comme une sélection de GIF.

Cette option exige l’API **favorite-gifs** de Sunbird et son équivalent JavaScript **discord.favoriteGifs()**, ainsi que l’API Cloud mise à niveau. Le binding JavaScript est disponible dans le checkout SDK local. Sunbird v0.8.1 ne fournit pas cette API. [Interface de lecture WIT](https://github.com/sunbird-tools/sunbird/commit/50f181fe527d12de46e8a8d9a70d2dba88e75ac1)

Avec `--teams-management`, la page d’une team permet aussi à un membre de la quitter. Le propriétaire peut retirer un membre ou supprimer la team après confirmation.

Quand le SDK fournit une écriture native des favoris, **GIF reçus** propose **Ajouter automatiquement aux favoris Discord** après association Cloud au compte actif. Choisis **Activer et reprendre sur ce PC** pour continuer après redémarrage avec la même association Cloud et la même adhésion à la team. En mode session, l’ajout peut continuer après le renouvellement de l’accès Teams pendant la même session Cloud. **Arrêter l’ajout automatique aux favoris Discord** arrête les futurs ajouts et conserve les favoris déjà ajoutés. Une lecture temporairement indisponible reprend après une pause. Les GIF importés sont exclus du repartage automatique sur cet appareil.

## Portage intégral

Les tests simulent l’hôte Sunbird et vérifient les échanges avec un serveur Cloud isolé. Le lancement sur le client Windows cible reste à valider. L’ajout des GIF reçus aux favoris Discord attend une API native d’écriture. Les modules audio, vidéo et ceux qui modifient les vues ou les flux d’Electron ont besoin des capacités équivalentes côté Sunbird. [API des plugins Sunbird](https://github.com/sunbird-tools/sunbird/blob/v0.8.1/crates/runtime/phoenix.d.ts)

**Unindent** intervient avant l’envoi et propose un interrupteur pour les modifications de messages JSON dans les réglages de **Midnightcord-SecretGuardEdits**. L’aperçu natif de ShikiCodeblocks peut aussi désindenter les blocs reçus. Dans la conversation, Discord continue d’appliquer sa mise en forme.

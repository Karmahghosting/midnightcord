# Journaux EventLogs sur Sunbird

Active le composant **Midnightcord EventLogs** dans les paramètres Sunbird, puis **Activer le journal des mentions**. Ouvre un salon textuel de serveur et sélectionne **Ouvrir le journal des mentions** dans les paramètres pour confirmer le suivi. Quand il est actif, le menu d’un message du salon peut aussi ouvrir le journal.

Le journal garde l’heure et les identifiants de 80 mentions directes, pendant 30 minutes au maximum. Il distingue les nouveaux messages des modifications vérifiées. Sélectionne une entrée pour copier le lien si le message est encore vérifiable. **Actualiser** recharge la liste et **Vider le journal** laisse la session en cours. **Arrêter le suivi**, un changement de compte ou un changement de salon supprime la session.

Le composant utilise le contexte et le cache en lecture seule de Sunbird v0.8.2. Sur desktop, Sunbird peut indiquer le salon sans le serveur. Le composant confirme le compte, le salon et son serveur par une entrée exacte et unique dans le cache. Une seconde vérification limite chaque notification au message et à sa mention du compte actif. Le journal conserve uniquement les identifiants et l’heure en mémoire.

La suite JavaScript fournit des filtres, des aperçus et l’export des mentions.

## Relations Discord

Active **Autoriser un journal local de mes relations Discord**, puis sélectionne **Journal de mes relations Discord** dans les réglages de Midnightcord EventLogs. Confirme pour commencer le suivi du compte affiché.

Quand le client fournit les événements des relations à Sunbird, le journal affiche les ajouts et retraits vérifiés d’amis, de demandes et de blocages. Les filtres **Amis**, **Demandes** et **Blocages** sont disponibles dans la même fenêtre. **Copier l’identifiant** place l’identifiant du contact de la ligne choisie dans le presse-papiers tant que cette entrée est encore dans le journal. Les 48 dernières entrées restent en mémoire pendant 30 minutes. **Arrêter et effacer** ou un changement de compte ferme la session.

## Exclusions temporaires

Active **Autoriser un journal local de mes exclusions temporaires** et ouvre **Journal de mes exclusions temporaires** depuis les réglages EventLogs. Confirme le suivi depuis un salon textuel de serveur. Le journal vérifie les exclusions de ton compte et affiche les applications, changements d’échéance et levées explicites confirmées. Il garde les 24 dernières entrées en mémoire pendant 30 minutes. Tu peux filtrer et effacer les entrées affichées. Arrêter le suivi ou changer de compte ou de salon efface la session.

## Arrivées et départs

Active **Autoriser un journal local des arrivées et départs** et ouvre **Journal des arrivées et départs** depuis les réglages EventLogs. Confirme le suivi depuis un salon textuel du serveur. Le suivi démarre si Sunbird expose les deux types d’événements Discord et si le compte et le salon sont vérifiés.

Filtre les arrivées ou les départs et retraits, puis cherche un membre par nom ou identifiant. **Copier l’identifiant d’un membre** te laisse choisir un événement sur la page affichée. Les choix reprennent le nom, le type d’événement et l’heure du journal. Le journal conserve jusqu’à 48 événements vérifiés en mémoire pendant 30 minutes. Actualise la vue pour afficher les derniers événements. **Arrêter et effacer** met fin au suivi. Quitter le salon ou changer de compte efface également le journal.

## Journal des événements

Dans les réglages EventLogs, ouvre **Journal des événements** pour retrouver les mentions, les arrivées et départs, les exclusions de ton compte et les relations Discord des suivis en cours. Les événements sont classés du plus récent au plus ancien et datés en UTC. **Serveur affiché** limite la vue aux événements du serveur actif. **Ouvrir dans Discord** ouvre le message de la mention choisie si celle-ci est toujours vérifiable dans le salon actif.

**Non lus uniquement** affiche les mentions et changements de relations que tu n’as pas encore marqués comme lus. **Marquer les événements affichés comme lus** s’applique aux lignes vérifiées de la page ouverte. Leur état de lecture disparaît avec les événements du journal local.

Les filtres permettent de choisir une catégorie, de chercher un événement et d’indiquer une date ou une période au format `2026-12-15..2026-12-16`. **Actualiser** récupère les événements récents des journaux en cours. La fenêtre se ferme si le compte ou le salon change, si le cache perd sa preuve ou si les événements affichés quittent leur journal d’origine.

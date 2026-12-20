# NoBlockedMessages

Module Rust pour Sunbird Desktop, désactivé par défaut. Il suit les blocages et les comptes ignorés du compte au premier plan. La lecture SQLite vérifie `meta.me` et ne renvoie que le propriétaire, les identifiants concernés et deux indicateurs. Aucun nom, profil ou message n’est extrait par cette requête. La liste reste en mémoire et est purgée lors d’un changement de compte.

## Réglages Classic

| Réglage | Défaut | Effet |
| --- | --- | --- |
| `alsoHideIgnoredUsers` | Activé | Inclut les relations dont `user_ignored` est vrai, même sans lien d’amitié. |
| `allowAutoModMessages` | Activé | Laisse passer les alertes AutoMod de type 24. |
| `hideBlockedUserReplies` | Désactivé | Filtre les réponses quand le message cité et son identifiant concordent. |
| `defaultHideUsers` | Activé | Masque les comptes filtrés et laisse Discord gérer les exceptions. Si désactivé, masque seulement les exceptions parmi ces comptes. |
| `overrideUsers` | Vide | Identifiants séparés par des virgules. Une liste invalide suspend le filtrage. |

Une exception ne peut jamais bloquer un utilisateur sans relation vérifiée. Le module conserve les messages du compte actif. Pour les robots, il tient aussi compte de l’utilisateur à l’origine d’une interaction et de l’auteur du message cité lorsque ces données sont fournies.

## Portée

- À réception, le module écarte les événements `MESSAGE_CREATE` et `MESSAGE_UPDATE` filtrés avant leur traitement par le client. Si l’auteur, le salon ou le type manque, l’événement reste intact. Le SDK ne fournit pas de commande indépendante pour `disableNotifications`. Les notifications système peuvent déjà avoir été émises.
- Sur les réponses `GET /channels/{id}/messages`, un repère remplace le contenu filtré tout en gardant l’auteur, l’identifiant, l’ordre et la taille de page. Cela préserve la pagination locale. Les messages déjà affichés, la recherche et les épingles ne sont pas retraités.
- Seules les données fournies avec le message servent à reconnaître une réponse ou une interaction. Aucun chargement de référence ni accès à la liste de mots de BlockKeywords. Les fonctions propres à l’affichage Classic, notamment le regroupement des fils, restent gérées par Discord.
- Le filtre reste inactif pour un compte incertain, un cache indisponible ou plus de 4 096 relations à masquer. Lors d’un événement de relation, il suspend immédiatement le filtrage de l’utilisateur concerné. La mise à jour attend la confirmation par le cache du compte actif. Si le cache tarde trop à refléter le changement, un nouveau chargement peut être nécessaire.
- Les autorisations `gateway`, `rewrite` et `discord_write` servent à lire le cache et à traiter localement les événements et les réponses déjà reçues. Le module n’émet aucune requête, n’injecte aucun événement et n’écrit pas dans le cache.

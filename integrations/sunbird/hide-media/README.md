# HideMedia

Module Rust pour Sunbird Desktop, désactivé par défaut. Dans le menu contextuel d’un message reçu, choisir **Masquer les médias au prochain chargement**. Le même menu permet de les réafficher. Le bouton **Réafficher tous les médias de ce compte** efface toutes les sélections du compte actif après confirmation.

Le repère sous le message distingue le choix en attente du masquage appliqué. Le filtre agit quand Discord reçoit de nouveau les médias dans le salon ouvert, par une mise à jour ou une réponse de chargement de l’historique. Une nouvelle lecture depuis le cache seul ne suffit pas toujours. Après l’annulation du choix ou la désactivation du module, les médias réapparaissent au prochain chargement des données originales.

## Portée

- Les pièces jointes, intégrations, stickers et rangées de composants classiques sont masqués pour les messages choisis. Le filtre conserve le texte, les réactions et les références. Il traite aussi les médias d’un transfert simple en conservant sa légende.
- Dans les messages Components V2, les galeries, fichiers et miniatures sont masqués. Les blocs de texte, les boutons et les conteneurs de spoilers restent en place. Un bloc uniquement composé de médias affiche « Médias masqués ».
- Les messages du compte actif restent intacts pour préserver l’édition des pièces jointes. Les messages vocaux, éphémères, incomplets ou supprimés restent également intacts. Le filtre ignore les données ambiguës, les composants inconnus et les messages JSON de plus de 256 Kio.
- Le stockage local du module contient uniquement les identifiants du compte, du salon et du message. La limite est de 1 024 choix par compte. Aucun texte, fichier ou lien de média n’est enregistré. Chaque nouveau chargement utilise les médias que Discord fournit à ce moment.
- L’autorisation `rewrite` permet de filtrer les événements entrants `MESSAGE_CREATE` et `MESSAGE_UPDATE`. L’autorisation `discord_write` est utilisée uniquement pour les réponses `GET /channels/{id}/messages`. Le module ne lance aucune requête, ne modifie aucun envoi et n’écrit pas directement dans le cache Discord.
- Le SDK `b1e040f` diffuse les mises à jour synthétiques à tous les comptes connectés. Pour garder les choix séparés et éviter de rejouer des médias sur d’autres comptes, le module attend une lecture entrante. Il ne garantit pas de masquer immédiatement ce qui est déjà visible et ne doit pas servir de protection pendant un partage d’écran.

## Vérification

Les tests Rust utilisent des messages fictifs pour vérifier le cycle de masquage et de réaffichage, les transferts, l’isolation des comptes et des salons, les formats exclus et la limite de stockage. La vérification visuelle sur Discord est distincte de ces tests.

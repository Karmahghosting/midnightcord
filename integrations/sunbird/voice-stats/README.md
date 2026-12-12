# VoiceStats sur Sunbird

Sur Windows, active le module optionnel **Midnightcord-VoiceStats.wasm** dans Sunbird et autorise la lecture des événements vocaux. Ouvre le menu d’un utilisateur puis **Temps passé ensemble en vocal** pour consulter la durée cumulée des appels partagés sur cet appareil. Le dialogue s’actualise chaque seconde et se ferme au changement de compte. L’action **Temps vocal** reste accessible depuis un message de cette personne.

La mesure commence quand le module reconnaît le compte, sa session et son salon vocal. Elle compte uniquement les participants observés dans ce salon. La première liste vocale complète reçue pour le salon de serveur confirmé inclut les membres déjà présents. Si Sunbird affiche seulement l’identifiant du canal, la liste complète doit confirmer ce canal et la session vocale du compte actif. Leur durée commence à cette observation. Avec le SDK stable, si le module est activé après la connexion du compte, il attend une nouvelle connexion à la passerelle Discord et une mise à jour vocale de cette session. Un long écart sans observation est ignoré.

Les cumuls sont enregistrés localement toutes les 30 secondes, jusqu’à 256 personnes par compte Discord. Les noms, salons et identifiants de session restent hors du fichier de cumuls.

Le composant utilise le [SDK public Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/tree/771cf46b92cd22ccdd1e31ce1d4a046fb4559639) et se compile avec `corepack pnpm buildSunbird --wasm`.

Avec le SDK qui expose le choix natif d’un salon vocal, compile avec `corepack pnpm buildSunbird --wasm-voice-intent`. Après avoir choisi un salon, la mesure peut commencer si une session du compte actif est confirmée dans ce salon dans les 15 secondes suivantes. Un changement de compte ou un départ annule un choix en attente.

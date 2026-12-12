# VoiceStats sur Sunbird

Sur Windows, active le module optionnel **Midnightcord-VoiceStats.wasm** dans Sunbird et autorise la lecture des événements vocaux. Ouvre le menu d’un utilisateur puis **Temps passé ensemble en vocal** pour consulter la durée cumulée des appels partagés sur cet appareil. Le dialogue s’actualise chaque seconde et se ferme au changement de compte. L’action **Temps vocal** reste accessible depuis un message de cette personne.

La mesure commence quand le module reconnaît le compte, sa session et son salon vocal. Elle compte uniquement les participants observés dans ce salon. Si le module est activé après la connexion du compte, il attend une nouvelle connexion à la passerelle Discord et une mise à jour vocale de cette session. Un long écart sans observation est ignoré.

Les cumuls sont enregistrés localement toutes les 30 secondes, jusqu’à 256 personnes par compte Discord. Les noms, salons et identifiants de session restent hors du fichier de cumuls.

Le composant utilise le [SDK public Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/tree/771cf46b92cd22ccdd1e31ce1d4a046fb4559639) et se compile avec `corepack pnpm buildSunbird --wasm`.

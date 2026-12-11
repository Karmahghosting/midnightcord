# VoiceStats sur Sunbird

Sur Windows, le module optionnel **Midnightcord-VoiceStats.wasm** ajoute l’onglet **Temps vocal** aux profils. Il affiche la durée cumulée des appels partagés sur cet appareil. Active le module dans Sunbird et autorise la lecture des événements vocaux.

La mesure commence quand le module reconnaît le compte, sa session et son salon vocal. Elle compte uniquement les participants observés dans ce salon. Si le module est activé après la connexion du compte, il attend une nouvelle connexion à la passerelle Discord et une mise à jour vocale de cette session. Un long écart sans observation est ignoré.

Les cumuls sont enregistrés localement toutes les 30 secondes, jusqu’à 256 personnes par compte Discord. Les noms, salons et identifiants de session restent hors du fichier de cumuls.

Le composant utilise le [SDK public Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/tree/771cf46b92cd22ccdd1e31ce1d4a046fb4559639) et se compile avec `corepack pnpm buildSunbird --wasm`.

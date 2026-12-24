# VoiceChannelSearch sur Sunbird

Sur Windows x64, la Suite Midnightcord propose **Recherche des salons vocaux** dans ses réglages lorsque Sunbird expose la liste native. Après activation, **Rechercher un salon vocal** est accessible dans les réglages, dans Backpack et dans l’en-tête du salon si celui-ci prend en charge les boutons de plugins. La recherche couvre les salons vocaux et les conférences affichés par Discord dans le serveur actif. Pour chercher dans une catégorie repliée, déplie-la avant d’ouvrir la recherche.

L’option **Inclure les salons vus sur mes autres serveurs ces 10 dernières minutes** permet aussi de combiner le nom du salon et celui d’un serveur récent dans la recherche. Elle est désactivée par défaut. Une fois activée, elle mémorise uniquement en mémoire les identifiants des 256 dernières lignes affichées et leur date de passage. La recherche consulte jusqu’à huit autres serveurs et vérifie dans le cache du compte actif que tu peux toujours voir et rejoindre chaque salon. Les effectifs concernent le serveur actif. Désactiver l’option ou changer de compte efface cet historique.

Choisir un résultat ouvre le salon dans Discord après une seconde vérification. Pour rejoindre la conversation, utilise le contrôle vocal de Discord.

## Sélecteur Discord

Active le composant optionnel sur Windows x64, puis tape `/midnightcord-vocaux` dans un salon de serveur. L’option **salon** utilise le sélecteur natif de Discord, filtré sur les salons vocaux et les conférences. Tape une partie du nom pour retrouver le salon dans la liste du serveur courant. Valider affiche uniquement son identifiant dans une réponse locale.

Le composant utilise le sélecteur de Discord. Avant d’afficher le résultat, il vérifie dans le cache local du compte actif que le salon choisi est un salon vocal ou une conférence du même serveur. Cette vérification couvre aussi le cas où Sunbird fournit le salon affiché sans l’identifiant du serveur. L’action affiche le résultat dans une réponse locale et laisse à Discord les contrôles d’appel.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/voice-channel-search/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_voice_channel_search.wasm -o dist/sunbird/Midnightcord-VoiceChannelSearch.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-VoiceChannelSearch.wasm
```

# VoiceChannelSearch sur Sunbird

Sur Windows x64, la Suite Midnightcord propose **Recherche des salons vocaux** dans ses réglages lorsque Sunbird expose la liste native. Après activation, **Rechercher un salon vocal** est accessible dans les réglages, dans Backpack et dans l’en-tête du salon si celui-ci prend en charge les boutons de plugins. La recherche couvre les salons vocaux et les conférences affichés par Discord dans le serveur actif. Pour chercher dans une catégorie repliée, déplie-la avant d’ouvrir la recherche.

Choisir un résultat ouvre le salon dans Discord après une seconde vérification. Pour rejoindre la conversation, utilise le contrôle vocal de Discord.

## Sélecteur Discord

Active le composant optionnel sur Windows x64, puis tape `/midnightcord-vocaux` dans un salon de serveur. L’option **salon** utilise le sélecteur natif de Discord, filtré sur les salons vocaux et les conférences. Tape une partie du nom pour retrouver le salon dans la liste du serveur courant. Valider affiche uniquement son identifiant dans une réponse locale.

Le composant utilise le sélecteur du client pour respecter les salons affichés dans Discord. Il ne consulte pas la liste brute des salons, ne résout pas les identifiants saisis manuellement et ne déclenche pas d’appel. La recherche porte sur le serveur actif.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/voice-channel-search/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_voice_channel_search.wasm -o dist/sunbird/Midnightcord-VoiceChannelSearch.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-VoiceChannelSearch.wasm
```

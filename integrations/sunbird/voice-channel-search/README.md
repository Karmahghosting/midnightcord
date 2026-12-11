# VoiceChannelSearch sur Sunbird

Active le composant optionnel sur Windows x64, puis tape `/midnightcord-vocaux` dans un salon de serveur. L’option **salon** utilise le sélecteur natif de Discord, filtré sur les salons vocaux et les conférences. Tape une partie du nom pour retrouver le salon dans la liste du serveur courant. Valider affiche uniquement son identifiant dans une réponse locale.

Le composant utilise le sélecteur du client pour respecter les salons affichés dans Discord. Il ne consulte pas la liste brute des salons, ne résout pas les identifiants saisis manuellement et ne déclenche pas d’appel. La recherche porte sur le serveur actif.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/voice-channel-search/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/voice-channel-search/target/wasm32-unknown-unknown/release/midnightcord_voice_channel_search.wasm -o dist/sunbird/Midnightcord-VoiceChannelSearch.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-VoiceChannelSearch.wasm
```

# VoiceChannelLog sur Sunbird

Active ce composant optionnel sur Windows x64. Clique sur **Journal vocal** dans le menu du salon de ton appel ou dans l’en-tête quand Sunbird le permet. Le panneau s’ouvre au-dessus du compte et présente jusqu’à trois événements à la fois, avec **Récent**, **Ancien** et **Fermer**. Le journal garde au plus 48 changements. Les quatre réglages permettent de choisir les arrivées et départs, le micro et le son coupés côté serveur, les caméras et les partages d’écran.

Le suivi exige le même identifiant de session dans `READY` et dans l’événement vocal du compte actif. Selon les événements reçus, il peut commencer après une reconnexion ou rester indisponible. Le premier état observé pour un participant sert de référence et le journal enregistre les transitions observées ensuite. Lorsque Sunbird détecte une sortie d’appel ou un changement d’appel, de compte ou de session, le panneau se ferme et le journal en mémoire s’efface. Le composant utilise le droit Sunbird `gateway` pour lire les événements. Le journal reste en mémoire locale pendant l’appel et les sons du soundboard et activités intégrées sont hors de son périmètre.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/voice-channel-log/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/voice-channel-log/target/wasm32-unknown-unknown/release/midnightcord_voice_channel_log.wasm -o dist/sunbird/Midnightcord-VoiceChannelLog.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-VoiceChannelLog.wasm
```

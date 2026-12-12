# UserVoiceShow sur Sunbird

Ce composant optionnel affiche l’état vocal à côté des participants de l’appel du compte actif, dans la liste des membres et les en-têtes de messages. Active-le dans Sunbird sur Windows x64. Les réglages `showInMemberList` et `showInMessages` reprennent les deux placements de Classic et peuvent être désactivés séparément. Les profils et les actions pour rejoindre un salon restent propres à Classic.

Le composant suit l’appel après un état vocal explicite du compte actif. Dans un serveur, un lot `VOICE_STATE_UPDATE_BATCH` reçu ensuite peut renseigner les participants déjà présents. Les mises à jour individuelles restent disponibles, y compris dans les appels privés et sur les versions de Sunbird sans cet événement. L’état reste en mémoire et est effacé quand le compte quitte l’appel, change de salon ou change de compte. Le composant s’appuie sur [le SDK Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/releases/tag/v0.8.1), [les abonnements en lecture](https://github.com/sunbird-tools/sunbird/blob/v0.8.1/wit/gateway.wit) et [les emplacements d’interface natifs](https://github.com/sunbird-tools/sunbird/blob/v0.8.1/wit/ui.wit).

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/user-voice-show/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_user_voice_show.wasm -o dist/sunbird/Midnightcord-UserVoiceShow.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-UserVoiceShow.wasm
```

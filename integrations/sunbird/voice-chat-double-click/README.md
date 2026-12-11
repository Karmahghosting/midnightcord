# VoiceChatDoubleClick sur Sunbird

Ce composant de bureau séparé est désactivé par défaut. Une fois son réglage activé, la seconde sélection du même salon dans les 500 ms laisse Discord rejoindre le vocal. Le composant mémorise uniquement la dernière sélection en mémoire et réinitialise cet état lorsque le compte ou le réglage change. Il utilise le verdict de l’API native et n’ouvre lui-même aucune connexion.

Le composant cible le SDK public [Sunbird `e97acae`](https://github.com/sunbird-tools/sunbird/commit/e97acae83b985a7ac5d8018110741623c130ecea) et son interface [`hook-voice-join-requests`](https://github.com/sunbird-tools/sunbird/blob/e97acae83b985a7ac5d8018110741623c130ecea/wit/ui.wit). L’API transmet le salon et couvre les sélections vocales que l’hôte lui confie, y compris au clavier s’il les transmet. La version publique 0.8.1 ne fournit pas cette interface. La compatibilité avec Discord officiel 2.0.101321 reste à vérifier dans une version publiée de Sunbird.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/voice-chat-double-click/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/voice-chat-double-click/target/wasm32-unknown-unknown/release/midnightcord_voice_chat_double_click.wasm -o dist/sunbird/Midnightcord-VoiceChatDoubleClick.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-VoiceChatDoubleClick.wasm
```

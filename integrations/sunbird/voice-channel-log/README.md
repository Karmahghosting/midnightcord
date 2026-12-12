# VoiceChannelLog sur Sunbird

Active ce composant optionnel sur Windows x64. Clique sur **Journal vocal** dans le menu du salon de ton appel ou dans l’en-tête quand Sunbird le permet. Le panneau s’ouvre au-dessus du compte et présente jusqu’à trois événements à la fois, avec **Récent**, **Ancien** et **Fermer**. Le journal garde au plus 48 changements. Les réglages couvrent les arrivées, départs et changements de salon, les coupures de micro et de son locales ou imposées par le serveur, les caméras, les partages d’écran et les sons du soundboard.

Le suivi exige le même identifiant de session dans `READY` et dans l’événement vocal du compte actif. Selon les événements reçus, il peut commencer après une reconnexion ou rester indisponible. L’entrée **Toi · Arrivée** correspond au premier état vocal confirmé lorsque le journal commence à suivre un appel. Elle suit le réglage **Arrivées et départs observés** et n’est pas ajoutée lors d’un changement direct de salon.

Quand Sunbird reçoit une liste complète des états vocaux du serveur ou de l’appel privé affiché, les participants déjà présents servent de référence et le journal peut consigner les premières arrivées suivantes. Pour un appel privé ou de groupe, le module vérifie les participants dans le cache du compte actif. Avec une liste partielle, le premier état observé de chaque participant sert de référence pour ses transitions suivantes. La fin confirmée de l’appel privé ferme et efface le journal. Les actions locales et celles de modération portent des libellés distincts. Pour ton compte, le premier état du salon sert aussi de référence. Les changements venant de ton propre appareil s’ajoutent au journal à partir des événements individuels de la session vocale confirmée. Lorsque Sunbird détecte une sortie d’appel ou un changement d’appel, de compte ou de session, le panneau se ferme et le journal en mémoire s’efface. Le composant utilise le droit Sunbird `gateway` pour lire les événements. Il peut traiter des lots de changements et les sons du soundboard pendant un appel serveur confirmé si le client fournit ces événements. Les activités intégrées restent hors de son périmètre.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/voice-channel-log/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_voice_channel_log.wasm -o dist/sunbird/Midnightcord-VoiceChannelLog.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-VoiceChannelLog.wasm
```

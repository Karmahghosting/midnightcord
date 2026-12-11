# ServerInfo sur Sunbird

Active le composant de bureau, puis ouvre **Infos du serveur** dans le menu contextuel d’un serveur. Le panneau affiche son nom, son identifiant et sa date de création. La description, l’identifiant du propriétaire, la langue, le niveau de vérification et les boosts s’affichent lorsque ces champs figurent dans le cache du compte actif.

Comme dans Classic, la fiche s’ouvre depuis la liste des serveurs. Ce port couvre les informations du serveur disponibles localement. Les onglets Amis et Bloqués et le profil interactif du propriétaire restent propres à Classic.

Le composant cible le [SDK public Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/releases/tag/v0.8.1). Le SDK exige l’autorisation `gateway` pour ouvrir son cache en lecture. Le composant consulte une seule fiche à chaque clic et ferme le panneau au changement de compte.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/server-info/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/server-info/target/wasm32-unknown-unknown/release/midnightcord_server_info.wasm -o dist/sunbird/Midnightcord-ServerInfo.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-ServerInfo.wasm
```

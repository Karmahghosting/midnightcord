# ServerInfo sur Sunbird

Active le composant de bureau, puis ouvre **Infos du serveur** dans le menu contextuel d’un serveur. Le panneau affiche son nom, son identifiant et sa date de création. La description, le propriétaire, la langue, le niveau de vérification et les boosts s’affichent lorsque ces champs figurent dans le cache du compte actif. Si le propriétaire est confirmé dans ce cache, la fiche affiche son nom et **Voir l’avatar du propriétaire** ouvre son avatar pour ce serveur ou son avatar global disponible. [Formats d’images Discord](https://docs.discord.com/developers/reference#image-formatting)

Comme dans Classic, la fiche s’ouvre depuis la liste des serveurs. Le module **Amis dans ce serveur** de la suite de bureau ouvre les listes d’amis et d’utilisateurs bloqués ou ignorés. L’ouverture du profil Discord complet du propriétaire reste à porter.

Le composant cible le [SDK public Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/releases/tag/v0.8.1). Le SDK exige l’autorisation `gateway` pour ouvrir son cache en lecture. Le composant consulte une seule fiche à chaque clic et ferme le panneau au changement de compte.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/server-info/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_server_info.wasm -o dist/sunbird/Midnightcord-ServerInfo.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-ServerInfo.wasm
```

# Alias d’émojis sur Sunbird

Active **Midnightcord Emoji Aliases** dans Sunbird sur un client de bureau compatible. Dans les réglages du composant, sélectionne **Gérer les alias d’émojis**. Saisis un nom et un émoji Unicode ou le code Discord d’un émoji de serveur (`<:nom:id>` ou `<a:nom:id>`), puis enregistre. Tu peux reprendre le code copié avec CopyEmojiMarkdown. La palette insère ce code dans le brouillon. Discord contrôle les droits d’utilisation des émojis.

Les alias du compte actif s’affichent dans la même boîte. Tu peux les retirer un par un ou tous ensemble après confirmation.

Les commandes restent disponibles depuis le composeur.

- `/midnightcord-emoji-alias ajouter` prend un `nom` et un `emoji` Unicode ou un code Discord. Un nouveau nom pour le même émoji remplace son alias précédent.
- `/midnightcord-emoji-alias lister` affiche les alias enregistrés pour le compte actif.
- `/midnightcord-emoji-alias retirer` supprime l’alias donné dans `nom`.

Saisis `:` puis le début d’un alias pour l’insérer dans ton brouillon. Les alias sont conservés localement, avec un maximum de 32 par compte.

## Compilation

Le composant cible le SDK Sunbird de bureau **v0.8.1**, révision `771cf46b92cd22ccdd1e31ce1d4a046fb4559639`.

    rustup target add wasm32-unknown-unknown
    cargo test --manifest-path integrations/sunbird/emoji-aliases/Cargo.toml
    cargo build --manifest-path integrations/sunbird/emoji-aliases/Cargo.toml --release --target wasm32-unknown-unknown
    wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_emoji_aliases.wasm -o dist/sunbird/Midnightcord-EmojiAliases.wasm
    wasm-tools validate --features component-model dist/sunbird/Midnightcord-EmojiAliases.wasm

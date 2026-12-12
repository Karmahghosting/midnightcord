# CallTimer sur Sunbird

Ce composant de bureau affiche la durée de ton appel dans le panneau du compte. Active **Afficher mon compteur vocal** pour suivre les nouveaux appels, les changements de salon et les déconnexions observés sur ton appareil. Le compteur propose le format chronomètre ou détaillé et l’affichage facultatif des secondes. Dans un appel privé affiché, le compteur utilise aussi le démarrage et la fin d’appel transmis par Sunbird lorsque la présence de ton appareil est confirmée.

Pour afficher les durées des autres participants, active **Chronométrer les participants de mon appel serveur**, puis choisis **Voir les chronos de l’appel**. Le dialogue natif indique le temps écoulé depuis la première présence observée de chacun dans l’appel actif. **Me montrer dans les chronos des participants** ajoute ton chrono à cette liste. Les données restent en mémoire et la boîte se ferme en quittant l’appel. L’affichage dans les lignes du salon vocal et les couleurs de rôle restent à porter.

Le composant cible le [SDK public Sunbird v0.8.1](https://github.com/sunbird-tools/sunbird/releases/tag/v0.8.1). Il utilise [les abonnements en lecture](https://github.com/sunbird-tools/sunbird/blob/v0.8.1/wit/gateway.wit) et [le panneau natif](https://github.com/sunbird-tools/sunbird/blob/v0.8.1/wit/ui.wit). Il attend l’événement READY du compte actif avant de suivre les états vocaux de son appareil. Si celui-ci est déjà passé, le compteur commence après la prochaine reconnexion. La durée est calculée à partir du premier état vocal observé sur ce client. Le composant conserve ses données en mémoire uniquement.

Pour un SDK qui fournit `hook-voice-join-requests`, compile la suite avec `corepack pnpm buildSunbird --wasm-voice-intent`. CallTimer commence après confirmation que le compte actif a rejoint le salon sélectionné dans les quinze secondes, y compris si l’identifiant de la session vocale diffère de celui de Discord. La sélection du salon et la connexion restent gérées par Discord.

```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path integrations/sunbird/call-timer/Cargo.toml --release --target wasm32-unknown-unknown
wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_call_timer.wasm -o dist/sunbird/Midnightcord-CallTimer.wasm
wasm-tools validate --features component-model dist/sunbird/Midnightcord-CallTimer.wasm
```

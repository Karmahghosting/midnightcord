# Sons des heures calmes sur Sunbird

Active le composant **Midnightcord-QuietHoursSounds** dans les plugins Sunbird, puis active **Couper les sons pendant les heures calmes**. Renseigne le début et la fin au format HH:MM, en heure locale. Une plage peut traverser minuit. Les réglages prennent effet dès leur modification. Les transitions horaires se font dans les quinze secondes.

Avec la suite de bureau compilée avec `--wasm`, **Inclure les horaires du mode calme dans mes sauvegardes** permet d’exporter les trois réglages au format Classic. Tu peux aussi autoriser leur réception dans une session Cloud. Le début et la fin conservent le format HH:MM et sont interprétés dans l’heure locale de chaque appareil.

Sunbird baisse les sons et les sonneries du client à zéro pendant la plage. La voix et la vidéo continuent de jouer. À la fin de la plage, le volume choisi dans NotificationVolume reprend effet. Les exceptions pour les contacts VIP et le récapitulatif d’alertes de Classic nécessitent des interfaces de notification supplémentaires.

    rustup target add wasm32-unknown-unknown
    cargo build --manifest-path integrations/sunbird/quiet-hours/Cargo.toml --release --target wasm32-unknown-unknown
    wasm-tools component new integrations/sunbird/target/wasm32-unknown-unknown/release/midnightcord_quiet_hours_sounds.wasm -o dist/sunbird/Midnightcord-QuietHoursSounds.wasm
    wasm-tools validate --features component-model dist/sunbird/Midnightcord-QuietHoursSounds.wasm

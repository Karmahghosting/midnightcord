# Visionneuse Windows ImageZoom

La loupe suit le pointeur quand le clic gauche est maintenu sur l’image. La molette règle le zoom de 1 à 50× et Maj+molette règle le diamètre de 50 à 1 000 pixels. Le zoom conserve le pixel situé sous le pointeur. Le calcul retourne la partie utile de l’image, sa destination et la forme du masque. Le rendu GDI+ redessine le même bitmap derrière un masque circulaire ou carré et prend en charge l’interpolation au plus proche. [Recadrage et mise à l’échelle GDI+](https://learn.microsoft.com/en-us/windows/win32/gdiplus/-gdiplus-cropping-and-scaling-images-about) · [Masque GDI+](https://learn.microsoft.com/en-us/windows/win32/api/gdiplusgraphics/nf-gdiplusgraphics-graphics-setclip%28constgraphicspath_combinemode%29)

La DLL décode les PNG et JPEG statiques et les GIF fournis en mémoire. Chaque fichier peut peser jusqu’à 4 Mio, avec une toile de 16 mégapixels et de 8 192 pixels par côté au maximum. Une fois l’image vérifiée, la DLL peut ouvrir sa propre fenêtre redimensionnable. Échap et la fermeture Windows arrêtent la session. À la perte de capture de la souris, la loupe disparaît. [Flux mémoire Windows](https://learn.microsoft.com/en-us/windows/desktop/api/shlwapi/nf-shlwapi-shcreatememstream) · [Coordonnées de la souris](https://learn.microsoft.com/en-us/windows/win32/learnwin32/mouse-movement) · [Capture et molette](https://learn.microsoft.com/en-gb/windows/win32/inputdev/about-mouse-input)

Pour un GIF, le fil de la visionneuse vérifie le flux LZW et les limites de chaque image avant le rendu GDI+. Le budget est de 120 images, 32 millions de pixels de toile cumulés et une minute par cycle. Les délais de zéro ou un centième de seconde passent à 100 ms et un délai individuel est plafonné à 10 s. La lecture suit les répétitions de l’image dans la limite de cinq minutes par fenêtre et reste fixe sur la dernière image affichable après ce délai. La révocation arrête l’attente et ferme la fenêtre. [Vérifications du décodeur GIF](https://docs.rs/gif/0.14.2/gif/struct.DecodeOptions.html) · [Sélection des images dans GDI+](https://learn.microsoft.com/en-us/windows/win32/api/gdiplusheaders/nf-gdiplusheaders-image-selectactiveframe)

## Interface native

L’appelant doit vérifier la pièce jointe et le compte actif, puis appeler `midnightcord_image_open` via `native.call` après un clic explicite. Le texte comporte une ligne `IZ1 <zoom> <diametre> <vitesse> <flags>`, un saut de ligne et les seuls octets de l’image en Base64 standard avec padding. Les bornes sont respectivement 1–50, 50–1 000 et 0,1–5. Les quatre bits des options, du moins au plus significatif, règlent le sens de la molette, la conservation du zoom entre deux clics dans la fenêtre, le masque carré et l’interpolation au plus proche. La configuration Classic par défaut s’écrit `IZ1 2 100 0.5 3`.

- `midnightcord_image_open` renvoie un identifiant décimal dans `{"id":"1"}` ou un objet `error`. Une seule ouverture ou fenêtre peut être active.
- `midnightcord_image_poll` prend cet identifiant et renvoie un objet `status` avec `opening`, `open`, `closed` ou `failed`. Si la conservation est activée et qu’une loupe a réellement été peinte, la réponse `open` ou `closed` inclut les numéros `zoom` et `diameter` de son dernier rendu. Après une fermeture normale, l’appelant peut conserver ces valeurs pour la prochaine ouverture. Les valeurs d’une session révoquée ou d’un ticket précédent ne sont plus accessibles.
- `midnightcord_image_close` demande la fermeture de cette session et renvoie `{"revoked":true}`. L’appelant doit le déclencher si le compte ou le salon change. Sunbird annule aussi la session au déchargement de la DLL.

`integrations/sunbird/native-image-viewer/build.ps1 -OutputDirectory dist/sunbird/native` produit la DLL sur Windows x64. Passe son adresse HTTPS à `buildSunbird --native-image-viewer-library-url` pour intégrer ImageZoom à la suite de bureau avec son empreinte SHA-256. Le menu vérifie l’image du salon actif, utilise le lien signé renvoyé par Discord et ouvre la loupe après le clic. [Liens signés des pièces jointes Discord](https://docs.discord.com/developers/reference#signed-attachment-cdn-urls)

`cargo test --locked --manifest-path integrations/sunbird/native-image-viewer/Cargo.toml` vérifie la géométrie, le décodage, les délais GIF et les pixels peints en mémoire, sans créer de fenêtre. La validation visuelle dans le client réel reste à faire.

## ImageOptimizer sous Windows

La même bibliothèque fournit ImageOptimizer à la suite de bureau dont le SDK expose les sélecteurs de fichiers. Le bouton **Optimiser une image locale** ouvre les réglages de la copie. Le traitement utilise les octets choisis par l’utilisateur et garde le résultat en mémoire jusqu’au sélecteur d’enregistrement.

PNG, JPEG et WebP statiques sont acceptés jusqu’à 8 Mio, 16 000 000 pixels et 16 384 px par côté. La sortie est limitée à 8 Mio et 4 096 px par côté. L’encodeur applique l’orientation disponible avant le redimensionnement et recrée l’image. PNG et WebP gardent la transparence. Le JPEG utilise le fond blanc ou noir sélectionné. JPEG et WebP appliquent la qualité de 10 à 100. [Image](https://docs.rs/crate/image/latest) · [Encodeur WebP](https://developers.google.com/speed/webp/docs/api)

Le protocole `IO1` utilise le même chargement natif épinglé par SHA-256 que l’interface de loupe.

- `midnightcord_optimize_info` reçoit `IO1` et annonce la version, la limite d’octets et la taille de lecture.
- `midnightcord_optimize_start` reçoit `IO1 <taille> <png|jpeg|webp> <qualite> <white|black>`, un saut de ligne et les octets de l’image en Base64 standard. Un ticket réserve un seul traitement de l’image en arrière-plan.
- `midnightcord_optimize_poll` reçoit le ticket et annonce la progression ou les dimensions, le format et la taille du résultat.
- `midnightcord_optimize_read` reçoit le ticket et un décalage. Le résultat est lu par blocs Base64 de 192 Kio d’octets décodés.
- `midnightcord_optimize_cancel` révoque le ticket et libère le résultat. Un résultat disponible expire après deux minutes.

Les tests Windows incluent les trois encodeurs, la qualité JPEG et WebP, l’orientation, la transparence, les refus d’images animées, la révocation et les échanges par blocs.

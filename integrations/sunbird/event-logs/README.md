# Journal des mentions sur Sunbird

Active le composant **Midnightcord EventLogs** dans les paramètres Sunbird, puis **Activer le journal des mentions**. Ouvre un salon textuel de serveur et sélectionne **Ouvrir le journal des mentions** dans les paramètres pour confirmer le suivi. Quand il est actif, le menu d’un message du salon peut aussi ouvrir le journal.

Le journal garde l’heure et les identifiants de 80 mentions directes, pendant 30 minutes au maximum. Il distingue les nouveaux messages des modifications vérifiées. Sélectionne une entrée pour copier le lien si le message est encore vérifiable. **Actualiser** recharge la liste et **Vider le journal** laisse la session en cours. **Arrêter le suivi**, un changement de compte ou un changement de salon supprime la session.

Le composant utilise le contexte et le cache en lecture seule de Sunbird v0.8.2. Sur desktop, Sunbird peut indiquer le salon sans le serveur. Le composant confirme le compte, le salon et son serveur par une entrée exacte et unique dans le cache. Une seconde vérification limite chaque notification au message et à sa mention du compte actif. Le journal conserve uniquement les identifiants et l’heure en mémoire.

La suite JavaScript fournit des filtres, des aperçus et l’export des mentions.

# Lost Horizon v7.1 : mise en ligne sur Render

Ce dossier contient le jeu (`public/index.html`), le serveur multijoueur (`server.js`) et la configuration Render (`render.yaml`).

## 1. Mettre le code sur GitHub
1. Crée un compte sur github.com, puis un dépôt **privé** nommé `lost-horizon` (bouton « New »).
2. Sur la page du dépôt, clique **« uploading an existing file »**.
3. Glisse **tout le contenu** du dossier `lost-horizon` : `server.js`, `package.json`, `render.yaml`, `.gitignore`, `README.md` et le dossier `public`. Ne mets pas de dossier `node_modules`.
4. Clique **« Commit changes »**.

## 2. Déployer sur Render
1. Crée un compte sur render.com et relie-le à GitHub.
2. Dans le tableau de bord : **New → Blueprint**, puis choisis le dépôt `lost-horizon`.
3. Render lit `render.yaml` et crée deux choses : le serveur web `lost-horizon` et la base de données `lost-horizon-db`. Clique **Apply**.
4. Attends la fin du déploiement (2 à 5 minutes). L’adresse du jeu s’affiche en haut du service, du type `https://lost-horizon-xxxx.onrender.com`.

Si Render refuse un nom d’offre (`plan`) dans `render.yaml`, choisis l’offre directement dans le tableau de bord. Les offres gratuites existent, mais le serveur gratuit s’endort après 15 minutes sans joueur et la base gratuite expire au bout de 30 jours : pour une vraie sortie, prends les offres payantes.

## 3. Jouer
Ouvre l’adresse du jeu. Un écran demande un pseudo et un mot de passe : si le pseudo est nouveau, le compte est créé. Le bouton « Jouer hors ligne » lance le mode solo.

## 4. Mettre à jour le jeu
Remplace `public/index.html` dans GitHub par la nouvelle version (ou modifie `server.js`), puis valide. Render redéploie tout seul. Les sauvegardes sont dans la base Postgres : elles ne sont pas effacées par une mise à jour.

## 5. Tester sur ton ordinateur (facultatif)
Installe Node.js 20 ou plus, puis dans le dossier : `npm install` et `npm start`, et ouvre http://localhost:3000. Sans base de données, les sauvegardes vont dans `data.json`.

## Ce que fait le serveur
- Comptes joueurs (mot de passe chiffré avec scrypt, jeton signé).
- Temps réel par WebSocket : présence des joueurs, coups, éliminations.
- Base de données : sauvegardes, bases, coffres, sacoches, drapeaux, marché, classements.
- Anti-triche : chacun ne peut modifier que sa propre sauvegarde. Les gains de pièces, d’XP, de niveaux et d’éliminations sont limités selon le temps écoulé depuis la dernière sauvegarde, les valeurs impossibles (dégâts du Titan, score de pêche, passe de saison) et les sauvegardes géantes sont refusées, chaque refus est noté dans les logs Render (`[anti-triche]`). Les dégâts envoyés sont plafonnés et le nombre de messages par seconde est limité.

## Limites connues
- Les sauvegardes faites sur la version Claude ne sont pas transférées : les joueurs repartent de zéro sur cette version.
- Le serveur ne simule pas le jeu lui-même : un tricheur expérimenté peut encore tricher dans les limites des contrôles ci-dessus.
- Pas encore de réinitialisation de mot de passe ni de connexion avec Discord.

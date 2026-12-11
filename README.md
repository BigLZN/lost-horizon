# Lost Horizon v7.30.1 (alpha) : mise en ligne sur Fly.io

Ce dossier contient le jeu (`public/index.html`), le serveur multijoueur (`server.js`), la page des conditions de vente (`public/cgv.html`) et la configuration Fly.io (`fly.toml`, `Dockerfile`). `catalog.json` et `mypub.json` sont aussi nécessaires au serveur pour le catalogue des achats et la vérification des codes Discord ; garde-les dans le déploiement. `mypub.json` contient uniquement la clé publique, jamais la clé privée de signature.

## 1. Installer l’outil Fly (une seule fois)
- Windows (PowerShell) : `pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"`
- Mac / Linux : `curl -L https://fly.io/install.sh | sh`

Puis connecte-toi : `fly auth login`

## 2. Première mise en ligne
Dans un terminal, place-toi dans le dossier `lost-horizon`, puis :

1. `fly launch --no-deploy`
   Réponds **oui** pour garder le `fly.toml` existant. Choisis un nom d’app (il remplace `lost-horizon` dans `fly.toml`) et la région Paris (`cdg`). Refuse la base de données proposée si tu en crées une à l’étape suivante.
2. Base de données (obligatoire : sans elle, les sauvegardes sont perdues à chaque redéploiement) :
   `fly postgres create --name lost-horizon-db --region cdg`
   puis `fly postgres attach lost-horizon-db`
   La commande `attach` crée toute seule la variable `DATABASE_URL`. Tu peux aussi utiliser une autre base Postgres (Neon, Supabase…) : mets alors son adresse avec `fly secrets set DATABASE_URL=…`.
3. Les secrets (remplace les valeurs) :
   `fly secrets set SECRET=une-longue-phrase-secrete-au-hasard ADMIN_KEY=une-cle-admin-longue-et-aleatoire PUBLIC_URL=https://ton-app.fly.dev DISCORD_WEBHOOK_URL=ton-lien-de-webhook`
4. `fly deploy`
5. **Important** : `fly scale count 1`
   Le serveur garde les joueurs en mémoire : il doit tourner sur **une seule machine**, sinon les joueurs ne se voient pas entre eux.

Le jeu est en ligne sur `https://ton-app.fly.dev`.

## 3. Mettre à jour le jeu
Remplace les fichiers par ceux du nouveau zip, puis `fly deploy`. Les sauvegardes sont dans Postgres : elles restent.
Voir ce qui se passe sur le serveur : `fly logs`

## 4. Panel d’administration et signalements
- Ouvre `https://ton-app.fly.dev/admin` et saisis la valeur de `ADMIN_KEY`. Elle est envoyée dans un en-tête HTTPS, jamais dans l’URL.
- Le panel permet de traiter les signalements, rechercher les joueurs, bannir/débannir, muter/démuter le chat, consulter les échanges et garder un journal des actions.
- Les échanges directs et ceux du marché sont enregistrés après le déploiement du suivi. Les montants élevés (100 000 pièces ou plus) et les échanges répétés entre deux joueurs en une heure sont signalés pour vérification manuelle ; aucune sanction n’est automatique.
- Les signalements sont aussi envoyés dans Discord si `DISCORD_WEBHOOK_URL` est défini et valide. Les signalements fonctionnent sans connexion (limite : un par 30 secondes et adresse IP). En cas d’échec Discord, vérifie le secret avec `fly secrets list` (ne partage pas sa valeur) et consulte `fly logs`.

Ne mets jamais le lien du webhook ni tes clés dans le code ou sur GitHub : seulement avec `fly secrets set`.

## 5. Vendre le passe premium (4,99 €) avec Stripe
Le jeu fonctionne sans Stripe : le bouton d’achat affiche alors « le paiement n’est pas encore ouvert ».
1. Crée un compte sur stripe.com et active-le (identité, IBAN).
2. Stripe → **Développeurs → Clés API** : copie la **clé secrète** (`sk_test_…` pour tester, `sk_live_…` pour de vrai).
3. `fly secrets set STRIPE_SECRET_KEY=sk_test_…`
4. Conseillé : Stripe → **Développeurs → Webhooks → Ajouter un endpoint**, URL `https://ton-app.fly.dev/api/stripe/webhook`, événement `checkout.session.completed`. Puis `fly secrets set STRIPE_WEBHOOK_SECRET=whsec_…`
5. Teste avec la carte `4242 4242 4242 4242` (date future, n’importe quel code), puis remplace par la clé `sk_live_…`.

**Avant de vendre** : complète `public/cgv.html` (les passages surlignés : ton nom ou ta société, adresse, e-mail, médiateur). Vendre te fait percevoir un revenu : déclare-le (par exemple en micro-entreprise) et renseigne-toi sur la TVA. Ce n’est pas un conseil juridique ni fiscal.

## 6. Tu étais sur Render avant ?
Si des joueurs avaient déjà des comptes sur Render, copie la base avant de supprimer Render :
`pg_dump "ADRESSE_EXTERNE_RENDER" > sauvegarde.sql`, puis dans un autre terminal `fly proxy 15432:5432 -a lost-horizon-db` et `psql "postgres://postgres:MOT_DE_PASSE@localhost:15432/NOM_DE_LA_BASE" < sauvegarde.sql`
(le mot de passe et le nom de la base s’affichent lors de `fly postgres attach`). Sinon, tout le monde repart de zéro, ce qui est normal pour une alpha.

## 7. Tester sur ton ordinateur (facultatif)
Node.js 20 ou plus, puis dans le dossier : `npm install` et `npm start`, et ouvre http://localhost:8080. Sans base de données, les sauvegardes vont dans `data.json`.

## Ce que fait le serveur
- Comptes joueurs (mot de passe chiffré avec scrypt, jeton signé), une seule session par compte.
- Temps réel par WebSocket : présence des joueurs, coups, éliminations.
- Base de données : sauvegardes, bases, marché, classements, achats, signalements de bugs.
- Anti-triche : gains limités selon le temps, valeurs impossibles refusées, achats vérifiés côté serveur, dégâts plafonnés, nombre de messages limité.

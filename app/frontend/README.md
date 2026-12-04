# Frontend — Pixel Canvas

Canvas 100 000 × 100 000 temps réel (≈ 153 000 tuiles de 256×256, chargées à la demande), utilisable en web et en Discord Activity.
Vite + TypeScript, rendu Canvas 2D. Deux dépendances runtime, chargées à la demande : le SDK Discord (dans une Activity
seulement) et le SDK Firebase (après la connexion, adaptateur GCP).

Documentation de la piste front : [docs/frontend.md](../../docs/frontend.md) (architecture et choix de conception),
[docs/frontend-security.md](../../docs/frontend-security.md) (ce qui est public et pourquoi),
[docs/open-source-frontend.md](../../docs/open-source-frontend.md) (chaque dépendance justifiée).

## Commandes

```sh
npm install
npm run dev        # backend mock en navigateur, aucun cloud requis
npm run lint && npm run typecheck && npm test
npm run build      # un build par run de déploiement, config lue à l'exécution (services GCP réels)
```

## Architecture

- `src/contract.ts` : contrat front/backend (`TileSource`, `RealtimeChannel`, `Api`).
  Le mock (`src/backend/mock.ts`) et l'implémentation GCP sont interchangeables.
- `src/canvas/` : géométrie viewport, `TileManager` (tuiles 256×256), rendu, contrôles.
- `src/ui/hud.ts` : coordonnées, « aller à », inspecteur de pixel, overlay debug (touche `d`).

## Dessin

- Outils : **Inspect** (`V`, clic = sélection + « Paint this pixel ») et **Brush** (`B`, largeur et hauteur de 1 à 10 000 dans deux champs, `[` / `]` les changent ensemble).
  En mode brush : glisser dessine ; déplacement avec clic milieu/droit, `Espace`+glisser ou deux doigts.
- Un trait est interpolé (Bresenham), dédupliqué, affiché tout de suite puis envoyé au relâchement par lots de 490 px max
  (un lot toutes les 250 ms) via `Api.draw(pixels, batchId)` (gateway → proxy → broker). Jamais d'écriture directe dans le stockage.
- Rendu optimiste (`DrawController.pending`) : le pixel s'affiche tout de suite, puis l'écho temps réel le remplace.
  Rejeté (quota, pause) ou sans réponse sous 15 s : il disparaît avec un message.
- Mock : limite de 20 px/min par défaut ; `?limit=1000` dans l'URL ou `__mock.setLimit(n)` / `__mock.setPaused(true)` en console.

## Règles clés

- **Pas de polling** : `setInterval` est interdit par ESLint (sauf dans le mock qui simule
  des utilisateurs distants). Le canvas ne se met à jour que par événements.
- Une tuile en cache est toujours abonnée au temps réel ; sortir du viewport (+1 tuile de marge)
  supprime le raster **et** l'abonnement, donc le cache n'est jamais périmé.
- **Raster d'abord, abonnement ensuite** : `loadTile` renvoie le raster et sa `version` (le `t` de son pixel le plus récent) ;
  `subscribeTile(..., { since: version })` livre alors seulement ce que le raster n'a pas, puis les changements en direct.
  Aucun pixel perdu entre les deux, et aucun tampon à gérer côté front.
- Le mock est exclu des bundles `dev`/`prd` (tree-shaking via `__BACKEND__`).
- Aucun secret côté front. Le `client_id` Discord (public, un par environnement) vient aussi de `/config.json`.
- **Build once, deploy everywhere** (cf. `deploy-env.yml`) : le build ne contient rien de spécifique
  à un environnement. L'URL de l'API Gateway, le `client_id` Discord et la config Firebase sont lus au runtime dans
  `/config.json` (voir `src/runtimeConfig.ts`), à générer depuis la stack Terraform `serverless`.
  Le mock n'est actif que pour `npm run dev`.

## Limite connue

Zoom arrière plafonné à 0,5× (≈ 100 tuiles) : à cette échelle on voit ~1 % de la largeur de la grille.
Une couche d'aperçu sous-échantillonnée (mini-map) devient nécessaire pour s'y repérer ; en attendant,
le formulaire « aller à (x, y) » permet de se téléporter.

## Auth Discord (web + Activity)

`src/auth/` : flux web (redirect code + PKCE, `state` anti-CSRF) et flux Activity (`@discord/embedded-app-sdk`),
token en mémoire uniquement. Réglages du Developer Portal, mappings d'URL et contrat de `POST /auth/discord` :
voir [docs/discord-activity.md](../../docs/discord-activity.md). En `npm run dev`, un utilisateur factice est utilisé.

# Modèle de données : Firestore et buckets

> Infra : `infra/serverless/firestore.tf`, `firestore.rules`, `storage.tf` (issue #59). Contrat côté navigateur :
> [frontend-contract.md](frontend-contract.md). Sujet : 3.1, 3.3, C06 §4, C07 §3.4 et §5.

La grille fait `100 000 x 100 000` pixels (le sujet en exige au moins `10 000 x 10 000`). Ce document explique comment on la
stocke sans « document géant », comment le navigateur la charge vite et reste à jour sans polling, et qui a le droit de
lire ou d'écrire quoi.

## 1. Où vit chaque donnée

| Donnée | Stockage | Écrit par | Lu par |
|---|---|---|---|
| État courant des pixels | Firestore `pixels/{x}_{y}` | worker de dessin (IAM) | navigateur (règles), inspection, rendu des tuiles |
| Pause globale, génération de la grille | Firestore `session/state` | worker de commandes (IAM) | navigateur, workers |
| Quota d'un utilisateur `{limit, used, windowStart, override}` | Firestore `users/{uid}` | worker de dessin, `override` par le worker de commandes (IAM) | son propriétaire seulement |
| Pixels refusés | Firestore `userEvents/{uid}_{batchId}` (TTL) | worker de dessin (IAM) | son propriétaire seulement |
| Lots déjà traités | Firestore `processedBatches/{uid}_{batchId}` (TTL) | worker de dessin (IAM) | workers uniquement |
| Commandes Discord déjà traitées | Firestore `processedCommands/{interactionId}` (TTL) | worker de commandes (IAM) | workers uniquement |
| Bail et compteur de rendu d'une tuile | Firestore `tileState/{tx}_{ty}` (`seq`, `owner`, `leaseUntil`) | `tile-renderer` (IAM) | `tile-renderer` uniquement (règles : refusé) |
| Raster de chaque tuile | bucket privé `<projet>-tiles`, `{tx}/{ty}.png` | worker de rendu (IAM) | fonction de lecture des tuiles (IAM) |
| Images `/snapshot` | bucket privé `<projet>-snapshots` | snapshot-worker (IAM) | notifier, qui signe une URL courte |

Règle simple, celle de C06 §4.4 : **état structuré dans Firestore, fichiers dans un bucket**. Un bucket ne sert jamais de
base de données (piège C07 §5), et Firestore ne stocke pas d'images.

## 2. Découpage (chunking) : un document par pixel peint, groupé par tuile

```
pixels/{x}_{y} = { x, y, tile: "tx_ty", c: 0xRRGGBB, a: "<id Discord>", an: "alice", t: <timestamp serveur> }
```

- **Un document par pixel peint**, jamais un document par grille ni par tuile. Une grille vide ne coûte rien ; on ne
  stocke que ce qui a été dessiné (C06 §4.3 : « store only painted pixels »).
- **Pourquoi pas un document par tuile ?** Une tuile de 256x256 dans un seul document dépasserait vite la limite de 1 Mio
  d'un document (65 536 pixels avec auteur et date), et deux dessins sur la même tuile se disputeraient le même document
  (Firestore tient environ une écriture par seconde et par document). Avec un document par pixel, deux utilisateurs ne se
  gênent que s'ils peignent **le même pixel**.
- **Le champ `tile`** (`tx_ty`, avec `tx = floor(x / 256)`) regroupe les pixels par tuile sans changer la clé. Il sert à
  l'index composite `(tile, t)` ci-dessous et au rendu des rasters.
- **Clé `{x}_{y}`** : écrire un pixel est un `set` sur une clé connue, l'inspection (`GET /pixels/{x}/{y}`) est une lecture
  directe, sans requête.
- **Auteur et date** (sujet 3.3) : `a` (id Discord), `an` (nom affiché, copié à l'écriture pour ne pas relire un profil) et
  `t` (horodatage **serveur**, `serverTimestamp()`, identique quelle que soit l'instance du worker).

### Décision C : tuiles de 256x256 (DÉCISION PROVISOIRE)

256 est un compromis : `391 x 391` tuiles pour toute la grille, une centaine à l'écran au zoom minimum, un PNG de 256x256
pèse quelques Kio. Plus petit (64x64) multiplierait les listeners et les requêtes de rasters par 16 ; plus grand (1024)
ferait télécharger beaucoup de pixels hors écran. C'est la taille par défaut des cartes web, que le front utilise déjà.
Alternative : 512x512 (4 fois moins de listeners, rasters plus lourds). À valider avec Quentin (workers).

## 3. Deltas : le navigateur ne reçoit que les pixels qui changent

Pour chaque tuile visible, le front :

1. télécharge le raster et lit sa version `v` (chunk `Tile-Version` du PNG, le `t` du pixel le plus récent qu'il contient) ;
2. ouvre un listener Firestore `pixels where tile == "tx_ty" and t > v orderBy t limit 10000`.

Le premier résultat ne contient que les pixels plus récents que le raster, puis chaque écriture arrive en **delta** (temps
réel, sans polling, C07 §3.3). Aucun pixel n'est perdu entre le raster et l'abonnement, puisque l'abonnement part de la
version exacte du raster.

- **Index composite `(tile ASC, t ASC)`** : une égalité sur `tile` plus une inégalité sur `t` l'exige. Il est créé par
  Terraform (`google_firestore_index`), pas à la main depuis le lien d'erreur de la console.
- **`limit(10000)`** : c'est la plus grande limite que Firestore accepte sur ces requêtes (l'émulateur ne la vérifie
  pas : avec `65536`, toutes les écoutes de tuiles échouaient en production, #178). Une tuile peut contenir
  `256 x 256 = 65 536` pixels : quand un résultat est plein, les pixels plus récents sont hors de la fenêtre, donc le
  front réécoute à partir du `t` le plus récent reçu (`t >= dernier`, un pixel de la même milliseconde arrive deux fois,
  sans effet). Les règles refusent toute requête sans limite ou au-delà de 10 000 : quelqu'un qui interrogerait toute la
  collection ne pourrait pas lire (et nous faire payer) plus de 10 000 documents par requête.
- **Pas d'index simple sur `pixels.t`** : `t` ne fait que croître. Un index sur une valeur croissante envoie toutes les
  écritures au même endroit, ce qui plafonne la collection vers 500 écritures/s. Aucune requête n'utilise `t` seul,
  l'index est donc désactivé (`google_firestore_field`) ; l'index composite, lui, commence par `tile` et répartit la charge.
- **Effacement** (`/admin clear`) : voir « Effacement de la grille » ci-dessous. Pas de delta par pixel : un seul signal.

### Effacement de la grille (`/admin clear`)

Supprimer jusqu'à 10^10 documents dans une commande ne passe pas à l'échelle (temps, coût, timeout du worker). On
**change de génération** à la place, en O(1) :

```
session/state = { paused, clearedAt: <timestamp serveur>, epoch: n + 1, updatedAt, updatedBy }
```

- Le worker de commandes écrit `clearedAt` et incrémente `epoch` dans une transaction avec son marqueur
  d'idempotence (`processedCommands/{interactionId}`) : une commande relivrée n'efface pas deux fois.
- **Un pixel est visible seulement si `t > clearedAt`.** Les deux sont des horodatages serveur, donc comparables.
  Tous les lecteurs appliquent la règle : rendu des tuiles et `/get` (`src/lib/canvas.js`), inspection
  `GET /pixels/{x}/{y}` (404), snapshots.
- Le worker publie un seul `pixel.processed { cleared: true, pixels: [] }` (même `batchId` `clear-<interaction>` à
  chaque livraison) pour le rendu des tuiles et le temps réel.
- Le navigateur écoute déjà `session/state` : quand `clearedAt` change, il oublie ses deltas et recharge les rasters
  (un raster rendu avant l'effacement n'est plus servi, voir §4 « Après un effacement »).
- Les anciens documents restent jusqu'à ce que le pixel soit repeint (le `set` du worker de dessin les écrase). Une
  purge en arrière-plan (lots de suppressions des documents `t <= clearedAt`) est possible plus tard ; elle n'est pas
  nécessaire à la justesse, seulement au coût de stockage.

## 4. Snapshots : raster par tuile + deltas, pour un chargement rapide

Relire des milliers de documents à chaque ouverture serait lent et cher. Chaque tuile a donc un **raster** PNG
(C06 §4.3 : « periodic snapshots plus edits since the last snapshot »), régénéré par un worker à partir de Firestore et
stocké dans le bucket `tiles`. Le raster porte sa version ; les deltas comblent l'écart.

### Fréquence de régénération (DÉCISION PROVISOIRE)

**Par événement, avec coalescence par tuile** plutôt qu'à intervalle fixe :

- **Réalisé dans #68, sans topic de plus** : le `tile-renderer` est abonné à `pixel.processed` (le worker de dessin ne publie
  pas de `tile.dirty`). Chaque message ajoute 1 au compteur `seq` du document `tileState/{tx}_{ty}` (transaction) ; le message qui
  trouve la tuile libre en devient le **leader** (bail de 25 s, renouvelé), les autres n'ont rien d'autre à faire et sont acquittés.
  Le leader porte le `messageId` Pub/Sub du message (identique à chaque nouvelle livraison) : si son instance est tuée sans libérer la tuile,
  la nouvelle livraison de ce même message reprend la tuile tout de suite au lieu d'attendre l'expiration du bail.
- Le leader rend la tuile tout de suite (le pixel apparaît en 1 à 3 s), puis relit `seq` : s'il a bougé, d'autres messages sont
  arrivés pendant le rendu et il recommence, **au plus une fois par 1,5 s** (`RENDER_MIN_INTERVAL_MS`), jusqu'à ce que `seq` ne
  bouge plus. C'est un debounce « premier appel immédiat, dernier appel garanti » : une rafale de 100 messages donne quelques
  rendus, pas 100. Au bout de 20 s (`RENDER_BUDGET_MS`) le leader rend la main et le message est rejoué (retry Pub/Sub) : rien n'est perdu.
- **Un rendu coûte ce qui a changé**, pas 65 536 lectures : il relit l'ancien raster et seulement les pixels `t > version`
  (index `(tile, t)`), les applique, puis réécrit le PNG (écriture conditionnelle sur la génération de l'objet, donc deux rendeurs
  ne s'écrasent pas). Une tuile sans raster est reconstruite en une fois.
- **Version** : le plancher en millisecondes du `t` le plus récent inclus, écrit dans le PNG (`tEXt` `Tile-Version`) et en métadonnée
  d'objet. Le `t` vient des documents Firestore relus (le message `pixel.processed` n'en porte pas). Cohérence : `t` est l'horodatage
  de commit, et une lecture voit tout ce qui a été commité avant elle ; le worker de dessin publie après son commit, donc le rendu
  déclenché par un message contient toujours ses pixels.
- **Après un effacement** : `pixel.processed { cleared: true }` fait supprimer les rasters dont la version est `<= clearedAt`
  (les seuls périmés, un raster rendu après l'effacement a une version plus récente) ; un rendu qui trouve un raster périmé
  repart d'une tuile vide avec `t > clearedAt`. Un rendu relit `session/state` après les pixels et recommence si `clearedAt` a
  bougé entre les deux, sinon il pourrait écrire des pixels effacés avec une version postérieure au clear. Le front ignore en plus
  un raster `<= clearedAt` (copie CDN ou balayage en retard) : l'ancienne grille ne revient jamais. Aucune des ~153 000 tuiles
  n'est re-rendue.

Une tuile très active n'a ainsi qu'un rendu en cours à la fois, et une tuile calme n'est jamais refaite pour rien. Le
navigateur n'en dépend pas pour être à jour (il a les deltas) : la fraîcheur des rasters ne joue que sur le coût du
premier chargement. Alternatives écartées pour le debounce : Cloud Tasks (un envoi différé nommé par tuile, mais une API et un
service de plus, hors du « asynchrone par Pub/Sub » du sujet) et Cloud Scheduler toutes les minutes (rasters en retard d'une minute,
critère « quelques secondes » non tenu).

`/snapshot` est un autre usage : une image horodatée de toute la grille, écrite dans le bucket `snapshots`. L'événement
« objet créé » du bucket est `snapshot.ready`, et le notifier renvoie une URL signée courte dans Discord (C07 §2).

## 5. Cache

- **Rasters** : `Cache-Control: public, max-age=10` servi par la fonction de lecture des tuiles, derrière le CDN du front
  (question A du contrat). Un raster un peu ancien n'est pas faux : les deltas `t > v` le complètent.
- **Navigateur** (proposition pour l'adaptateur GCP) : fermer les listeners des tuiles qui sortent de l'écran et garder
  leur image en mémoire ; à leur retour, repartir de la version déjà connue plutôt que du raster.
- **Firestore** : après une coupure courte (moins de 30 min), un listener reprend où il en était, et seuls les
  changements sont renvoyés et facturés.

## 6. Cohérence et idempotence

- **Dessins concurrents sur un même pixel** : dernier écrit gagne, avec l'ordre de `t` (horodatage serveur). Chaque
  pixel est son propre document, donc pas de verrou sur une tuile.
- **Quota** (`users/{uid}`) : concurrence **optimiste**, sans transaction (#180). Le worker lit le quota sans verrou,
  décide, puis l'écrit avec la précondition `lastUpdateTime` = la date lue (`create` si l'utilisateur n'a pas encore de
  quota). Si une autre instance l'a écrit entre-temps, l'écriture échoue en entier et le lot est décidé à nouveau tout
  de suite, dans le même appel : deux lots simultanés ne dépassent jamais la limite, et aucun n'attend de verrou. Sur
  une instance, les lots d'un même utilisateur qui arrivent pendant une réservation de cet utilisateur l'attendent,
  puis sont réservés ensemble, dans leur ordre d'arrivée : une lecture et une écriture pour tout le groupe. Ce sont
  donc les instances qui se disputent `users/{uid}`, et non plus chaque lot (test de charge de #195 : un compte à
  environ 50 lots par seconde perdait la course jusqu'à la DLQ). Avec une transaction (mode `PESSIMISTIC`), les lots d'un même trait s'attendaient jusqu'à ce que Firestore en
  annule (`ABORTED: cross-transaction contention`), chaque annulation coûtant un retry Pub/Sub de 10 s ou plus.
- **Deux écritures par lot** : (1) la **réservation**, petite et la seule qui peut entrer en conflit : le quota, le
  marqueur (`state: "reserved"`, avec le résultat) et le rejet éventuel (`userEvents`) ; (2) **l'application**, sans
  condition : les pixels acceptés et le marqueur passé à `"applied"`. Si la fonction meurt entre les deux, la relivraison
  trouve le marqueur `reserved` et écrit les pixels : ils arrivent en retard, avec un horodatage serveur plus récent, et
  peuvent alors recouvrir le pixel plus récent d'un autre joueur au même endroit (rare ; le quota reste compté une fois).
- **Pub/Sub livre « au moins une fois »** : le worker crée `processedBatches/{uid}_{batchId}` dans la même écriture que
  la réservation du quota ; si le document existe déjà, le lot a déjà été décidé : il n'est pas recompté, ses pixels
  sont écrits s'il est encore `reserved`, et son résultat est rejoué. La clé inclut `uid` : le
  `batchId` est choisi par le client, il n'est unique que pour un même utilisateur (sinon le lot d'un utilisateur
  pourrait être pris pour celui d'un autre).
- **TTL** : `processedBatches` et `userEvents` ont un champ `expireAt` (horodatage) que le worker remplit ; Firestore
  supprime le document une fois cette date passée (en général dans les 24 h). `processedBatches` doit vivre plus
  longtemps que la rétention Pub/Sub (7 jours au plus) ; `userEvents` environ une heure.

## 7. Qui peut lire et écrire

| | Navigateur (règles Firestore) | Workers et fonctions (IAM) |
|---|---|---|
| Écriture | **toujours refusée** | `roles/datastore.user` (niveau projet, déjà dans `DEPLOY_GRANTABLE_ROLES`) |
| `pixels` | lecture si connecté, requêtes avec `limit <= 10000` | lecture/écriture selon le rôle |
| `session/state` | lecture si connecté | |
| `users/{uid}`, `userEvents` | son propre document seulement | |
| `processedBatches`, autres | rien | |
| Buckets | rien (non publics, non liés à Firebase) | rôle **sur le bucket** seulement, par fonction |

- « Connecté » signifie un custom token émis par `POST /auth/discord` (`sign_in_provider == "custom"`). Une autre méthode
  Firebase (anonyme, e-mail) activée par erreur dans la console reste refusée.
- Les règles ne s'appliquent pas aux appels IAM : les workers ne sont limités que par leur rôle. Firestore n'a pas d'IAM
  par collection, d'où le rôle au niveau projet pour les workers.
- Buckets : `public_access_prevention = "enforced"` refuse toute liaison `allUsers` / `allAuthenticatedUsers`, et
  l'accès uniforme supprime les ACL par objet. Le navigateur n'y accède jamais directement, d'où l'absence de CORS.

Vérifications : `infra/serverless/tests/firestore-rules` (règles, émulateur, CI `ci-firestore-rules`) et, après un
déploiement, `scripts/check-private-access.sh <project_id>` (accès anonyme aux buckets et écriture anonyme dans Firestore
refusés).

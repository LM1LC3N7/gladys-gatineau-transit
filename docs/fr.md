# Transport de Gatineau (STO)

Les **prochains passages des bus de la STO** (Société de transport de
l'Outaouais, Gatineau) près de chez vous et l'**état des lignes Rapibus**,
dans Gladys.

Intégration non officielle : elle n'est ni affiliée, ni commanditée, ni
approuvée par la Société de transport de l'Outaouais. STO et son logo sont des
marques de la STO ; l'intégration n'affiche aucun logo de la STO (ses
conditions d'utilisation réservent ses marques à une autorisation écrite).

**Jamais testée avec de vraies clés STO** : elle a été écrite d'après la
documentation officielle de la STO (« Documentation d'utilisation de l'API
GTFS-RT », version 1.1) et testée sur de faux serveurs locaux qui la suivent.
La liste des arrêts vient du vrai GTFS statique de la STO. Dites-nous sur le
forum Gladys comment elle se comporte chez vous.

## Démarrer en 3 étapes

Aucune connaissance technique n'est nécessaire.

1. **Vérifiez l'adresse de votre maison dans Gladys** : _Paramètres →
   Maisons_. La maison doit avoir une position sur la carte. L'intégration
   s'en sert pour trouver les arrêts près de chez vous. La position reste dans
   votre Gladys.
2. **Installez l'intégration** depuis le catalogue, et acceptez l'accès à la
   position de la maison. Ouvrez sa page de configuration et cliquez sur
   **Enregistrer**, sans rien remplir.
3. Ouvrez l'onglet **Découverte** de l'intégration. Les 3 arrêts les plus
   proches y sont proposés, par ex. « STO – Terminus Freeman (20 → …) ».
   Cliquez sur **Ajouter** sur chacun de ceux que vous voulez.

C'est tout : vous avez tout de suite les **prochains passages** (horaire),
grâce au service gratuit Transitous.

### Ajouter le temps réel de la STO (facultatif, gratuit)

Pour le temps réel officiel et l'état des lignes Rapibus, la STO demande à
chaque utilisateur **sa propre paire de clés** (une par personne, non
transférable) :

1. Sur le site de la STO, ouvrez **Affaires → Espace développeurs – Données
   ouvertes** et faites une demande d'inscription à l'API GTFS-RT.
2. La STO vous envoie une **clé publique** (32 caractères, 0-9 et A-F) et une
   **clé privée** (64 caractères).
3. Collez-les dans **Clé publique STO** et **Clé privée STO** dans la
   configuration de l'intégration, enregistrez, puis cliquez sur **Tester les
   clés STO**.

Chaque clé est gardée par Gladys dans sa base, jamais réaffichée, et sert
seulement à parler à la STO. La clé publique part avec chaque requête ; la clé
privée ne quitte jamais l'intégration : elle sert seulement à signer chaque
requête (une empreinte SHA-256 de la clé privée et de la minute UTC en cours,
comme la STO le documente).

Le message en haut de la page de configuration dit quoi faire ensuite.

Les noms des appareils commencent par **STO –** : ils sont faciles à trouver
dans la liste des appareils de Gladys. Vous pouvez les renommer librement.

### Afficher les passages sur le tableau de bord

1. Ouvrez le tableau de bord, puis cliquez sur **Modifier**.
2. Ajoutez un widget et choisissez **Passages STO**.
3. Choisissez l'arrêt, puis enregistrez.

Le widget **État des lignes Rapibus** s'ajoute de la même façon.

Les passages suivis en temps réel sont verts. Les horaires prévus portent un
**~** et sont gris : « ~12 min » veut dire « prévu dans 12 minutes ».

## D'où viennent les passages

- **Sans clés** : Transitous, un service communautaire gratuit, d'après
  l'horaire de la STO (demandé au plus toutes les 2 minutes par arrêt).
- **Avec les clés** : le fichier des trajets en temps réel de la STO
  (GTFS-Realtime, flux `standard`), lu une fois par minute pour tous vos
  arrêts à la fois, pas plus d'une fois toutes les 30 secondes tant qu'elle tourne (la STO le
  reconstruit toutes les 30 secondes).
- **Directions et descriptions des arrêts** : Transitous, environ une fois par
  jour et par arrêt.
- **État des lignes Rapibus** : les alertes de service de la STO (clés
  nécessaires), lues toutes les 2 minutes.

**Le quota de la STO** est de 120 téléchargements toutes les 10 minutes pour
tous les fichiers d'une clé. L'intégration compte chaque téléchargement avant
son départ et reste sous 96 toutes les 10 minutes ; le compte survit à un
redémarrage. Tant que son fichier dans /data ne peut pas être lu, elle se
limite à 20 téléchargements toutes les 10 minutes. Les réglages par défaut en
font environ 15 toutes les 10 minutes. Si la STO indique que le quota de la
clé est épuisé, rien n'est envoyé pendant 15 minutes, puis 30, 60… jusqu'à 6
heures.

**Clés refusées** : un premier refus du fichier des trajets (HTTP 401 ou 403)
est signalé sur les appareils et réessayé une fois au rafraîchissement
suivant. Un deuxième refus d'affilée, au moins une minute plus tard et avec
une autre empreinte (deux rafraîchissements, jamais deux arrêts du même
rafraîchissement ni deux clics du bouton de test), arrête l'envoi de cette paire de clés :
la ligne d'état le dit, et plus rien n'est envoyé avec elles, même par le
bouton de test, jusqu'à ce que vous enregistriez une clé corrigée (publique ou
privée). Un refus du seul fichier des alertes n'arrête jamais les clés, pas
plus qu'une page web (page d'un pare-feu ou d'un proxy servie en 401 ou 403) :
elle est traitée comme une erreur du serveur.
L'intégration compare l'horloge du serveur de la STO (son en-tête `Date`) à la
sienne : si elles diffèrent de plus de 30 secondes, l'empreinte suit
l'horloge du serveur et le refus n'est pas compté.

Le fichier des trajets est lu une fois par rafraîchissement pour tous les
arrêts : en cas d'échec, tous les arrêts partagent cet échec jusqu'au
rafraîchissement suivant. Quand un serveur de la STO répond par une erreur
(HTTP 429, 5xx, ou toute autre erreur qu'il ne décrit pas, comme 404 ou une
redirection), par une page au lieu du fichier, ou ne répond pas, l'intégration
laisse ce fichier tranquille une minute, puis 2, 4… jusqu'à 6 heures, ou plus
si le serveur le demande (`Retry-After`, plafonné à 6 heures). Cette pause
survit à un redémarrage. Une lecture en échec ne change rien sur les
appareils ; après environ 3 minutes (3 lectures en échec d'affilée au moins),
ils affichent 999 et une ligne vide (arrêts), `Inconnu` (lignes Rapibus) et
« Pas de données pour l'instant » dans le résumé, et la ligne d'état dit
pourquoi, jusqu'à la prochaine bonne lecture. Une ligne perturbée ou rétablie
entre-temps lance ses scènes, une fois, à la première bonne lecture. Au-delà
de 5 minutes, « Passage imminent » n'annonce pas en retard les seuils franchis
entre-temps.

## Surveiller d'autres arrêts (travail, école…)

1. En bas de la page de configuration, cliquez sur **Chercher un arrêt**.
   Tapez une rue, un terminus ou le numéro de l'arrêt, par ex. « Freeman » ou
   « Montcalm ».
2. La réponse liste les arrêts avec leur numéro et la direction de leurs
   lignes, par ex. `2051 — Terminus Freeman (20 → …)`.
3. Copiez le numéro (`2051`) dans **Arrêts**, enregistrez, puis ajoutez
   l'arrêt dans l'onglet **Découverte**.

Le numéro est celui inscrit sur le panneau de l'arrêt STO. Chaque quai d'un
terminus ou d'une station Rapibus a son propre numéro (Station Montcalm #3 est
`2573`).

### Pour aller plus loin

Le champ **Arrêts** accepte plusieurs numéros séparés par des virgules, un
filtre de lignes après `@` et un nom après `:`.

| Saisie                    | Signification                                |
| ------------------------- | -------------------------------------------- |
| `2051`                    | toutes les lignes qui passent à l'arrêt 2051 |
| `2051@20`                 | la ligne 20 seulement                        |
| `2051@20\|27`             | les lignes 20 et 27                          |
| `2573@100:Bus du travail` | le Rapibus 100, affiché « Bus du travail »   |

## Ce que contient chaque appareil

**Arrêt :**

- **Prochain passage**, **Passage 2**… : les minutes d'attente. 999 veut dire
  qu'aucun passage n'arrive, ou pas de données pour l'instant (voir le résumé).
- **Ligne du prochain passage**… : la ligne (« 20 », « 100 »).
- **Prochains passages** : un résumé, par ex. `20 3 min · 100 11 min`.
  Une attente de plus de 2 heures se lit en heures (« ~7 h »), à partir de
  48 heures en jours (« ~3 j »).

**Rapibus :** pour chaque ligne (100, 200, 400, 800), un **état** (`Normal`,
`Perturbé`, `Avis` ou `Inconnu`) et le **message** de l'alerte de la STO. Une
interruption, un service réduit ou de gros retards sont une perturbation ; un
détour ou toute autre annonce est un avis. Les alertes sur un seul arrêt ne
changent pas l'état d'une ligne. `Inconnu` : le fichier des alertes a plus de
10 minutes, ou n'a pas été lu depuis un moment.

## Scènes

**Déclencheurs :**

- **Passage imminent** : un passage passe sous 1, 2, 3, 5, 10 ou 15 minutes.
  Exemple : « quand le 20 est à 5 minutes, allumer la lumière de l'entrée ».
- **État d'une ligne changé** : une ligne est perturbée, revient à la normale
  ou reçoit un avis. Exemple : « si le Rapibus 100 est perturbé, m'envoyer un
  message ».

**Actions :**

- **Lire les prochains passages** : par ex. un message chaque matin « Votre
  bus passe dans {{minutes}} minutes ». Quand l'arrêt n'est plus desservi, ou
  que le service d'horaires ne le connaît pas, l'action réussit quand même :
  le **Tableau des passages** (`summary`) vaut « Arrêt plus desservi » ou
  « Horaire indisponible », et les nombres (`minutes`, `following_minutes`,
  `count`) sont **vides**. `count` vaut 0 seulement quand aucun passage n'est
  annoncé. Quand la STO ne répond pas, l'action échoue et ne donne aucune
  valeur. Dans les deux cas, la condition « `count` = 0 » est fausse.
- **Lire l'état d'une ligne** : renvoie l'état, le message de la STO et
  `normal` (vrai ou faux).

## Dépannage

| Message ou symptôme                                           | Quoi faire                                                                                                                                                                 |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| « indiquez l'adresse de votre maison »                        | _Paramètres → Maisons_ : placez la maison sur la carte, puis enregistrez à nouveau la configuration.                                                                       |
| « Gladys n'a pas partagé la position de votre maison »        | Réinstallez l'intégration en acceptant l'accès à la position, ou tapez des numéros d'arrêt.                                                                                |
| « La clé publique STO doit faire 32 caractères hexadécimaux » | Collez de nouveau la clé, en entier, sans espace.                                                                                                                          |
| « La STO a refusé deux fois de suite vos clés »               | Vérifiez les deux clés dans l'espace développeurs de la STO, puis enregistrez-les : elles sont essayées aussitôt.                                                          |
| « La STO permet 120 téléchargements toutes les 10 minutes »   | Augmentez les intervalles de rafraîchissement (section Avancé).                                                                                                            |
| « L'arrêt … n'est pas dans la liste des arrêts STO »          | Vérifiez le numéro sur le panneau. Un arrêt tout neuf arrive avec la version suivante de l'intégration.                                                                    |
| Un arrêt reste à 999                                          | Aucun passage à venir (la nuit), ou un filtre de lignes qui ne correspond à aucune ligne de l'arrêt.                                                                       |
| « Arrêt plus desservi »                                       | Le réseau a supprimé, déplacé ou suspendu cet arrêt. Choisissez-en un autre avec « Chercher un arrêt » ; l'appareil remarche tout seul si l'arrêt est de nouveau desservi. |

## Confidentialité, données et licences

- La position de la maison sert seulement à chercher les arrêts proches, dans
  la liste livrée avec l'intégration : elle n'est envoyée nulle part.
- Les clés STO ne sont envoyées qu'à la STO (la clé publique ; la clé privée
  n'est jamais envoyée). Aucune clé n'est écrite dans les journaux, l'état ni
  /data : après deux refus, /data garde deux empreintes de 8 bits de la paire,
  avec un sel aléatoire, pour ne pas renvoyer la même paire après un
  redémarrage.
- **Mention de la STO** (imposée par ses conditions d'utilisation, aussi
  affichée dans la ligne d'état de l'intégration avec la date des données) :
  « Le présent service intègre les données ouvertes fournies par la Société de
  transport de l'Outaouais (STO). La STO n'est pas responsable de
  l'exactitude de l'information générée par cette application. Dernière mise
  à jour : AAAA-MM-JJ. »
  ([conditions d'utilisation de la STO](https://www.sto.ca/affaires/conditions-dutilisation-donnees-ouvertes-et-cle-api-de-la-sto/)).
- La liste des arrêts vient du GTFS statique de la STO
  (`contenu.sto.ca/GTFS/GTFS.zip`), mise à jour à chaque version de
  l'intégration.
- Directions et descriptions des arrêts : [Transitous](https://transitous.org/sources/),
  un service communautaire gratuit, d'après les données de la STO.
- STO, Rapibus et le logo de la STO sont des marques de la Société de
  transport de l'Outaouais ; cette intégration est non officielle, ni
  affiliée, ni commanditée, ni approuvée par la STO, et n'est pas une
  plateforme officielle de la STO.
- Code de l'intégration : licence Apache 2.0.

# Loyer des contrats Soroban (TTL) — fonctionnement et exploitation

Code : `lib/stellar-ttl.ts`, `workers/stellar-indexer/ttl-keeper.ts`,
`scripts/stellar-ttl.ts`.

## Le problème

Sur Soroban, l'instance d'un contrat et son code Wasm paient un loyer. Chaque
entrée a une durée de vie (TTL). Quand elle arrive à zéro, l'entrée est
**archivée** : la transaction suivante qui s'en sert doit la restaurer, en
payant 120 jours de loyer d'un coup.

Mesures sur le mainnet le 2026-12-01 (simulation) :

| Contrat | Loyer par jour | Restauration |
|---|---|---|
| Token RWA (37 Ko de code) | ≈ 0,26 XLM | ≈ 31 XLM |
| Contrat de vente (12 Ko) | ≈ 0,13 XLM | ≈ 15 XLM |
| Distributor (13 Ko) | ≈ 0,14 XLM | ≈ 16 XLM |

Soit environ **15,5 XLM par mois** pour garder les trois en vie. Prolonger et
restaurer coûtent le même loyer : la seule question est **qui paie, et quand**.

Sans entretien, c'est l'utilisateur qui paie :

- nos contrats se prolongent eux-mêmes à 30 jours à chaque écriture dès qu'ils
  passent sous 29 jours, aux frais de celui qui envoie la transaction ;
- après 30 jours sans activité, le contrat est archivé et le prochain acheteur
  paie la restauration (ou sa transaction échoue).

C'est arrivé le 2026-12-01 : le token TFW_001 était archivé, et la première
opération a coûté 30,9 XLM.

## Ce que fait le worker

Une fois par jour (`STELLAR_TTL_CHECK_HOURS`), pour chaque contrat déployé
(tokens et ventes de `config/stellar-assets.ts`, distributor du réseau) :

- plus de 35 jours restants : rien ;
- moins de 35 jours : prolongation jusqu'à 65 jours ;
- archivé : restauration.

Le seuil ne peut pas descendre sous 30 jours : en dessous, la prolongation
automatique des contrats recommencerait à faire payer les utilisateurs.

Chaque opération est plafonnée (12 XLM pour une prolongation, 40 XLM pour une
restauration). Si une opération nécessaire n'a pas pu être faite (pas de clé,
pas assez de XLM, frais au-dessus du plafond), le worker l'écrit dans ses logs
et envoie un mail à `STELLAR_OPS_EMAIL`, au plus une fois par jour.

L'état du dernier passage est visible dans `/health` du worker, champ `ttl`. Il
ne fait jamais passer le worker en erreur.

## À configurer sur le worker

- Une clé de signature : `STELLAR_TTL_KEEPER_SECRET`, sinon
  `STELLAR_FEE_SPONSOR_SECRET`, sinon `STELLAR_DISTRIBUTOR_ADMIN_SECRET`.
- Des XLM sur le compte correspondant : prévoir au moins un mois d'avance
  (≈ 20 XLM), en plus de ce qui sert aux autres opérations.
- `RESEND_API_KEY` et `RESEND_FROM_EMAIL` pour recevoir les alertes.

## Commandes

```sh
npm run stellar:ttl -- check            # lecture seule : durées de vie, action prévue, coût
npm run stellar:ttl -- run --yes        # paie maintenant, comme le passage quotidien
```

Elles demandent Node ≥ 22.12, comme le SDK Stellar 17.

## Ajouter un actif

Rien à faire : un token ou une vente ajouté à `config/stellar-assets.ts` est pris
en charge au passage suivant. Chaque nouvel actif ajoute environ 0,4 XLM de
loyer par jour (token + vente).

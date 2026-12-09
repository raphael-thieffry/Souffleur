# Souffleur

> 🇬🇧 [English version](README.md)

Autocomplétion inline façon GitHub Copilot pour VS Code (le « ghost text » grisé qu'on accepte avec Tab). Les suggestions sont générées par **Claude Haiku**, en passant par le **binaire officiel `claude`** (Claude Code). L'extension utilise donc votre **abonnement Claude (Pro/Max)** au lieu d'une clé API facturée à l'usage.

> Le *souffleur*, au théâtre, est celui qui chuchote la suite du texte aux comédiens.

- Suggestions automatiques pendant la frappe, et à la demande avec **Alt+\\**.
- Mono-ligne ou multi-ligne selon la position du curseur, avec *fill-in-the-middle* : le code situé après le curseur est pris en compte.
- Contexte tiré des autres fichiers ouverts (similarité de Jaccard, comme Copilot).
- Cache et « typing as suggested » : taper le début d'une suggestion ne relance pas de requête.
- Latence d'une requête : **~1,4–1,6 s en médiane, ~2,5 s au 90ᵉ centile**, soit le temps de réponse de l'API Haiku plus ~50 ms de surcoût du CLI. Les suggestions servies par le cache sont instantanées (mesures dans [docs/BENCHMARK.md](docs/BENCHMARK.md)).

## Prérequis

1. **Claude Code** installé, avec le binaire `claude` accessible : `~/.local/bin/claude` ou `PATH`.
2. Être connecté avec un compte Claude : lancer `claude` une fois, puis `/login`. Vérifier avec `claude auth status` (`"authMethod": "claude.ai"`).
3. VS Code ≥ 1.90.

## Installation

Télécharger `souffleur.vsix` depuis la [dernière release](https://github.com/raphael-thieffry/Souffleur/releases/latest), puis :

```bash
code --install-extension souffleur.vsix
```

Pour la reconstruire depuis les sources :

```bash
npm install
npm run package        # produit souffleur.vsix
```

## Utilisation

| Action | Comment |
|---|---|
| Suggestion automatique | Tapez puis marquez une pause (~250 ms) |
| Demander une suggestion | **Alt+\\** (commande *Souffleur : Proposer une suggestion maintenant*) |
| Accepter | **Tab** ; mot par mot : **Ctrl+→** (raccourci natif de VS Code) |
| Refuser | **Échap**, ou continuer à taper |
| Mettre l'automatique en pause | clic sur **Souffleur** dans la barre d'état → *Mettre en pause* |
| Logs détaillés (latence, prompts) | barre d'état → *Afficher les logs*, ou panneau *Sortie* → *Souffleur* |

L'infobulle de la barre d'état affiche :

- la latence de la dernière requête ;
- le nombre de requêtes et de réponses servies par le cache ;
- **l'utilisation de votre quota d'abonnement** (fenêtres de 5 h et de 7 jours), remontée par le CLI à chaque réponse.

## Réglages principaux

| Réglage | Défaut | Rôle |
|---|---|---|
| `souffleur.autoTrigger` | `true` | Suggestions pendant la frappe (sinon seulement Alt+\\) |
| `souffleur.model` | `haiku` | Modèle (`claude --model`) ; l'alias suit la dernière version de Haiku |
| `souffleur.effort` | `low` | `claude --effort` ; `low` désactive le *thinking*, indispensable pour la latence |
| `souffleur.debounceMs` | `250` | Pause de frappe avant une requête automatique |
| `souffleur.multiline` | `auto` | `auto` / `always` / `never` |
| `souffleur.maxPrefixChars` / `maxSuffixChars` | `6000` / `1500` | Contexte avant / après le curseur |
| `souffleur.neighborSnippets` | `true` | Extraits des autres fichiers ouverts |
| `souffleur.excludeFiles` | `.env`, clés, `secrets/`… | Fichiers jamais envoyés au modèle |
| `souffleur.disabledLanguages` | `plaintext`, `scminput` | Langages sans suggestion |
| `souffleur.poolSize` | `1` | Processus `claude` gardés chauds (~200 Mo chacun) |
| `souffleur.idleShutdownMinutes` | `15` | Arrêt des processus après inactivité |
| `souffleur.claudePath` | *(auto)* | Chemin du binaire si la détection échoue |

## Comment ça marche (résumé)

Lancer `claude -p` à chaque frappe coûterait ~2,7 s, rien qu'en démarrage du processus. Souffleur garde donc **un processus `claude` vivant**, piloté par son protocole `stream-json` (celui du SDK Agent) :

1. Au premier caractère tapé, le processus démarre en arrière-plan.
2. Chaque suggestion envoie un message contenant le fichier, avec un marqueur `<CURSOR/>`. Haiku répond `<completion>…</completion>`, en streaming.
3. La génération est **interrompue** dès que la réponse suffit : fin de ligne en mode ligne, balise fermante.
4. `/clear` remet la conversation à zéro (opération locale, sans appel réseau), et le processus est prêt pour la suivante.
5. Si vous tapez pendant qu'une requête tourne et que ce que vous tapez correspond au début de ce que le modèle écrit, la requête est réutilisée. Sinon elle est interrompue (~10 ms).

Détails et justifications :

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) : architecture, protocole et choix de conception.
- [docs/RECHERCHE.md](docs/RECHERCHE.md) : fonctionnement de Copilot, Cody, Continue, llama.vim, Zed, Cursor, et ce qu'on en a repris.
- [docs/BENCHMARK.md](docs/BENCHMARK.md) : qualité et latence mesurées.

## À savoir

- **Quota partagé** : les suggestions consomment le quota de votre abonnement, le même que votre usage de Claude Code et de claude.ai. Haiku est le modèle le moins coûteux, mais une session de frappe intensive peut représenter des centaines de requêtes de ~1 à 3 k tokens. Les leviers :
  - `souffleur.debounceMs` ;
  - la pause de l'automatique ;
  - `souffleur.autoTrigger: false` pour un usage uniquement à la demande.

  L'automatique se met de lui-même en pause si le CLI signale que la limite est atteinte.
- **Confidentialité** : le texte autour du curseur, et des extraits d'autres fichiers ouverts, sont envoyés à Anthropic via votre compte, comme avec Claude Code. Ajoutez vos motifs sensibles à `souffleur.excludeFiles`.
- **Conditions d'utilisation** : l'extension lance le binaire `claude` **non modifié**, connecté avec **votre propre** abonnement, ce que la page *Legal and compliance* de Claude Code autorise explicitement. Elle ne lit, ne copie et ne transmet jamais vos identifiants OAuth. Elle est faite pour un **usage personnel** : la redistribuer comme produit offrant la connexion Claude.ai à des tiers n'est pas permis par Anthropic. Voir [docs/RECHERCHE.md § Cadre d'utilisation](docs/RECHERCHE.md#5-cadre-dutilisation-de-labonnement).
- `~/.claude.json` : Claude Code y enregistre le dossier de travail des processus. Souffleur utilise un dossier dédié et vide (le stockage global de l'extension), donc une seule entrée.
- Testé sur Linux avec Claude Code 2.1.300 et VS Code 1.141. Sous Windows, il peut être nécessaire de renseigner `souffleur.claudePath` (`claude.exe`).

## Développement

```bash
npm install
npm run build               # bundle esbuild -> dist/extension.js
npm run test:unit           # 59 tests node:test, avec un faux binaire claude (aucun quota consommé)
npm run test:integration    # 10 tests dans un VS Code réel (profil jetable)
# options : VSCODE_EXECUTABLE=/usr/share/code/code (réutilise un VS Code installé),
#           SOUFFLEUR_E2E_REAL=1 (ajoute un test de bout en bout avec le vrai claude),
#           sans écran : préfixer par `xvfb-run -a`
npm run bench               # benchmark qualité/latence avec le vrai claude (consomme du quota)
```

Arborescence :

```
src/
  extension.ts        activation, commandes, réglages, barre d'état
  provider.ts         adaptateur InlineCompletionItemProvider (VS Code)
  core/               logique indépendante de VS Code (testable en Node)
    completionService.ts  cycle de vie d'une requête (cache, réutilisation, debounce)
    claudeWorker.ts       pilote d'un processus `claude` (stream-json)
    engine.ts             pool de processus, préchauffage, arrêt sur inactivité
    prompt.ts             prompt système et message
    postprocess.ts        extraction et nettoyage de la réponse
    cache.ts, multiline.ts, snippets.ts, text.ts, resolveBinary.ts
test/unit, test/integration, test/fixtures/fake-claude.mjs
bench/                cas FIM et script de benchmark
docs/                 recherche, architecture, benchmark
```

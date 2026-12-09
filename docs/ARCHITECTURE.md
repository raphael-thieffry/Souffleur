# Architecture

## Vue d'ensemble

```
 VS Code                                   Souffleur (extension host)                         processus claude
┌──────────────┐  provideInline-   ┌──────────────────────────────────────────────┐  stdin  ┌────────────────────────┐
│ éditeur      │  CompletionItems  │ provider.ts  (adaptateur VS Code)            │ (JSONL) │ claude -p              │
│ ghost text   │ ────────────────▶ │   fenêtre de texte, exclusions, MRU          │ ──────▶ │  --input-format        │
│ Tab / Échap  │ ◀──────────────── │ core/completionService.ts                    │         │     stream-json        │
└──────────────┘  InlineCompletion │   filtre position → cache → requête en vol   │ ◀────── │  --output-format       │
                  Item             │   → debounce → prompt → stream → post-trait. │  stdout │     stream-json        │
                                   │ core/engine.ts → core/claudeWorker.ts        │ (JSONL) │  --model haiku         │
                                   └──────────────────────────────────────────────┘         │  --effort low ...      │
                                                                                            └───────────┬────────────┘
                                                                                                        │ HTTPS (OAuth abonnement,
                                                                                                        ▼  géré par claude)
                                                                                                 API Anthropic (Haiku)
```

Tout ce qui est dans `src/core/` est indépendant de VS Code (aucun `import 'vscode'`). On peut donc tester ce code en Node pur, avec un faux binaire `claude`, et le réutiliser tel quel dans le benchmark.

## Cycle de vie d'une suggestion

`CompletionService.provide()` (`src/core/completionService.ts`) :

1. **Filtre de position.** Une requête automatique au milieu d'une ligne n'est faite que si la suite est de la ponctuation fermante (regex de Copilot). Ailleurs, la suggestion devrait réécrire du code existant.
2. **Cache.** `CompletionCache.lookup()` cherche une complétion produite à une position antérieure du même document. Il faut que le texte autour soit inchangé (1 000 caractères avant, 300 après) et que ce qui a été tapé depuis soit le début de la complétion. Il renvoie alors le reste. Cas couverts : *typing as suggested*, retour arrière, re-déclenchement au même endroit.
3. **Requête en vol.** Si une requête tourne déjà, deux cas :
   - **elle est encore valable** (même document, même suffixe, et ce qui a été tapé depuis prolonge ce que le modèle est en train d'écrire) : on l'attend ;
   - **sinon** : on l'interrompt (`AbortController` → `control_request interrupt`).

   L'annulation d'un appel par VS Code, à chaque frappe, **n'interrompt pas** la requête : son résultat arrive dans le cache et sert souvent à la frappe suivante. C'est la stratégie de Copilot.
4. **Debounce** (requêtes automatiques uniquement, 250 ms par défaut). Si VS Code annule l'appel pendant ce délai, aucune requête n'est émise.
5. **Contexte et prompt.**
   - **Mode mono/multi-ligne** : `decideMode`.
   - **Troncature** : sur des frontières de ligne (`maxPrefixChars`, `maxSuffixChars`).
   - **Extraits des autres fichiers ouverts** : `selectSnippets`, fenêtres de 20 lignes, Jaccard, 3 extraits et 2 000 caractères au maximum, fichiers de `excludeFiles` écartés.
   - **Prompt** : `buildUserMessage`.
6. **Génération en streaming.** À chaque token, `shouldStopEarly()` décide si la réponse est suffisante :
   - balise `</completion>` reçue ;
   - fin de ligne en mode ligne ;
   - trop de lignes en mode bloc.

   Si oui, la génération est interrompue, ce qui économise de la latence et du quota.
7. **Post-traitement** (`postProcess`) :
   - extraction de la réponse entre balises, tolérante aux balises partielles, aux fences markdown et au marqueur de curseur ;
   - suppression du saut de ligne « de mise en forme » et de l'**écho** du texte déjà présent avant le curseur (ligne courante ou dernières lignes), puis de l'indentation déjà tapée ;
   - **mode ligne** : première ligne seulement. Au milieu d'une ligne, si la suggestion se termine par les caractères qui suivent déjà le curseur (`)`), ils sont retirés. Si elle les contient dans l'ordre (`a, b);` face à `)`), elle **remplace** la fin de ligne (`replaceSuffixChars`), et VS Code affiche alors le ghost text en plusieurs morceaux ;
   - **mode bloc** : troncature par indentation, suppression des dernières lignes qui reprennent le début du suffixe, limite `maxLines`, rejet des répétitions en boucle ;
   - rejet des suggestions vides, identiques à ce qui suit le curseur, ou qui répètent ce qui le précède.
8. **Cache** du résultat, puis `InlineCompletionItem` avec la plage `[curseur, curseur + replaceSuffixChars]`, et la commande `souffleur.didAccept`, exécutée par VS Code après un Tab.
9. **Après acceptation** (`chainAfterAccept`) : une requête en mode bloc, sans debounce, est immédiatement déclenchée pour la suite. C'est l'équivalent de « multiline after accept » chez Copilot et du FIM spéculatif de llama.vim.

## Le processus `claude` (`src/core/claudeWorker.ts`)

### Arguments

```
claude -p --model haiku --effort low --tools "" --system-prompt <prompt>
       --setting-sources "" --strict-mcp-config --no-session-persistence
       --input-format stream-json --output-format stream-json --verbose --include-partial-messages
```

| Option | Pourquoi |
|---|---|
| `--effort low` | désactive le *thinking* adaptatif de Haiku 5.5 (seul moyen fiable, cf. RECHERCHE §6) |
| `--tools ""` | une complétion n'a besoin d'aucun outil ; les définitions d'outils coûteraient des tokens |
| `--system-prompt` | remplace le long prompt système de Claude Code par le nôtre |
| `--setting-sources ""` | ignore les réglages utilisateur et projet, notamment les *hooks*, qui s'exécuteraient à chaque frappe |
| `--strict-mcp-config` | aucun serveur MCP |
| `--no-session-persistence` | aucune transcription écrite dans `~/.claude/projects` |
| `--include-partial-messages` | événements `stream_event` token par token, nécessaires à l'arrêt anticipé |

Variables d'environnement :

- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` : pas de télémétrie ni de mise à jour automatique ;
- `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` : pas de chargement de CLAUDE.md.

Dossier de travail : le stockage global de l'extension, un dossier vide.

### Protocole (observé avec Claude Code 2.1.300)

Entrée, une ligne JSON par message :

```json
{"type":"user","message":{"role":"user","content":"<file ...>…<CURSOR/>…</file>\n<mode>line</mode>"}}
{"type":"user","message":{"role":"user","content":"/clear"}}
{"type":"control_request","request_id":"souffleur_1","request":{"subtype":"interrupt"}}
```

Sortie, pour un tour :

```
system/init → system/status → stream_event (message_start, content_block_start,
content_block_delta × N, …) → assistant → rate_limit_event → result
```

- Interruption : `control_response`, puis `result` avec `is_error: true`, `terminal_reason: "aborted_streaming"` et sans texte. Le texte partiel est celui accumulé depuis les deltas.
- `/clear` : `conversation_reset`, `system/init`, puis un `result` vide.
- Erreur (non connecté, limite atteinte…) : `result` avec `is_error: true` et un message.

### Gestion des tours

- Un seul tour est écrit à la fois. Le suivant ne part qu'à réception du `result` précédent, ce qui donne un ordre déterministe. C'est aussi plus sûr : un message envoyé pendant un tour peut être ignoré selon les versions.
- Après chaque tour de prompt, un `/clear` est inséré **en tête** de file : chaque complétion part d'un contexte vide, sans historique qui grossit ni fuite d'une complétion sur l'autre.
- Un prompt arrivant pendant le **préchauffage** interrompt ce dernier.
- **Processus bloqué** : un processus sain répond à une interruption en ~10 ms. Plusieurs cas déclenchent son remplacement (`SIGKILL` puis nouveau processus) :
  - une génération interrompue qui ne se termine pas en 3 s ;
  - un tour sans `result` après 20 s.

  Les prompts en attente sont rejoués sur le nouveau processus, ce qui évite qu'un processus figé bloque toutes les suggestions suivantes. Ce cas a été observé une fois pendant les tests : 30 s sans réponse.
- **Environnement** : les variables d'une session Claude Code parente (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, socket de messagerie, `CLAUDE_EFFORT`…) sont retirées de l'environnement du processus. Elles sont présentes quand VS Code est lancé depuis un terminal Claude Code, et nos processus ne sont pas des sous-sessions.
- Crash : les tours en attente sont rejetés. Au-delà de 3 crashs par minute, ou si le binaire est introuvable, le moteur se met en erreur pendant 30 s. Une erreur d'authentification ou de limite le bloque 60 s.

### Pool, préchauffage, inactivité (`src/core/engine.ts`)

- `poolSize` processus (1 par défaut). Une requête attend qu'un processus soit libre, ce qui prend ~10 ms après interruption de la précédente.
- **Préchauffage** : le processus est lancé à la **première modification** d'un fichier éligible, pas au démarrage de VS Code. Le démarrage (~0,7 s) chevauche ainsi le debounce. Une micro-requête « Reply with just: OK » ouvre ensuite la connexion HTTPS et amorce le cache du prompt système. Elle n'est pas envoyée quand c'est une vraie requête qui démarre le processus : elle serait aussitôt interrompue, pour ~400 ms de perdues (mesuré).
- **Inactivité** : arrêt des processus après `idleShutdownMinutes` sans requête (15 min par défaut), pour rendre les ~200 Mo de mémoire.

## Prompt (`src/core/prompt.ts`)

Prompt système, court et stable (mis en cache côté API par Claude Code) :

- le rôle : moteur de complétion, jamais de conversation ;
- la description du marqueur `<CURSOR/>` ;
- le format `<completion>TEXT</completion>` ;
- des règles : ne pas répéter ce qui précède ou suit, raccord parfait, sens de `<mode>line|block</mode>`, préférer court et sûr, réponse vide autorisée, pas de markdown.

Message utilisateur :

```
<snippets>
<snippet path="src/money.ts">
…fenêtre de 20 lignes…
</snippet>
</snippets>
<file path="src/cart.ts" language="typescript">
…préfixe…<CURSOR/>…suffixe…
</file>
<mode>line</mode>
```

Pourquoi des balises `<completion>` ? Le benchmark compare deux formats : 68 % de réponses exactes avec les balises, contre 55 % en texte brut. Sans balises, Haiku entoure parfois sa réponse de backticks ou ré-indente la première ligne. Les balises permettent aussi de détecter la fin de la réponse en streaming.

## Couche VS Code

- `provider.ts` :
  - ne lit qu'une **fenêtre** du document autour du curseur (budget du prompt + marge pour le cache), et non le fichier entier à chaque frappe ;
  - applique `disabledLanguages` et `excludeFiles` ;
  - ignore les déclenchements automatiques quand la liste de suggestions classique est ouverte ;
  - tient une liste MRU des documents actifs pour choisir les extraits.
- `extension.ts` :
  - active l'extension au démarrage (`onStartupFinished`) ;
  - recrée le moteur quand un réglage le concerne (modèle, binaire…) ;
  - déclare les commandes, et le raccourci Alt+\\ qui appelle `editor.action.inlineSuggest.trigger` (déclenchement `Invoke`, donc sans debounce) ;
  - met en pause l'automatique tant que le CLI signale une limite d'abonnement atteinte (`rate_limit_event` avec le statut `rejected`).
- `statusBar.ts` : état (prêt, requête en cours, pause, erreur), latence de la dernière requête, compteurs, quota sur 5 h et 7 jours.

## Tests

| Niveau | Quoi | Comment |
|---|---|---|
| Unitaires (59) | texte, prompt, post-traitement, cache, mono/multi-ligne, Jaccard, pilote du processus, pool, service | `node:test`, avec un **faux binaire `claude`** (`test/fixtures/fake-claude.mjs`) qui reproduit le protocole observé : streaming, interruption, `/clear`, erreurs, crash, blocage, processus sourd aux interruptions |
| Intégration (10 + 1) | activation, provider, plage de remplacement en milieu de ligne, acceptation réelle par `editor.action.inlineSuggest.commit`, cache, langages désactivés, pause, enchaînement après acceptation, exclusion des secrets (y compris comme extraits), préchauffage à la frappe ; en option, un test de bout en bout avec le **vrai** `claude` | `@vscode/test-electron`, VS Code réel avec profil et dossier d'extensions jetables, `xvfb-run` sans écran |
| Benchmark | qualité FIM sur 22 cas, ablation du contexte, latence selon la taille du prompt | `bench/run.ts`, vrai binaire, voir [BENCHMARK.md](BENCHMARK.md) |

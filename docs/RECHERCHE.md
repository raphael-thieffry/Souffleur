# Recherche : comment fonctionnent les outils d'autocomplétion existants

Ce document résume ce qui a été étudié avant d'écrire Souffleur, et ce qui en a été repris. Recherche effectuée le 15 octobre 2026. Les sources sont citées à chaque section. Certaines sont des sources primaires (code source, documentation officielle), d'autres secondaires (blogs, rétro-ingénierie) ; c'est précisé quand c'est le cas.

## 1. GitHub Copilot (complétions inline)

Le code des « inline suggestions » de Copilot a été publié en open source fin 2025 dans le dépôt `microsoft/vscode-copilot-chat` ([annonce VS Code, nov. 2025](https://code.visualstudio.com/blogs/2025/11/04/openSourceAIEditorSecondMilestone)). Les constats ci-dessous viennent de la **lecture directe de ce code** (`src/extension/completions-core/vscode-node/`), complétée par la rétro-ingénierie plus ancienne de [Parth Thakkar, *Copilot Internals*](https://thakkarparth007.github.io/copilot-explorer/posts/copilot-internals.html).

### Pipeline d'une suggestion (`lib/src/ghostText/ghostText.ts`)

1. **Filtre de position.** Pas de suggestion au milieu d'une ligne, sauf si ce qui suit le curseur ne contient que de la ponctuation fermante. Regex exacte (`xtab/common/inlineSuggestion.ts`) : `/^\s*[)>}\]"'`]*\s*[:{;,]?\s*$/`.
2. **Construction du prompt** : préfixe, suffixe (FIM), extraits d'autres fichiers, marqueurs de chemin et de langage. Voir ci-dessous.
3. **Debounce** : *absent par défaut*. `getRemainingDebounceMs` renvoie 0 si aucune valeur n'est configurée ou fixée par expérimentation. Copilot compte plutôt sur l'annulation et sur la réutilisation des requêtes en vol.
4. **Recherche locale** (`getLocalInlineSuggestion`), sans réseau :
   - *typing as suggested* (`current.ts`) : si l'utilisateur tape exactement le début de la suggestion affichée, on renvoie le reste ;
   - *cache* (`completionsCache.ts`) : un LRU radix-trie de 100 entrées, indexé par le **préfixe du document**. On remonte le préfixe courant pour trouver une complétion dont le texte commence par ce qui a été tapé depuis.
5. **Requêtes asynchrones** (`asyncCompletions.ts`). Avant d'émettre une nouvelle requête, Copilot regarde si une requête **en vol** est encore « candidate » : même suffixe, préfixe prolongé, et texte tapé depuis égal au début du texte déjà streamé. Si oui, il l'attend (timeout de 200 ms par défaut). Sinon, il l'annule.
6. **Stratégie mono/multi-ligne** (`ghostTextStrategy.ts`) :
   - multi-ligne si le curseur est au début d'un bloc vide (`isEmptyBlockStart`, via tree-sitter) ;
   - en TypeScript, multi-ligne aussi sur une ligne vide ;
   - pour JS et Python, un petit modèle de régression logistique (`multilineModel.ts`) tranche, avec un seuil de 0,5 ;
   - après l'acceptation d'une suggestion, une requête multi-ligne courte est enchaînée (`multilineAfterAcceptLines` = 1, stop `\n\n`).
7. **Limites de génération** :
   - 20 tokens en mono-ligne (`maxSinglelineTokens`) ;
   - 200 tokens en multi-ligne (`maxMultilineTokens`, commenté : « p50 line length is 19 characters ») ;
   - arrêt dès que le bloc est terminé (`parsingBlockFinished`, `blockTrimmer.ts`).
8. **Post-traitement** (`postProcessChoiceInContext`) :
   - normalisation de l'indentation ;
   - suppression des répétitions ;
   - suppression de ce que l'utilisateur a déjà tapé.

### Contexte : « neighboring tabs » (`prompt/src/snippetInclusion/`)

- Les candidats sont les fichiers ouverts récemment, du même langage : 20 fichiers maximum, 10 000 caractères maximum chacun.
- Chaque fichier est découpé en fenêtres de **60 lignes**.
- Chaque fenêtre est notée par **similarité de Jaccard** entre ses identifiants et ceux des lignes qui précèdent le curseur (`jaccardMatching.ts`).
  - Les mots sont découpés sur `[^a-zA-Z0-9]`.
  - Des listes de mots vides par langage sont retirées.
- Seule la meilleure fenêtre de chaque fichier est gardée, avec 4 extraits au total par défaut et un seuil de 0.
- GitHub a rapporté (résumé secondaire de leur billet de 2023, [via ZenML](https://zenml.io/llmops-database/improving-github-copilot-s-contextual-understanding-through-advanced-prompt-engineering-and-retrieval)) un gain relatif d'acceptation d'environ **5 %** grâce aux onglets voisins, et d'environ **10 %** grâce au FIM.

### Filtre contextuel (rétro-ingénierie Thakkar)

Une régression logistique à 11 variables décide si une requête vaut la peine d'être envoyée. Ses variables : langage, acceptation ou rejet précédent, délai depuis, dernier caractère… Le seuil est de 15 %. Par exemple, un prompt qui se termine par `)` obtient un score très bas, et pas de requête.

## 2. Sourcegraph Cody

Source : [*The lifecycle of a code AI completion* (Philipp Spiess, 2023)](https://sourcegraph.com/blog/the-lifecycle-of-a-code-ai-completion). Particulièrement pertinent, car **Cody a d'abord utilisé Claude Instant**, un modèle *chat* sans FIM natif, exactement notre situation.

- Pipeline : planification → récupération de contexte → génération → post-traitement.
- **Prompt pour un modèle chat** :
  - balises XML plutôt que backticks markdown, sur recommandation d'Anthropic ;
  - code après le curseur fourni dans des balises (FIM « par le raisonnement ») ;
  - suppression des espaces en fin de prompt, qui provoquaient des réponses vides ;
  - pré-remplissage du tour assistant. Le CLI `claude` ne permet pas le pré-remplissage ; les balises `<completion>` en jouent le rôle.
- **Latence** : le p75 en mono-ligne est passé de 1,8 s à **moins de 900 ms**, grâce à :
  - des limites de tokens et des stop words ;
  - le streaming avec arrêt anticipé ;
  - la réutilisation des connexions TCP ;
  - le **recyclage des requêtes en vol** : `console.` puis `log(` réutilise le résultat, environ 1 requête sur 10.
- **Contexte** : fichiers récents et onglets ouverts, recherche par fenêtres glissantes et similarité de Jaccard, cible de latence globale inférieure à 1 s.
- **Post-traitement** :
  - troncature par indentation et par syntaxe (tree-sitter) ;
  - détection des répétitions par distance de Levenshtein ;
  - filtres regex ;
  - mise en garde contre le sur-filtrage, car l'utilisateur ne sait pas pourquoi rien ne s'affiche.
- Métrique phare : un taux d'acceptation jusqu'à ~30 %. Ensuite, Cody est passé à des modèles spécialisés (StarCoder) pour la latence. En 2024, Haiku a été testé en A/B ([commentaire de Simon Willison](https://simonwillison.net/2024/Apr/7/the-lifecycle-of-a-code-ai-completion/)).

## 3. Continue.dev

Sources : [*How autocomplete works*](https://docs.continue.dev/ide-extensions/autocomplete/how-it-works), [*Autocomplete deep dive*](https://docs.continue.dev/customize/deep-dives/autocomplete).

- Trois briques : optimisation du timing (debounce, cache), récupération de contexte, post-traitement (indentation, arrêt anticipé, rejet des répétitions).
- Paramètres d'exemple :
  - `debounceDelay: 250` ms ;
  - `maxPromptTokens: 1024` ;
  - `prefixPercentage: 0.3` ;
  - `maxSuffixPercentage: 0.2` ;
  - `multilineCompletions: auto`.
- Position explicite : les modèles chat généralistes (« GPT-5 ou Claude ») ne sont pas entraînés au format FIM, et Continue les déconseille pour l'autocomplétion. Il recommande de petits modèles spécialisés (Codestral, Qwen2.5-Coder 1.5B…) et déconseille les modèles qui « réfléchissent » (*thinking*).

**Conséquence pour nous** : l'utilisation de Haiku impose un prompt soigné qui décrit la tâche FIM, et une désactivation stricte du *thinking*. Le benchmark (§ [BENCHMARK](BENCHMARK.md)) montre que ça fonctionne bien en pratique.

## 4. Autres approches

- **llama.vim / llama.vscode** (ggml-org, [source](https://github.com/ggml-org/llama.vim/blob/master/autoload/llama.vim)) :
  - 256 lignes de préfixe, 64 de suffixe, 128 tokens prédits au maximum ;
  - limite de temps de génération : 1 s, ou 250 ms pour la première requête ;
  - pas de FIM automatique si plus de 8 caractères suivent le curseur ;
  - cache de 250 clés (hash préfixe + suffixe), avec recherche sur le texte tapé (jusqu'à 128 caractères) ;
  - **FIM spéculatif** : dès qu'une suggestion s'affiche, la suivante est calculée en supposant qu'elle sera acceptée ;
  - un *ring buffer* de 16 extraits de 64 lignes, issus des fichiers ouverts, édités ou copiés, réutilise le cache KV du serveur.
- **Zed — Zeta / Zeta2** ([annonce](https://zed.dev/blog/edit-predictions), [Zeta2.1](https://zed.dev/blog/zeta2-1)) :
  - prédiction de la **prochaine édition** plutôt que simple complétion, avec un modèle ouvert ;
  - contexte : éditions récentes, position, définitions voisines ;
  - Zeta2.1 émet 3× moins de tokens (format « multi-région »), pour un p50 de 136 ms.
- **Supermaven / Cursor Tab** ([TechCrunch](https://techcrunch.com/2024/11/12/anysphere-acquires-supermaven-to-beef-up-cursor/)) :
  - Supermaven (modèle Babble) annonçait 300 k tokens de contexte et ~250 ms de latence, avec un contexte qui inclut la **séquence d'éditions** récentes ;
  - racheté par Cursor (Anysphere) fin 2024 pour son modèle « Tab » de prédiction d'édition ;
  - les détails internes ne sont pas publics.

**Tendance de l'état de l'art** : des modèles spécialisés de 1 à 10 B, servis sur une infrastructure dédiée, avec 100 à 300 ms de latence, et un passage de la complétion vers la prédiction d'édition (NES, Zeta, Cursor Tab). Une latence comparable est hors d'atteinte via un modèle généraliste servi par une API, et à plus forte raison via un CLI. Souffleur vise le meilleur compromis **sous la contrainte de passer par l'abonnement**.

## 5. Cadre d'utilisation de l'abonnement

Source primaire : [Claude Code — Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), consultée le 15/10/2026.

- L'authentification OAuth (abonnements Free/Pro/Max) est « conçue pour l'usage ordinaire de Claude Code et des applications natives d'Anthropic ».
- Les développeurs de produits doivent utiliser des clés API. Il est interdit de proposer la connexion Claude.ai dans ses propres applications, ou de faire transiter des requêtes par les identifiants d'abonnement *au nom de leurs utilisateurs*. Il est aussi interdit de collecter ou d'intermédier des jetons de session.
- La même page précise que cela **n'empêche pas** un utilisateur final de se connecter au **binaire Claude Code non modifié** avec son propre abonnement.
- Les limites d'usage Pro/Max supposent un « usage ordinaire, individuel » de Claude Code et du SDK Agent.

Contexte : début 2026, Anthropic a bloqué l'usage des jetons OAuth d'abonnement dans des outils tiers (OpenClaw…), qui les extrayaient pour appeler l'API directement ([GIGAZINE](https://gigazine.net/gsc_news/en/20260220-anthropic-third-party-block/), [WinBuzzer](https://winbuzzer.com/2026/02/19/anthropic-bans-claude-subscription-oauth-in-third-party-apps-xcxwbn/)).

**Choix retenus** :

- Souffleur lance le **binaire officiel non modifié**, qui gère lui-même l'authentification. L'extension ne lit jamais `~/.claude/.credentials.json`.
- **Rejeté : extraire le jeton OAuth pour appeler l'API Messages directement.** Ce serait 300 à 500 ms plus rapide, mais c'est précisément ce que les conditions interdisent.
- **Rejeté aussi, à la demande** : un backend « clé API » optionnel.
- Le volume de requêtes d'une autocomplétion automatique reste un usage plus intensif que la moyenne. D'où le debounce, le cache, la réutilisation des requêtes, la pause automatique en cas de limite atteinte et le mode « à la demande uniquement ».

## 6. Mesures sur le binaire `claude` (Claude Code 2.1.300, Haiku 5.5)

Toutes mesurées sur la machine cible pendant la conception :

| Approche | Latence pour une réponse courte |
|---|---|
| `claude -p "..."` par défaut | 4,6 s |
| `claude -p` + `--tools ""`, `--system-prompt` court, `--setting-sources ""`, `--strict-mcp-config` | 2,7 s |
| **Processus persistant `--input-format stream-json`**, requêtes suivantes | **0,8 à 1,3 s** (dont ~46 ms de surcoût CLI, d'après `time_to_request_ms`) |
| Interruption d'une génération (`control_request` `interrupt`) | ~10 ms jusqu'au `result` |
| `/clear` (remise à zéro de la conversation) | ~30 ms, sans appel réseau |
| Démarrage d'un processus (jusqu'à pouvoir traiter un message) | 0,7 s en temps normal, jusqu'à ~1,9 s sur machine chargée |
| Mémoire par processus | ~200–220 Mo RSS |

Découvertes utiles :

- **Haiku 5.5 a un *thinking* adaptatif.** Sur des requêtes de code, il produisait parfois 100 à 1 000 tokens de réflexion, soit plusieurs secondes de plus.
  - `MAX_THINKING_TOKENS=0`, `CLAUDE_CODE_DISABLE_THINKING=1` et `CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING=1` ne l'ont **pas** empêché.
  - Seul **`--effort low`** l'a supprimé (0 token de réflexion sur tous les essais).
- `/clear` fonctionne en mode stream-json, mais **pas** avec `--disable-slash-commands`.
- Chaque réponse est précédée d'un événement `rate_limit_event`. Il contient l'utilisation des fenêtres de 5 h et de 7 jours, affichée dans la barre d'état.
- Sans `--no-session-persistence`, chaque appel crée une transcription dans `~/.claude/projects/`. Par ailleurs, chaque dossier de travail est enregistré dans `~/.claude.json`.
- En mode `-p` sans entrée standard, le CLI attend 3 s avant de démarrer (« no stdin data received in 3s »). Ce n'est pas un problème en mode stream-json.
- Le surcoût de contexte de Claude Code est fixe, ~600 à 700 tokens en plus du prompt système, et il est mis en cache. Ni `--safe-mode` ni la désactivation des skills ne le réduisent.
- Sur nos 12 essais, la taille du prompt (de 1,5 k à 14 k caractères) n'a **pas eu d'effet net** sur la latence : la variabilité de l'API domine (cf. benchmark).

## 7. Ce que Souffleur reprend

| Idée | Origine | Où |
|---|---|---|
| Filtre « milieu de ligne » | Copilot | `core/multiline.ts` |
| Cache par préfixe + *typing as suggested* | Copilot, Continue, llama.vim | `core/cache.ts` |
| Réutilisation de la requête en vol | Copilot (`AsyncCompletionManager`), Cody | `core/completionService.ts` |
| Debounce 250 ms (requêtes automatiques seulement) | Continue | `core/completionService.ts` |
| FIM décrit en langage naturel + balises XML | Cody (Claude Instant), guide Anthropic | `core/prompt.ts` |
| Extraits par Jaccard sur fenêtres de lignes | Copilot, Cody | `core/snippets.ts` |
| Mono/multi-ligne : bloc vide, ligne vide, après acceptation | Copilot | `core/multiline.ts` |
| Arrêt anticipé du streaming | Cody, Copilot (`finishedCb`) | `core/postprocess.ts` → `shouldStopEarly` |
| Troncature par indentation, suppression du chevauchement avec le suffixe, rejet des répétitions | Cody, Copilot, Continue | `core/postprocess.ts` |
| Exclusion de fichiers (secrets) | Copilot (*content exclusion*) | `souffleur.excludeFiles` |
| Requête enchaînée après acceptation | Copilot (*multiline after accept*), llama.vim (FIM spéculatif) | `provider.ts` → `onAccepted` |

Pistes non retenues pour cette version :

- tree-sitter, qui alourdit l'extension (WASM) ; les heuristiques d'indentation couvrent l'essentiel ;
- un filtre contextuel appris, qui demande des données d'acceptation ;
- l'historique d'éditions récentes dans le prompt (Zeta, Supermaven, NES de Copilot) : bonne piste pour une v2 ;
- plusieurs suggestions alternatives, trop coûteuses en quota.

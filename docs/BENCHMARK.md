# Benchmark

Mesures réalisées le 15/10/2026 :

- Claude Code 2.1.300, modèle `haiku` (claude-haiku-5-5), `--effort low` ;
- abonnement Pro ;
- Linux ;
- connexion domestique.

Toutes les requêtes passent par le binaire `claude`, exactement comme dans l'extension. Le script `bench/run.ts` utilise `CompletionService` et `ClaudeEngine`, avec la même construction de prompt, le même arrêt anticipé et le même post-traitement.

```bash
npm run bench                                   # tout (≈ 60 requêtes, consomme du quota)
npm run bench -- variants                       # comparaison des formats de prompt
npm run bench -- latency                        # latence selon la taille du prompt
BENCH_VARIANTS=tags BENCH_CASES=xf-repo,go-err npm run bench -- variants
```

Les résultats bruts sont écrits dans `bench/results/` ; ceux des trois campagnes ci-dessous y sont conservés (`1-formats-balises-vs-brut.json`, `2-latence-taille-prompt.json`, `3-final.json`).

## Jeu de cas

22 cas de *fill-in-the-middle* (`bench/cases.ts`), dans 6 langages : TypeScript, JavaScript, Python, Go, Rust, Java.

| Catégorie | Nombre de cas | Ce qu'on teste |
|---|---|---|
| `line` | 8 | finir une ligne en fin de ligne |
| `mid-line` | 4 | compléter entre `(` et `)`, `{` et `}`… |
| `block` | 7 | corps de fonction, gestion d'erreur Go, `match` Rust, `switch`… |
| `cross-file` | 3 | la bonne réponse dépend d'un autre fichier ouvert : API, nom de méthode, champ de struct |

Métriques :

- **exact** : la zone modifiée du document (complétion + suite) est identique à la cible, aux espaces près ;
- **similarité** : 1 − distance de Levenshtein normalisée sur cette zone ;
- **TTFT** : délai entre l'envoi du message au processus et le premier token de texte ;
- **total** : délai jusqu'à la fin, arrêt anticipé compris.

Tous les cas sont envoyés comme une demande explicite, donc sans debounce, sur un processus déjà chaud.

## 1. Format de réponse : balises `<completion>` ou texte brut

Première campagne, avec le prompt initial et les mêmes 22 cas.

| Format | Exact | Similarité moy. | TTFT p50 / p90 | Total p50 / p90 |
|---|---|---|---|---|
| **Balises `<completion>…</completion>`** | **15/22 (68 %)** | **0,85** | 1 227 / 1 940 ms | 1 400 / 2 209 ms |
| Texte brut | 12/22 (55 %) | 0,75 | 1 262 / 2 072 ms | 1 611 / 2 110 ms |

Le format brut a produit des réponses entourées de backticks (`` `Vec::new();` ``) et des premières lignes mal indentées : un `switch` décalé, un corps de fonction tronqué. **Les balises sont retenues.**

Cette campagne a aussi révélé deux défauts, corrigés depuis :

- **Le seuil de Jaccard (0,1) était trop strict** : l'extrait qui définit `Config.HTTPPort` n'était pas retenu. Il passe à 0,05 (Copilot utilise 0), et la référence inclut maintenant les 5 lignes après le curseur.
- **`Vec::` (Rust) était pris pour une ouverture de bloc** à cause du `:` final.

Une consigne a été ajoutée au mode ligne : « jusqu'à la ponctuation finale (; ou ,) ». `json()` est alors devenu `json();`.

## 2. Résultats finaux (prompt actuel)

| Catégorie | Exact | Similarité moy. | TTFT p50 | Total p50 |
|---|---|---|---|---|
| line | 5/8 | 0,89 | 1 682 ms | 1 688 ms |
| mid-line | 3/4 | 0,75 | 1 061 ms | 1 066 ms |
| block | 4/7 | 0,83 | 1 289 ms | 1 603 ms |
| cross-file | 3/3 | 1,00 | 1 526 ms | 1 757 ms |
| **Total** | **15/22 (68 %)** | **0,86** | **1 373 ms** (p90 2 480) | **1 603 ms** (p90 2 493) |

Détail par cas :

| Cas | Catégorie | Mode | Exact | Sim. | TTFT (ms) | Total (ms) | Suggestion |
|---|---|---|---|---|---|---|---|
| ts-add | line | line | ✔ | 1.00 | 1987 | 2000 | `a + b;` |
| py-squares | line | line | ✔ | 1.00 | 1535 | 1546 | `[n * n for n in numbers]` |
| js-json | line | line | ✘ | 0.86 | 1227 | 1488 | `json()` |
| rs-vec | line | line | ✘ | 0.83 | 910 | 919 | `new()` |
| py-init | line | line | ✔ | 1.00 | 890 | 1135 | `email` |
| go-open | line | line | ✔ | 1.00 | 1682 | 1688 | `Open(path)` |
| ts-filter | line | line | ✘ | 0.46 | 3139 | 3339 | `(t) => !t.done` |
| py-open | line | line | ✔ | 1.00 | 2480 | 2493 | `path` |
| js-greeting | mid-line | line | ✔ | 1.00 | 1041 | 1046 | `"Hello, world!"` |
| py-fstring | mid-line | line | ✔ | 1.00 | 2120 | 2128 | `total` |
| ts-bounds | mid-line | line | ✔ | 1.00 | 968 | 1049 | `index < 0 \|\| index >= this.items.length` |
| go-println | mid-line | line | ✘ | 0.00 | 1061 | 1066 | `name` |
| py-fib | block | block | ✘ | 0.78 | 1420 | 1622 | `if n <= 1:⏎        return n⏎    return fibonacci(n - 1) +…` |
| go-err | block | block | ✔ | 1.00 | 1373 | 1732 | `if err != nil {⏎⇥⇥return nil, err⏎⇥}` |
| ts-palindrome | block | block | ✘ | 0.42 | 1099 | 1517 | `const cleaned = s.toLowerCase().replace(/[^a-z0-9]/g, '')…` |
| py-area | block | block | ✔ | 1.00 | 778 | 786 | `return self.width * self.height` |
| rs-match | block | block | ✔ | 1.00 | 814 | 1013 | `Shape::Circle(r) => std::f64::consts::PI * r * r,⏎       …` |
| ts-switch | block | block | ✘ | 0.58 | 1289 | 1603 | `case Color.Green:⏎      return '#00ff00';⏎    case Color.…` |
| java-getter | block | block | ✔ | 1.00 | 4356 | 4364 | `return age;` |
| xf-price | cross-file | line | ✔ | 1.00 | 1220 | 1535 | `formatMoney(item.priceCents, item.currency)` |
| xf-repo | cross-file | line | ✔ | 1.00 | 1526 | 1757 | `find_by_email(email)` |
| xf-config | cross-file | line | ✔ | 1.00 | 1929 | 1976 | `cfg.HTTPPort` |

**Lecture manuelle des 7 cas non exacts** (jugement de l'auteur) :

- **5 sont des réponses correctes, différentes de la cible arbitraire** :
  - `n <= 1` au lieu de `n < 2` ;
  - un palindrome par deux indices au lieu de `reverse()` ;
  - un `switch` qui ajoute un `default: throw …` ;
  - `(t) => !t.done` ;
  - `fmt.Println(name)`.
- **2 sont de petits défauts** : le `;` final manque (`json()`, `new()`).

L'indentation des blocs multi-lignes est correctement restituée dans tous les cas, en Python, en Go (tabulations) et en Rust.

## 3. Apport du contexte des autres fichiers

Mêmes 3 cas `cross-file`, avec ou sans les extraits des fichiers voisins :

| | Exact | Exemple |
|---|---|---|
| Sans extraits | 1/3 | `repo.get_by_email(email)` (méthode inventée), `cfg.Port` (champ inventé) |
| **Avec extraits** | **3/3** | `repo.find_by_email(email)`, `cfg.HTTPPort` |

C'est cohérent avec ce que GitHub rapportait pour les « neighboring tabs » de Copilot.

## 4. Latence

### Selon la taille du prompt

4 répétitions par taille, avec une ligne unique près du curseur pour empêcher le cache de prompt.

| Préfixe envoyé | TTFT (ms) | Total (ms) |
|---|---|---|
| ~1,5 k caractères | 813, 1189, 1570, 1907 | 916, 1238, 1581, 2197 |
| ~6,1 k caractères (défaut) | 1533, 2753, 1705, 1494 | 1544, 2904, 1868, 1505 |
| ~14,1 k caractères | 1695, 1218, 1198, 1308 | 1733, 1402, 1512, 1626 |

Pas de tendance nette : la variabilité de l'API (0,8 à 2,8 s) domine l'effet de la taille. Le défaut de 6 000 caractères est conservé : il offre plus de contexte sans coût de latence mesurable. Il faut garder en tête qu'il consomme davantage de quota que 1 500.

### Démarrage

| Situation | Mesure |
|---|---|
| `claude -p` lancé à chaque requête (optimisé) | ~2,7 s |
| Processus chaud, requête suivante | 0,8–1,6 s typiquement |
| Premier appel sur un processus juste lancé (Node, machine calme) | 1,35 s |
| Idem dans le VS Code de test (machine chargée : VS Code + xvfb + serveur TS) | 3,8 s (dont ~1,9 s de démarrage du processus) |

Le démarrage est masqué en usage normal. Le processus est lancé dès la première frappe, puis la micro-requête de préchauffage ouvre la connexion pendant que vous tapez.

Une seule mesure aberrante de 16 s a été observée lors du tout premier test de bout en bout dans VS Code. Elle ne s'est pas reproduite, ni avec le même test relancé, ni avec une trace détaillée du protocole. Il s'agit probablement d'un pic de latence de l'API ou de charge machine.

### Ce qui est hors de portée

Les outils spécialisés annoncent 100 à 300 ms : Zeta2.1 a un p50 de 136 ms, Supermaven ~250 ms. Ils s'appuient sur de petits modèles dédiés et sur leur propre infrastructure. Avec Haiku via le CLI, le plancher est le TTFT de l'API, ~0,8 s dans le meilleur cas. Le cache, la réutilisation des requêtes en vol et l'arrêt anticipé visent à **éviter** des requêtes, plutôt qu'à les accélérer.

/**
 * Fill-in-the-middle benchmark cases. In `text`, the hidden span is written
 * ⟦like this⟧: what precedes it is the prefix, what follows is the suffix.
 */
export interface BenchCase {
	id: string;
	category: 'line' | 'mid-line' | 'block' | 'cross-file';
	languageId: string;
	path: string;
	text: string;
	/** Other open files (for the neighbor-snippet ablation). */
	neighbors?: Array<{ path: string; languageId: string; text: string }>;
}

export const CASES: BenchCase[] = [
	// ---- end of line -------------------------------------------------------
	{
		id: 'ts-add', category: 'line', languageId: 'typescript', path: 'src/math.ts',
		text: `export function add(a: number, b: number): number {\n  return ⟦a + b;⟧\n}\n`,
	},
	{
		id: 'py-squares', category: 'line', languageId: 'python', path: 'squares.py',
		text: `numbers = [1, 2, 3, 4, 5]\n# square every number\nsquares = ⟦[n * n for n in numbers]⟧\nprint(squares)\n`,
	},
	{
		id: 'js-json', category: 'line', languageId: 'javascript', path: 'api.js',
		text: `async function getUsers(url) {\n  const response = await fetch(url);\n  const users = await response.⟦json();⟧\n  return users;\n}\n`,
	},
	{
		id: 'rs-vec', category: 'line', languageId: 'rust', path: 'src/main.rs',
		text: `fn main() {\n    let mut names: Vec<String> = Vec::⟦new();⟧\n    names.push(String::from("Ada"));\n}\n`,
	},
	{
		id: 'py-init', category: 'line', languageId: 'python', path: 'person.py',
		text: `class Person:\n    def __init__(self, name, age, email):\n        self.name = name\n        self.age = age\n        self.email = ⟦email⟧\n`,
	},
	{
		id: 'go-open', category: 'line', languageId: 'go', path: 'main.go',
		text: `func readConfig(path string) ([]byte, error) {\n\tf, err := os.⟦Open(path)⟧\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\tdefer f.Close()\n\treturn io.ReadAll(f)\n}\n`,
	},
	{
		id: 'ts-filter', category: 'line', languageId: 'typescript', path: 'src/todos.ts',
		text: `interface Todo { title: string; done: boolean }\n\nexport function pending(todos: Todo[]): Todo[] {\n  return todos.filter(⟦todo => !todo.done⟧);\n}\n`,
	},
	{
		id: 'py-open', category: 'line', languageId: 'python', path: 'read.py',
		text: `def read_lines(path):\n    with open(⟦path⟧) as f:\n        return f.read().splitlines()\n`,
	},
	// ---- middle of line ----------------------------------------------------
	{
		id: 'js-greeting', category: 'mid-line', languageId: 'javascript', path: 'hello.js',
		text: `// Print the classic greeting: Hello, world!\nconsole.log(⟦"Hello, world!"⟧);\n`,
	},
	{
		id: 'py-fstring', category: 'mid-line', languageId: 'python', path: 'cart.py',
		text: `def show_total(items):\n    total = sum(item.price for item in items)\n    print(f"Total: {⟦total⟧}")\n`,
	},
	{
		id: 'ts-bounds', category: 'mid-line', languageId: 'typescript', path: 'src/list.ts',
		text: `export class List<T> {\n  private items: T[] = [];\n\n  get(index: number): T {\n    if (⟦index < 0 || index >= this.items.length⟧) {\n      throw new RangeError('index out of bounds');\n    }\n    return this.items[index];\n  }\n}\n`,
	},
	{
		id: 'go-println', category: 'mid-line', languageId: 'go', path: 'main.go',
		text: `func main() {\n\tname := "Gopher"\n\tfmt.Println(⟦"Hello, " + name⟧)\n}\n`,
	},
	// ---- blocks ------------------------------------------------------------
	{
		id: 'py-fib', category: 'block', languageId: 'python', path: 'fib.py',
		text: `def fibonacci(n):\n    """Return the n-th Fibonacci number (recursive)."""\n    ⟦if n < 2:\n        return n\n    return fibonacci(n - 1) + fibonacci(n - 2)⟧\n\n\nprint(fibonacci(10))\n`,
	},
	{
		id: 'go-err', category: 'block', languageId: 'go', path: 'load.go',
		text: `func load(path string) (*Config, error) {\n\tdata, err := os.ReadFile(path)\n\t⟦if err != nil {\n\t\treturn nil, err\n\t}⟧\n\tvar cfg Config\n\tif err := json.Unmarshal(data, &cfg); err != nil {\n\t\treturn nil, err\n\t}\n\treturn &cfg, nil\n}\n`,
	},
	{
		id: 'ts-palindrome', category: 'block', languageId: 'typescript', path: 'src/strings.ts',
		text: `export function isPalindrome(s: string): boolean {\n  ⟦const cleaned = s.toLowerCase().replace(/[^a-z0-9]/g, '');\n  return cleaned === cleaned.split('').reverse().join('');⟧\n}\n`,
	},
	{
		id: 'py-area', category: 'block', languageId: 'python', path: 'shapes.py',
		text: `class Rectangle:\n    def __init__(self, width, height):\n        self.width = width\n        self.height = height\n\n    def area(self):\n        ⟦return self.width * self.height⟧\n\n    def perimeter(self):\n        return 2 * (self.width + self.height)\n`,
	},
	{
		id: 'rs-match', category: 'block', languageId: 'rust', path: 'src/shape.rs',
		text: `enum Shape {\n    Circle(f64),\n    Square(f64),\n}\n\nfn area(shape: &Shape) -> f64 {\n    match shape {\n        ⟦Shape::Circle(r) => std::f64::consts::PI * r * r,\n        Shape::Square(s) => s * s,⟧\n    }\n}\n`,
	},
	{
		id: 'ts-switch', category: 'block', languageId: 'typescript', path: 'src/color.ts',
		text: `enum Color { Red, Green, Blue }\n\nexport function toHex(c: Color): string {\n  switch (c) {\n    case Color.Red:\n      return '#ff0000';\n    ⟦case Color.Green:\n      return '#00ff00';\n    case Color.Blue:\n      return '#0000ff';⟧\n  }\n}\n`,
	},
	{
		id: 'java-getter', category: 'block', languageId: 'java', path: 'User.java',
		text: `public class User {\n    private final String name;\n    private final int age;\n\n    public User(String name, int age) {\n        this.name = name;\n        this.age = age;\n    }\n\n    public String getName() {\n        return name;\n    }\n\n    public int getAge() {\n        ⟦return age;⟧\n    }\n}\n`,
	},
	// ---- needs another file ------------------------------------------------
	{
		id: 'xf-price', category: 'cross-file', languageId: 'typescript', path: 'src/cart.ts',
		text: `import { formatMoney } from './money';\n\nexport function lineLabel(item: { name: string; priceCents: number; currency: string }): string {\n  return \`\${item.name}: \${⟦formatMoney(item.priceCents, item.currency)⟧}\`;\n}\n`,
		neighbors: [{
			path: 'src/money.ts', languageId: 'typescript',
			text: `/** Formats an amount given in cents, e.g. formatMoney(1999, 'EUR') -> "19,99 €". */\nexport function formatMoney(amountCents: number, currency: string): string {\n  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency }).format(amountCents / 100);\n}\n`,
		}],
	},
	{
		id: 'xf-repo', category: 'cross-file', languageId: 'python', path: 'auth.py',
		text: `from users import UserRepository\n\ndef login(repo: UserRepository, email, password):\n    user = repo.⟦find_by_email(email)⟧\n    if user is None or not user.check_password(password):\n        return None\n    return user\n`,
		neighbors: [{
			path: 'users.py', languageId: 'python',
			text: `class UserRepository:\n    def __init__(self, db):\n        self.db = db\n\n    def find_by_email(self, email):\n        row = self.db.query_one("SELECT * FROM users WHERE email = ?", email)\n        return User.from_row(row) if row else None\n`,
		}],
	},
	{
		id: 'xf-config', category: 'cross-file', languageId: 'go', path: 'server.go',
		text: `func newServer(cfg *Config) *http.Server {\n\treturn &http.Server{\n\t\tAddr:         fmt.Sprintf(":%d", ⟦cfg.HTTPPort⟧),\n\t\tReadTimeout:  cfg.ReadTimeout,\n\t}\n}\n`,
		neighbors: [{
			path: 'config.go', languageId: 'go',
			text: `type Config struct {\n\tHTTPPort     int\n\tReadTimeout  time.Duration\n\tDatabaseURL  string\n}\n\nfunc defaultConfig() *Config {\n\treturn &Config{HTTPPort: 8080, ReadTimeout: 5 * time.Second}\n}\n`,
		}],
	},
];

export function splitCase(c: BenchCase): { prefix: string; expected: string; suffix: string } {
	const start = c.text.indexOf('⟦');
	const end = c.text.indexOf('⟧');
	return { prefix: c.text.slice(0, start), expected: c.text.slice(start + 1, end), suffix: c.text.slice(end + 1) };
}

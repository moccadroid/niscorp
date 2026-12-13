import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { completed, generate, readCatalog, TEMPLATES } from '../src';
import type { Created, Picks } from '../src';

const scratch = mkdtempSync(join(tmpdir(), 'create-nisc-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SET = {
  '@niscorp/nisc': '0.4.0',
  '@niscorp/charter': '0.4.1',
  '@niscorp/cli': '0.4.2',
  '@niscorp/moss': '0.4.3',
  '@niscorp/nova': '0.4.4',
  '@niscorp/prism': '0.4.5',
  '@niscorp/strata': '0.4.6',
  '@niscorp/tide': '0.4.7',
  '@niscorp/vex': '0.4.8',
  '@niscorp/signal': '0.4.9',
  '@niscorp/cortex': '0.4.10',
};
const TODAY = '2026-10-03';

const catalog = readCatalog(TEMPLATES);
const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), 'utf8');

// Every app the questions can make: one answer to each, as long as every requirement holds.
const everyApp = (): Picks[] =>
  catalog.questions.reduce<Picks[]>(
    (apps, question) =>
      apps.flatMap((picks) =>
        catalog.items
          .filter((item) => item.answers === question.id)
          .map((item) => ({ ...picks, [question.id]: item.id }))
      ),
    [{}],
  ).filter((picks) => catalog.items.every((item) => !Object.values(picks).includes(item.id) || Object.entries(item.requires ?? {}).every(([question, wanted]) => picks[question] === wanted)));

const make = (picks: Picks, name: string, extra: Partial<Parameters<typeof generate>[0]> = {}): { dir: string; made: Created } => {
  const dir = join(scratch, name);
  return { dir, made: generate({ dir, name, picks, versions: SET, today: TODAY, ...extra }) };
};

describe('generate — every app the questions can make', () => {
  const apps = everyApp();

  it('the questions can make the four apps there always were, and a model-first app behind moss with either kit', () => {
    const named = apps.map((picks) => catalog.questions.map((question) => picks[question.id]).join('+')).sort();
    expect(named).toEqual(['classic+moss+dom', 'classic+moss+react', 'classic+page+dom', 'classic+page+react', 'model-first+moss+dom', 'model-first+moss+react']);
  });

  it('model-first is behind moss: asked for, the shell question is answered, and in the page it is refused', () => {
    expect(completed(catalog, { kind: 'model-first' })).toEqual({ kind: 'model-first', shell: 'moss', kit: 'react' });
    expect(() => generate({ dir: join(scratch, 'model-page'), name: 'model-page', picks: { kind: 'model-first', shell: 'page', kit: 'react' }, versions: SET, today: TODAY })).toThrow(/"model-first" needs "moss"/);
  });

  it('a model-first app has its key in .env, the name in .env.example, and its own sections in AGENTS.md and PLAN.md', () => {
    const { dir } = make(completed(catalog, { kind: 'model-first' }), 'model-keys', { env: { GROQ_API_KEY: 'gsk-test' } });
    expect(read(dir, '.env')).toContain('GROQ_API_KEY=gsk-test\n');
    expect(read(dir, '.env.example')).toContain('GROQ_API_KEY=\n');
    expect(read(dir, '.env.example')).not.toContain('TYPESAFE_API_KEY');
    expect(read(dir, '.env.example')).not.toContain('gsk-test');
    expect(read(dir, 'AGENTS.md')).toContain('## How the assistant answers');
    expect(read(dir, 'AGENTS.md')).toContain('## How to proceed from here');
    expect(read(dir, 'AGENTS.md')).toContain('## From here to a full app');
    expect(read(dir, 'AGENTS.md')).toContain('`model-keys.compose`');
    expect(read(dir, 'PLAN.md')).toContain('| D6 Who answers a message | answered |');
    expect(read(dir, 'PLAN.md')).toContain('| D3 Reads | answered | **Vex entries**');
    expect(read(dir, 'src/db/schema.ts')).toContain("id: 'model-keys.app'");
    expect(read(dir, 'src/server/compose/composer.agent.ts')).toContain("id: 'model-keys.compose'");
    const dependencies = JSON.parse(read(dir, 'package.json')).dependencies;
    expect(dependencies['@niscorp/signal']).toBe('^0.4.9');
    expect(dependencies['@niscorp/cortex']).toBe('^0.4.10');
  });

  it.each(apps.map((picks) => [Object.values(picks).join('-'), picks] as const))('%s: named, pinned, documented, and nothing of the repository left in it', (label, picks) => {
    const name = `app-${label}`;
    const { dir, made } = make(picks, name);
    const manifest = JSON.parse(read(dir, 'package.json')) as Record<string, unknown>;
    const text = JSON.stringify(manifest);
    expect(Object.keys(manifest).slice(0, 2)).toEqual(['name', 'private']);
    expect(manifest['name']).toBe(name);
    expect(text).not.toContain('workspace:');
    expect(text).toContain('"@niscorp/nova":"^0.4.4"');
    expect(text).toContain('"@niscorp/nisc":"^0.4.0"');
    expect(read(dir, 'AGENTS.md')).toContain('node_modules/@niscorp/nisc/AGENTS.md');
    expect(read(dir, 'AGENTS.md')).toContain('node_modules/@niscorp/nisc/REVIEW.md');
    const reviewer = read(dir, '.claude/agents/nisc-reviewer.md');
    expect(reviewer).toContain('node_modules/@niscorp/nisc/REVIEW.md');
    expect(reviewer).toMatch(/^tools: Read, Grep, Glob$/m);
    expect(reviewer).toContain('cannot run commands');
    expect(read(dir, 'AGENTS.md')).toContain('release before deploying');
    expect(read(dir, 'index.html')).toContain(`<title>${name}</title>`);
    expect(read(dir, 'README.md')).toContain(`# ${name}`);
    for (const file of made.files) expect(read(dir, file), file).not.toContain('nisc-template-');
    expect(made.files).toEqual(expect.arrayContaining(['AGENTS.md', 'PLAN.md', '.gitignore', 'nisc.config.ts', 'strata.lock.json', 'src/dev/strata.ts', 'src/dev/all-checks.ts', 'src/dev/shape-check.ts']));
    const plan = read(dir, 'PLAN.md');
    expect(plan).toContain('on nisc 0.4.0');
    expect(plan).toContain('what must survive a restart');
    expect(plan).toContain('refusal and repeat');
    expect(made.files.some((file) => file.startsWith('node_modules') || file.startsWith('dist/') || file.startsWith('out/'))).toBe(false);
  });

  it('PLAN.md says what was chosen, with its consequences, its decisions in order, and leaves the rest open', () => {
    const moss = read(make(completed(catalog, { shell: 'moss', kit: 'react' }), 'plan-moss').dir, 'PLAN.md');
    expect(moss).toContain('| D1 Posture | answered | **A moss server app.**');
    expect(moss.indexOf('| D2 ')).toBeLessThan(moss.indexOf('| D3 '));
    expect(moss.indexOf('| D4 ')).toBeLessThan(moss.indexOf('| D5 '));
    const page = read(make(completed(catalog, { shell: 'page', kit: 'dom' }), 'plan-page').dir, 'PLAN.md');
    expect(page).toContain('**the charter is not enforcement here.**');
    expect(page).toContain('| D2 Environment | **open** |');
    expect(page).toContain('plain DOM');
  });

  it('what `nisc start` loads is a dependency, so an install of the dependencies alone can start the app', () => {
    const manifestOf = (picks: Picks, name: string): { dependencies: Record<string, string>; devDependencies: Record<string, string> } =>
      JSON.parse(read(make(picks, name).dir, 'package.json'));
    const pageDom = manifestOf(completed(catalog, { shell: 'page', kit: 'dom' }), 'start-page-dom');
    expect(pageDom.dependencies['@niscorp/cli']).toBe('^0.4.2');
    expect(pageDom.devDependencies['@niscorp/cli']).toBeUndefined();
    expect(pageDom.dependencies['jsdom']).toBe('^25.0.1');
    expect(pageDom.devDependencies['jsdom']).toBeUndefined();
    const pageReact = manifestOf(completed(catalog, { shell: 'page', kit: 'react' }), 'start-page-react');
    expect(pageReact.devDependencies['jsdom']).toBe('^25.0.1');
    expect(pageReact.dependencies['jsdom']).toBeUndefined();
    expect(manifestOf(completed(catalog, { shell: 'moss', kit: 'react' }), 'start-moss-react').dependencies['@niscorp/cli']).toBe('^0.4.2');
  });

  it('an app behind moss does not depend on tide, which nothing in it imports', () => {
    const manifest = JSON.parse(read(make(completed(catalog, { shell: 'moss' }), 'no-tide').dir, 'package.json'));
    expect(manifest.dependencies['@niscorp/moss']).toBe('^0.4.3');
    expect(manifest.dependencies['@niscorp/tide']).toBeUndefined();
  });

  it('a model-first PLAN.md leaves open who may ask the model: today everyone, and everyone spends the key', () => {
    const plan = read(make(completed(catalog, { kind: 'model-first' }), 'plan-model').dir, 'PLAN.md');
    const open = plan.slice(plan.indexOf('## The dial-in — open'), plan.indexOf('## Order of work'));
    expect(open).toContain('- Who may ask the model: today everyone (`public`, `src/app/charter/charter.ts`), so anybody who can reach the deployed app spends your Groq key, with no limit. Before deploying: sign-in and a role that may ask, or a limit in `ask`.');
  });

  it('a model-first app’s words match its code: what `ask` is sent, and where a lasting conversation goes', () => {
    const { dir } = make(completed(catalog, { kind: 'model-first' }), 'model-words');
    expect(read(dir, 'src/server/compose/index.ts')).toContain("const AskSchema = z.looseObject({ asked: z.string() });");
    expect(read(dir, 'src/server/compose/index.ts')).toContain('Send { asked: <the message> }.');
    expect(read(dir, 'AGENTS.md')).toContain('`begin` and `said` in `src/server/compose/index.ts` are where it goes');
    expect(read(dir, 'AGENTS.md')).toContain('It lives in four places (step 1) and is named in seven files and the two documents (steps 2–8):');
  });

  it('inside the nisc repository it depends on the packages next door', () => {
    const { dir } = make(completed(catalog, {}), 'in-workspace', { workspace: true });
    expect(read(dir, 'package.json')).toContain('"@niscorp/nova": "workspace:^"');
  });

  it('the defaults are a classic app behind moss, drawn with React', () => {
    expect(completed(catalog, {})).toEqual({ kind: 'classic', shell: 'moss', kit: 'react' });
  });
});

describe('generate — a folder that already holds something', () => {
  it('a fresh repository (.git, a LICENSE) is fine: nothing of it is touched', () => {
    const dir = join(scratch, 'fresh-repo');
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(dir, 'LICENSE'), 'mine');
    const made = generate({ dir, name: 'fresh-repo', picks: completed(catalog, { shell: 'page', kit: 'dom' }), versions: SET, today: TODAY });
    expect(made.files).toContain('package.json');
    expect(read(dir, 'LICENSE')).toBe('mine');
    expect(read(dir, '.git/HEAD')).toBe('ref: refs/heads/main\n');
  });

  it('their README is kept, and their .gitignore is added to rather than replaced', () => {
    const dir = join(scratch, 'has-readme');
    mkdirSync(dir);
    writeFileSync(join(dir, 'README.md'), '# theirs\n');
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.idea/');
    const made = generate({ dir, name: 'has-readme', picks: completed(catalog, {}), versions: SET, today: TODAY });
    expect(made.kept).toEqual(['README.md']);
    expect(made.extended).toEqual(['.gitignore']);
    expect(read(dir, 'README.md')).toBe('# theirs\n');
    const ignore = read(dir, '.gitignore').split('\n');
    expect(ignore.slice(0, 2)).toEqual(['node_modules/', '.idea/']);
    expect(ignore.filter((line) => line === 'node_modules/')).toHaveLength(1);
    expect(ignore).toContain('dist/');
    expect(made.files).not.toContain('README.md');
  });

  it('a file a new app would write is already there: nothing is written, and it says which', () => {
    const dir = join(scratch, 'taken');
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), '{"name":"mine"}');
    writeFileSync(join(dir, 'PLAN.md'), 'my plan');
    expect(() => generate({ dir, name: 'taken', picks: completed(catalog, {}), versions: SET, today: TODAY })).toThrow(/already has files a new app would write — nothing was written:\n {2}PLAN\.md\n {2}package\.json/);
    expect(read(dir, 'package.json')).toBe('{"name":"mine"}');
    expect(read(dir, 'PLAN.md')).toBe('my plan');
    expect(readdirSync(dir).sort()).toEqual(['PLAN.md', 'package.json']);
  });

  it('a file where the app needs a folder is in the way too: nothing is written, and it says which', () => {
    const dir = join(scratch, 'blocked');
    mkdirSync(dir);
    writeFileSync(join(dir, 'src'), 'mine');
    expect(() => generate({ dir, name: 'blocked', picks: completed(catalog, {}), versions: SET, today: TODAY })).toThrow(/already has a file a new app would write — nothing was written:\n {2}src \(a file, where the app needs a folder\)\n/);
    expect(readdirSync(dir)).toEqual(['src']);
  });
});

describe('generate — a folder where the app reads or writes a file', () => {
  it('.gitignore, which it adds to: nothing is written, and it says which', () => {
    const dir = join(scratch, 'ignore-folder');
    mkdirSync(join(dir, '.gitignore'), { recursive: true });
    expect(() => generate({ dir, name: 'ignore-folder', picks: completed(catalog, {}), versions: SET, today: TODAY })).toThrow('already has a file a new app would write — nothing was written:\n  .gitignore (a folder, where the app needs a file)\n');
    expect(readdirSync(dir)).toEqual(['.gitignore']);
  });

  it('.env, for an app that asks for keys: nothing is written, and it says which', () => {
    const dir = join(scratch, 'env-folder');
    mkdirSync(join(dir, '.env'), { recursive: true });
    expect(() => generate({ dir, name: 'env-folder', picks: completed(catalog, { kind: 'model-first' }), versions: SET, today: TODAY })).toThrow('already has a file a new app would write — nothing was written:\n  .env (a folder, where the app needs a file)\n');
    expect(readdirSync(dir)).toEqual(['.env']);
  });

  it('.env, for an app that asks for no keys, is not read, and is no reason to refuse', () => {
    const dir = join(scratch, 'env-folder-classic');
    mkdirSync(join(dir, '.env'), { recursive: true });
    expect(generate({ dir, name: 'env-folder-classic', picks: completed(catalog, {}), versions: SET, today: TODAY }).files).toContain('package.json');
  });
});

describe('generate — an .env that already sets a key, in a form Node reads', () => {
  const withEnv = (name: string, theirs: string, env: Record<string, string>): string => {
    const dir = join(scratch, name);
    mkdirSync(dir);
    writeFileSync(join(dir, '.env'), theirs);
    generate({ dir, name, picks: completed(catalog, { kind: 'model-first' }), versions: SET, today: TODAY, env });
    return read(dir, '.env');
  };

  it.each([
    ['spaced-key', 'GROQ_API_KEY = sk-x\n'],
    ['exported-key', 'export GROQ_API_KEY=sk-x\n'],
  ])('%s, the key left empty: no empty line is added after it to hide it', (name, theirs) => {
    expect(withEnv(name, theirs, {})).toBe(theirs);
  });

  it('a key given is added after theirs, as before, and is the one Node reads', () => {
    expect(withEnv('given-key', 'GROQ_API_KEY = old\n', { GROQ_API_KEY: 'sk-new' })).toBe('GROQ_API_KEY = old\nGROQ_API_KEY=sk-new\n');
  });
});

describe('generate — what it refuses, before writing anything', () => {
  it('a name npm would not take', () => {
    const dir = join(scratch, 'Bad Name');
    expect(() => generate({ dir, name: 'Bad Name', picks: completed(catalog, {}), versions: SET, today: TODAY })).toThrow(/not a package name/);
    expect(existsSync(dir)).toBe(false);
  });

  it('a release set that is missing a package an item needs — never a guess, and no half-made app', () => {
    const dir = join(scratch, 'short-set');
    const { '@niscorp/vex': _gone, ...short } = SET;
    expect(() => generate({ dir, name: 'short-set', picks: completed(catalog, {}), versions: short, today: TODAY })).toThrow(/no @niscorp\/vex/);
    expect(existsSync(dir)).toBe(false);
  });

  it('a folder that is a file, or inside one', () => {
    const file = join(scratch, 'a-file');
    writeFileSync(file, 'mine');
    for (const dir of [file, join(file, 'app')]) {
      expect(() => generate({ dir, name: 'app', picks: completed(catalog, {}), versions: SET, today: TODAY })).toThrow(`create-nisc: ${file} is a file, and the app needs a folder there. Make it somewhere else.`);
    }
  });

  it('a question left unanswered', () => {
    expect(() => generate({ dir: join(scratch, 'half'), name: 'half', picks: { shell: 'moss' }, versions: SET, today: TODAY })).toThrow(/has no answer/);
  });
});

// A catalog of its own, to hold the rules every item is read by.
describe('items — how a catalog is put together', () => {
  const root = join(scratch, 'catalog');
  const put = (rel: string, content: unknown): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === 'string' ? content : JSON.stringify(content));
  };
  put('questions.json', [{ id: 'shape', message: 'Which shape?' }, { id: 'colour', message: 'Which colour?' }]);
  put('always/item.json', { id: 'always', package: { private: true, devDependencies: { tsx: '^4' } } });
  put('always/files/README.md', '# nisc-template-app\n');
  put('square/item.json', { id: 'square', answers: 'shape', label: 'Square', default: true, package: { scripts: { dev: 'square' } } });
  put('square/files/shape.txt', 'square');
  put('round/item.json', {
    id: 'round',
    answers: 'shape',
    label: 'Round',
    requires: { colour: 'red' },
    package: { scripts: { dev: 'round' } },
    env: [
      { name: 'ROUND_KEY', message: 'The round key', required: true },
      { choose: 'GLAZE', message: 'A glaze?', options: [{ value: 'matte', label: 'Matte', keys: [{ name: 'MATTE_KEY', message: 'The matte key' }] }, { value: 'none', label: 'None' }] },
    ],
  });
  put('round/files/shape.txt', 'round');
  put('red/item.json', { id: 'red', answers: 'colour', label: 'Red', default: true, package: { dependencies: { zod: '^4' } } });
  put('red/with/round/red-round.txt', 'only red and round');
  put('blue/item.json', { id: 'blue', answers: 'colour', label: 'Blue' });

  const at = (name: string): string => join(scratch, 'from-catalog', name);
  const build = (name: string, picks: Picks, env?: Record<string, string>): Created =>
    generate({ dir: at(name), name, picks, versions: SET, today: TODAY, templates: root, ...(env !== undefined ? { env } : {}) });

  it('an item’s files, its files for another item only beside that item, and the package fragments merged in one manifest', () => {
    const square = build('square-red', { shape: 'square', colour: 'red' });
    expect(square.files).not.toContain('red-round.txt');
    const round = build('round-red', { shape: 'round', colour: 'red' });
    expect(round.files).toContain('red-round.txt');
    expect(read(at('round-red'), 'shape.txt')).toBe('round');
    expect(read(at('round-red'), 'README.md')).toBe('# round-red\n');
    expect(JSON.parse(read(at('round-red'), 'package.json'))).toEqual({ name: 'round-red', private: true, scripts: { dev: 'round' }, dependencies: { zod: '^4' }, devDependencies: { tsx: '^4' } });
  });

  it('a requirement holds: round is red, so blue and round together is refused', () => {
    expect(() => build('round-blue', { shape: 'round', colour: 'blue' })).toThrow(/"round" needs "red"/);
    expect(completed(readCatalog(root), { shape: 'round' })).toEqual({ shape: 'round', colour: 'red' });
  });

  it('the keys an item asks for: .env holds what was given, .env.example the names alone, a choice its value in both', () => {
    build('keys', { shape: 'round', colour: 'red' }, { ROUND_KEY: 'r-123', GLAZE: 'matte', MATTE_KEY: ' m-9 ' });
    expect(read(at('keys'), '.env')).toBe('# The round key (required)\nROUND_KEY=r-123\n# A glaze? (matte | none)\nGLAZE=matte\n# The matte key\nMATTE_KEY=m-9\n');
    expect(read(at('keys'), '.env.example')).toBe('# The round key (required)\nROUND_KEY=\n# A glaze? (matte | none)\nGLAZE=matte\n# The matte key\nMATTE_KEY=\n');
  });

  it('an .env that is there keeps what it holds and gains what it lacks', () => {
    mkdirSync(at('kept-env'), { recursive: true });
    writeFileSync(join(at('kept-env'), '.env'), 'ROUND_KEY=mine\n');
    const made = build('kept-env', { shape: 'round', colour: 'red' }, { ROUND_KEY: 'theirs', GLAZE: 'none' });
    expect(made.extended).toContain('.env');
    expect(read(at('kept-env'), '.env')).toBe('ROUND_KEY=mine\nGLAZE=none\n');
  });

  it('two items writing one file is a mistake in the templates, said before anything is written', () => {
    put('blue/with/round/shape.txt', 'blue');
    put('round/item.json', { id: 'round', answers: 'shape', label: 'Round' });
    expect(() => build('clash', { shape: 'round', colour: 'blue' })).toThrow(/shape\.txt is written by both "round" and "blue"/);
    expect(existsSync(at('clash'))).toBe(false);
  });
});

describe('items — an item.json of the wrong shape is refused, naming the file and the field', () => {
  const catalogWith = (name: string, item: Record<string, unknown>): string => {
    const root = join(scratch, 'misshapen', name);
    mkdirSync(join(root, 'thing'), { recursive: true });
    writeFileSync(join(root, 'questions.json'), JSON.stringify([{ id: 'shape', message: 'Which shape?' }]));
    writeFileSync(join(root, 'thing', 'item.json'), JSON.stringify({ id: 'thing', answers: 'shape', label: 'Thing', default: true, ...item }));
    return root;
  };

  it.each([
    ['requires', { requires: 'moss' }, 'requires is not an object'],
    ['with', { with: { thing: ['docs'] } }, 'with.thing is not an object'],
    ['env', { env: [{ name: 'KEY' }] }, 'env[0].message is not a string'],
    ['an env choice', { env: [{ choose: 'MODE', message: 'Which mode?', options: [{ value: 'a' }] }] }, 'env[0].options[0].label is not a string'],
    ['docs', { docs: { where: 'src/  the source' } }, 'docs.where is not a list'],
    ['package', { package: ['zod'] }, 'package is not an object'],
    ['default', { default: 'yes' }, 'default is not true or false'],
  ])('%s', (name, item, said) => {
    expect(() => readCatalog(catalogWith(name, item))).toThrow(`create-nisc: in thing/item.json, ${said}`);
  });
});

import { appendFile, cp, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { cwd } from 'node:process';
import { stripVTControlCharacters } from 'node:util';

import { originalPositionFor, TraceMap, type EncodedSourceMap } from '@jridgewell/trace-mapping';
import { ecij, type Configuration } from 'ecij/plugin';
import {
  rolldown,
  type InputOptions,
  type OutputAsset,
  type OutputOptions,
  type Plugin as RolldownPlugin,
  type RolldownLog,
} from 'rolldown';
import {
  build,
  createLogger,
  createServer,
  normalizePath,
  type BuildEnvironmentOptions,
  type DevEnvironment,
  type InlineConfig,
} from 'vite';
import { expect, test } from 'vitest';
import { createVitest } from 'vitest/node';

const normalize = (path: string) => normalizePath(relative(cwd(), path));

// Normalize the absolute paths and the colors of a log so snapshots are stable across machines
function normalizeLog(log: RolldownLog) {
  log.message = stripVTControlCharacters(log.message);
  if (log.id !== undefined) {
    log.id = normalize(log.id);
  }
  if (log.loc?.file !== undefined) {
    log.loc.file = normalize(log.loc.file);
  }
  if (log.exporter !== undefined) {
    log.exporter = normalize(log.exporter);
  }
  if (log.ids !== undefined) {
    log.ids = log.ids.map(normalize);
  }
  return log;
}

// Helper to run a Vite build with the ecij plugin
async function buildWithPlugin(
  entry: string,
  pluginOptions?: Configuration,
  opts?: BuildEnvironmentOptions,
) {
  const logs: RolldownLog[] = [];

  const output = await build({
    build: {
      minify: false,
      ...opts,
      lib: {
        entry,
        formats: ['es'],
      },
      write: false,
      rolldownOptions: {
        ...opts?.rolldownOptions,
        onLog(level, log, handler) {
          if (log.plugin === 'ecij') {
            logs.push(normalizeLog(log));
          } else {
            handler(level, log);
          }
        },
      },
    },
    plugins: [ecij(pluginOptions)],
    logLevel: 'warn',
  });

  if (!Array.isArray(output)) {
    throw new Error('Expected output to be an array of chunks');
  }

  const chunks = output.flatMap((chunk) => chunk.output);

  // Should only have JS and CSS outputs, plus the JS sourcemap when enabled
  expect(chunks.length).toBeLessThanOrEqual(opts?.sourcemap ? 3 : 2);

  // Extract JS and CSS chunks
  const jsChunk = chunks.find((chunk) => chunk.type === 'chunk');
  const cssChunk = chunks.find(
    (chunk): chunk is OutputAsset => chunk.type === 'asset' && chunk.fileName.endsWith('.css'),
  );

  return {
    js: jsChunk?.code.trim(),
    css: (cssChunk?.source as string | undefined)?.trim(),
    map: jsChunk?.map,
    logs,
  };
}

// Helper to run a plain Rolldown build with the ecij plugin. Rolldown no longer bundles CSS, so a
// stand-in CSS plugin collects the stylesheets and keeps them in the bundle as empty modules.
async function bundleWithRolldown(
  input: string,
  options?: InputOptions,
  outputOptions?: OutputOptions,
  plugin = ecij(),
) {
  const logs: RolldownLog[] = [];
  // Modules are transformed concurrently, so key the stylesheets by module ID to put them in order
  const cssPerModule = new Map<string, string>();

  const bundle = await rolldown({
    ...options,
    input,
    plugins: [
      options?.plugins,
      plugin,
      {
        name: 'stylesheets-as-side-effects',
        transform: {
          filter: { id: /\.css$/ },
          handler(code, id) {
            cssPerModule.set(id, code);
            return { code: '', moduleType: 'js', moduleSideEffects: 'no-treeshake' };
          },
        },
      },
    ],
    onLog(_level, log) {
      logs.push(normalizeLog(log));
    },
  });
  const { output } = await bundle.generate(outputOptions);
  const chunk = output[0];
  const stylesheets = chunk.moduleIds
    .map((id) => cssPerModule.get(id))
    .filter((css) => css !== undefined);

  return { chunk, stylesheets, logs };
}

// Plugin that assigns a module type to the test fixtures before or after ecij transforms them
function assignModuleType(order: 'pre' | 'post', moduleType: string): RolldownPlugin {
  return {
    name: `assign-module-type-${order}`,
    transform: {
      order,
      filter: { id: /[\\/]fixtures[\\/].+\.[jt]s$/ },
      handler: (code) => ({ code, moduleType }),
    },
  };
}

// Helper to create a Vite dev server with the ecij plugin, which closes when disposed
async function createDevServer(root: string, config?: InlineConfig) {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false },
    appType: 'custom',
    ...config,
    plugins: [config?.plugins, ecij()],
  });

  return Object.assign(server, { [Symbol.asyncDispose]: () => server.close() });
}

// Helper to create a Vitest instance with a new ecij plugin, like a new process would, which runs
// the `*.spec.ts` files of `root`, keeps its caches there, and closes when disposed
async function createTestRunner(root: string) {
  const vitest = await createVitest(
    {
      root,
      config: false,
      include: ['*.spec.ts'],
      watch: false,
      reporters: [],
      coverage: { enabled: false },
      fsModuleCachePath: '.fs-module-cache',
    },
    { cacheDir: join(root, '.vite'), logLevel: 'silent', plugins: [ecij()] },
  );

  return { vitest, [Symbol.asyncDispose]: () => vitest.close() };
}

// The state and errors of each test module, run by a new test runner
async function runTests(root: string) {
  await using runner = await createTestRunner(root);
  const { testModules } = await runner.vitest.start();
  return testModules.map((testModule) => ({
    state: testModule.state(),
    errors: testModule.errors().map((error) => error.message),
  }));
}

// The code of a module served by a dev server environment
async function getCode(environment: DevEnvironment, url: string) {
  return (await environment.transformRequest(url))!.code;
}

// The IDs of the stylesheets that a module imports, its own last
async function getStylesheets(environment: DevEnvironment, url: string) {
  const code = await getCode(environment, url);
  return code
    .matchAll(/^import "(.+\.css)";$/gm)
    .map(([, id]) => id!)
    .toArray();
}

test('comprehensive CSS-in-JS patterns', async () => {
  const fixturePath = './test/fixtures/comprehensive.input.ts';
  const result = await buildWithPlugin(fixturePath);

  // Comprehensive fixture includes:
  // - Basic CSS extraction
  // - Multiple declarations
  // - Local variable interpolation
  // - Imported class name interpolation
  // - Nested interpolations
  // - Inline CSS (not assigned to a variable)
  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/comprehensive.input.ts
    var buttonClass = "css-39ccb25d";
    var primaryClass = "css-7a998145";
    var secondaryClass = "css-6c03a746";
    var importedClass = "css-4f842925";
    var nestedClass = "css-234be203";
    function getButtonClass() {
    	return "css-6c89bbd7";
    }
    export { buttonClass, getButtonClass, importedClass, nestedClass, primaryClass, secondaryClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-348273b1 {
      /* red class */
      color: red;
    }.css-39ccb25d {
      /* button */
      border: 1px solid blue;
      padding: 10px;
    }

    .css-7a998145 {
      /* primary */
      color: blue;
    }

    .css-6c03a746 {
      /* secondary */
      color: green;
    }

    .css-f67b7304 {
      /* highlighted */
      color: red;

      &.css-af173032 {
        font-weight: bold;
      }
    }

    .css-4f842925 {
      /* imported */
      background: white;
      width: 40.123px;
      font-size: 16px;
      font-weight: bold;

      &.css-348273b1 {
        border-color: red;
      }
    }

    .css-234be203 {
      /* nested */
      background: gray;

      &.css-f67b7304 {
        color: red;
      }
    }

    .css-6c89bbd7 {
      /* inline css */
        background: blue;
        padding: 8px 16px;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

test('emit sourcemaps for transformed modules without sourcemap warnings', async () => {
  const fixturePath = './test/fixtures/comprehensive.input.ts';
  const { js, map, logs } = await buildWithPlugin(fixturePath, undefined, { sourcemap: true });

  // No SOURCEMAP_BROKEN warnings should be emitted for the plugin's transforms
  expect(logs).toMatchInlineSnapshot(`[]`);

  expect(map, 'JS chunk sourcemap').toBeTruthy();
  expect(map!.sources).toStrictEqual(['../test/fixtures/comprehensive.input.ts']);
  expect(map!.mappings).not.toBe('');

  // The generated class name string should map back to the position of
  // the css`` tagged template it replaced in the original source
  const generatedLines = js!.split('\n');
  const generatedLine = generatedLines.findIndex((line) => line.includes('"css-39ccb25d"'));
  expect(generatedLine).not.toBe(-1);

  const originalPosition = originalPositionFor(new TraceMap(map as EncodedSourceMap), {
    line: generatedLine + 1,
    column: generatedLines[generatedLine]!.indexOf('"css-39ccb25d"'),
  });

  // `buttonClass` is declared on line 7 of the fixture,
  // with its css`` tag starting at column 27
  expect(originalPosition).toStrictEqual({
    source: '../test/fixtures/comprehensive.input.ts',
    line: 7,
    column: 27,
    name: null,
  });
});

// Vite only forwards `meta.magicString` to transform hooks in builds,
// so the dev server covers the sourcemap that the plugin generates itself
test('emit sourcemaps for transformed modules in the Vite dev server', async () => {
  await using server = await createDevServer('./test/fixtures');
  const { code, map } =
    (await server.environments.client.transformRequest('/comprehensive.input.ts'))!;

  const generatedLines = code.split('\n');
  const generatedLine = generatedLines.findIndex((line) => line.includes('"css-39ccb25d"'));
  expect(generatedLine).not.toBe(-1);

  const originalPosition = originalPositionFor(new TraceMap(map as EncodedSourceMap), {
    line: generatedLine + 1,
    column: generatedLines[generatedLine]!.indexOf('"css-39ccb25d"'),
  });

  expect(originalPosition).toMatchInlineSnapshot(`
    {
      "column": 27,
      "line": 7,
      "name": null,
      "source": "comprehensive.input.ts",
    }
  `);
});

test('show where the skipped templates are in the Vite dev server', async () => {
  const warnings: string[] = [];
  await using server = await createDevServer('./test/fixtures', {
    customLogger: {
      ...createLogger('silent'),
      warn(message) {
        warnings.push(stripVTControlCharacters(message).replaceAll(normalizePath(cwd()), '<root>'));
      },
    },
  });

  await server.environments.client.transformRequest('/wrapped-interpolation.input.ts');

  expect(warnings).toMatchInlineSnapshot(`
    [
      "warning: skipped CSS extraction — could not resolve "unknownValue" to a static string or number
      Plugin: ecij
      File: <root>/test/fixtures/wrapped-interpolation.input.ts:22:12
      15 |  // The warning names the wrapped reference → NOT extracted
      16 |  export const wrappedUnresolvedClass = css\`
      17 |    color: \${unknownValue};
         |             ^
      18 |  \`;
      19 |  // Class names keep their type assertions",
    ]
  `);
});

test('support plain Rolldown builds', async () => {
  const { chunk, logs } = await bundleWithRolldown(
    './test/fixtures/comprehensive.input.ts',
    undefined,
    { sourcemap: true },
  );

  expect(logs).toMatchInlineSnapshot(`[]`);
  expect(chunk.code).toMatchInlineSnapshot(`
    "// test/fixtures/comprehensive.input.ts
    const buttonClass = "css-39ccb25d";
    const primaryClass = "css-7a998145";
    const secondaryClass = "css-6c03a746";
    const importedClass = "css-4f842925";
    const nestedClass = "css-234be203";
    function getButtonClass() {
    	return "css-6c89bbd7";
    }
    export { buttonClass, getButtonClass, importedClass, nestedClass, primaryClass, secondaryClass };

    //# sourceMappingURL=comprehensive.input.js.map"
  `);

  // The injected stylesheet imports keep the extracted CSS in the bundle
  expect(chunk.moduleIds.map(normalize)).toMatchInlineSnapshot(`
    [
      "test/fixtures/imported-style.ts.52184b2c.css",
      "test/fixtures/comprehensive.input.ts.adf2ce56.css",
      "test/fixtures/comprehensive.input.ts",
    ]
  `);

  expect(chunk.map, 'JS chunk sourcemap').toBeTruthy();

  const generatedLines = chunk.code.split('\n');
  const generatedLine = generatedLines.findIndex((line) => line.includes('"css-39ccb25d"'));
  expect(generatedLine).not.toBe(-1);

  const originalPosition = originalPositionFor(new TraceMap(chunk.map as EncodedSourceMap), {
    line: generatedLine + 1,
    column: generatedLines[generatedLine]!.indexOf('"css-39ccb25d"'),
  });

  expect(originalPosition).toMatchInlineSnapshot(`
    {
      "column": 27,
      "line": 7,
      "name": null,
      "source": "../test/fixtures/comprehensive.input.ts",
    }
  `);
});

test.for(['jsx', 'js'])(
  'extract CSS from .js files with JSX assigned the %s type',
  async (type) => {
    const { chunk, stylesheets, logs } = await bundleWithRolldown('./test/fixtures/jsx.input.js', {
      moduleTypes: { '.js': 'jsx' },
      transform: { jsx: 'react' },
      plugins: [
        // Vite assigns the `js` type to the modules whose JSX it preserves for a later plugin to compile
        assignModuleType('pre', type),
        assignModuleType('post', 'jsx'),
      ],
    });

    expect(logs).toMatchInlineSnapshot(`[]`);
    expect(chunk.code).toMatchInlineSnapshot(`
    "// test/fixtures/jsx.input.js
    const buttonClass = "css-0327dad9";
    function Button() {
    	return /* @__PURE__ */ React.createElement("button", { className: buttonClass });
    }
    export { Button, buttonClass };
    "
  `);
    expect(stylesheets).toMatchInlineSnapshot(`
    [
      ".css-0327dad9 {
      color: red;
      min-height: 16px;
    }",
    ]
  `);
  },
);

test('warn about modules that cannot be parsed', async () => {
  const { stylesheets, logs } = await bundleWithRolldown('./test/fixtures/cycle-a.ts', {
    // Type annotations do not parse as JS
    plugins: [assignModuleType('pre', 'js'), assignModuleType('post', 'ts')],
  });

  expect(logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "3: import { bClass } from './cycle-b';
    4: 
    5: export const aClass: string = css\`
                    ^
    6:   .\${bClass} {
    7:     color: red;",
        "hook": "transform",
        "id": "test/fixtures/cycle-a.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/cycle-a.ts",
          "line": 5,
        },
        "message": "skipped CSS extraction — could not parse the module: Missing initializer in const declaration",
        "plugin": "ecij",
        "pluginCode": "SYNTAX_ERROR",
        "pos": 79,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "3: import { aClass } from './cycle-a';
    4: 
    5: export const bClass: string = css\`
                    ^
    6:   .\${aClass} {
    7:     color: blue;",
        "hook": "transform",
        "id": "test/fixtures/cycle-b.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/cycle-b.ts",
          "line": 5,
        },
        "message": "skipped CSS extraction — could not parse the module: Missing initializer in const declaration",
        "plugin": "ecij",
        "pluginCode": "SYNTAX_ERROR",
        "pos": 79,
      },
    ]
  `);
  expect(stylesheets).toMatchInlineSnapshot(`[]`);
});

test.for([
  {
    // button.ts interpolates a color from tokens.ts, which ecij does not transform
    file: 'tokens.ts',
    edit: (path: string) => writeFile(path, "export const color = 'blue';\n"),
    css: 'color: blue',
  },
  {
    // Adding CSS to button.ts changes its stylesheet
    file: 'button.ts',
    edit: (path: string) => appendFile(path, '\nexport const iconClass = css`width: 1em;`;\n'),
    css: 'width: 1em',
  },
])(
  'update the CSS of modules that depend on an edited $file in the Vite dev server',
  async ({ file, edit, css }) => {
    // The dev server reads the modules from disk, so edit copies of the fixtures
    await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
    await cp('./test/fixtures/edits', fixtures.path, { recursive: true });
    await using server = await createDevServer(fixtures.path);
    const { client } = server.environments;

    // Request modules before their importers, like when an app also imports them elsewhere.
    // Vite then reuses the transforms of the importers of an edited module, only updating
    // their imports.
    await client.transformRequest('/tokens.ts');
    const [previousStylesheet] = await getStylesheets(client, '/button.ts');

    // card.ts interpolates a class name of button.ts, so it imports its stylesheet first
    await expect(getStylesheets(client, '/card.ts')).resolves.toStrictEqual([
      previousStylesheet,
      expect.any(String),
    ]);

    await edit(join(fixtures.path, file));

    // Request card.ts first, like a browser requests importers before their imports, so that
    // its transform runs before the one of button.ts registers a new stylesheet. It must not
    // import the previous one, which has the previous CSS, once the server picks up the edit.
    await expect.poll(() => getStylesheets(client, '/card.ts')).not.toContain(previousStylesheet);

    const [stylesheet] = await getStylesheets(client, '/button.ts');
    await expect(getCode(client, stylesheet!)).resolves.toContain(css);
  },
);

test('update the CSS of an edited module that no CSS depends on in the Vite dev server', async () => {
  await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
  await cp('./test/fixtures/edits', fixtures.path, { recursive: true });
  await using server = await createDevServer(fixtures.path);
  const { client } = server.environments;

  const previousStylesheet = (await getStylesheets(client, '/card.ts')).at(-1);

  // Nothing interpolates the values of card.ts, so the plugin leaves its update to Vite
  await appendFile(
    join(fixtures.path, 'card.ts'),
    '\nexport const titleClass = css`font-weight: bold;`;\n',
  );

  await expect.poll(() => getStylesheets(client, '/card.ts')).not.toContain(previousStylesheet);

  const stylesheet = (await getStylesheets(client, '/card.ts')).at(-1);
  await expect(getCode(client, stylesheet!)).resolves.toContain('font-weight: bold');
});

test('skip interpolated imports that modules export to each other in the Vite dev server', async () => {
  // Bundles cannot link such modules, unlike the dev server, which transforms modules one by one
  await using server = await createDevServer('./test/fixtures/reexport-cycle');
  const { client } = server.environments;

  // Following the import of `loop` from a.ts to b.ts and back would never end
  await expect(getCode(client, '/style.ts')).resolves.toContain('color: ${loop};');
});

// Browsers would run a module again if its hot updates used another URL than its importers
test('add a single module to the graph of the Vite dev server for each interpolated import', async () => {
  await using server = await createDevServer('./test/fixtures/edits');
  const { client } = server.environments;

  await client.transformRequest('/card.ts');

  const modules = client.moduleGraph.getModulesByFile(
    normalizePath(resolve('./test/fixtures/edits/button.ts')),
  );
  expect([...modules!].map((moduleNode) => moduleNode.url)).toStrictEqual(['/button.ts']);
});

test('transform the modules that a plugin loads once in the Vite dev server', async () => {
  const transformedModules: string[] = [];
  await using server = await createDevServer('./test/fixtures/edits', {
    plugins: [
      {
        name: 'load-modules',
        load: {
          filter: { id: /\.ts$/ },
          handler: (id) => readFile(id, 'utf8'),
        },
        transform: {
          filter: { id: /\.ts$/ },
          handler(_code, id) {
            transformedModules.push(basename(id));
          },
        },
      },
    ],
  });
  const { client } = server.environments;

  await client.transformRequest('/card.ts');
  await client.transformRequest('/button.ts');
  await client.transformRequest('/tokens.ts');

  expect(transformedModules.toSorted()).toStrictEqual(['button.ts', 'card.ts', 'tokens.ts']);
});

test('resolve the class names of modules without a file in the Vite dev server', async () => {
  // Modules that interpolate each other's class names
  const modules = new Map(
    [
      ['a', 'b'],
      ['b', 'a'],
    ].map(([name, otherName]) => [
      `/memory/${name}.js`,
      `import { css } from 'ecij';\nimport { ${otherName} } from '/memory/${otherName}.js';\nexport const ${name} = css\`.\${${otherName}} { color: red; }\`;\n`,
    ]),
  );
  await using server = await createDevServer('./test/fixtures', {
    plugins: [
      {
        name: 'memory',
        resolveId: (id) => (modules.has(id) ? id : null),
        load: (id) => modules.get(id),
      },
    ],
  });
  const { client } = server.environments;

  const codes = await Promise.all([...modules.keys()].map((id) => getCode(client, id)));

  // Their names depend on where the repository is, as the modules are outside of it
  expect(codes).toStrictEqual([
    expect.stringMatching(/const a = "css-[\da-f]{8}";/),
    expect.stringMatching(/const b = "css-[\da-f]{8}";/),
  ]);
});

test('ignore the values of an edited module whose previous code is still being transformed', async () => {
  await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
  const buttonPath = join(fixtures.path, 'button.ts');
  const buttonCode = "import { css } from 'ecij';\n\nexport const gap = 1;\n";
  await writeFile(buttonPath, buttonCode);
  await writeFile(
    join(fixtures.path, 'card.ts'),
    "import { css } from 'ecij';\n\nimport { gap } from './button';\n\nexport const cardClass = css`\n  gap: ${gap}px;\n`;\n",
  );

  const paused = Promise.withResolvers<void>();
  const edited = Promise.withResolvers<void>();
  await using server = await createDevServer(fixtures.path, {
    plugins: [
      {
        name: 'slow-transform',
        transform: {
          filter: { id: /button\.ts$/ },
          async handler() {
            paused.resolve();
            await edited.promise;
          },
        },
        watchChange: () => edited.resolve(),
      },
    ],
  });
  const { client } = server.environments;

  const previousTransform = client.transformRequest('/button.ts');
  await paused.promise;
  await writeFile(buttonPath, buttonCode.replace('1', '2'));
  await previousTransform;

  const [stylesheet] = await getStylesheets(client, '/card.ts');
  await expect(getCode(client, stylesheet!)).resolves.toContain('gap: 2px');
});

test.for(['button.ts', 'tokens.ts'])(
  'ignore the stylesheet of a module that is still being transformed when %s is edited',
  async (file) => {
    await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
    await cp('./test/fixtures/edits', fixtures.path, { recursive: true });
    await writeFile(join(fixtures.path, 'sizes.ts'), 'export const size = 1;\n');
    await writeFile(
      join(fixtures.path, 'button.ts'),
      "import { css } from 'ecij';\n\nimport { size } from './sizes';\nimport { color } from './tokens';\n\nexport const buttonClass = css`\n  color: ${color};\n  width: ${size}px;\n`;\n",
    );

    const paused = Promise.withResolvers<void>();
    const edited = Promise.withResolvers<void>();
    await using server = await createDevServer(fixtures.path, {
      plugins: [
        {
          name: 'slow-resolution',
          enforce: 'pre',
          resolveId: {
            filter: { id: /sizes$/ },
            async handler() {
              paused.resolve();
              await edited.promise;
            },
          },
          watchChange: () => edited.resolve(),
        },
      ],
    });
    const { client } = server.environments;

    // Pause the transform of button.ts once it has resolved the color of tokens.ts
    const previousStylesheets = getStylesheets(client, '/button.ts');
    await paused.promise;
    await appendFile(join(fixtures.path, file), '// Edited\n');
    const [previousStylesheet] = await previousStylesheets;

    // Interpolates a class name of button.ts
    await expect(getStylesheets(client, '/card.ts')).resolves.not.toContain(previousStylesheet);
  },
);

test('update the modules that interpolate the values of a created file in the Vite dev server', async () => {
  await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
  await cp('./test/fixtures/edits', fixtures.path, { recursive: true });
  // The import of button.ts resolves, but not its color
  await writeFile(join(fixtures.path, 'tokens.ts'), "export * from './colors';\n");

  await using server = await createDevServer(fixtures.path);
  const { client } = server.environments;

  await expect(getStylesheets(client, '/button.ts')).resolves.toStrictEqual([]);
  await expect(client.transformRequest('/tokens.ts')).rejects.toThrow(
    'Failed to resolve import "./colors"',
  );

  await writeFile(join(fixtures.path, 'colors.ts'), "export const color = 'blue';\n");

  await expect.poll(() => getStylesheets(client, '/button.ts')).toHaveLength(1);
});

test('serve the stylesheets of server-rendered pages in the Vite dev server', async () => {
  await using server = await createDevServer('./test/fixtures/edits');
  const { client, ssr } = server.environments;

  const [stylesheet] = await getStylesheets(client, '/button.ts');

  // Vite adds this query to the stylesheets that pages link to
  await expect(getCode(client, `${stylesheet}?direct`)).resolves.toMatchInlineSnapshot(`
    ".css-8c61deff {
      color: red;
    }"
  `);
  // SSR frameworks inline the CSS in pages, from the environment that renders them
  await expect(getCode(ssr, `${stylesheet}?inline`)).resolves.toMatchInlineSnapshot(`
    "__vite_ssr_exportName__("default", () => { try { return __vite_ssr_export_default__ } catch {} });
    const __vite_ssr_export_default__ = ".css-8c61deff {\\n  color: red;\\n}""
  `);
});

test('leave the values of npm packages unresolved in a Vite dev server without a cache', async () => {
  await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
  const packagePath = join(fixtures.path, 'node_modules/npm-tokens');
  await mkdir(packagePath, { recursive: true });
  await writeFile(
    join(packagePath, 'package.json'),
    '{ "name": "npm-tokens", "type": "module", "exports": "./index.js" }\n',
  );
  await writeFile(join(packagePath, 'index.js'), 'export const spacing = 8;\n');
  await writeFile(
    join(fixtures.path, 'style.js'),
    "import { css } from 'ecij';\nimport { spacing } from 'npm-tokens';\n\nexport const spacedClass = css`\n  padding: ${spacing}px;\n`;\n",
  );

  await using server = await createDevServer(fixtures.path, { cacheDir: '.vite' });

  // Vite only loads the packages it pre-bundles once every requested module is transformed, so
  // waiting for one of them in a transform would never finish
  await expect(getCode(server.environments.client, '/style.js')).resolves.toContain(
    'padding: ${spacing}px;',
  );
});

test("rerun tests with Vitest's file system module cache", async () => {
  await using fixtures = await mkdtempDisposable('./test/fixtures/edits-');
  await cp('./test/fixtures/edits', fixtures.path, { recursive: true });
  await writeFile(
    join(fixtures.path, 'card.spec.ts'),
    "import { expect, test } from 'vitest';\n\nimport { cardClass } from './card';\n\ntest('card', () => {\n  expect(cardClass).toMatch(/^css-/);\n});\n",
  );

  await expect(runTests(fixtures.path), 'first run').resolves.toStrictEqual([
    { state: 'passed', errors: [] },
  ]);

  // The second run would reuse the transforms of the first one from `fsModuleCache` without
  // calling `transform`, so the stylesheets that `transform` registers would be missing
  await expect(runTests(fixtures.path), 'second run').resolves.toStrictEqual([
    { state: 'passed', errors: [] },
  ]);
});

test('generate hash based on file path relative to root and file name to avoid name conflicts', async () => {
  const fixturePath = './test/fixtures/identical.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/identical-first.ts
    var myClass = "css-3f848070";
    // test/fixtures/identical-second.ts
    var myClass$1 = "css-5a57e4d1";
    export { myClass as firstClass, myClass$1 as secondClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-3f848070 {
      color: green;
    }.css-5a57e4d1 {
      color: green;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

test('ignore non-ecij css tag functions', async () => {
  const fixturePath = './test/fixtures/no-ecij.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/fake.ts
    function css(_) {
    	return "";
    }
    function unrelated(_) {
    	return "";
    }
    // test/fixtures/no-ecij.input.ts
    var unknown = unrelated\`this is not css\`;
    var buttonClass = css\`
      color: blue;
      padding: 10px;
    \`;
    function getButtonClass() {
    	return css\`
        background: green;
        padding: 8px 16px;
      \`;
    }
    export { buttonClass, getButtonClass, unknown };"
  `);

  // No CSS should be generated
  expect(result.css).toBeUndefined();
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

// Vite only compiles TypeScript and JSX before the plugin, so a .js module keeps its spacing
test('extract CSS from modules that import css without spaces, like minified ones', async () => {
  const fixturePath = './test/fixtures/minified-import.input.js';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/minified-import.input.js
    var minifiedClass = "css-20cd072c";
    export { minifiedClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-20cd072c {
      color: red;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

test('skip css blocks with complex interpolations', async () => {
  const fixturePath = './test/fixtures/complex-interpolation.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/complex-interpolation.input.ts
    var dynamicClass = css\`
      color: \${Math.random() > .5 ? "red" : "blue"};
      padding: 10px;
    \`;
    var signedDynamicClass = css\`
      margin: \${-Math.random()}px;
    \`;
    var unresolvedIdentifierClass = css\`
      color: \${unknownVariable};
    \`;
    var signedUnresolvedIdentifierClass = css\`
      margin: \${-unknownVariable}px;
    \`;
    var composedClass = "css-b3fbc265";
    export { composedClass, dynamicClass, signedDynamicClass, signedUnresolvedIdentifierClass, unresolvedIdentifierClass };"
  `);

  // CSS blocks with complex expressions are skipped, but not those that use their class names
  expect(result.css).toMatchInlineSnapshot(`
    ".css-b3fbc265 {
      .css-29279c2e & {
        padding: 0;
      }
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "1: import { css } from "ecij";
    2: export const dynamicClass = css\`
    3:   color: \${Math.random() > .5 ? "red" : "blue"};
                  ^
    4:   padding: 10px;
    5: \`;",
        "hook": "transform",
        "id": "test/fixtures/complex-interpolation.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/complex-interpolation.input.ts",
          "line": 3,
        },
        "message": "skipped CSS extraction — interpolation is not a static string, number, or identifier",
        "plugin": "ecij",
        "pluginCode": "COMPLEX_INTERPOLATION",
        "pos": 72,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "5: \`;
    6: export const signedDynamicClass = css\`
    7:   margin: \${-Math.random()}px;
                   ^
    8: \`;
    9: export const unresolvedIdentifierClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/complex-interpolation.input.ts",
        "loc": {
          "column": 12,
          "file": "test/fixtures/complex-interpolation.input.ts",
          "line": 7,
        },
        "message": "skipped CSS extraction — interpolation is not a static string, number, or identifier",
        "plugin": "ecij",
        "pluginCode": "COMPLEX_INTERPOLATION",
        "pos": 181,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": " 8: \`;
     9: export const unresolvedIdentifierClass = css\`
    10:   color: \${unknownVariable};
                   ^
    11: \`;
    12: export const signedUnresolvedIdentifierClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/complex-interpolation.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/complex-interpolation.input.ts",
          "line": 10,
        },
        "message": "skipped CSS extraction — could not resolve "unknownVariable" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 260,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "11: \`;
    12: export const signedUnresolvedIdentifierClass = css\`
    13:   margin: \${-unknownVariable}px;
                    ^
    14: \`;
    15: export const composedClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/complex-interpolation.input.ts",
        "loc": {
          "column": 12,
          "file": "test/fixtures/complex-interpolation.input.ts",
          "line": 13,
        },
        "message": "skipped CSS extraction — could not resolve "-unknownVariable" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 345,
      },
    ]
  `);
});

test('inline string and number literal interpolations', async () => {
  const fixturePath = './test/fixtures/literal-interpolation.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/literal-interpolation.input.ts
    var stringLiteralClass = "css-1c8f4a51";
    var numberLiteralClass = "css-25b58437";
    var baseColor = "red";
    var mixedClass = "css-0a775b56";
    var negativeNumberClass = "css-f5d083cc";
    var unaryPlusClass = "css-3924bbbe";
    var signedConstClass = "css-2cff9334";
    var signedValueClass = "css-58f3dce7";
    var signedStringClass = css\`
      margin: \${-baseColor}px;
    \`;
    var bitwiseNotClass = css\`
      margin: \${-5}px;
    \`;
    var bigIntClass = "css-ff3598eb";
    var plusBigIntClass = css\`
      order: \${+1n};
    \`;
    var templateLiteralClass = "css-fb9bf175";
    var unresolvedTemplateLiteralClass = css\`
      margin: \${\`truepx\`};
    \`;
    var booleanLiteralClass = css\`
      color: \${true};
    \`;
    export { bigIntClass, bitwiseNotClass, booleanLiteralClass, mixedClass, negativeNumberClass, numberLiteralClass, plusBigIntClass, signedConstClass, signedStringClass, signedValueClass, stringLiteralClass, templateLiteralClass, unaryPlusClass, unresolvedTemplateLiteralClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-1c8f4a51 {
      color: blue;
    }

    .css-25b58437 {
      width: 42px;
      opacity: 0.5;
    }

    .css-0a775b56 {
      color: red;
      font-size: 16px;
      background: white;
    }

    .css-f5d083cc {
      margin: -5px;
      letter-spacing: -0.25em;
    }

    .css-3924bbbe {
      width: 10px;
    }

    .css-2cff9334 {
      margin: -5px;
    }

    .css-58f3dce7 {
      margin: -4px 5px;
      top: -16px;
      opacity: 0.5;
    }

    .css-ff3598eb {
      z-index: 10;
      order: -1;
    }

    .css-fb9bf175 {
      color: blue;
      border: 4px solid red;
      font: bold 16px serif;
      inset: 8px 8px;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "32: \`;
    33: export const signedStringClass = css\`
    34:   margin: \${-baseColor}px;
                    ^
    35: \`;
    36: export const bitwiseNotClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/literal-interpolation.input.ts",
        "loc": {
          "column": 12,
          "file": "test/fixtures/literal-interpolation.input.ts",
          "line": 34,
        },
        "message": "skipped CSS extraction — could not resolve "-baseColor" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 804,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "35: \`;
    36: export const bitwiseNotClass = css\`
    37:   margin: \${~gap}px;
                    ^
    38: \`;
    39: export const bigIntClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/literal-interpolation.input.ts",
        "loc": {
          "column": 12,
          "file": "test/fixtures/literal-interpolation.input.ts",
          "line": 37,
        },
        "message": "skipped CSS extraction — interpolation is not a static string, number, or identifier",
        "plugin": "ecij",
        "pluginCode": "COMPLEX_INTERPOLATION",
        "pos": 870,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "43: const plusBigInt = +1n;
    44: export const plusBigIntClass = css\`
    45:   order: \${plusBigInt};
                   ^
    46: \`;
    47: const border = \`\${gap}px solid \${baseColor}\`;",
        "hook": "transform",
        "id": "test/fixtures/literal-interpolation.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/literal-interpolation.input.ts",
          "line": 45,
        },
        "message": "skipped CSS extraction — could not resolve "plusBigInt" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1024,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "53: \`;
    54: export const unresolvedTemplateLiteralClass = css\`
    55:   margin: \${\`\${true}px\`};
                    ^
    56: \`;
    57: export const booleanLiteralClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/literal-interpolation.input.ts",
        "loc": {
          "column": 12,
          "file": "test/fixtures/literal-interpolation.input.ts",
          "line": 55,
        },
        "message": "skipped CSS extraction — interpolation is not a static string, number, or identifier",
        "plugin": "ecij",
        "pluginCode": "COMPLEX_INTERPOLATION",
        "pos": 1319,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "56: \`;
    57: export const booleanLiteralClass = css\`
    58:   color: \${true};
                   ^
    59: \`;",
        "hook": "transform",
        "id": "test/fixtures/literal-interpolation.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/literal-interpolation.input.ts",
          "line": 58,
        },
        "message": "skipped CSS extraction — interpolation is not a static string, number, or identifier",
        "plugin": "ecij",
        "pluginCode": "COMPLEX_INTERPOLATION",
        "pos": 1387,
      },
    ]
  `);
});

test('resolve values wrapped in parentheses or type assertions', async () => {
  // Vite strips types before the plugin transforms a module, but Rolldown does not, and neither
  // strips the modules that the plugin reads from disk, like `wrapped-values.ts`
  const { chunk, stylesheets, logs } = await bundleWithRolldown(
    './test/fixtures/wrapped-interpolation.input.ts',
  );

  expect(chunk.code).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/wrapped-interpolation.input.ts
    const wrappedClass = "css-03798772";
    const wrappedUnresolvedClass = css\`
      color: \${unknownValue};
    \`;
    const assertedClass = "css-b9d9b34b";
    const assertedClassesClass = "css-c0335f78";
    export { assertedClass, assertedClassesClass, wrappedClass, wrappedUnresolvedClass };
    "
  `);
  expect(stylesheets).toMatchInlineSnapshot(`
    [
      ".css-65e0d3a3 {
      width: 1em;
    }

    .css-95d6768e {
      height: 1em;
    }",
      ".css-03798772 {
      margin: 4px 4px 4px;
      padding: -4px;
      color: teal;
      width: 10px;
      border: 4px solid teal;
      font-size: 16px;
    }

    .css-b9d9b34b {
      color: red;
    }

    .css-c0335f78 {
      &.css-b9d9b34b .css-65e0d3a3, .css-95d6768e {
        color: blue;
      }
    }",
    ]
  `);
  expect(logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "20: // The warning names the wrapped reference → NOT extracted
    21: export const wrappedUnresolvedClass = css\`
    22:   color: \${(unknownValue as string)!};
                   ^
    23: \`;",
        "hook": "transform",
        "id": "test/fixtures/wrapped-interpolation.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/wrapped-interpolation.input.ts",
          "line": 22,
        },
        "message": "skipped CSS extraction — could not resolve "unknownValue" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 731,
      },
    ]
  `);
});

test('resolve const bindings of other const bindings', async () => {
  const fixturePath = './test/fixtures/const-alias.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/const-alias.input.ts
    var aliasedValueClass = "css-5c4bfb3e";
    var aliasedClassNameClass = "css-c73dd446";
    function scopedAliases() {
    	return "css-7d10eee0";
    }
    var importedAliasesClass = "css-3c49bc26";
    function unresolvedAlias() {
    	return css\`
        color: \${"blue"};
      \`;
    }
    function cyclicAliases() {
    	const second = second;
    	return css\`
        color: \${second};
      \`;
    }
    export { aliasedClassNameClass, aliasedValueClass, cyclicAliases, importedAliasesClass, scopedAliases, unresolvedAlias };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-7464280b {
      padding: 8px;
    }.css-5c4bfb3e {
      color: red;
    }

    .css-0c86121f {
      display: flex;
    }

    .css-c73dd446 {
      &.css-0c86121f {
        gap: 4px;
      }
    }

    .css-7d10eee0 {
      color: darkred;
        border-color: blue;
    }

    .css-3c49bc26 {
      color: teal;
      font-weight: bold;

      &.css-7464280b {
        color: red;
      }
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "39:   const fromLet = mutable;
    40:   return css\`
    41:     color: \${fromLet};
                     ^
    42:   \`;
    43: }",
        "hook": "transform",
        "id": "test/fixtures/const-alias.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/const-alias.input.ts",
          "line": 41,
        },
        "message": "skipped CSS extraction — could not resolve "fromLet" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 849,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "46:   const second = first;
    47:   return css\`
    48:     color: \${second};
                     ^
    49:   \`;
    50: }",
        "hook": "transform",
        "id": "test/fixtures/const-alias.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/const-alias.input.ts",
          "line": 48,
        },
        "message": "skipped CSS extraction — could not resolve "second" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 972,
      },
    ]
  `);
});

test('resolve the supported import and export forms, and skip the others', async () => {
  const fixturePath = './test/fixtures/import-forms.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/import-forms-helper.ts
    var { destructured } = { destructured: "navy" };
    // test/fixtures/import-forms-types.ts
    var typeImportSize = fontSize;
    var typeSpecifierWeight = fontWeight;
    // test/fixtures/import-forms.input.ts
    var stringNameClass = "css-3dcf2108";
    var defaultImportsClass = "css-fa575357";
    var typedModuleClass = "css-d28f7ebe";
    var reexportedImportsClass = "css-4abd566b";
    var reexportClass = "css-401399c9";
    var starExportClass = "css-a3db44d0";
    var namespaceImportClass = "css-d6028b66";
    var destructuredExportClass = css\`
      color: \${destructured};
    \`;
    var typeOnlyExportClass = css\`
      color: \${void 0};
    \`;
    var typeOnlySpecifierClass = css\`
      color: \${void 0};
    \`;
    var typeOnlyReexportClass = css\`
      font-size: \${void 0}px;
    \`;
    var typeOnlyNamespaceClass = css\`
      font-size: \${(void 0).fontSize}px;
    \`;
    var typeImportClass = css\`
      font-size: \${typeImportSize}px;
    \`;
    var typeSpecifierImportClass = css\`
      font-weight: \${typeSpecifierWeight};
    \`;
    export { defaultImportsClass, destructuredExportClass, namespaceImportClass, reexportClass, reexportedImportsClass, starExportClass, stringNameClass, typeImportClass, typeOnlyExportClass, typeOnlyNamespaceClass, typeOnlyReexportClass, typeOnlySpecifierClass, typeSpecifierImportClass, typedModuleClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-161357d4 {
      color: purple;
    }.css-348273b1 {
      /* red class */
      color: red;
    }.css-3dcf2108 {
      color: teal;
    }

    .css-fa575357 {
      color: teal;
      border-color: teal;

      &.css-161357d4 {
        color: inherit;
      }
    }

    .css-d28f7ebe {
      color: olive;
    }

    .css-4abd566b {
      font-size: 16px;

      &.css-348273b1 {
        color: navy;
      }
    }

    .css-401399c9 {
      font-weight: bold;

      &.css-161357d4 {
        color: inherit;
      }
    }

    .css-a3db44d0 {
      width: 40.123px;
    }

    .css-d6028b66 {
      color: teal;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "40: \`;
    41: export const destructuredExportClass = css\`
    42:   color: \${destructured};
                   ^
    43: \`;
    44: export const typeOnlyExportClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 42,
        },
        "message": "skipped CSS extraction — could not resolve "destructured" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1136,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "43: \`;
    44: export const typeOnlyExportClass = css\`
    45:   color: \${types.typeOnlyColor};
                   ^
    46: \`;
    47: export const typeOnlySpecifierClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 45,
        },
        "message": "skipped CSS extraction — could not resolve "types.typeOnlyColor" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1205,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "46: \`;
    47: export const typeOnlySpecifierClass = css\`
    48:   color: \${types.typeOnlySpecifierColor};
                   ^
    49: \`;
    50: export const typeOnlyReexportClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 48,
        },
        "message": "skipped CSS extraction — could not resolve "types.typeOnlySpecifierColor" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1284,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "49: \`;
    50: export const typeOnlyReexportClass = css\`
    51:   font-size: \${types.typeOnlyReexport}px;
                       ^
    52: \`;
    53: export const typeOnlyNamespaceClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 51,
        },
        "message": "skipped CSS extraction — could not resolve "types.typeOnlyReexport" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1375,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "52: \`;
    53: export const typeOnlyNamespaceClass = css\`
    54:   font-size: \${types.typeOnlyNamespace.fontSize}px;
                       ^
    55: \`;
    56: export const typeImportClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 54,
        },
        "message": "skipped CSS extraction — could not resolve "types.typeOnlyNamespace.fontSize" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1463,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "55: \`;
    56: export const typeImportClass = css\`
    57:   font-size: \${types.typeImportSize}px;
                       ^
    58: \`;
    59: export const typeSpecifierImportClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 57,
        },
        "message": "skipped CSS extraction — could not resolve "types.typeImportSize" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1554,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "58: \`;
    59: export const typeSpecifierImportClass = css\`
    60:   font-weight: \${types.typeSpecifierWeight};
                         ^
    61: \`;",
        "hook": "transform",
        "id": "test/fixtures/import-forms.input.ts",
        "loc": {
          "column": 17,
          "file": "test/fixtures/import-forms.input.ts",
          "line": 60,
        },
        "message": "skipped CSS extraction — could not resolve "types.typeSpecifierWeight" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1644,
      },
    ]
  `);
});

test('leave the values of external and virtual modules unresolved', async () => {
  const { chunk, stylesheets, logs } = await bundleWithRolldown(
    './test/fixtures/unknown-modules.input.ts',
    {
      external: ['external-tokens'],
      plugins: [
        {
          name: 'virtual-icons',
          resolveId: {
            filter: { id: /^virtual:icons$/ },
            handler: (id) => `\0${id}`,
          },
          load: {
            filter: { id: /^\0virtual:icons$/ },
            handler: () => "export const icon = 'star';",
          },
        },
      ],
    },
  );

  expect(chunk.code).toMatchInlineSnapshot(`
    "import { fromExternal } from "external-tokens";
    // index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // \\0virtual:icons
    const icon = "star";
    // test/fixtures/unknown-modules.input.ts
    const externalClass = css\`
      color: \${fromExternal};
    \`;
    const virtualClass = css\`
      content: \${icon};
    \`;
    export { externalClass, virtualClass };
    "
  `);
  expect(stylesheets).toMatchInlineSnapshot(`[]`);
  expect(logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": " 7: // The values of external modules, which are not part of the build, are unknown → NOT extracted
     8: export const externalClass = css\`
     9:   color: \${fromExternal};
                   ^
    10: \`;",
        "hook": "transform",
        "id": "test/fixtures/unknown-modules.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/unknown-modules.input.ts",
          "line": 9,
        },
        "message": "skipped CSS extraction — could not resolve "fromExternal" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 381,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "12: // So are those of modules without a file, like virtual modules → NOT extracted
    13: export const virtualClass = css\`
    14:   content: \${icon};
                     ^
    15: \`;",
        "hook": "transform",
        "id": "test/fixtures/unknown-modules.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/unknown-modules.input.ts",
          "line": 14,
        },
        "message": "skipped CSS extraction — could not resolve "icon" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 526,
      },
    ]
  `);
});

test('resolve the members of namespace imports', async () => {
  const fixturePath = './test/fixtures/namespace-imports.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// \\0rolldown/runtime.js
    var __defProp = Object.defineProperty;
    var __exportAll = (all, flags) => {
    	let target = Object.setPrototypeOf({}, null);
    	for (var name in all) __defProp(target, name, {
    		get: all[name],
    		enumerable: true
    	});
    	if (!(flags & 1)) __defProp(target, Symbol.toStringTag, { value: "Module" });
    	return flags & 2 ? target : Object.preventExtensions(target);
    };
    // index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/imported-style.ts
    var imported_style_exports = /* @__PURE__ */ __exportAll({
    	bgColor: () => backgroundColor,
    	redClass: () => redClass,
    	width: () => width
    });
    var width = 40.123;
    var backgroundColor = "white";
    var redClass = "css-348273b1";
    // test/fixtures/namespace-imports.input.ts
    var memberClass = "css-cb417e87";
    var exportedNamespaceClass = "css-e0868db1";
    var reexportedNamespaceClass = "css-b6b045b1";
    var reexportedMemberClass = "css-a3f76bd8";
    var aliasedNamespaceClass = "css-f2dc9625";
    var namespaceValueClass = css\`
      color: \${imported_style_exports};
    \`;
    var valueMemberClass = css\`
      width: \${backgroundColor.length}px;
    \`;
    var objectMemberClass = css\`
      color: \${{ color: "teal" }.color};
    \`;
    var computedMemberClass = css\`
      color: \${backgroundColor};
    \`;
    function shadowedNamespace(style) {
    	return css\`
        width: \${style.width}px;
      \`;
    }
    export { aliasedNamespaceClass, computedMemberClass, exportedNamespaceClass, memberClass, namespaceValueClass, objectMemberClass, reexportedMemberClass, reexportedNamespaceClass, shadowedNamespace, valueMemberClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-348273b1 {
      /* red class */
      color: red;
    }.css-cb417e87 {
      width: 40.123px;
      background: white;

      &.css-348273b1 {
        color: inherit;
      }
    }

    .css-e0868db1 {
      font-size: 16px;
      font-weight: bold;
    }

    .css-b6b045b1 {
      min-width: 40.123px;

      &.css-348273b1 {
        height: auto;
      }
    }

    .css-a3f76bd8 {
      font-weight: bold;
    }

    .css-f2dc9625 {
      max-width: 40.123px;

      &.css-348273b1 {
        width: auto;
      }
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "36: \`;
    37: export const namespaceValueClass = css\`
    38:   color: \${style};
                   ^
    39: \`;
    40: export const valueMemberClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/namespace-imports.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/namespace-imports.input.ts",
          "line": 38,
        },
        "message": "skipped CSS extraction — could not resolve "style" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 995,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "39: \`;
    40: export const valueMemberClass = css\`
    41:   width: \${style.bgColor.length}px;
                   ^
    42: \`;
    43: const theme = { color: "teal" };",
        "hook": "transform",
        "id": "test/fixtures/namespace-imports.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/namespace-imports.input.ts",
          "line": 41,
        },
        "message": "skipped CSS extraction — could not resolve "style.bgColor.length" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1054,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "43: const theme = { color: "teal" };
    44: export const objectMemberClass = css\`
    45:   color: \${theme.color};
                   ^
    46: \`;
    47: export const computedMemberClass = css\`",
        "hook": "transform",
        "id": "test/fixtures/namespace-imports.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/namespace-imports.input.ts",
          "line": 45,
        },
        "message": "skipped CSS extraction — could not resolve "theme.color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1164,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "46: \`;
    47: export const computedMemberClass = css\`
    48:   color: \${style["bgColor"]};
                   ^
    49: \`;
    50: export function shadowedNamespace(style) {",
        "hook": "transform",
        "id": "test/fixtures/namespace-imports.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/namespace-imports.input.ts",
          "line": 48,
        },
        "message": "skipped CSS extraction — interpolation is not a static string, number, or identifier",
        "plugin": "ecij",
        "pluginCode": "COMPLEX_INTERPOLATION",
        "pos": 1232,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "50: export function shadowedNamespace(style) {
    51:   return css\`
    52:     width: \${style.width}px;
                     ^
    53:   \`;
    54: }",
        "hook": "transform",
        "id": "test/fixtures/namespace-imports.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/namespace-imports.input.ts",
          "line": 52,
        },
        "message": "skipped CSS extraction — could not resolve "style.width" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1323,
      },
    ]
  `);
});

test('resolve the exports of `export *`, and skip ambiguous ones', async () => {
  const { chunk, stylesheets, logs } = await bundleWithRolldown(
    './test/fixtures/export-star/input.ts',
    {
      external: ['external-tokens'],
      plugins: [
        {
          name: 'virtual-icons',
          resolveId: {
            filter: { id: /^virtual:icons$/ },
            handler: (id) => `\0${id}`,
          },
          load: {
            filter: { id: /^\0virtual:icons$/ },
            handler: () => "export const icon = 'star';",
          },
        },
      ],
    },
  );

  expect(chunk.code).toMatchInlineSnapshot(`
    "import { fromExternal, fromExternal as reexportedExternal } from "external-tokens";
    // \\0rolldown/runtime.js
    var __defProp = Object.defineProperty;
    var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
    var __getOwnPropNames = Object.getOwnPropertyNames;
    var __hasOwnProp = Object.prototype.hasOwnProperty;
    var __exportAll = (all, flags) => {
    	let target = Object.setPrototypeOf({}, null);
    	for (var name in all) __defProp(target, name, {
    		get: all[name],
    		enumerable: true
    	});
    	if (!(flags & 1)) __defProp(target, Symbol.toStringTag, { value: "Module" });
    	return flags & 2 ? target : Object.preventExtensions(target);
    };
    var __copyProps = (to, from, except, desc) => {
    	if (from && typeof from === "object" || typeof from === "function") {
    		for (let key of __getOwnPropNames(from)) if (!__hasOwnProp.call(to, key) && key !== except) {
    			desc = __getOwnPropDesc(from, key);
    			__defProp(to, key, {
    				get: desc && desc.get && !desc.configurable ? desc.get : () => from[key],
    				enumerable: !desc || desc.enumerable
    			});
    		}
    	}
    	return to;
    };
    var __reExport = (target, mod, secondTarget) => (__copyProps(target, mod, "default"), secondTarget && __copyProps(secondTarget, mod, "default"));
    // index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/imported-style.ts
    const redClass = "css-348273b1";
    // test/fixtures/export-star/tokens.ts
    var tokens_exports = /* @__PURE__ */ __exportAll({
    	borderStyle: () => borderStyle,
    	color: () => color,
    	cursor: () => cursor,
    	display: () => display$1,
    	gap: () => 4,
    	opacity: () => opacity,
    	radius: () => 2,
    	textAlign: () => textAlign,
    	visibility: () => visibility$1,
    	zIndex: () => 1
    });
    const color = "teal";
    const borderStyle = "solid";
    const opacity = .5;
    const textAlign = "center";
    const cursor = "pointer";
    const display$1 = "block";
    const visibility$1 = "hidden";
    // \\0virtual:icons
    const icon = "star";
    // test/fixtures/export-star/barrel.ts
    var barrel_exports = /* @__PURE__ */ __exportAll({
    	bgColor: () => bgColor,
    	borderStyle: () => borderStyle,
    	color: () => color,
    	cursor: () => cursor,
    	display: () => display,
    	fontSize: () => 16,
    	fontWeight: () => fontWeight,
    	gap: () => 4,
    	icon: () => icon,
    	inset: () => 8,
    	opacity: () => opacity,
    	radius: () => 2,
    	redClass: () => redClass,
    	reexportedExternal: () => reexportedExternal,
    	textAlign: () => textAlign,
    	tokens: () => tokens_exports,
    	visibility: () => visibility,
    	width: () => width,
    	zIndex: () => 1
    }, 2);
    import * as import_external_tokens from "external-tokens";
    __reExport(barrel_exports, import_external_tokens);
    __reExport(barrel_exports, barrel_exports);
    const fontWeight = "normal";
    function width() {}
    const { bgColor } = { bgColor: "black" };
    let visibility;
    (function(_visibility) {
    	_visibility.value = "visible";
    })(visibility || (visibility = {}));
    const display = "grid";
    // test/fixtures/export-star/input.ts
    const starClass = "css-fe0eb918";
    const ownExportClass = "css-83f2a53a";
    const sameBindingClass = "css-3381f7d1";
    const typeOnlyExportsClass = "css-8b31d62e";
    const erasedExportsClass = "css-87b36e33";
    const ownFunctionClass = css\`
      width: \${width}px;
    \`;
    const ownDestructuredClass = css\`
      background: \${bgColor};
    \`;
    const ownNamespaceClass = css\`
      visibility: \${visibility};
    \`;
    const ambiguousClass = css\`
      margin: \${void 0}px;
    \`;
    const defaultClass = css\`
      color: \${barrel_exports.default};
    \`;
    const typeOnlyNamespaceClass = css\`
      gap: \${barrel_exports.typeNs.gap}px;
    \`;
    const externalStarClass = css\`
      color: \${barrel_exports.fromExternal};
    \`;
    const externalReexportClass = css\`
      color: \${reexportedExternal};
    \`;
    const externalImportClass = css\`
      color: \${fromExternal};
    \`;
    const virtualStarClass = css\`
      content: \${icon};
    \`;
    export { ambiguousClass, defaultClass, erasedExportsClass, externalImportClass, externalReexportClass, externalStarClass, ownDestructuredClass, ownExportClass, ownFunctionClass, ownNamespaceClass, sameBindingClass, starClass, typeOnlyExportsClass, typeOnlyNamespaceClass, virtualStarClass };
    "
  `);
  expect(stylesheets).toMatchInlineSnapshot(`
    [
      ".css-348273b1 {
      /* red class */
      color: red;
    }",
      ".css-fe0eb918 {
      font-size: 16px;
      gap: 4px;

      &.css-348273b1 {
        color: inherit;
      }
    }

    .css-83f2a53a {
      font-weight: normal;
    }

    .css-3381f7d1 {
      margin: 4px;
      border-color: teal;
    }

    .css-8b31d62e {
      color: teal;
      border-radius: 2px;
      border-style: solid;
    }

    .css-87b36e33 {
      opacity: 0.5;
      z-index: 1;
      text-align: center;
      cursor: pointer;
      display: grid;
    }",
    ]
  `);
  expect(logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "67: // Even those without static values → NOT extracted
    68: export const ownFunctionClass = css\`
    69:   width: \${barrel.width as unknown as number}px;
                   ^
    70: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/export-star/input.ts",
          "line": 69,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.width" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2149,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "71: 
    72: export const ownDestructuredClass = css\`
    73:   background: \${barrel.bgColor};
                        ^
    74: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 16,
          "file": "test/fixtures/export-star/input.ts",
          "line": 73,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.bgColor" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2248,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "75: 
    76: export const ownNamespaceClass = css\`
    77:   visibility: \${barrel.visibility as unknown as string};
                        ^
    78: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 16,
          "file": "test/fixtures/export-star/input.ts",
          "line": 77,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.visibility" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2323,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "80: // Different bindings by the same name are ambiguous, even with the same value → NOT extracted
    81: export const ambiguousClass = css\`
    82:   margin: \${barrel.spacing}px;
                    ^
    83: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 12,
          "file": "test/fixtures/export-star/input.ts",
          "line": 82,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.spacing" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2510,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "87:   color: \${
    88:     // @ts-expect-error -- not exported
    89:     barrel.default
            ^
    90:   };
    91: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 4,
          "file": "test/fixtures/export-star/input.ts",
          "line": 89,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.default" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2678,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "95:   gap: \${
    96:     // @ts-expect-error -- TypeScript takes the type-only export, which JS does not have
    97:     barrel.typeNs.gap
            ^
    98:   }px;
    99: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 4,
          "file": "test/fixtures/export-star/input.ts",
          "line": 97,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.typeNs.gap" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2892,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "103:   color: \${
    104:     // @ts-expect-error -- an external module, which is not installed
    105:     barrel.fromExternal
             ^
    106:   };
    107: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 4,
          "file": "test/fixtures/export-star/input.ts",
          "line": 105,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.fromExternal" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3125,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "109: // Nor the values that lead to them → NOT extracted
    110: export const externalReexportClass = css\`
    111:   color: \${barrel.reexportedExternal};
                    ^
    112: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/export-star/input.ts",
          "line": 111,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.reexportedExternal" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3259,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "113: 
    114: export const externalImportClass = css\`
    115:   color: \${fromExternal};
                    ^
    116: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/export-star/input.ts",
          "line": 115,
        },
        "message": "skipped CSS extraction — could not resolve "fromExternal" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3342,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "120:   content: \${
    121:     // @ts-expect-error -- a virtual module, which has no file
    122:     barrel.icon
             ^
    123:   };
    124: \`;",
        "hook": "transform",
        "id": "test/fixtures/export-star/input.ts",
        "loc": {
          "column": 4,
          "file": "test/fixtures/export-star/input.ts",
          "line": 122,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.icon" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3561,
      },
      {
        "code": "NAMESPACE_CONFLICT",
        "exporter": "test/fixtures/export-star/barrel.ts",
        "id": "test/fixtures/export-star/barrel.ts",
        "ids": [
          "test/fixtures/export-star/reexports-a.ts",
          "test/fixtures/export-star/reexports-b.ts",
        ],
        "loc": {
          "column": 13,
          "file": "test/fixtures/export-star/barrel.ts",
          "line": 6,
        },
        "message": "[NAMESPACE_CONFLICT] Conflicting namespaces: "test/fixtures/export-star/barrel.ts" re-exports "spacing" from one of the modules "test/fixtures/export-star/reexports-a.ts" and "test/fixtures/export-star/reexports-b.ts" (will be ignored).
       ╭─[ test/fixtures/export-star/reexports-a.ts:6:14 ]
       │
     6 │ export const spacing = 8;
       │              ───┬───  
       │                 ╰───── One matching export is here.
       │
       ├─[ test/fixtures/export-star/reexports-b.ts:8:14 ]
       │
     8 │ export const spacing = 8;
       │              ───┬───  
       │                 ╰───── One matching export is here.
    ───╯
    ",
        "pos": 223,
      },
    ]
  `);
});

test('skip empty css blocks', async () => {
  const fixturePath = './test/fixtures/empty-css.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/empty-css.input.ts
    var emptyClass = "css-f993173e";
    export { emptyClass };"
  `);

  // No CSS should be generated
  expect(result.css).toBeUndefined();
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

test('variable scoping and shadowing', async () => {
  const fixturePath = './test/fixtures/scoping.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/scoping.input.ts
    var topLevelStyle = "css-0195f7e3";
    function functionShadow() {
    	return "css-411204c9";
    }
    var afterFunctionShadow = "css-8a8b8960";
    function level1() {
    	function level2() {
    		function level3() {
    			return "css-659695df";
    		}
    		return {
    			l2style: "css-3d6fa251",
    			level3: level3()
    		};
    	}
    	return {
    		l1style: "css-cde0a254",
    		level2: level2()
    	};
    }
    var afterNestedFunctions = "css-99472906";
    var arrowShadow = () => {
    	return "css-17f33205";
    };
    var afterArrowShadow = "css-51830571";
    function blockScope() {
    	const beforeBlock = "css-ccba37a0";
    	console.log("css-6735f3b4");
    	return {
    		beforeBlock,
    		afterBlock: "css-65e6a255"
    	};
    }
    function shadowsImport() {
    	return "css-225f18cd";
    }
    var usesImport = "css-61cf5dea";
    var usesImportedClass = "css-4d5166f1";
    function shadowsCssClass() {
    	return "css-9ce6da78";
    }
    var usesBaseClass = "css-ffc7c674";
    function varDeclaration() {
    	return css\`
        color: \${"magenta"};
      \`;
    }
    var afterVarDecl = "css-5519aacd";
    function multiShadow() {
    	return "css-6946e38a";
    }
    var afterMultiShadow = "css-dd6f0f89";
    function sequentialBlocks() {
    	console.log("css-4156e44e");
    	console.log("css-1890c5b2");
    	return "css-980c7373";
    }
    function deeplyNested() {
    	const outerFn = () => {
    		function inner() {
    			console.log("css-81becece");
    			return "css-5866845a";
    		}
    		return {
    			arrowStyle: "css-92f15a0f",
    			inner: inner()
    		};
    	};
    	return {
    		outerStyle: "css-373046c6",
    		outerFn: outerFn()
    	};
    }
    var finalModuleStyle = "css-157eeb32";
    export { afterArrowShadow, afterFunctionShadow, afterMultiShadow, afterNestedFunctions, afterVarDecl, arrowShadow, blockScope, deeplyNested, finalModuleStyle, functionShadow, level1, multiShadow, sequentialBlocks, shadowsCssClass, shadowsImport, topLevelStyle, usesBaseClass, usesImport, usesImportedClass, varDeclaration };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-3e6bfd87 {
      display: flex;
    }.css-0195f7e3 {
      color: red;
      font-size: 16px;
      font-weight: bold;
    }

    .css-411204c9 {
      color: blue;
        font-size: 16px;
    }

    .css-8a8b8960 {
      color: red;
    }

    .css-659695df {
      color: orange;
            padding: 20px;
            margin: 10px;
    }

    .css-3d6fa251 {
      color: purple;
          margin: 10px;
    }

    .css-cde0a254 {
      color: green;
        padding: 10px;
    }

    .css-99472906 {
      color: red;
    }

    .css-17f33205 {
      color: cyan;
    }

    .css-51830571 {
      color: red;
    }

    .css-ccba37a0 {
      background: white;
    }

    .css-6735f3b4 {
      background: black;
    }

    .css-65e6a255 {
      background: white;
    }

    .css-225f18cd {
      color: black;
    }

    .css-61cf5dea {
      color: teal;
      font-size: 20px;
    }

    .css-4d5166f1 {
      &.css-3e6bfd87 {
        display: block;
      }
    }

    .css-336338e2 {
      display: flex;
    }

    .css-391f07e4 {
      display: grid;
    }

    .css-9ce6da78 {
      &.css-391f07e4 {
          gap: 10px;
        }
    }

    .css-ffc7c674 {
      &.css-336338e2 {
        align-items: center;
      }
    }

    .css-5519aacd {
      color: red;
    }

    .css-6946e38a {
      color: silver;
        font-size: 32px;
        font-weight: 100;
    }

    .css-dd6f0f89 {
      color: red;
      font-size: 16px;
      font-weight: bold;
    }

    .css-4156e44e {
      color: navy;
    }

    .css-1890c5b2 {
      color: olive;
    }

    .css-980c7373 {
      color: red;
    }

    .css-81becece {
      color: ivory;
    }

    .css-5866845a {
      color: wheat;
    }

    .css-92f15a0f {
      color: salmon;
    }

    .css-373046c6 {
      color: coral;
    }

    .css-157eeb32 {
      color: red;
      font-size: 16px;
      font-weight: bold;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "119:   var color = "magenta";
    120:   return css\`
    121:     color: \${color};
                      ^
    122:   \`;
    123: }",
        "hook": "transform",
        "id": "test/fixtures/scoping.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping.input.ts",
          "line": 121,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2199,
      },
    ]
  `);
});

test('advanced scoping: function parameters, for-of/in, catch, static blocks', async () => {
  const fixturePath = './test/fixtures/scoping-advanced.input.ts';
  const result = await buildWithPlugin(fixturePath);

  expect(result.js).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/scoping-advanced.input.ts
    function paramShadow(color) {
    	return css\`
        color: \${color};
      \`;
    }
    var arrowParamShadow = (color) => {
    	return css\`
        color: \${color};
      \`;
    };
    var arrowExprParam = (color) => css\`
      color: \${color};
    \`;
    function paramPartialShadow(color) {
    	return "css-72a8e6d6";
    }
    function forOfShadow() {
    	for (const color of ["blue", "green"]) console.log(css\`
          color: \${color};
        \`);
    	return "css-6243fe14";
    }
    function forInShadow() {
    	for (const color in { blue: 1 }) console.log(css\`
          color: \${color};
        \`);
    	return "css-330916ac";
    }
    function catchShadow() {
    	try {
    		throw new Error();
    	} catch (color) {
    		console.log(css\`
          color: \${color};
        \`);
    	}
    	return "css-a30d4f0f";
    }
    function letNoInit() {
    	return css\`
        color: \${"dynamic"};
      \`;
    }
    function nonLiteralInit() {
    	return css\`
        color: \${String("blue")};
      \`;
    }
    function defaultParam(color = "blue") {
    	return css\`
        color: \${color};
      \`;
    }
    function forStatementShadow() {
    	for (let color = "blue"; color !== "done"; color = "done") console.log(css\`
          color: \${color};
        \`);
    	return "css-f19ded5e";
    }
    var MyClass = class MyClass {
    	static style;
    	static {
    		MyClass.style = "css-5f19011e";
    	}
    };
    function fnDeclShadow() {
    	function color() {}
    	return css\`
        color: \${color};
      \`;
    }
    function classDeclShadow() {
    	class color {}
    	return css\`
        color: \${color};
      \`;
    }
    function fnExprName() {
    	return "css-c8fe0069";
    }
    var fnExprNameInner = function color() {
    	return css\`
        color: \${color};
      \`;
    };
    var classExprNameInner = class color {
    	static style = css\`
        color: \${color};
      \`;
    };
    var classExprName = class color {};
    var afterClassExpr = "css-9c55bf3b";
    function arrayDestructuring() {
    	const [color] = ["blue"];
    	return css\`
        color: \${color};
      \`;
    }
    function objectDestructuring() {
    	const { color } = { color: "blue" };
    	return css\`
        color: \${color};
      \`;
    }
    function forOfDestructuring() {
    	for (const [color] of [["blue"]]) console.log(css\`
          color: \${color};
        \`);
    	return "css-fd3f8093";
    }
    function destructuredParam({ color }) {
    	return css\`
        color: \${color};
      \`;
    }
    function varInBlock() {
    	{
    		var color = "blue";
    		const inBlock = css\`
          color: \${color};
        \`;
    		console.log(inBlock);
    	}
    	return css\`
        color: \${color};
      \`;
    }
    function varForOf() {
    	for (var color of ["blue", "green"]) console.log(css\`
          color: \${color};
        \`);
    	return css\`
        color: \${color};
      \`;
    }
    function varForIn() {
    	for (var color in { blue: 1 }) console.log(css\`
          color: \${color};
        \`);
    	return css\`
        color: \${color};
      \`;
    }
    function objectRestShadow() {
    	const { ...color } = { color: "blue" };
    	return css\`
        color: \${color};
      \`;
    }
    function arrayRestShadow() {
    	const [, ...color] = [
    		"a",
    		"b",
    		"c"
    	];
    	return css\`
        color: \${color};
      \`;
    }
    function restParamShadow(...color) {
    	return css\`
        color: \${color};
      \`;
    }
    function switchScope(value) {
    	switch (value) {
    		case "a": console.log("css-9c07daeb");
    	}
    	return "css-98764909";
    }
    function tag(_) {
    	return "";
    }
    function nonCssTaggedShadow() {
    	return css\`
        color: \${tag\`anything\`};
      \`;
    }
    function booleanLiteralShadow() {
    	return css\`
        color: \${true};
      \`;
    }
    function varAfterNestedDeclaration() {
    	var hasNested = () => {
    		return "unused";
    	}, color = "blue";
    	console.log(hasNested);
    	return css\`
        color: \${color};
      \`;
    }
    function stableLet() {
    	return css\`
        color: \${"blue"};
      \`;
    }
    function defaultParamScope(x = "css-338b1b83") {
    	return [x, "blue"];
    }
    function defaultParamVsBodyVar(className = "css-5a8cc836") {
    	return [className, "blue"];
    }
    function varDeclaredTemplates() {
    	var inBlock = "css-ca8623c4";
    	for (const color of ["green", "purple"]) var inLoop = css\`
          color: \${color};
        \`;
    	return [inBlock, inLoop];
    }
    function varDestructuringInBlock() {
    	var { color } = { color: "blue" };
    	console.log(color);
    	return css\`
        color: \${color};
      \`;
    }
    var finalModuleCheck = "css-3e026dbd";
    export { MyClass, afterClassExpr, arrayDestructuring, arrayRestShadow, arrowExprParam, arrowParamShadow, booleanLiteralShadow, catchShadow, classDeclShadow, classExprName, classExprNameInner, defaultParam, defaultParamScope, defaultParamVsBodyVar, destructuredParam, finalModuleCheck, fnDeclShadow, fnExprName, fnExprNameInner, forInShadow, forOfDestructuring, forOfShadow, forStatementShadow, letNoInit, nonCssTaggedShadow, nonLiteralInit, objectDestructuring, objectRestShadow, paramPartialShadow, paramShadow, restParamShadow, stableLet, switchScope, varAfterNestedDeclaration, varDeclaredTemplates, varDestructuringInBlock, varForIn, varForOf, varInBlock };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-72a8e6d6 {
      font-size: 16px;
    }

    .css-6243fe14 {
      color: red;
    }

    .css-330916ac {
      color: red;
    }

    .css-a30d4f0f {
      color: red;
    }

    .css-f19ded5e {
      color: red;
    }

    .css-5f19011e {
      color: purple;
    }

    .css-c8fe0069 {
      color: red;
    }

    .css-9c55bf3b {
      color: red;
    }

    .css-fd3f8093 {
      color: red;
    }

    .css-9c07daeb {
      color: blue;
    }

    .css-98764909 {
      color: red;
    }

    .css-338b1b83 {
      color: red;
    }

    .css-5a8cc836 {
      color: red;
    }

    .css-ca8623c4 {
      color: blue;
    }

    .css-3e026dbd {
      color: red;
      font-size: 16px;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "4: export function paramShadow(color) {
    5:   return css\`
    6:     color: \${color};
                    ^
    7:   \`;
    8: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 6,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 133,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": " 9: export const arrowParamShadow = (color) => {
    10:   return css\`
    11:     color: \${color};
                     ^
    12:   \`;
    13: };",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 11,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 219,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "13: };
    14: export const arrowExprParam = (color) => css\`
    15:   color: \${color};
                   ^
    16: \`;
    17: export function paramPartialShadow(color) {",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 15,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 292,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "23:   for (const color of ["blue", "green"]) {
    24:     console.log(css\`
    25:       color: \${color};
                       ^
    26:     \`);
    27:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 25,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 499,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "33:   for (const color in { blue: 1 }) {
    34:     console.log(css\`
    35:       color: \${color};
                       ^
    36:     \`);
    37:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 35,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 661,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "45:   } catch (color) {
    46:     console.log(css\`
    47:       color: \${color};
                       ^
    48:     \`);
    49:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 47,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 834,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "56:   color = "dynamic";
    57:   return css\`
    58:     color: \${color};
                     ^
    59:   \`;
    60: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 58,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 982,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "62:   const color = String("blue");
    63:   return css\`
    64:     color: \${color};
                     ^
    65:   \`;
    66: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 64,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1089,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "67: export function defaultParam(color = "blue") {
    68:   return css\`
    69:     color: \${color};
                     ^
    70:   \`;
    71: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 69,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1177,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "73:   for (let color = "blue"; color !== "done"; color = "done") {
    74:     console.log(css\`
    75:       color: \${color};
                       ^
    76:     \`);
    77:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 75,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1327,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "92:   function color() {}
    93:   return css\`
    94:     color: \${color};
                     ^
    95:   \`;
    96: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 94,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1599,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": " 98:   class color {}
     99:   return css\`
    100:     color: \${color};
                      ^
    101:   \`;
    102: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 100,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1692,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "110: export const fnExprNameInner = function color() {
    111:   return css\`
    112:     color: \${color};
                      ^
    113:   \`;
    114: };",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 112,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1898,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "115: export const classExprNameInner = class color {
    116:   static style = css\`
    117:     color: \${color};
                      ^
    118:   \`;
    119: };",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 117,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 1996,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "125:   const [color] = ["blue"];
    126:   return css\`
    127:     color: \${color};
                      ^
    128:   \`;
    129: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 127,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2206,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "131:   const { color } = { color: "blue" };
    132:   return css\`
    133:     color: \${color};
                      ^
    134:   \`;
    135: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 133,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2325,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "137:   for (const [color] of [["blue"]]) {
    138:     console.log(css\`
    139:       color: \${color};
                        ^
    140:     \`);
    141:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 139,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2450,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "146: export function destructuredParam({ color }) {
    147:   return css\`
    148:     color: \${color};
                      ^
    149:   \`;
    150: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 148,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2583,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "153:     var color = "blue";
    154:     const inBlock = css\`
    155:       color: \${color};
                        ^
    156:     \`;
    157:     console.log(inBlock);",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 155,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2692,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "158:   }
    159:   return css\`
    160:     color: \${color};
                      ^
    161:   \`;
    162: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 160,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2760,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "164:   for (var color of ["blue", "green"]) {
    165:     console.log(css\`
    166:       color: \${color};
                        ^
    167:     \`);
    168:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 166,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2878,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "168:   }
    169:   return css\`
    170:     color: \${color};
                      ^
    171:   \`;
    172: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 170,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2923,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "174:   for (var color in { blue: 1 }) {
    175:     console.log(css\`
    176:       color: \${color};
                        ^
    177:     \`);
    178:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 176,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3035,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "178:   }
    179:   return css\`
    180:     color: \${color};
                      ^
    181:   \`;
    182: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 180,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3080,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "184:   const { ...color } = { color: "blue" };
    185:   return css\`
    186:     color: \${color};
                      ^
    187:   \`;
    188: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 186,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3199,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "194:   ];
    195:   return css\`
    196:     color: \${color};
                      ^
    197:   \`;
    198: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 196,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3324,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "199: export function restParamShadow(...color) {
    200:   return css\`
    201:     color: \${color};
                      ^
    202:   \`;
    203: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 201,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3409,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "223:   const color = tag\`anything\`;
    224:   return css\`
    225:     color: \${color};
                      ^
    226:   \`;
    227: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 225,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3776,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "229:   const color = true;
    230:   return css\`
    231:     color: \${color};
                      ^
    232:   \`;
    233: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 231,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 3879,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "241:   }
    242:   return css\`
    243:     color: \${color};
                      ^
    244:   \`;
    245: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 243,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 4089,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "247:   let color = "blue";
    248:   return css\`
    249:     color: \${color};
                      ^
    250:   \`;
    251: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 249,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 4181,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "271:   for (const color of ["green", "purple"]) {
    272:     var inLoop = css\`
    273:       color: \${color};
                        ^
    274:     \`;
    275:   }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 15,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 273,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 4647,
      },
      {
        "code": "PLUGIN_WARNING",
        "frame": "282:   }
    283:   return css\`
    284:     color: \${color};
                      ^
    285:   \`;
    286: }",
        "hook": "transform",
        "id": "test/fixtures/scoping-advanced.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping-advanced.input.ts",
          "line": 284,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 4829,
      },
    ]
  `);
});

test('hoisted local bindings declared after the template shadow the (aliased) css tag', async () => {
  const fixturePath = './test/fixtures/tag-shadow-hoisting.input.ts';
  const result = await buildWithPlugin(fixturePath);

  // The tag is imported as `import { css as styled }`. Only the two templates
  // whose tag is not shadowed are extracted; the others keep calling the local
  // binding they refer to at runtime
  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/tag-shadow-hoisting.input.ts
    function laterConst() {
    	const shadowed = styled\`
        color: red;
      \`;
    	const styled = String.raw;
    	return [shadowed, styled];
    }
    function laterVar() {
    	const shadowed = styled\`
        color: green;
      \`;
    	var styled = String.raw;
    	return [shadowed, styled];
    }
    function laterFunction() {
    	function styled(strings) {
    		return strings.raw.join("");
    	}
    	return [styled\`
        color: blue;
      \`, styled];
    }
    function laterClass() {
    	const shadowed = styled\`
        color: purple;
      \`;
    	class styled {}
    	return [shadowed, styled];
    }
    function selfReference() {
    	const styled = styled\`
        color: orange;
      \`;
    	return styled;
    }
    function enclosingScope() {
    	const inner = () => styled\`
        color: pink;
      \`;
    	const styled = String.raw;
    	return [inner(), styled];
    }
    function nestedBlock() {
    	const extracted = "css-3fbc0559";
    	{
    		const styled = String.raw;
    		console.log(styled\`nested\`, styled);
    	}
    	return extracted;
    }
    var moduleLevel = "css-cc02a132";
    export { enclosingScope, laterClass, laterConst, laterFunction, laterVar, moduleLevel, nestedBlock, selfReference };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-3fbc0559 {
      color: teal;
    }

    .css-cc02a132 {
      color: gold;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

test('keep the declarations of TypeScript namespaces out of the module scope', async () => {
  // Unlike Vite, Rolldown transforms TypeScript after ecij, which then sees the namespaces
  const { chunk, stylesheets, logs } = await bundleWithRolldown(
    './test/fixtures/namespace-scoping.input.ts',
  );

  expect(chunk.code).toMatchInlineSnapshot(`
    "// test/fixtures/namespace-scoping.input.ts
    let Theme;
    (function(_Theme) {
    	_Theme.accent = "red";
    	_Theme.css = String.raw;
    })(Theme || (Theme = {}));
    const moduleClass = "css-0d370730";
    export { Theme, moduleClass };
    "
  `);
  expect(stylesheets).toMatchInlineSnapshot(`
    [
      ".css-0d370730 {
      color: blue;
    }",
    ]
  `);
  expect(logs).toMatchInlineSnapshot(`[]`);
});

test('bind the names of TypeScript enums in their scope', async () => {
  const { chunk, stylesheets, logs } = await bundleWithRolldown(
    './test/fixtures/enum-scoping.input.ts',
  );

  expect(chunk.code).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/enum-scoping.input.ts
    function enumClass() {
    	return css\`
        font-weight: \${"normal"};
      \`;
    }
    const moduleClass = "css-416261f7";
    export { enumClass, moduleClass };
    "
  `);
  expect(stylesheets).toMatchInlineSnapshot(`
    [
      ".css-416261f7 {
      font-weight: bold;
    }",
    ]
  `);
  expect(logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "12: 
    13:   return css\`
    14:     font-weight: \${literals.fontWeight};
                           ^
    15:   \`;
    16: }",
        "hook": "transform",
        "id": "test/fixtures/enum-scoping.input.ts",
        "loc": {
          "column": 19,
          "file": "test/fixtures/enum-scoping.input.ts",
          "line": 14,
        },
        "message": "skipped CSS extraction — could not resolve "literals.fontWeight" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 402,
      },
    ]
  `);
});

test('inject the stylesheet imports after the directive prologue', async () => {
  const result = await buildWithPlugin('./test/fixtures/prologue.input.ts');

  expect(result.js).toMatchInlineSnapshot(`
    ""use client";
    // test/fixtures/prologue.input.ts
    var prologueClass = "css-25cd8d45";
    export { prologueClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-25cd8d45 {
      color: red;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

// Inlining the class names leaves the module they were declared in without any used export, and
// Rolldown versions before 1.5 drop it along with its stylesheet
test.for([true, { mode: 'all' }] as const)(
  'support rolldownOptions.optimization.inlineConst = %o',
  async (inlineConst) => {
    const fixturePath = './test/fixtures/inline-const.ts';
    const result = await buildWithPlugin(fixturePath, undefined, {
      rolldownOptions: {
        optimization: {
          inlineConst,
        },
      },
    });

    expect(result.js).toMatchInlineSnapshot(`
      "// test/fixtures/inline-const.ts
      console.log("css-90f511d6");"
    `);
    expect(result.css).toMatchInlineSnapshot(`
      ".css-90f511d6 {
        border: 1px solid blue;
        padding: 10px;
      }/*$vite$:1*/"
    `);
    expect(result.logs).toMatchInlineSnapshot(`[]`);
  },
);

test('keep extracted CSS when class names are inlined through a barrel', async () => {
  const fixturePath = './test/fixtures/inline-const-barrel.ts';
  const result = await buildWithPlugin(fixturePath, undefined, {
    rolldownOptions: {
      optimization: {
        inlineConst: true,
      },
    },
  });

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/inline-const-barrel.ts
    console.log("css-90f511d6");"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-90f511d6 {
      border: 1px solid blue;
      padding: 10px;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "119:   var color = "magenta";
    120:   return css\`
    121:     color: \${color};
                      ^
    122:   \`;
    123: }",
        "hook": "transform",
        "id": "test/fixtures/scoping.input.ts",
        "loc": {
          "column": 13,
          "file": "test/fixtures/scoping.input.ts",
          "line": 121,
        },
        "message": "skipped CSS extraction — could not resolve "color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 2199,
      },
    ]
  `);
});

// From the second pass, Rolldown also inlines a class name composed in another module, which
// dropped both modules along with the stylesheet before Rolldown 1.5
test('keep extracted CSS when class names composed in another module are inlined', async () => {
  const fixturePath = './test/fixtures/inline-const-composed.ts';
  const result = await buildWithPlugin(fixturePath, undefined, {
    rolldownOptions: {
      optimization: {
        inlineConst: { mode: 'all', pass: 2 },
      },
    },
  });

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/inline-const-composed.ts
    console.log("css-90f511d6 selected");"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-90f511d6 {
      border: 1px solid blue;
      padding: 10px;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

test('classPrefix setting', async () => {
  const fixturePath = './test/fixtures/basic.input.ts';
  const result = await buildWithPlugin(fixturePath, {
    classPrefix: 'custom_',
  });

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/basic.input.ts
    var basicClass = "custom_90f511d6";
    export { basicClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".custom_90f511d6 {
      border: 1px solid blue;
      padding: 10px;
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

// Each module's transform waits for the modules whose class names it interpolates to be loaded,
// so two modules that interpolate each other's class names used to wait on each other forever
test("build modules that interpolate each other's class names", async () => {
  const result = await buildWithPlugin('./test/fixtures/cycle-a.ts');

  expect(result.js).toMatchInlineSnapshot(`
    "// test/fixtures/cycle-a.ts
    var aClass = "css-61fbc555";
    export { aClass };"
  `);
  expect(result.css).toMatchInlineSnapshot(`
    ".css-6df9125c {
      .css-61fbc555 {
        color: blue;
      }
    }.css-61fbc555 {
      .css-6df9125c {
        color: red;
      }
    }/*$vite$:1*/"
  `);
  expect(result.logs).toMatchInlineSnapshot(`[]`);
});

// tsdown builds its formats concurrently with the same plugin, so a build must neither clear the
// stylesheets of another one nor forget which modules the transforms of another one wait for
test.for([/cycle-b\.ts$/, /\.css$/])(
  'share the plugin with a build that finishes while another one loads %s',
  async (pausedId) => {
    const plugin = ecij();
    const paused = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();

    const pausedBuild = bundleWithRolldown(
      './test/fixtures/cycle-a.ts',
      {
        plugins: {
          name: 'pause',
          load: {
            filter: { id: pausedId },
            async handler() {
              paused.resolve();
              await resumed.promise;
              return null;
            },
          },
        },
      },
      undefined,
      plugin,
    );

    await paused.promise;
    const { chunk, stylesheets } = await bundleWithRolldown(
      './test/fixtures/cycle-a.ts',
      undefined,
      undefined,
      plugin,
    );
    resumed.resolve();

    await expect(pausedBuild).resolves.toMatchObject({ chunk: { code: chunk.code }, stylesheets });
  },
);

// A transform does not wait for the modules whose IDs have queries, as their values are unknown, so
// it cannot wait for itself or for a module that waits for it through one of them
test('build modules whose IDs have queries and that wait for each other', async () => {
  // Load the modules whose IDs have a `?variant` query from their files
  const options: InputOptions = {
    plugins: {
      name: 'query-variants',
      load: {
        filter: { id: /\?variant$/ },
        handler: async (id) => ({
          code: await readFile(id.slice(0, id.indexOf('?')), 'utf8'),
          moduleType: 'ts',
        }),
      },
    },
  };

  // A module that looks a value up through a barrel that re-exports it
  const star = await bundleWithRolldown('./test/fixtures/query-ids/star.ts?variant', options);

  expect(star.chunk.code).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/query-ids/star.ts?variant
    const color = "red";
    const starClass = css\`
      color: \${"red"};
    \`;
    export { color, starClass };
    "
  `);
  expect(star.stylesheets).toMatchInlineSnapshot(`[]`);
  expect(star.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": "10:   color: \${
    11:     // @ts-expect-error -- TypeScript does not resolve the module that the barrel re-exports
    12:     barrel.color
            ^
    13:   };
    14: \`;",
        "hook": "transform",
        "id": "test/fixtures/query-ids/star.ts?variant",
        "loc": {
          "column": 4,
          "file": "test/fixtures/query-ids/star.ts?variant",
          "line": 12,
        },
        "message": "skipped CSS extraction — could not resolve "barrel.color" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 423,
      },
    ]
  `);

  // Modules that interpolate each other's values
  const cycle = await bundleWithRolldown('./test/fixtures/query-ids/cycle-a.ts?variant', options);

  expect(cycle.chunk.code).toMatchInlineSnapshot(`
    "// test/fixtures/query-ids/cycle-a.ts?variant
    const aValue = "blue";
    const cycleClass = "css-244566dc";
    export { aValue, cycleClass };
    "
  `);
  expect(cycle.stylesheets).toMatchInlineSnapshot(`
    [
      ".css-244566dc {
      color: green;
    }",
    ]
  `);
  expect(cycle.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": " 9: // queries are unknown, so they are not loaded → NOT extracted
    10: export const bClass = css\`
    11:   color: \${aValue};
                   ^
    12: \`;",
        "hook": "transform",
        "id": "test/fixtures/query-ids/cycle-b.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/query-ids/cycle-b.ts",
          "line": 11,
        },
        "message": "skipped CSS extraction — could not resolve "aValue" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 384,
      },
    ]
  `);
});

test('read the values of a file from its own module, not from those whose IDs have queries', async () => {
  // Load a `?red` variant of tokens.ts, whose code differs from that of the file, and which imports
  // from ecij, so that ecij transforms it
  const result = await bundleWithRolldown('./test/fixtures/query-ids/variant.ts', {
    plugins: {
      name: 'red-variant',
      load: {
        filter: { id: /\?red$/ },
        handler: () => ({
          code: "import { css } from 'ecij';\nexport const color = 'red';\n",
          moduleType: 'ts',
        }),
      },
    },
  });

  expect(result.chunk.code).toMatchInlineSnapshot(`
    "// index.js
    function css() {
    	throw new Error("css\`\` should have been transformed by the ecij plugin");
    }
    // test/fixtures/query-ids/variant.ts
    const redClass = css\`
      color: \${"red"};
    \`;
    const blueClass = "css-f77176f5";
    export { blueClass, redClass };
    "
  `);
  expect(result.stylesheets).toMatchInlineSnapshot(`
    [
      ".css-f77176f5 {
      color: blue;
    }",
    ]
  `);
  expect(result.logs).toMatchInlineSnapshot(`
    [
      {
        "code": "PLUGIN_WARNING",
        "frame": " 8: // queries are unknown → NOT extracted
     9: export const redClass = css\`
    10:   color: \${redColor};
                   ^
    11: \`;",
        "hook": "transform",
        "id": "test/fixtures/query-ids/variant.ts",
        "loc": {
          "column": 11,
          "file": "test/fixtures/query-ids/variant.ts",
          "line": 10,
        },
        "message": "skipped CSS extraction — could not resolve "redColor" to a static string or number",
        "plugin": "ecij",
        "pluginCode": "UNRESOLVED_INTERPOLATION",
        "pos": 369,
      },
    ]
  `);
});

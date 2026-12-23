# AGENTS.md

## Project Overview

ecij (Extract CSS-in-JS) is a zero-runtime CSS-in-JS plugin for Rolldown and Vite. It statically extracts `css` tagged template literals into separate CSS files at build time.

## Setup

```sh
npm ci
```

Node 24+ is required.

## Commands

| Task         | Command                   |
| ------------ | ------------------------- |
| Build        | `node --run build`        |
| Type check   | `node --run typecheck`    |
| Format check | `node --run format:check` |
| Format (fix) | `node --run format`       |
| Lint         | `node --run lint`         |
| Lint (fix)   | `node --run lint:fix`     |
| Lint package | `node --run lint:package` |
| Test         | `node --run test`         |

**Before pushing**, update your branch with its target branch to ensure you're working with up-to-date code, conflicts are caught early, and reviewers see accurate diffs. Merge the target branch into your branch, unless your branch is part of a stack of pull requests: rebase it onto the target branch then, as GitHub restacks the pull requests above a merged one by replaying only their own commits, which drops merge commits along with the conflict resolutions in them.

**Before committing**, you must format the code, then run all checks and fix any failures:

```sh
node --run format
node --run lint
node --run typecheck
node --run build
node --run lint:package
node --run test
```

`lint:package` runs publint, which must run after `build`.

CI runs on both Ubuntu and Windows, so ensure changes are cross-platform compatible, especially path handling.

Workflows grant no permissions and use no caches at the top level (`permissions: {}` and `cache-mode: none`), so each job declares the permissions it needs. They reference actions by version tag, and `.github/workflows/actions.lock`, generated with `gh actions-lock`, pins each one, transitive dependencies included, to its commit. Dependabot updates the tags and the lockfile together, and `gh actions-lock --no-fix` checks the lockfile locally. Workflows also pass expressions to `run` steps through `env` instead of inlining them. CI audits them with [zizmor](https://docs.zizmor.sh/), which runs locally with `uvx zizmor .github`. Pushing a version tag runs the release workflow, and its header explains how to release. It installs and runs the dependencies in a read-only job and hands `dist` to the job that publishes, so no dependency code runs with the `id-token: write` permission that npm's trusted publishing relies on. A last job, with only `contents: write`, creates the GitHub release, so the job that publishes has no write token, and a failed release can be rerun on its own once the version is on npm.

## Architecture

### Entry Points

- `index.js` / `index.d.ts` — Runtime export (`ecij` package). Exports a `css` tagged template function that provides types for editor support but throws at runtime — if the plugin is misconfigured or cannot statically extract a `css` call, the throw ensures broken styles fail loudly rather than silently shipping broken code.
- `src/index.ts` → `dist/index.js` / `dist/index.d.ts` — Plugin export (`ecij/plugin`). The Rolldown/Vite plugin that performs static CSS extraction. This single file contains the entire plugin implementation. The package also publishes `src/index.ts`, which the source maps of both files point to.

### Plugin Pipeline

The plugin extracts the CSS in these Rolldown hooks:

1. **`transform`** — Parses source files with `parseSync` (oxc-parser), identifies `css` tagged template literals whose tag is a named import from `ecij` (respecting lexical shadowing), resolves their interpolations from string, number, big integer, and template literals, lexically scoped `const` bindings (`let`/`var` bindings and parameters only shadow), named and default imports, and the members of namespace imports and re-exports, any of which can be signed when it is a number, and wrapped in parentheses or TypeScript type assertions, extracts their CSS content, replaces them with generated class names, and injects a side-effect import for the virtual CSS module after any directive prologue, like `'use client'`, whose directives would otherwise become plain expressions. The hook's `code` filter skips files without a named import from `ecij`, the only way to import `css`, before the handler runs. It also matches imports without spaces, like minified ones. It parses the module as the language the bundler assigned it (`meta.moduleType`), while the modules it reads values from are parsed by their file extension. JS is always parsed as JSX, a superset of it, as `.js` files can hold JSX, and Vite assigns the `js` type to the modules whose JSX it preserves for a later plugin to compile. A module with a syntax error that the parser does not recover from has an empty program, so `transform` warns about it, as a later plugin can still compile it. It reads imports and exports from the top-level statements, not from the module record of the parse result, which takes longer to convert to JS objects, nor through `SCOPE_VISITOR`, which also visits the declarations nested in TypeScript `namespace` and `declare module` blocks. Edits are applied through `RolldownMagicString`: when Rolldown provides an instance via the hook's `meta` argument, it is mutated and returned directly so Rolldown generates the sourcemap natively; otherwise the hook returns the transformed code with a generated sourcemap. Plain Rolldown builds provide one, and so do Vite builds, which keep Rolldown's lazily created `magicString` when they add their `ssr` flag to `meta`. The Vite dev server goes through the fallback, so the dev server tests cover it. Class names are emitted as string literals. `optimization.inlineConst` inlines them into their importers, which can leave the declaring module without a used export under `sideEffects: false`: Rolldown 1.5 keeps its stylesheet import then, while older versions drop it along with the module. This is why the peer floors are `rolldown` 1.5 and Vite 8.4.4, the first Vite on Rolldown 1.5: do not lower them without rerunning the `inlineConst` tests on the older versions.
2. **`resolveId`** — Claims the virtual CSS module IDs, like `Button.tsx.<hash>.css`, which look like file paths but do not exist on disk. It also accepts them with a query and as URLs relative to Vite's root, as SSR frameworks request them that way from the dev server, to link to or inline the CSS of the pages they render.
3. **`load`** — Returns the extracted CSS content for virtual CSS module IDs.

`resolveId` and `load` filter on the generated ID pattern (`STYLESHEET_ID_REGEX`), so their handlers never run for other modules.

`resolveValue` evaluates each expression recursively, so its parts resolve like any other value. Values keep their JS types (strings, numbers, and big integers, or namespaces) and are converted to strings when they are interpolated, like JS does. Booleans and `null` do not resolve: JS interpolates them as their names, while CSS-in-JS libraries like Emotion and styled-components drop `false` and `null`. A ` css`` ` template only resolves to its class name through a binding: one interpolated inline in another would let the outer one resolve, and its own replacement would then split the replacement of the outer one, which `RolldownMagicString` rejects. Its class name resolves whether its template is extracted or not, as the class name does not depend on the CSS: a template that is skipped already warns and keeps its runtime `css` call, while skipping the templates that interpolate its class name would repeat the failure in each of them and make them depend on its interpolations. Vite strips TypeScript before `transform` runs, as ecij is a normal plugin, but Rolldown does not, and neither strips the modules that values are read from on disk, so `resolveValue` sees through type assertions in all of these. Initializers are recorded without them, so that a binding of a ` css`` ` template with a type assertion, or in parentheses, resolves to its class name.

`parseFile` walks every program with a single module-level `Visitor` (`visitProgram`), whose callbacks keep the state of the visit in module-level variables, which is safe as a visit is synchronous. Do not create a `Visitor` per file: each instance keeps its callbacks alive for the rest of the process, along with everything they capture.

When the CSS interpolates values imported from another module, `transform` reads them from that module's parse, which is cached as soon as it is requested, as the transforms of the modules importing it run concurrently and would otherwise each parse it. Imports are bindings of the module-level scope, like its declarations, and `export default` binds its value to `*default*`, the local name the spec gives it. The spec gives re-exports no local names, so `export { x as y } from` binds the import to `{ y }`, and `export * as ns from` binds the namespace to `* as ns`, which no identifier can be either. Both only use the exported name, which is unique in a module, while string names could make two `{ x as y }` the same, like `{ 'a as b' as c }` and `{ a as 'b as c' }`. A namespace import or re-export resolves to the parse of its module, which stands for the namespace, and its members resolve like named imports of the same names. `parseFile` skips the imports and exports that oxc marks as type-only (`importKind` or `exportKind` of `'type'`), like `import type { x }`, `import { type x }`, `export type { x }`, `export { type x }`, `export type *`, types, and `declare` declarations, as they do not exist at runtime. A name that a module does not export itself, other than `default`, is looked up in the modules of its `export *` by `resolveExport`, which follows imports and re-exports to the binding they lead to, like the spec's ResolveExport, so that a name that several of them export from different bindings stays unresolved as ambiguous, whatever their values. Bindings are compared by module ID, as the cached parse of a module can be replaced while the lookup awaits. Like Rolldown, a namespace is the same binding however it is re-exported. The modules that are external or whose values are unknown are skipped, so a name that one of them also exports is not ambiguous. A module's own exports take precedence, so `parseFile` records all of them, functions, classes, and destructured variables included, except the type-only ones, which therefore neither shadow nor add to the names of `export *`. An `export { x }` of a type alias, an interface, or a type-only import is also dropped once the visit has populated the module-level scope, unless a value has the same name, as TypeScript erases it. A namespace is such a value, even though the module-level scope leaves it out. `resolveMember` only calls `resolveExport` for the names that a module does not export itself, as following its bindings is faster. External modules are not part of the build, so `resolveImportedModule` skips them rather than loading them, which would fail the build. Modules whose files cannot be read, like virtual modules, have unknown values, unless they import from `ecij`, as their transform then caches their parse: Vite's dev server does not provide the code that `this.load()` loads, so parsing it would only resolve their values in builds. `const` initializers and imports are resolved on demand, following the imports of their module, including those it exports again, and cached for one transform only, unknown while they resolve so that cycles stay unknown: the dev server keeps the parse of a module across edits to the modules it imports, so a longer-lived cache would go stale. The cache holds values rather than promises, which a cycle would wait for, and a value is only returned as a promise when it is read through an import or a member. The interpolations of a template literal are therefore resolved one at a time, as one resolved while another is pending would take a binding they share as unknown. It resolves, loads, and parses each imported module once per transform, however many values it interpolates from it. It also waits for `this.load()` of that module, whose own transform registers its stylesheet, and imports that stylesheet first to keep the cascade order. Modules that interpolate each other's class names would wait for each other forever, so it skips loading a module whose transform is already waiting for the current one (`isWaitingFor`), and whose stylesheet is therefore not registered yet. Concurrent builds can share the plugin, like those of the formats of a tsdown config, so `pendingLoads` keeps the wait of each transform of a module, and each transform only removes its own. The code of a module whose ID has a query can differ from that of its file, so its values are unknown, and its transform keeps its parse to itself rather than caching it for the file. `resolveImportedModule` does not load such a module either: Vite's dev server gives queries to the npm packages it pre-bundles, and only loads them once every transform is done. `dependentsPerFile` holds the IDs of the dependent modules without their queries, as `hotUpdate` updates the modules of each dependent file. In Vite's dev server (`isDevServer`), values are read from the files on disk instead, and `this.load()` only loads the modules without a file: it does not transform modules there, unless a plugin loads their code, and then it does so on every call, and it adds them to the module graph under URLs that browsers do not request, so that hot updates would run them twice. Transforms only cache the parses of modules without a file there, as one can still be transforming the previous code of an edited file. A stylesheet is therefore only imported there once its module has been transformed. Do not work around this: the order only decides specificity ties, the README does not promise it, and Vite does not keep CSS in the same order between dev and builds either.

The caches are cleared in `buildEnd` once no other build that shares the plugin is running, as it may still load its stylesheets. The dev server only calls `buildEnd` when it closes. There, `watchChange` forgets the parse of an edited module and the stylesheets that change with it, and the Vite-only `hotUpdate` hook adds the modules whose CSS depends on it to the update, as Vite would otherwise reuse their transforms and only update their imports. When a file is created, Vite updates the modules whose imports did not resolve, so the hook also adds the modules whose CSS depends on those. `transform` records these dependencies in `dependentsPerFile` as it resolves imported values. A transform that started before the edit can finish after it, so the stylesheets that changed with an edit are not registered again (`editedModules`): only the order of the CSS depends on it.

Vitest's `fsModuleCache`, on by default since Vitest 5, reuses transformed modules across runs without calling `transform`, so their stylesheets would be missing, and it only keys a module on its own content, while its CSS can depend on the values it imports. The `configureVitest` hook keeps every module that imports from `ecij` out of that cache, with the `code` filter of `transform`.

## Package Metadata

`package.json` doubles as the plugin's entry in the [Vite Plugin Registry](https://registry.vite.dev/), which harvests it from npm. Keep these fields accurate:

- **`keywords`** — `vite-plugin` and `rolldown-plugin` are how the registry discovers the package; removing either delists it. The registry's search box substring-matches `name`, `description`, and `keywords`, so `description` and `keywords` both double as discoverability surface.
- **`peerDependencies`** — the declared `vite` and `rolldown` ranges become the compatibility matrix shown on the plugin card, and back the registry badges in `README.md`. Bumping a peer range changes what users see there. The registry does not track Vitest, so the optional `vitest` peer only makes package managers reject the Vitest versions without the `defineCacheKeyGenerator` that `configureVitest` calls.
- **`compatiblePackages`** — declares what peer dependencies cannot. There is no `rollup` peer dependency, so the registry would infer "unknown" and warn on the card; the explicit `incompatible` entry states the real reason instead (`src/index.ts` imports `RolldownMagicString`, `rolldown/filter`, and `rolldown/utils`). Tools listed here override the peer-dependency inference, so do not restate `vite`/`rolldown` — that would just create a second place to bump.

## Code Style and Practices

- **Formatter**: oxfmt. Configuration is in `.oxfmtrc.json`.
- **Linter**: oxlint. Configuration is in `.oxlintrc.json`. Type-aware rules are enabled with `oxlint-tsgolint`.
- **TypeScript**: Strict mode is enabled. Use `import type` for type-only imports. See `tsconfig.base.json` for the shared compiler configuration.
- **Naming**: camelCase for variables/functions, PascalCase for interfaces, SCREAMING_SNAKE_CASE for module-level constants.
- **Module format**: ESM only.
- **Documentation**: Keep `README.md` and `AGENTS.md` in sync with the codebase.

## Testing

Tests use **Vitest** with inline snapshots. Test files are in `test/` and fixtures in `test/fixtures/`. Locally, they import the plugin from `src/index.ts`. In CI, they import the build in `dist`, whose source map keeps the coverage report on `src/index.ts` lines.

The test suite (`test/plugin.test.ts`) runs integration tests by invoking a Vite build with the ecij plugin and asserting on the JS and CSS output using `toMatchInlineSnapshot()`. Some tests run a plain Rolldown build instead, with `bundleWithRolldown`: unlike Vite, Rolldown hands the plugin the TypeScript of the modules it transforms. Rolldown no longer bundles CSS, so the helper adds a stand-in CSS plugin. Others send requests to a Vite dev server, which loads modules differently from builds, and edit copies of their fixtures for the server's file watcher to pick up.

If your changes alter the build output, tests will fail with snapshot mismatches. Review the diff to confirm it matches your intent, then update snapshots with:

```sh
node --run test -- -u
```

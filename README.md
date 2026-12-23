# ecij

[![npm version](https://img.shields.io/npm/v/ecij)](https://www.npmjs.com/package/ecij)
[![Vite compatibility](https://registry.vite.dev/api/badges?package=ecij&tool=vite)](https://registry.vite.dev/plugins?q=ecij)
[![Rolldown compatibility](https://registry.vite.dev/api/badges?package=ecij&tool=rolldown)](https://registry.vite.dev/plugins?q=ecij)
[![CI](https://github.com/nstepien/ecij/actions/workflows/ci.yml/badge.svg)](https://github.com/nstepien/ecij/actions/workflows/ci.yml)

ecij (**E**xtract **C**SS-**i**n-**J**S) is a zero-runtime CSS-in-JS plugin for [Vite](https://vite.dev/), [tsdown](https://tsdown.dev/), and [Rolldown](https://rolldown.rs/).

It achieves this via static analysis by using [oxc-parser](https://www.npmjs.com/package/oxc-parser), so it is limited to static expressions. The plugin will ignore dynamic or complex expressions.

The plugin does not process the CSS in any way whatsoever. It is merely output in virtual CSS files for the bundler to handle. Separate plugins may be used to process these virtual CSS files.

## Installation

```bash
npm install -D ecij
```

The plugin is built on Rolldown's APIs, so `rolldown` is a required peer dependency. In Vite and tsdown projects it is already part of the dependency tree — npm and pnpm resolve the peer to that same copy — but package managers that do not install peer dependencies automatically, such as Yarn, require it to be installed explicitly.

In projects tested with Vitest, ecij requires Vitest 5 or later, which its optional `vitest` peer dependency declares.

## Usage

Source input:

```ts
/* main.ts */
import { css } from 'ecij';

import { redClassname } from './styles';

const myButtonClassname = css`
  border: 1px solid blue;

  &.${redClassname} {
    border-color: red;
  }
`;
```

```ts
/* styles.ts */
import { css } from 'ecij';

const color = 'red';

export const redClassname = css`
  color: ${color};
`;
```

Build output:

```js
/* js */
const color = 'red';

const redClassname = 'css-a1b2c3d4';

const myButtonClassname = 'css-1d2c3b4a';
```

```css
/* css */
.css-a1b2c3d4 {
  color: red;
}

.css-1d2c3b4a {
  border: 1px solid blue;

  &.css-a1b2c3d4 {
    border-color: red;
  }
}
```

## Setup

Add the plugin to `vite.config.ts`, `tsdown.config.ts`, or `rolldown.config.ts`:

```ts
import { ecij } from 'ecij/plugin';
import { defineConfig } from 'vite'; // or 'tsdown' or 'rolldown'

export default defineConfig({
  // ...
  plugins: [ecij()],
});
```

tsdown also needs [`@tsdown/css`](https://tsdown.dev/options/css) to be installed to bundle the extracted CSS.

## Configuration

The `ecij()` plugin accepts an optional configuration object:

```ts
export interface Configuration {
  /**
   * Include patterns for files to process, matched against the module ID.
   *
   * @default `/\.[cm]?[jt]sx?$/`
   */
  include?: string | RegExp | ReadonlyArray<string | RegExp> | undefined | null;

  /**
   * Exclude patterns for files to skip, matched against the module ID.
   *
   * @default `[/\/node_modules\//, /\.d\.ts$/]`
   */
  exclude?: string | RegExp | ReadonlyArray<string | RegExp> | undefined | null;

  /**
   * Prefix for generated CSS class names.
   *
   * Should not be empty, as generated hashes may start with a digit, resulting in invalid CSS
   * class names.
   *
   * @default `'css-'`
   */
  classPrefix?: string | undefined | null;
}
```

**Example:**

```ts
ecij({
  classPrefix: 'lib-',
});
```

## Static resolution

Interpolations are resolved at build time, following lexical scoping:

```ts
import { css } from 'ecij';

import { iconClassname } from './icon';
import * as theme from './theme';
import { spacing } from './tokens';

const brand = 'blue';
const accent = brand;
const outline = `2px solid ${accent}`;

export const buttonClassname = css`
  margin: ${8}px ${'auto'}; /* string, number, and big integer literals */
  color: ${accent}; /* const bindings of such literals or of other bindings that resolve */
  outline: ${outline}; /* template literals of such values */
  padding: ${spacing}px; /* named and default imports of such values from other modules */
  background: ${theme.surface}; /* the members of namespace imports and re-exports */
  translate: ${-1}px ${-spacing}px; /* and any of these numbers, signed */

  /* generated class names, including imported ones */
  &:hover .${iconClassname} {
    fill: white;
  }
`;
```

Parentheses and TypeScript's type assertions, like `as`, `satisfies`, and `!`, keep the value they wrap, so `export const spacing = 8 as const` resolves too.

Imports are followed through the modules that export them again, including barrel files with `export *`. Like in JS, a name that several modules of `export *` export from different declarations is ambiguous, so it is not resolved. Neither are the values of external modules, which are not part of the build, nor those of modules without a file of their own, like virtual modules and modules whose IDs have queries. `export *` skips these modules, so a name that one of them also exports is not ambiguous.

`let` and `var` bindings, parameters, and destructured bindings are never resolved, but they still shadow outer bindings of the same name.

Any other interpolation, like a call, a ternary, an object property, a boolean, an identifier that does not resolve, or a signed value that is not a number, causes the whole ` css`` ` block to be skipped with a warning (`COMPLEX_INTERPOLATION` or `UNRESOLVED_INTERPOLATION`). The runtime `css` call is left in place, so the mistake fails loudly instead of silently shipping broken styles. Its class name still resolves in the blocks that interpolate it, so only the block that failed is skipped.

The same goes for all the blocks of a module that ecij cannot parse (`SYNTAX_ERROR`), like one with a syntax that a later plugin compiles.

The `css` tag must be a named import from `'ecij'`, which may be aliased, like `import { css as styled } from 'ecij'`. A local binding of the same name shadows it, so its templates are left alone.

## Development

```bash
# Build the plugin
npm run build

# Format the code
npm run format

# Run the linter
npm run lint

# Auto-fix lints
npm run lint:fix

# Type check
npm run typecheck

# Run tests once
npm test

# Update test snapshots
npm test -- -u
```

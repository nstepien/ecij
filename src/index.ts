import { hash } from 'node:crypto';
import { relative } from 'node:path';
import { cwd } from 'node:process';

import type {
  BindingPattern,
  BlockStatement,
  Expression,
  MemberExpression,
  ModuleExportName,
  ParamPattern,
  ParenthesizedExpression,
  Program,
  SwitchCase,
  TaggedTemplateExpression,
  TemplateElement,
  TemplateLiteral,
  TSAsExpression,
  TSNonNullExpression,
  TSSatisfiesExpression,
  TSTypeAssertion,
  UnaryOperator,
} from '@oxc-project/types';
import {
  RolldownMagicString,
  type Plugin,
  type TransformExtraOptions,
  type TransformPluginContext,
} from 'rolldown';
import { makeIdFiltersToMatchWithQuery } from 'rolldown/filter';
import { parseSync, Visitor } from 'rolldown/utils';
import type { Vite } from 'vitest/node';

/**
 * Options for the {@link ecij} plugin.
 */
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

type MaybePromise<T> = T | Promise<T>;

/** A binding imported or re-exported by name from another module. */
interface ImportBinding {
  type: 'ImportBinding';
  source: string;
  /** Name of the binding in the module it is imported from. */
  imported: string;
}

/**
 * The namespace of another module, imported with `import * as ns` or re-exported with
 * `export * as ns from`.
 */
interface NamespaceImport {
  type: 'NamespaceImport';
  source: string;
}

interface Scope {
  /**
   * The initializer of each `const` or the import of each imported binding, resolved on demand, or
   * `undefined` for the bindings whose value is unknown at build time (like function params).
   */
  identifiers: Map<string, Expression | ImportBinding | NamespaceImport | undefined>;
  parent: Scope | null;
  /** `true` for function/module/static-block scopes (where `var` bindings land). */
  isFunctionScope: boolean;
}

interface Declaration {
  className: string;
  /** Scope the template appears in, where its interpolations are resolved. */
  scope: Scope;
}

/**
 * A tagged template found while visiting a file. Whether its tag is ecij's `css` is only decided
 * once the visit completes and every scope is fully populated.
 */
interface CssTagCandidate {
  /** Name of the variable the template is assigned to, if any. */
  name: string | undefined;
  /** Scope the template appears in, where the tag and the interpolations are resolved. */
  scope: Scope;
}

interface ParsedFileInfo {
  /** Module ID the file was parsed for, which its imports are resolved from. */
  readonly filePath: string;
  /** The css`` templates to extract in source order, keyed by template. */
  readonly declarations: ReadonlyMap<TaggedTemplateExpression, Declaration>;
  /** Local names of the exported bindings, keyed by exported name. */
  readonly exportedLocalNames: ReadonlyMap<string, string>;
  /**
   * Import sources of the `export * from` statements, whose modules export the other names of
   * this module, except `default`.
   */
  readonly exportStarSources: readonly string[];
  /** Module-level scope, where the imports and the exported bindings are declared. */
  readonly rootScope: Scope;
  /** Where the stylesheet imports go: after the directive prologue. */
  readonly importInsertionPosition: number;
  /** The syntax error that kept the file from being parsed, which leaves its program empty. */
  readonly syntaxError: SyntaxErrorInfo | undefined;
}

interface SyntaxErrorInfo {
  message: string;
  position: number | undefined;
}

/**
 * The binding that an export leads to, through the imports and re-exports in between: the binding
 * `localName` declared in a module, or the namespace of a module, which has no local name.
 */
interface ResolvedExport {
  fileInfo: ParsedFileInfo;
  localName: string | undefined;
}

// A value known at build time: a string, class names included, a number, or a big integer, which
// can be interpolated, or the namespace of a module, represented by its parse, whose members are
// the exports of the module
type StaticValue = string | number | bigint | ParsedFileInfo;

// Expressions that have the value of the expression they wrap: parentheses, like `(x)`, and the
// type assertions of TypeScript, like `x as T`, `x satisfies T`, `x!`, and `<T>x`
type TransparentExpression =
  | ParenthesizedExpression
  | TSAsExpression
  | TSNonNullExpression
  | TSSatisfiesExpression
  | TSTypeAssertion;

// Languages the parser can be told to parse a module as
type ParseLang = 'jsx' | 'ts' | 'tsx';

// Allow .js, .cjs, .mjs, .ts, .cts, .mts, .jsx, and .tsx files
const JS_TS_FILE_REGEX = /\.[cm]?[jt]sx?$/;

const JS_FILE_REGEX = /\.[cm]?js$/;

// Disallow /node_modules/ and .d.ts files
const NODE_MODULES_REGEX = /\/node_modules\//;
const D_TS_FILE_REGEX = /\.d\.ts$/;

// Match the named imports from ecij, the only way to import its `css` tag, like
// `import { css } from 'ecij'`, with or without spaces, as minified code has none
const ECIJ_IMPORT_REGEX = /\}\s*from\s*["']ecij["']/;

// Match the generated stylesheet IDs, like /src/Button.tsx.1a2b3c4d.css, with or without a query,
// like the `?direct` that Vite's dev server adds to the stylesheets that pages link to
const STYLESHEET_ID_REGEX = /\.[0-9a-f]{8}\.css(?:\?|$)/;

// The local name of the value of `export default`, as the spec names it, which no identifier can be
const DEFAULT_EXPORT_LOCAL_NAME = '*default*';

// The languages of the module types that the parser can parse. JS is parsed as JSX, a superset of it:
// Vite reports the modules whose JSX it preserves as JS, and .js files can hold JSX.
const PARSE_LANGS: ReadonlyMap<string | undefined, ParseLang> = new Map([
  ['js', 'jsx'],
  ['jsx', 'jsx'],
  ['ts', 'ts'],
  ['tsx', 'tsx'],
]);

const TRANSPARENT_EXPRESSION_TYPES: ReadonlySet<string> = new Set<TransparentExpression['type']>([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

// Get the project root directory
const PROJECT_ROOT = cwd();

function hashText(text: string): string {
  return hash('md5', text).slice(0, 8);
}

// The language to parse a module as: the one it was assigned, if the parser can parse it as such, or
// the one of its file name, which the parser infers, except for JS
function parseLangOf(filePath: string, moduleType?: string): ParseLang | undefined {
  return PARSE_LANGS.get(moduleType) ?? (JS_FILE_REGEX.test(filePath) ? 'jsx' : undefined);
}

// The name of an imported or exported binding, which can be a string: `export { a as "b" }`
function nameOf(name: ModuleExportName): string {
  return name.type === 'Literal' ? name.value : name.name;
}

// The name of a member accessed with a dot, like `x` in `ns.x`, but not of a computed member, like
// `ns['x']`, or of a private field
function staticMemberNameOf(expression: MemberExpression): string | undefined {
  return !expression.computed && expression.property.type === 'Identifier'
    ? expression.property.name
    : undefined;
}

// Whether an expression has the value of the expression it wraps, see `TransparentExpression`
function isTransparent(expression: Expression): expression is TransparentExpression {
  return TRANSPARENT_EXPRESSION_TYPES.has(expression.type);
}

// The expression inside of parentheses and type assertions, which have its value
function unwrap(expression: Expression): Expression {
  return isTransparent(expression) ? unwrap(expression.expression) : expression;
}

// Whether a value can be interpolated, which namespaces cannot
function isInterpolable(value: StaticValue | undefined): value is string | number | bigint {
  return value !== undefined && typeof value !== 'object';
}

// Whether a unary operator is a sign, the only unary operators that resolve
function isSign(operator: UnaryOperator): operator is '-' | '+' {
  return operator === '-' || operator === '+';
}

// Applies a sign to a value, which converts it to a number like JS does, so that `-'5'` is `-5`.
// Values that are not numbers do not resolve: a class name would be `NaN`, and a namespace throws,
// like `+` on a big integer.
function signedValueOf(
  operator: '-' | '+',
  value: StaticValue | undefined,
): number | bigint | undefined {
  if (typeof value === 'bigint') {
    return operator === '-' ? -value : undefined;
  }

  if (typeof value !== 'string' && typeof value !== 'number') return;

  const number = Number(value);
  if (Number.isNaN(number)) return;

  return operator === '-' ? -number : number;
}

// The string of a template literal, like `${gap}px`, from the values of its interpolations, unless
// one of them cannot be interpolated
function templateValueOf(
  quasis: TemplateElement[],
  values: Array<StaticValue | undefined>,
): string | undefined {
  // `cooked` is only `null` for the invalid escapes that only tagged templates allow
  let text = quasis[0]!.value.cooked!;

  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (!isInterpolable(value)) return;

    text += String(value) + quasis[i + 1]!.value.cooked!;
  }

  return text;
}

// The name of an identifier, or of a chain of members of one, like `ns.inner.x`, signed or not,
// like `-gap`, and wrapped or not, like `(gap as number)`, by which warnings refer to the
// interpolations that do not resolve
function referenceNameOf(expression: Expression): string | undefined {
  if (isTransparent(expression)) {
    return referenceNameOf(expression.expression);
  }

  if (expression.type === 'Identifier') {
    return expression.name;
  }

  if (expression.type === 'UnaryExpression') {
    if (!isSign(expression.operator)) return;

    const argumentName = referenceNameOf(expression.argument);

    return argumentName === undefined ? undefined : `${expression.operator}${argumentName}`;
  }

  if (expression.type !== 'MemberExpression') {
    return;
  }

  const objectName = referenceNameOf(expression.object);
  const memberName = staticMemberNameOf(expression);

  return objectName === undefined || memberName === undefined
    ? undefined
    : `${objectName}.${memberName}`;
}

// The innermost scope of the chain that binds `name`, shadowing outer bindings and imports.
function findBindingScope(name: string, scope: Scope): Scope | undefined {
  for (let current: Scope | null = scope; current !== null; current = current.parent) {
    if (current.identifiers.has(name)) return current;
  }
  return;
}

// Removes the query of a module ID, like the `?inline` of /src/Button.tsx?inline
function removeQuery(id: string): string {
  const queryIndex = id.indexOf('?');
  return queryIndex === -1 ? id : id.slice(0, queryIndex);
}

// Whether a hook runs in Vite's dev server, which transforms the modules that are requested one by
// one, unlike builds and the bundled mode of the dev server
function isDevServer({ environment }: { environment?: Vite.Environment }): boolean {
  return environment?.mode === 'dev' && !environment.config.isBundled;
}

// Whether `name` is bound to ecij's `css` in `scope`, which a local binding of the same name shadows
function isCssTag(name: string, scope: Scope): boolean {
  const binding = findBindingScope(name, scope)?.identifiers.get(name);

  return (
    binding?.type === 'ImportBinding' && binding.source === 'ecij' && binding.imported === 'css'
  );
}

// State of the program that `SCOPE_VISITOR` is visiting, see `visitProgram`
let currentScope: Scope;
let cssTagCandidates: Map<TaggedTemplateExpression, CssTagCandidate>;
// Function bodies are function scopes of their own, see `BlockStatement`
const functionBodies = new Set<BlockStatement>();
// The switch scope is entered with the first case, see `SwitchStatement`
const firstSwitchCases = new Set<SwitchCase>();
// Kinds of the `VariableDeclaration`s being visited, innermost last. An
// initializer can itself contain declarations, like a function body, so a
// single slot would be clobbered before the next declarator is visited.
const variableDeclarationKinds: string[] = [];

function addCssTagCandidate(node: TaggedTemplateExpression, name?: string) {
  cssTagCandidates.set(node, { name, scope: currentScope });
}

function pushScope(isFunctionScope = false) {
  currentScope = { identifiers: new Map(), parent: currentScope, isFunctionScope };
}

function findFunctionScope(): Scope {
  let scope = currentScope;
  while (!scope.isFunctionScope) {
    scope = scope.parent!;
  }
  return scope;
}

function popScope() {
  currentScope = currentScope.parent!;
}

// Recursively extract all binding identifiers from a pattern and record them
// as unknown values in the current scope (for shadowing).
function recordBindingPattern(pattern: BindingPattern, scope = currentScope) {
  switch (pattern.type) {
    case 'Identifier':
      scope.identifiers.set(pattern.name, undefined);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          recordBindingPattern(prop.argument, scope);
        } else {
          recordBindingPattern(prop.value, scope);
        }
      }
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element === null) continue;
        if (element.type === 'RestElement') {
          recordBindingPattern(element.argument, scope);
        } else {
          recordBindingPattern(element, scope);
        }
      }
      break;
    case 'AssignmentPattern':
      recordBindingPattern(pattern.left, scope);
      break;
  }
}

function recordParams(params: ParamPattern[]) {
  for (const param of params) {
    if (param.type === 'TSParameterProperty') {
      recordBindingPattern(param.parameter);
    } else if (param.type === 'RestElement') {
      // Rest parameter: function foo(...args)
      recordBindingPattern(param.argument);
    } else {
      // FormalParameter extends BindingPattern
      recordBindingPattern(param);
    }
  }
}

// Visit the AST to record the bindings of each scope and the tagged templates
const SCOPE_VISITOR = new Visitor({
  BlockStatement(node) {
    // A function body is where its `var` declarations hoist to. Parameter
    // defaults are evaluated in the enclosing parameter scope and cannot
    // see the body's declarations. Visited bodies are removed, so that the
    // set does not keep the nodes of past visits.
    pushScope(functionBodies.delete(node));
  },
  'BlockStatement:exit': popScope,

  // Functions: a scope for the parameters; the body block is a function
  // scope of its own (see `BlockStatement`), so `var` declarations hoist
  // into the body and parameter defaults cannot see the body's declarations.
  // FunctionDeclaration names are bound in the containing scope (before pushScope).
  FunctionDeclaration(node) {
    if (node.id !== null) {
      currentScope.identifiers.set(node.id.name, undefined);
    }
    pushScope(true);
    recordParams(node.params);
    if (node.body?.type === 'BlockStatement') {
      functionBodies.add(node.body);
    }
  },
  'FunctionDeclaration:exit': popScope,

  // FunctionExpression names are only visible inside the function body (for recursion).
  // Methods, getters, setters, and constructors are function expressions too.
  FunctionExpression(node) {
    pushScope(true);
    if (node.id !== null) {
      currentScope.identifiers.set(node.id.name, undefined);
    }
    recordParams(node.params);
    if (node.body?.type === 'BlockStatement') {
      functionBodies.add(node.body);
    }
  },
  'FunctionExpression:exit': popScope,

  ArrowFunctionExpression(node) {
    pushScope(true);
    recordParams(node.params);
    if (node.body.type === 'BlockStatement') {
      functionBodies.add(node.body);
    }
  },
  'ArrowFunctionExpression:exit': popScope,

  // Loops: a scope for the head's declarations; the body block keeps its
  // own nested scope (a body-level declaration may shadow a loop variable).
  ForStatement() {
    pushScope();
  },
  'ForStatement:exit': popScope,

  ForInStatement() {
    pushScope();
  },
  'ForInStatement:exit': popScope,

  ForOfStatement() {
    pushScope();
  },
  'ForOfStatement:exit': popScope,

  // Switch statements: a scope for case-level declarations, entered with
  // the first case so the discriminant is visited in the enclosing scope.
  SwitchStatement(node) {
    if (node.cases.length !== 0) {
      firstSwitchCases.add(node.cases[0]!);
    }
  },
  SwitchCase(node) {
    // Removed when visited, like function bodies
    if (firstSwitchCases.delete(node)) {
      pushScope();
    }
  },
  'SwitchStatement:exit'(node) {
    if (node.cases.length !== 0) {
      popScope();
    }
  },

  // Catch clauses: a scope for the parameter; the body block keeps its own
  // nested scope, like loop bodies.
  CatchClause(node) {
    pushScope();
    if (node.param !== null) {
      recordBindingPattern(node.param);
    }
  },
  'CatchClause:exit': popScope,

  // Class declaration names are bound in the containing scope (like function declarations).
  ClassDeclaration(node) {
    if (node.id !== null) {
      currentScope.identifiers.set(node.id.name, undefined);
    }
  },

  // Class expression names are only visible inside the class body (like FunctionExpression).
  ClassExpression(node) {
    pushScope();
    if (node.id !== null) {
      currentScope.identifiers.set(node.id.name, undefined);
    }
  },
  'ClassExpression:exit': popScope,

  // Static blocks have their own scope (type is "StaticBlock", not "BlockStatement").
  // They are function-scoped for `var` declarations.
  StaticBlock() {
    pushScope(true);
  },
  'StaticBlock:exit': popScope,

  // TypeScript enums bind their name in the containing scope, like classes, to an object whose
  // members are not resolved. Only plain Rolldown builds hand raw TypeScript over.
  TSEnumDeclaration(node) {
    currentScope.identifiers.set(node.id.name, undefined);
  },

  // TypeScript namespaces are not supported, but they get a scope of their own, so that their
  // declarations cannot override the module's bindings, ecij's `css` included. `TSModuleBlock` is
  // also the body of `declare module` and `declare global` blocks. A namespace compiles to a
  // function, so it is function-scoped for `var` declarations.
  TSModuleBlock() {
    pushScope(true);
  },
  'TSModuleBlock:exit': popScope,

  VariableDeclaration(node) {
    variableDeclarationKinds.push(node.kind);
  },
  'VariableDeclaration:exit'() {
    variableDeclarationKinds.pop();
  },

  VariableDeclarator(node) {
    // `var` declarations are function-scoped; `let`/`const` are block-scoped
    const targetScope =
      variableDeclarationKinds.at(-1) === 'var' ? findFunctionScope() : currentScope;

    if (node.id.type !== 'Identifier') {
      // Destructuring pattern: record all binding identifiers for shadowing
      recordBindingPattern(node.id, targetScope);
      return;
    }

    const localName = node.id.name;
    // Unwrapped, so that a binding of a wrapped template takes its class name
    const init = node.init === null ? undefined : unwrap(node.init);
    // Only a `const` has a static value: a `let`/`var` may be reassigned,
    // and a `var` is `undefined` until its declaration has run.
    const isConst = variableDeclarationKinds.at(-1) === 'const';

    // Record the initializer of a `const`, resolved on demand, or an unknown
    // value: either way, the binding shadows outer variables
    targetScope.identifiers.set(localName, isConst ? init : undefined);

    if (init?.type === 'TaggedTemplateExpression') {
      addCssTagCandidate(init, localName);
    }
  },

  TaggedTemplateExpression(node) {
    // Declarators add their templates first, with the variable name
    if (!cssTagCandidates.has(node)) {
      // No variable name for inline expressions
      addCssTagCandidate(node);
    }
  },
});

/**
 * Populates the scopes of a program from its module-level scope, and returns its tagged templates
 * in source order, keyed by template. Whether a tag is ecij's `css` can only be decided once every
 * scope is fully populated: `let`/`const`/`class` declarations are hoisted to the top of their
 * block (TDZ) and `var`/function declarations to their function scope, so a binding declared
 * *after* the template still shadows the import at the template's position.
 *
 * A visit is synchronous, so a single visitor and its state serve every parse. A visitor per parse
 * would create its callbacks and compile them every time, and `Visitor` keeps the callbacks of
 * every instance alive, along with everything they reference:
 * https://github.com/oxc-project/oxc/issues/25510
 */
function visitProgram(
  program: Program,
  rootScope: Scope,
): Map<TaggedTemplateExpression, CssTagCandidate> {
  currentScope = rootScope;
  cssTagCandidates = new Map();
  SCOPE_VISITOR.visit(program);
  return cssTagCandidates;
}

/**
 * Creates the plugin that extracts `css` tagged template literals into separate CSS files.
 *
 * The extracted CSS is emitted as virtual modules imported for their side effects, leaving
 * Rolldown, Vite, and any CSS plugins to process and bundle it.
 *
 * @param configuration Overrides for the file filters and the generated class name prefix.
 * @returns The Rolldown/Vite plugin.
 * @example
 * <caption>vite.config.ts</caption>
 * ```ts
 * import { defineConfig } from 'vite';
 * import { ecij } from 'ecij/plugin';
 *
 * export default defineConfig({
 *   plugins: [ecij()],
 * });
 * ```
 * @see [ecij documentation](https://github.com/nstepien/ecij#readme)
 */
export function ecij(configuration?: Configuration | null): Plugin {
  const include = configuration?.include ?? JS_TS_FILE_REGEX;
  const exclude = configuration?.exclude ?? [NODE_MODULES_REGEX, D_TS_FILE_REGEX];
  const classPrefix = configuration?.classPrefix ?? 'css-';

  /**
   * The parse of each module, of its transformed code or of the file read from disk, cached as
   * soon as it is requested.
   *
   * Key: module ID, Value: parse of the module
   */
  const parsedFileInfoCache = new Map<string, MaybePromise<ParsedFileInfo | undefined>>();

  /** IDs of the imported modules that have no file to read their values from in Vite's dev server. */
  const modulesWithoutFile = new Set<string>();

  /**
   * Generated CSS module IDs for each source file, imported ahead of the stylesheet of any
   * module that interpolates its class names, to preserve the cascade order.
   *
   * Key: module ID, Value: CSS module ID
   */
  const stylesheetImportPerFile = new Map<string, string>();

  /**
   * IDs of the modules whose stylesheets changed with an edit in Vite's dev server. A transform that
   * started before the edit can still be running, and finish last, so their stylesheets are no
   * longer registered in `stylesheetImportPerFile`, which only orders the CSS.
   */
  const editedModules = new Set<string>();

  /**
   * Extracted CSS content per source file.
   *
   * Key: virtual module ID, Value: CSS content
   */
  const extractedCssPerFile = new Map<string, string>();

  /**
   * The modules whose CSS interpolates values exported by each module.
   *
   * Key: module ID, Value: IDs of the modules interpolating its values, without their queries
   */
  const dependentsPerFile = new Map<string, Set<string>>();

  /**
   * The modules that the running transforms of each module are waiting for through `this.load()`.
   * A transform resolves one value at a time, so it waits for one module at most, but concurrent
   * builds can each transform the module.
   *
   * Key: module ID, Value: IDs of the awaited modules, one per waiting transform
   */
  const pendingLoads = new Map<string, string[]>();

  /**
   * Number of running builds. Concurrent builds can share the plugin, like those of the formats of
   * a tsdown config.
   */
  let runningBuilds = 0;

  /**
   * Whether the transform of `moduleId` is waiting for `targetId`, directly or through the
   * transforms it is waiting for.
   */
  function isWaitingFor(moduleId: string, targetId: string): boolean {
    if (moduleId === targetId) {
      return true;
    }

    // Follow each module once, as concurrent builds can wait for the same ones. The waits never
    // form a cycle, as the ones that would close it are not added.
    return new Set(pendingLoads.get(moduleId))
      .values()
      .some((awaitedId) => isWaitingFor(awaitedId, targetId));
  }

  /**
   * Parses the code of a file and extracts all relevant information in a single pass.
   */
  function parseFile(filePath: string, code: string, moduleType?: string): ParsedFileInfo {
    const lang = parseLangOf(filePath, moduleType);
    const parseResult = parseSync(filePath, code, lang === undefined ? undefined : { lang });
    const { program } = parseResult;
    // The parser recovers from some errors, and leaves the program empty for the others
    const error = program.body.length === 0 ? parseResult.errors[0] : undefined;
    // Scope tracking: root scope for imports and module-level declarations
    const rootScope: Scope = { identifiers: new Map(), parent: null, isFunctionScope: true };
    const exportedLocalNames = new Map<string, string>();
    const exportStarSources: string[] = [];
    // Names of the type aliases, interfaces, and type-only imports, which do not exist at runtime
    const typeNames = new Set<string>();
    // Names of the namespaces, which exist at runtime, but which the module-level scope leaves out
    const namespaceNames = new Set<string>();
    // Imports must follow the directive prologue (`'use client'`), or its directives would become
    // plain expressions, so the stylesheet imports are injected where the first other statement
    // starts
    const importInsertionPosition =
      program.body.find(
        (statement) => !(statement.type === 'ExpressionStatement' && statement.directive != null),
      )?.start ?? program.end;

    // Collect the imports and exports from the top-level statements. The parse result's module
    // record lists them too, but converting it to JS objects takes longer than this loop, and
    // `SCOPE_VISITOR` would also visit the declarations nested in TypeScript namespaces.
    for (const statement of program.body) {
      // Type aliases, interfaces, and namespaces, exported or not
      const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

      if (node?.type === 'TSTypeAliasDeclaration' || node?.type === 'TSInterfaceDeclaration') {
        typeNames.add(node.id.name);
      } else if (
        node?.type === 'TSModuleDeclaration' &&
        node.id.type === 'Identifier' &&
        !node.declare
      ) {
        namespaceNames.add(node.id.name);
      }

      if (statement.type === 'ImportDeclaration') {
        const source = statement.source.value;

        for (const specifier of statement.specifiers) {
          // Type-only imports, like `import type { x }` or `import { type x }`, bind no value
          if (
            statement.importKind === 'type' ||
            (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')
          ) {
            typeNames.add(specifier.local.name);
            continue;
          }

          rootScope.identifiers.set(
            specifier.local.name,
            specifier.type === 'ImportNamespaceSpecifier'
              ? { type: 'NamespaceImport', source }
              : {
                  type: 'ImportBinding',
                  source,
                  imported:
                    specifier.type === 'ImportSpecifier' ? nameOf(specifier.imported) : 'default',
                },
          );
        }
      } else if (statement.type === 'ExportNamedDeclaration') {
        // Type-only exports, like `export type { x }`, types, or `declare` declarations, do not
        // exist at runtime
        if (statement.exportKind === 'type') continue;

        const { source } = statement;

        for (const specifier of statement.specifiers) {
          // Nor do the type-only specifiers of other exports, like `export { type x }`
          if (specifier.exportKind === 'type') continue;

          const exportedName = nameOf(specifier.exported);

          if (source === null) {
            exportedLocalNames.set(exportedName, nameOf(specifier.local));
            continue;
          }

          // `export { x as y } from` binds no local name, so the import is bound to `{ y }`, which
          // no identifier can be, like the `*default*` of `export default`. It leaves out `x`, as
          // string names could make two `{ x as y }` the same, while `y` is unique in the module.
          const localName = `{ ${exportedName} }`;

          rootScope.identifiers.set(localName, {
            type: 'ImportBinding',
            source: source.value,
            imported: nameOf(specifier.local),
          });
          exportedLocalNames.set(exportedName, localName);
        }

        // Record every exported declaration, even those without a static value, like functions or
        // destructured variables, as the names that a module exports itself are never taken from
        // the modules of its `export *`
        const { declaration } = statement;

        if (declaration?.type === 'VariableDeclaration') {
          const declaredScope: Scope = {
            identifiers: new Map(),
            parent: null,
            isFunctionScope: true,
          };

          for (const { id } of declaration.declarations) {
            recordBindingPattern(id, declaredScope);
          }

          for (const name of declaredScope.identifiers.keys()) {
            exportedLocalNames.set(name, name);
          }
        } else if (declaration?.id?.type === 'Identifier') {
          exportedLocalNames.set(declaration.id.name, declaration.id.name);
        }
      } else if (statement.type === 'ExportDefaultDeclaration') {
        // Bind the exported value, unless it is a TypeScript interface, which has none
        if (statement.declaration.type !== 'TSInterfaceDeclaration') {
          rootScope.identifiers.set(DEFAULT_EXPORT_LOCAL_NAME, unwrap(statement.declaration));
          exportedLocalNames.set('default', DEFAULT_EXPORT_LOCAL_NAME);
        }
      } else if (statement.type === 'ExportAllDeclaration') {
        // Type-only re-exports, like `export type * from`, do not exist at runtime either
        if (statement.exportKind === 'type') continue;

        if (statement.exported === null) {
          exportStarSources.push(statement.source.value);
          continue;
        }

        // `export * as ns from` binds no local name, so the namespace is bound to `* as ns`, which
        // no identifier can be, like the `*default*` of `export default`
        const exportedName = nameOf(statement.exported);
        const localName = `* as ${exportedName}`;

        rootScope.identifiers.set(localName, {
          type: 'NamespaceImport',
          source: statement.source.value,
        });
        exportedLocalNames.set(exportedName, localName);
      }
    }

    const cssTagCandidates = visitProgram(program, rootScope);

    // TypeScript erases `export { x }` when `x` is only a type, so that the modules of `export *`
    // can export a value by that name. Whether a value shares its name with a type, like a `const`
    // and a type alias, or a namespace and an interface, is only known once the module-level scope
    // is populated.
    for (const [exportedName, localName] of exportedLocalNames) {
      if (
        typeNames.has(localName) &&
        !rootScope.identifiers.has(localName) &&
        !namespaceNames.has(localName)
      ) {
        exportedLocalNames.delete(exportedName);
      }
    }

    // Convert absolute path to project-relative path and normalize to Unix format
    // to ensure consistent hashes across different build environments (Windows/Unix)
    const relativePath = relative(PROJECT_ROOT, filePath).replaceAll('\\', '/');
    const declarations = new Map<TaggedTemplateExpression, Declaration>();

    // Every scope is populated now, so tag shadowing can be decided
    for (const [node, { name, scope }] of cssTagCandidates) {
      // Skip other tags, including local bindings shadowing the imported one
      if (node.tag.type !== 'Identifier' || !isCssTag(node.tag.name, scope)) {
        continue;
      }

      const index = declarations.size;

      // Create a hash from the relative file path, index,
      // and name for consistency across builds.
      // The index is always used to avoid collisions with other templates
      // with the same name, or lack thereof, in the same file.
      const hash = hashText(`${relativePath}:${index}:${name}`);

      const className = `${classPrefix}${hash}`;

      declarations.set(node, { className, scope });
    }

    return {
      filePath,
      declarations,
      exportedLocalNames,
      exportStarSources,
      rootScope,
      importInsertionPosition,
      syntaxError: error && { message: error.message, position: error.labels[0]?.start },
    };
  }

  /**
   * The parse of a module that values are imported from, cached or read from disk, unless it has
   * no file. The parse of the file is cached while it is pending: the transforms of the modules
   * importing it run concurrently, so they would otherwise all miss the cache, and each read and
   * parse the file.
   */
  function loadParsedFile(
    context: TransformPluginContext,
    filePath: string,
  ): MaybePromise<ParsedFileInfo | undefined> {
    let parsedInfo = parsedFileInfoCache.get(filePath);

    if (parsedInfo === undefined) {
      parsedInfo = readParsedFile(context, filePath);
      parsedFileInfoCache.set(filePath, parsedInfo);
    }

    return parsedInfo;
  }

  async function readParsedFile(
    context: TransformPluginContext,
    filePath: string,
  ): Promise<ParsedFileInfo | undefined> {
    let code;

    try {
      code = await context.fs.readFile(filePath, { encoding: 'utf8' });
    } catch {
      // The values of modules without a file, like virtual modules, are unknown, unless their
      // transform cached their parse, as they import from ecij. Their code is not parsed instead,
      // as Vite's dev server does not provide it, and they would only resolve in builds.
      return;
    }

    return parseFile(filePath, code);
  }

  /**
   * Extracts CSS from template literals in the source code using AST parsing.
   *
   * Supports interpolations of strings and numbers, both local and imported.
   *
   * `moduleId` identifies the transform in `pendingLoads`, while `filePath`, the module ID without
   * its query, identifies the file that its dependents are updated with, and the parse of the
   * module when its ID has no query.
   */
  async function extractCssFromCode(
    context: TransformPluginContext,
    code: string,
    moduleId: string,
    filePath: string,
    meta: TransformExtraOptions,
  ): Promise<{
    magicString: RolldownMagicString | null;
    importInsertionPosition: number;
    cssContent: string;
    stylesheetDependencies: Set<string>;
  }> {
    // Parse the code being transformed, as other plugins may have changed it since it was read
    // from disk, and share the parse with the transforms that interpolate the values of its file,
    // unless its ID has a query: the code of such a module can differ from that of its file, like
    // when a plugin loads it, and its own values are unknown.
    const parsedInfo = parseFile(filePath, code, meta.moduleType);

    // Vite's dev server can still be transforming the previous code of an edited file, so there the
    // values of a file are only read from disk
    if (moduleId === filePath && (!isDevServer(context) || modulesWithoutFile.has(filePath))) {
      parsedFileInfoCache.set(filePath, parsedInfo);
    }
    const { declarations, importInsertionPosition, syntaxError } = parsedInfo;

    // The bundler reports the error too, unless a later plugin compiles the syntax
    if (syntaxError !== undefined) {
      context.warn(
        {
          code: 'SYNTAX_ERROR',
          message: `skipped CSS extraction — could not parse the module: ${syntaxError.message}`,
        },
        syntaxError.position,
      );
    }

    // Created with the first extraction, so files without any are returned untouched
    let magicString: RolldownMagicString | null = null;
    // CSS module content, in the source order of the declarations
    let cssContent = '';
    const stylesheetDependencies = new Set<string>();

    // Values of the `const` and imported bindings resolved so far, unknown ones included, keyed by
    // initializer or import. A binding is cached as unknown while it is resolved, so that a cycle
    // stays unknown, and its value replaces it once resolved: a cached promise would make a cycle
    // wait for itself. The cache is not shared with other transforms, as values read through
    // imports can change in between.
    const bindingValues = new Map<
      Expression | ImportBinding | NamespaceImport,
      StaticValue | undefined
    >();

    // The modules that interpolated values are imported from, keyed by importer and import
    // source, so that each one is resolved, loaded, and parsed once per transform
    const importedModules = new Map<string, ReturnType<typeof resolveImportedModule>>();

    function loadImportedModule(source: string, importer: string) {
      const key = `${importer}\0${source}`;
      let importedModule = importedModules.get(key);

      if (importedModule === undefined) {
        importedModule = resolveImportedModule(source, importer);
        importedModules.set(key, importedModule);
      }

      return importedModule;
    }

    async function resolveImportedModule(source: string, importer: string) {
      // Resolve the import path relative to the importer
      const resolvedId = await context.resolve(source, importer);
      // External modules are not part of the build, so their exports are only known at runtime
      if (resolvedId == null || resolvedId.external) return;

      const { id } = resolvedId;

      // The code of a module whose ID has a query can differ from that of its file, so its values
      // are unknown. Waiting for it could also never finish: Vite's dev server gives queries to the
      // npm packages it pre-bundles, and only loads them once all the transforms are done.
      if (id.includes('?')) return;

      // Record the dependency so that editing the imported module updates the transformed one
      let dependents = dependentsPerFile.get(id);

      if (dependents === undefined) {
        dependents = new Set();
        dependentsPerFile.set(id, dependents);
      }

      dependents.add(filePath);

      // Vite's dev server does not transform a module loaded with `this.load()`, unless a plugin
      // loads its code, and then it does so every time. It also adds the module to its graph under
      // a URL that browsers do not request. So only the modules without a file are loaded there,
      // for their transform to cache their parse. It does so before it waits for other modules, so
      // modules that interpolate each other's class names do not wait for each other.
      if (isDevServer(context)) {
        const parsedInfo = await loadParsedFile(context, id);
        if (parsedInfo !== undefined) return parsedInfo;

        modulesWithoutFile.add(id);
        await context.load(resolvedId);
        return loadParsedFile(context, id);
      }

      // Wait for the imported module's transform, which registers the stylesheet that
      // `resolveMember` imports. Loading a module whose transform waits for this one would never
      // finish, which happens when modules interpolate each other's class names. Its stylesheet is
      // then not registered yet, but values come from the module's parse either way.
      if (!isWaitingFor(id, moduleId)) {
        let awaitedIds = pendingLoads.get(moduleId);

        if (awaitedIds === undefined) {
          awaitedIds = [];
          pendingLoads.set(moduleId, awaitedIds);
        }

        awaitedIds.push(id);

        try {
          await context.load(resolvedId);
        } finally {
          // Keep what the module's transforms in concurrent builds are waiting for
          awaitedIds.splice(awaitedIds.indexOf(id), 1);

          if (awaitedIds.length === 0) {
            pendingLoads.delete(moduleId);
          }
        }
      }

      return loadParsedFile(context, id);
    }

    // Statically evaluates an expression of a file, like an interpolation or the initializer of a
    // `const`, to its value: a string, number, or big integer literal, a template literal of such
    // values, an identifier bound to any of these values, to a class name, or to the namespace of
    // a module, in the file or imported, a member of such a namespace (`ns.x`), any of these
    // numbers, signed (`-5`, `-gap`, `+ns.x`), or any of these expressions wrapped in parentheses
    // or type assertions (`(gap as number)!`). The value is only returned as a promise when it is
    // read through an import or a member.
    function resolveValue(
      expression: Expression,
      scope: Scope,
      fileInfo: ParsedFileInfo,
    ): MaybePromise<StaticValue | undefined> {
      if (isTransparent(expression)) {
        return resolveValue(expression.expression, scope, fileInfo);
      }

      if (expression.type === 'Literal') {
        const { value } = expression;

        // Booleans and `null` are not resolved: JS interpolates them as their names, while
        // CSS-in-JS libraries like Emotion and styled-components drop `false` and `null`
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
          return value;
        }
        return;
      }

      if (expression.type === 'TemplateLiteral') {
        return resolveTemplateLiteral(expression, scope, fileInfo, []);
      }

      if (expression.type === 'UnaryExpression') {
        const { operator } = expression;
        if (!isSign(operator)) return;

        const value = resolveValue(expression.argument, scope, fileInfo);

        return value instanceof Promise
          ? value.then((resolvedValue) => signedValueOf(operator, resolvedValue))
          : signedValueOf(operator, value);
      }

      if (expression.type === 'MemberExpression') {
        const name = staticMemberNameOf(expression);
        if (name === undefined) return;

        return resolveMember(resolveValue(expression.object, scope, fileInfo), name);
      }

      if (expression.type !== 'Identifier') {
        return;
      }

      // Walk up the scope chain to find the identifier, imports included
      const bindingScope = findBindingScope(expression.name, scope);

      if (bindingScope === undefined) {
        return;
      }

      return resolveBinding(expression.name, bindingScope, fileInfo);
    }

    // Resolves the interpolations of a template literal that follow its resolved `values`, one at a
    // time: a binding is cached as unknown while it resolves, so an interpolation resolved while
    // another one is pending would take a binding they share as unknown, like in a cycle. It also
    // keeps each transform waiting for one module at most, as `pendingLoads` expects.
    function resolveTemplateLiteral(
      expression: TemplateLiteral,
      scope: Scope,
      fileInfo: ParsedFileInfo,
      values: Array<StaticValue | undefined>,
    ): MaybePromise<string | undefined> {
      const { quasis, expressions } = expression;

      while (values.length < expressions.length) {
        const value = resolveValue(expressions[values.length]!, scope, fileInfo);

        if (value instanceof Promise) {
          return value.then((resolvedValue) => {
            values.push(resolvedValue);
            return resolveTemplateLiteral(expression, scope, fileInfo, values);
          });
        }

        values.push(value);
      }

      return templateValueOf(quasis, values);
    }

    // Resolves the binding `name` declared in `scope`: a `const` takes the class name of its css``
    // template or the value of its initializer, a namespace import the namespace of its module,
    // and another import the value that its module exports. Other bindings have unknown values
    // (like function params), which stops the lookup and signals "can't resolve". It is not
    // async, as returning every binding as a promise measurably slows down builds with many named
    // imports.
    function resolveBinding(
      name: string,
      scope: Scope,
      fileInfo: ParsedFileInfo,
    ): MaybePromise<StaticValue | undefined> {
      const binding = scope.identifiers.get(name);

      if (binding === undefined) {
        return;
      }

      if (binding.type === 'TaggedTemplateExpression') {
        // Templates whose tag is not ecij's `css` have no class name
        return fileInfo.declarations.get(binding)?.className;
      }

      if (bindingValues.has(binding)) {
        return bindingValues.get(binding);
      }

      bindingValues.set(binding, undefined);

      const value =
        binding.type === 'ImportBinding'
          ? resolveMember(loadImportedModule(binding.source, fileInfo.filePath), binding.imported)
          : binding.type === 'NamespaceImport'
            ? loadImportedModule(binding.source, fileInfo.filePath)
            : resolveValue(binding, scope, fileInfo);

      if (value instanceof Promise) {
        return value.then((resolvedValue) => {
          bindingValues.set(binding, resolvedValue);
          return resolvedValue;
        });
      }

      bindingValues.set(binding, value);
      return value;
    }

    // Resolves the member `name` of a value, which only the namespaces of modules have: the value
    // of the binding that the module exports by that name, which can itself be an import, or that
    // the modules of its `export *` export. It is async, as returning members without a promise
    // once their namespace is resolved is not measurably faster.
    async function resolveMember(
      object: MaybePromise<StaticValue | undefined>,
      name: string,
    ): Promise<StaticValue | undefined> {
      const namespace = await object;
      if (typeof namespace !== 'object') return;

      let fileInfo = namespace;
      let localName = namespace.exportedLocalNames.get(name);

      // Look for the names that the module does not export itself in the modules of its `export *`.
      // The others are resolved through the module's bindings, which is faster.
      if (localName === undefined) {
        const resolvedExport = await resolveExport(namespace, name, new Set());
        if (resolvedExport == null) return;

        // A namespace has no local name
        if (resolvedExport.localName === undefined) return resolvedExport.fileInfo;

        fileInfo = resolvedExport.fileInfo;
        localName = resolvedExport.localName;
      }

      const value = await resolveBinding(localName, fileInfo.rootScope, fileInfo);

      // Import the stylesheet of the module that declares the binding ahead of this module's own
      // when the value is a string, as it may be one of its class names
      if (typeof value === 'string') {
        const stylesheetImport = stylesheetImportPerFile.get(fileInfo.filePath);

        if (stylesheetImport !== undefined) {
          stylesheetDependencies.add(stylesheetImport);
        }
      }

      return value;
    }

    // Resolves the export `name` of a module to the binding it leads to, like the spec's
    // ResolveExport: `null` if the module does not export that name, or `undefined` if the binding
    // cannot be known, as a module cannot be loaded, or is ambiguous, as the modules of
    // `export *` export different bindings by that name. Like Rolldown, a namespace is one binding
    // however it is re-exported. The names already followed are skipped, which ends cycles.
    async function resolveExport(
      fileInfo: ParsedFileInfo,
      name: string,
      resolveSet: Set<string>,
    ): Promise<ResolvedExport | null | undefined> {
      const key = `${fileInfo.filePath}\0${name}`;
      if (resolveSet.has(key)) return null;
      resolveSet.add(key);

      const localName = fileInfo.exportedLocalNames.get(name);

      if (localName !== undefined) {
        const binding = fileInfo.rootScope.identifiers.get(localName);

        if (binding?.type !== 'ImportBinding' && binding?.type !== 'NamespaceImport') {
          return { fileInfo, localName };
        }

        const importedModule = await loadImportedModule(binding.source, fileInfo.filePath);
        if (importedModule === undefined) return;

        return binding.type === 'ImportBinding'
          ? resolveExport(importedModule, binding.imported, resolveSet)
          : { fileInfo: importedModule, localName: undefined };
      }

      // `export *` does not export `default`
      if (name === 'default') return null;

      let resolvedExport: ResolvedExport | null = null;

      for (const source of fileInfo.exportStarSources) {
        const starModule = await loadImportedModule(source, fileInfo.filePath);
        // Like bundlers, leave the names that only modules outside the build may export to runtime
        if (starModule === undefined) continue;

        const starExport = await resolveExport(starModule, name, resolveSet);
        if (starExport === null) continue;

        // Stop at a binding that is unknown or differs from another module's. Bindings are compared
        // by module ID, as the cached parse of a module can be replaced while the search awaits.
        if (
          starExport === undefined ||
          (resolvedExport !== null &&
            (starExport.fileInfo.filePath !== resolvedExport.fileInfo.filePath ||
              starExport.localName !== resolvedExport.localName))
        ) {
          return;
        }

        resolvedExport = starExport;
      }

      return resolvedExport;
    }

    // Build the CSS of each template, resolving its interpolations
    for (const [node, { className, scope }] of declarations) {
      const { quasis, expressions } = node.quasi;

      let templateCss = '';
      let allResolved = true;

      for (let i = 0; i < quasis.length; i++) {
        templateCss += quasis[i]!.value.raw;

        if (i < expressions.length) {
          const expression = expressions[i]!;

          const resolvedValue = await resolveValue(expression, scope, parsedInfo);

          if (!isInterpolable(resolvedValue)) {
            const name = referenceNameOf(expression);

            if (name !== undefined) {
              // Cannot resolve — skip this entire css`` block
              context.warn(
                {
                  code: 'UNRESOLVED_INTERPOLATION',
                  message: `skipped CSS extraction — could not resolve "${name}" to a static string or number`,
                },
                expression.start,
              );
            } else {
              // Complex expression — skip this entire css`` block
              context.warn(
                {
                  code: 'COMPLEX_INTERPOLATION',
                  message:
                    'skipped CSS extraction — interpolation is not a static string, number, or identifier',
                },
                expression.start,
              );
            }

            allResolved = false;
            break;
          }

          templateCss += String(resolvedValue);
        }
      }

      // Only extract the template if all its interpolations were resolved
      if (!allResolved) {
        continue;
      }

      // Apply replacements through a magic string,
      // so an accurate sourcemap can be generated for the edits
      magicString ??= meta.magicString ?? new RolldownMagicString(code);

      // `optimization.inlineConst` inlines the class name into the modules that import it, which
      // can leave a `sideEffects: false` module without a used export. Rolldown 1.5 still keeps
      // its stylesheet import then, older versions drop it (see the inlineConst tests).
      magicString.overwrite(node.start, node.end, JSON.stringify(className));

      templateCss = templateCss.trim();

      if (templateCss !== '') {
        if (cssContent !== '') {
          cssContent += '\n\n';
        }

        cssContent += `.${className} {\n  ${templateCss}\n}`;
      }
    }

    return {
      magicString,
      importInsertionPosition,
      cssContent,
      stylesheetDependencies,
    };
  }

  // Rolldown's plugin type does not include the hooks of Vite and Vitest, which Rolldown ignores
  const plugin: Plugin & Pick<Vite.Plugin, 'hotUpdate' | 'configureVitest'> = {
    name: 'ecij',

    // Both hooks run before those of the other plugins, as one that throws keeps the following ones
    // from running, which would leave the count off
    buildStart: {
      order: 'pre',
      handler() {
        runningBuilds++;
      },
    },

    buildEnd: {
      order: 'pre',
      handler() {
        // A Vite dev server that closes before it listens only calls `buildEnd`
        runningBuilds = Math.max(0, runningBuilds - 1);

        // Concurrent builds still need the stylesheets they have not loaded yet
        if (runningBuilds > 0) return;

        // Clear caches between builds (`pendingLoads` empties itself as each load settles)
        parsedFileInfoCache.clear();
        modulesWithoutFile.clear();
        stylesheetImportPerFile.clear();
        editedModules.clear();
        extractedCssPerFile.clear();
        dependentsPerFile.clear();
      },
    },

    watchChange(id) {
      // The dev server keeps the caches until it closes. Forget the parse of the edited module
      // and the stylesheets that change with it: its own, and those of the modules that
      // interpolate its values. Keep their CSS, as cached transforms may still import it.
      parsedFileInfoCache.delete(id);
      modulesWithoutFile.delete(id);

      for (const editedId of [id, ...(dependentsPerFile.get(id) ?? [])]) {
        stylesheetImportPerFile.delete(editedId);

        if (isDevServer(this)) {
          editedModules.add(editedId);
        }
      }
    },

    hotUpdate({ type, file, modules }) {
      const updatedFiles = [file];

      // Vite also updates the modules whose imports did not resolve when a file is created, as it
      // can be the one they import. Their exports can change with it, like those of `export *`.
      if (type === 'create') {
        updatedFiles.push(...modules.map((moduleNode) => moduleNode.file!));
      }

      const dependents: string[] = [];

      for (const updatedFile of updatedFiles) {
        dependents.push(...(dependentsPerFile.get(updatedFile) ?? []));
      }

      // Leave the update to Vite when no CSS depends on the edited module
      if (dependents.length === 0) {
        return;
      }

      // Vite reuses the transforms of the modules that import an edited module, only updating
      // their imports. Update the modules that interpolate its values as if they were edited,
      // as they import its stylesheet and their CSS may change, and the modules that interpolate
      // their class names, as they import their stylesheets.
      const updatedModules = new Set(modules);

      for (const dependentId of dependents) {
        for (const id of [dependentId, ...(dependentsPerFile.get(dependentId) ?? [])]) {
          for (const moduleNode of this.environment.moduleGraph.getModulesByFile(id) ?? []) {
            updatedModules.add(moduleNode);
          }
        }
      }

      return [...updatedModules];
    },

    configureVitest({ defineCacheKeyGenerator }) {
      // Vitest's `fsModuleCache` reuses transformed modules across runs without calling
      // `transform`, which registers their stylesheets, and only keys them on their own content,
      // while their CSS can depend on the values they import. Keep the modules that `transform`
      // handles out of it, like its `code` filter.
      defineCacheKeyGenerator(({ sourceCode }) =>
        ECIJ_IMPORT_REGEX.test(sourceCode) ? false : undefined,
      );
    },

    resolveId: {
      filter: { id: STYLESHEET_ID_REGEX },
      handler(id) {
        // Claim the generated stylesheet IDs. They look like file paths but do not exist on
        // disk, so without this they would fail to resolve before `load` ever sees them.
        if (extractedCssPerFile.has(removeQuery(id))) return id;

        // Vite's dev server also requests them by URL, relative to its root, like those that
        // server-rendered pages link to. Keep the query, as it decides how Vite serves the CSS.
        const { environment }: { environment?: Vite.Environment } = this;
        const rootId = `${environment?.config.root}${id}`;
        return extractedCssPerFile.has(removeQuery(rootId)) ? rootId : null;
      },
    },

    load: {
      filter: { id: STYLESHEET_ID_REGEX },
      handler(id) {
        // Return the CSS content for extracted CSS modules
        return extractedCssPerFile.get(removeQuery(id)) ?? null;
      },
    },

    transform: {
      filter: {
        id: {
          include: makeIdFiltersToMatchWithQuery(include),
          exclude: makeIdFiltersToMatchWithQuery(exclude),
        },
        // Skip files that do not import from 'ecij' before the handler is called
        code: ECIJ_IMPORT_REGEX,
      },
      async handler(code, id, meta) {
        const cleanId = removeQuery(id);

        // Extract CSS from the code
        const { magicString, importInsertionPosition, cssContent, stylesheetDependencies } =
          await extractCssFromCode(this, code, id, cleanId, meta);

        if (magicString === null) {
          return null;
        }

        // Avoid outputting empty CSS modules
        if (cssContent !== '') {
          // Generate CSS module ID for this file
          // A hash of the CSS content is created to make HMR work
          // Use the original file path with a .css extension
          // For example, /src/components/Button.tsx -> /src/components/Button.tsx.hash.css
          const hash = hashText(cssContent);
          const cssModuleId = `${cleanId}.${hash}.css`;

          // Store the CSS extractions for this file
          extractedCssPerFile.set(cssModuleId, cssContent);

          if (!editedModules.has(cleanId)) {
            stylesheetImportPerFile.set(id, cssModuleId);
          }

          let importStatements = '';

          // Import the stylesheets of the modules whose class names were interpolated into
          // the CSS above, ahead of this module's own. These statements are inserted above the
          // module's code, so leaving them out would emit this module's CSS before the CSS it
          // references, inverting the cascade.
          for (const id of stylesheetDependencies) {
            importStatements += `import ${JSON.stringify(id)};\n`;
          }

          // Use JSON.stringify to properly escape the module ID,
          // including \ separators on Windows.
          importStatements += `import ${JSON.stringify(cssModuleId)};\n`;

          // Add side-effect/CSS module imports at the top of the file, after any directive
          // prologue
          magicString.appendLeft(importInsertionPosition, importStatements);
        }

        // Rolldown provides a magic string and generates the sourcemap natively. Vite only forwards
        // it in builds, so its dev server goes through the fallback.
        if (meta.magicString) {
          return { code: meta.magicString };
        }

        return {
          code: magicString.toString(),
          map: magicString.generateMap({ hires: 'boundary' }).toString(),
        };
      },
    },
  };

  return plugin;
}

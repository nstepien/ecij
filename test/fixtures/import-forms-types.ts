import type { fontSize } from './imported-literals';
import { type fontWeight } from './imported-literals';

export const themeColor = 'olive';

// A TypeScript interface exported by default has no value
export default interface Theme {
  color: string;
}

// Type-only exports and imports do not exist at runtime
export type { themeColor as typeOnlyColor };
export { type themeColor as typeOnlySpecifierColor };
export type { fontSize as typeOnlyReexport } from './imported-literals';
export type * as typeOnlyNamespace from './imported-literals';
// @ts-expect-error -- TypeScript rejects reading a type-only import as a value
export const typeImportSize = fontSize;
// @ts-expect-error -- TypeScript rejects reading a type-only import as a value
export const typeSpecifierWeight = fontWeight;

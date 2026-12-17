import { css } from 'ecij';

import { color } from './tokens';
// @ts-expect-error -- TypeScript does not resolve module IDs with queries
import { color as redColor } from './tokens.ts?red';

// Loads tokens.ts?red, whose transform parses its own code. The values of modules whose IDs have
// queries are unknown → NOT extracted
export const redClass = css`
  color: ${redColor};
`;

// The values of tokens.ts are those of its file, not those of tokens.ts?red
export const blueClass = css`
  color: ${color};
`;

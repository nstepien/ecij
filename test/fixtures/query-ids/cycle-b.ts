import { css } from 'ecij';

// @ts-expect-error -- TypeScript does not resolve module IDs with queries
import { aValue } from './cycle-a.ts?variant';

export const bValue = 'green';

// The transform of cycle-a.ts?variant waits for this module, so it is not loaded. The values of
// modules whose IDs have queries are unknown → NOT extracted
export const bClass = css`
  color: ${aValue};
`;

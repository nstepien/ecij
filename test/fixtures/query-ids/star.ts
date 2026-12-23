import { css } from 'ecij';

import * as barrel from './barrel';

export const color = 'red';

// The barrel re-exports star.ts?variant, whose transform is the one looking `color` up. The values of
// modules whose IDs have queries are unknown, so they are not loaded → NOT extracted
export const starClass = css`
  color: ${
    // @ts-expect-error -- TypeScript does not resolve the module that the barrel re-exports
    barrel.color
  };
`;

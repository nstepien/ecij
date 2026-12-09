import { css } from 'ecij';

import { bValue } from './cycle-b';

export const aValue = 'blue';

export const cycleClass = css`
  color: ${bValue};
`;

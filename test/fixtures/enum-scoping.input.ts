import { css } from 'ecij';

import * as literals from './imported-literals';

// Unlike Vite, Rolldown hands enums over to ecij. An enum shadows the outer binding of the same
// name, and its members are not resolved → NOT extracted
export function enumClass() {
  // @ts-expect-error -- enums are not erasable syntax
  enum literals {
    fontWeight = 'normal',
  }

  return css`
    font-weight: ${literals.fontWeight};
  `;
}

// The members of the module's namespace import still resolve → extracted
export const moduleClass = css`
  font-weight: ${literals.fontWeight};
`;

import { css } from 'ecij';
// @ts-expect-error -- an external module, which is not installed
import { fromExternal } from 'external-tokens';
// @ts-expect-error -- a virtual module, which has no file
import { icon } from 'virtual:icons';

// The values of external modules, which are not part of the build, are unknown → NOT extracted
export const externalClass = css`
  color: ${fromExternal};
`;

// So are those of modules without a file, like virtual modules → NOT extracted
export const virtualClass = css`
  content: ${icon};
`;

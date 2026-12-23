import { css } from 'ecij';

import { size } from './jsx-helper';

export const buttonClass = css`
  color: red;
  min-height: ${size}px;
`;

export function Button() {
  return <button className={buttonClass} />;
}

import { css } from 'ecij';

import defaultColor, {
  default as namedDefaultColor,
  'string name' as stringName,
  reexportedSize,
  reexportedClass,
  destructured,
  reexported,
  reexportedDefault,
  width,
} from './import-forms-helper';
import * as helper from './import-forms-helper';
import defaultClass from './import-forms-style';
import { themeColor } from './import-forms-types';
import * as types from './import-forms-types';

// Imports and exports can be named by strings
export const stringNameClass = css`
  color: ${stringName};
`;

// Default imports resolve, of values and class names alike
export const defaultImportsClass = css`
  color: ${defaultColor};
  border-color: ${namedDefaultColor};

  &.${defaultClass} {
    color: inherit;
  }
`;

// Exports resolve beside a default export without a value
export const typedModuleClass = css`
  color: ${themeColor};
`;

// Imports exported again resolve in the module they are imported from
export const reexportedImportsClass = css`
  font-size: ${reexportedSize}px;

  &.${reexportedClass} {
    color: navy;
  }
`;

// Re-exports resolve in the module they re-export from, default exports included
export const reexportClass = css`
  font-weight: ${reexported};

  &.${reexportedDefault} {
    color: inherit;
  }
`;

// Members of namespace imports resolve, the default export included
export const namespaceImportClass = css`
  color: ${helper.default};
`;

// Destructured exports do not → NOT extracted
export const destructuredExportClass = css`
  color: ${destructured};
`;

// Nor type-only exports and imports, which do not exist at runtime → NOT extracted
export const typeOnlyExportClass = css`
  color: ${
    // @ts-expect-error -- a type-only export
    types.typeOnlyColor
  };
`;

export const typeOnlySpecifierClass = css`
  color: ${
    // @ts-expect-error -- a type-only export
    types.typeOnlySpecifierColor
  };
`;

export const typeOnlyReexportClass = css`
  font-size: ${
    // @ts-expect-error -- a type-only export
    types.typeOnlyReexport
  }px;
`;

export const typeOnlyNamespaceClass = css`
  font-size: ${
    // @ts-expect-error -- a type-only export
    types.typeOnlyNamespace.fontSize
  }px;
`;

export const typeImportClass = css`
  font-size: ${types.typeImportSize}px;
`;

export const typeSpecifierImportClass = css`
  font-weight: ${types.typeSpecifierWeight};
`;

// Nor `export * from` re-exports → NOT extracted
export const starExportClass = css`
  width: ${width}px;
`;

#!/usr/bin/env node
'use client';
import { css } from 'ecij';

// `#!…` and `'use client'` must stay at the very top of the module, ahead of the stylesheet import
export const prologueClass = css`
  color: red;
`;

import { createContext } from 'react';

/**
 * The heading level a `PageTitle` renders at. `h1` for a page; a page that embeds another
 * whole page provides `h2` around it, so the document keeps the one H1 of rule 439.
 */
export const PageTitleLevelContext = createContext<'h1' | 'h2'>('h1');

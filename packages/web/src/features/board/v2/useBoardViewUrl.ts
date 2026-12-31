import { useState } from 'react';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useViewConfigUrl } from '@/hooks/useViewConfigUrl';
import { parseBoardSort, type BoardSort } from './boardSort';

/**
 * The Board's sort and column switches, held in the URL so a copied link opens the same
 * board (#3886). Defaults are left out.
 */
export function useBoardViewUrl() {
  const [searchParams] = usePageSearchParams();
  const [showWip, setShowWip] = useState(() => searchParams.get('wip') !== '0');
  const [showFields, setShowFields] = useState(() => searchParams.get('fields') !== '0');
  const [sort, setSort] = useState<BoardSort>(() => parseBoardSort(searchParams.get('sort')));
  const [showSpi, setShowSpi] = useState(() => searchParams.get('spi') === '1');
  useViewConfigUrl({
    sort: sort === 'priority' ? null : sort,
    wip: showWip ? null : '0',
    fields: showFields ? null : '0',
    spi: showSpi ? '1' : null,
  });
  return {
    showWip,
    setShowWip,
    showFields,
    setShowFields,
    sort,
    setSort,
    showSpi,
    setShowSpi,
  };
}

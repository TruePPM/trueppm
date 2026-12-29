import { NonHumanTile, type NonHumanTileProps } from '@/components/page2/NonHumanTile';
import type { ResourceKind } from '@/api/types';
import { kindLabel, tileKind } from './resourceKind';

/** The square tile for a non-human resource; nothing for a person, who keeps their avatar. */
export function KindTile({
  kind,
  size,
}: {
  kind: ResourceKind | undefined;
  size?: NonHumanTileProps['size'];
}) {
  const tile = tileKind(kind);
  if (!tile || !kind) return null;
  return <NonHumanTile kind={tile} label={kindLabel(kind)} size={size} />;
}

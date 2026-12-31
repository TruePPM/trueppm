import { NonHumanTile, type NonHumanTileProps } from '@/components/page2/NonHumanTile';
import type { ResourceKind } from '@/api/types';
import { kindLabel, nameWithKind, tileKind } from './resourceKind';

/**
 * The square tile for a non-human resource; nothing for a person, who keeps their avatar.
 * Pass `name` where the resource's name is not printed beside the tile, so the accessible
 * name says who as well as what.
 */
export function KindTile({
  kind,
  name,
  size,
}: {
  kind: ResourceKind | undefined;
  name?: string;
  size?: NonHumanTileProps['size'];
}) {
  const tile = tileKind(kind);
  if (!tile || !kind) return null;
  const label = name ? nameWithKind(name, kind) : kindLabel(kind);
  const mark = <NonHumanTile kind={tile} label={label} size={size} />;
  return name ? <span title={label}>{mark}</span> : mark;
}

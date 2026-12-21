/**
 * Right-pane dispatcher. The URL decides which body renders (decision D8):
 *   ?new=1                     → create form
 *   ?item=BI-003&pull=1        → pull-confirm (only while the item is PROPOSED)
 *   ?item=BI-003               → detail/edit view
 *   (none)                     → empty state
 *
 * All handlers funnel into the controller; navigation away (linked task, add
 * project) uses the router. The pane is always mounted by the layout; only its
 * contents swap.
 */

import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import type { BacklogController } from '../hooks/useBacklogController';
import type { MemberProject } from '../types';
import { BatchPullConfirm } from './BatchPullConfirm';
import { DetailCreate } from './DetailCreate';
import { DetailEmpty } from './DetailEmpty';
import { DetailPullConfirm } from './DetailPullConfirm';
import { DetailView } from './DetailView';

interface DetailPaneProps {
  controller: BacklogController;
}

export function DetailPane({ controller }: DetailPaneProps) {
  const {
    url,
    selectedItem,
    memberProjects,
    canEdit,
    canDelete,
    tagUniverse,
    estimationScale,
    methodology,
  } = controller;
  const navigate = useNavigate();

  const pullActive = url.isPull && selectedItem?.status === 'PROPOSED';

  // Direct-nav to ?pull=1 on a non-PROPOSED item silently drops back to view.
  useEffect(() => {
    if (url.isPull && selectedItem && selectedItem.status !== 'PROPOSED') {
      url.closePull();
    }
  }, [url, selectedItem]);

  if (url.isNew) {
    return (
      <DetailCreate
        tagSuggestions={tagUniverse}
        estimationScale={estimationScale}
        methodology={methodology}
        onCancel={url.closeDetail}
        onCreate={async (input) => {
          const created = await controller.createItem(input);
          url.selectItem(created.id);
        }}
      />
    );
  }

  if (controller.batchPullOpen) {
    return (
      <BatchPullConfirm
        programId={controller.programId}
        items={controller.checkedItems}
        projects={memberProjects}
        onCancel={controller.closeBatchPull}
        onPulled={controller.finishBatchPull}
      />
    );
  }

  if (pullActive && selectedItem) {
    return (
      <DetailPullConfirm
        item={selectedItem}
        projects={memberProjects}
        onCancel={url.closePull}
        onConfirm={(project: MemberProject) => controller.pullItem(selectedItem, project)}
        onAddProject={() => void navigate('../projects')}
      />
    );
  }

  if (selectedItem) {
    return (
      <DetailView
        // Remounts the drawer with a fresh draft on every row switch (#2668 —
        // previously unkeyed, so selecting a different row left the prior
        // item's in-progress draft mounted against the new item's props
        // instead of discarding it, and could silently compute `dirty` off a
        // stale comparison).
        key={selectedItem.id}
        item={selectedItem}
        tagSuggestions={tagUniverse}
        estimationScale={estimationScale}
        methodology={methodology}
        canEdit={canEdit}
        canDelete={canDelete}
        onClose={url.closeDetail}
        onSave={(patch) => controller.updateItem(selectedItem.id, patch)}
        onArchive={() => void controller.archiveItem(selectedItem.id)}
        onRestore={() => void controller.restoreItem(selectedItem.id)}
        onDelete={() => {
          void controller.deleteItem(selectedItem.id);
          url.closeDetail();
        }}
        onSendBack={() =>
          void controller.updateItem(selectedItem.id, { status: 'PROPOSED', pulledTo: undefined })
        }
        onPull={() => url.openPull(selectedItem.id)}
        onOpenLinkedTask={() => {
          // Deep-link to the created task itself, not just its project root, so a
          // "Go to task" hop lands where the item went (#1994). Both ids now
          // survive a reload (serializer pulled_task_project_id + pulled_task).
          const link = selectedItem.pulledTo;
          if (link?.projectId && link.taskId) {
            void navigate(`/projects/${link.projectId}/tasks/${link.taskId}`);
          }
        }}
      />
    );
  }

  return <DetailEmpty canEdit={canEdit} onCreate={url.openCreate} />;
}

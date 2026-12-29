import { renderDeliveryCanvas } from "../domains/delivery/index.js";
import { deliveryList } from "../shared/delivery-model.js";

export function rememberDeliveryPopover(root) {
  const canvas = root.querySelector(".delivery-canvas");
  const tabId = canvas?.querySelector(".dc-tabs input:checked")?.id;
  const opened = canvas?.querySelector("[popover]:popover-open");
  if (!opened && !tabId) return;
  const context = canvas.dataset.deliveryContext;
  const id = opened?.id, scroll = opened?.scrollTop;
  const focusId = root.ownerDocument.activeElement?.id;
  return () => {
    const tab = tabId && root.ownerDocument.getElementById(tabId);
    if (tab) tab.checked = true;
    if (!id) return;
    const replacement = root.ownerDocument.getElementById(id);
    if (!replacement || !context || replacement.closest(".delivery-canvas")?.dataset.deliveryContext !== context) return;
    replacement.showPopover();
    replacement.scrollTop = scroll;
    if (focusId) root.ownerDocument.getElementById(focusId)?.focus({ preventScroll: true });
  };
}

// Independent environment, build and log replies must leave the surrounding
// filters, task disclosures and in-progress interactions in the existing DOM.
export function paintDeliveryCanvas(root, snapshot, workspace, filters) {
  const current = root.querySelector(".delivery-canvas");
  if (!current || !snapshot) return;
  const { rows } = deliveryList(snapshot, filters);
  const doc = root.ownerDocument;
  const active = doc.activeElement;
  const focusId = current.contains(active) && active.id;
  const restorePopover = rememberDeliveryPopover(root);
  current.outerHTML = renderDeliveryCanvas(snapshot, rows, workspace);
  restorePopover?.();
  if (focusId) doc.getElementById(focusId)?.focus({ preventScroll: true });
}

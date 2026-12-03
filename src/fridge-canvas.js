/* Touch arbitration is intentionally separate from mouse drag/held-wheel input.
 * No item operation is sent until a gesture commits. Owner ids never migrate.
 */
class FridgeTouch {
  constructor(fridge) {
    this.fridge = fridge;
    this.contacts = new Map();
    this.allContacts = new Set();
    this.gesture = null;
    this.selected = null;
    this.rotationEditor = null;
    this.actions = document.createElement('div');
    this.actions.id = 'touch-item-actions';
    this.actions.setAttribute('role', 'toolbar');
    this.actions.setAttribute('aria-label', 'Selected item actions');
    this.actions.hidden = true;
    // A second contact must not activate a DOM tool while a canvas gesture owns input.
    this.actions.addEventListener('click', event => {
      // Selection can reveal a control under the releasing finger. Its synthetic
      // click is not a deliberate press on that newly inserted control.
      if (this.contacts.size || ((event.detail || event.pointerType === 'touch') && !this.actionPointer)) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
      this.actionPointer = null;
    }, true);
    document.body.append(this.actions);
    document.addEventListener('pointerdown', event => {
      this.actionPointer = this.actions.contains(event.target) ? event.pointerId : null;
      if (event.pointerType !== 'touch') return;
      this.allContacts.add(event.pointerId);
      if (this.allContacts.size > 1 && event.target !== fridge.canvas && (this.busy || fridge.editingNote || fridge.drawingBoard)) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    }, true);
    // Captures may be lost on backgrounding; still drain releases outside canvas.
    for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, event => {
      this.allContacts.delete(event.pointerId);
      if (event.target !== fridge.canvas && this.contacts.has(event.pointerId)) this.up(event, type === 'pointercancel');
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.cancel({ endSession: true }); });
    window.addEventListener('blur', () => this.cancel({ endSession: true }));
  }

  get busy() { return Boolean(this.gesture || this.rotationEditor); }
  editable(item) { return item && !item.locked && this.fridge.canEditItem(item); }
  projectAction(item) { return this.fridge.compactProjectLinks() && item && /^https?:\/\//i.test(item.link || ''); }
  rotatable(item) { return item && ['alphabet', 'emoji', 'polaroid'].includes(item.type); }
  point(event) { return this.fridge.getViewportPointer(event); }
  wrap(angle) { return Math.atan2(Math.sin(angle), Math.cos(angle)); }
  geometry(item) {
    return { x: item.x, y: item.y, width: item.width, height: item.height, rotation: item.rotation,
      vx: item.vx, vy: item.vy, angularVelocity: item.angularVelocity, scale: item.scale };
  }
  capture(id) { try { this.fridge.canvas.setPointerCapture(id); } catch { /* Contact already ended. */ } }
  release(id) { if (this.fridge.canvas.hasPointerCapture(id)) this.fridge.canvas.releasePointerCapture(id); }
  clearHold() { window.clearTimeout(this.holdTimer); this.holdTimer = null; }
  restore(gesture) {
    if (gesture?.item && gesture.original && this.fridge.items.includes(gesture.item)) {
      Object.assign(gesture.item, gesture.original, { isDragging: false });
    }
  }
  select(item) {
    this.selected = item;
    this.fridge.selectedItem = item;
    this.rebuildActions();
  }
  button(name, run) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = name;
    button.addEventListener('click', () => {
      if (!this.contacts.size && this.selected && this.fridge.items.includes(this.selected) && this.editable(this.selected)) run();
    });
    this.actions.append(button);
    return button;
  }
  rebuildActions() {
    this.actions.replaceChildren();
    const item = this.selected, f = this.fridge;
    this.actions.hidden = !item || (!this.editable(item) && !this.projectAction(item)) || Boolean(f.editingNote || f.drawingBoard);
    if (this.actions.hidden) return;
    if (this.projectAction(item)) {
      const anchor = document.createElement('a');
      anchor.href = item.link; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
      anchor.textContent = 'Open project ↗';
      anchor.setAttribute('aria-label', `Open project: ${item.text || item.caption || item.type}`);
      this.actions.append(anchor);
    }
    if (!this.editable(item)) { this.positionActions(); return; }
    if (this.rotationEditor) {
      const label = document.createElement('label');
      label.textContent = 'Rotation';
      const input = document.createElement('input');
      input.type = 'range'; input.min = '-180'; input.max = '180'; input.step = '1';
      input.value = String(item.rotation * 180 / Math.PI);
      input.setAttribute('aria-label', 'Item rotation');
      input.addEventListener('input', () => {
        if (this.editable(item) && this.rotationEditor) {
          item.rotation = this.wrap(Number(input.value) * Math.PI / 180);
          this.fridge.constrainItem(item);
        }
      });
      label.append(input); this.actions.append(label);
      this.button('Done rotating', () => {
        this.commit(item, this.rotationEditor.original);
        this.rotationEditor = null; this.rebuildActions();
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); this.cancel(); }
      });
    } else {
      if (item.type === 'note') this.button('Edit note', () => { f.enterNoteEditMode(item); this.rebuildActions(); });
      if (item.type === 'dryEraseBoard') this.button('Draw', () => { f.enterBoardDrawMode(item); this.rebuildActions(); });
      if (item.type === 'polaroid') this.button('Edit caption', () => f.editPolaroidCaption(item));
      if (this.rotatable(item)) this.button('Rotate item', () => {
        this.rotationEditor = { item, original: this.geometry(item) };
        this.rebuildActions(); this.actions.querySelector('input')?.focus();
      });
      this.button('Delete item', () => {
        f.items = f.items.filter(candidate => candidate !== item);
        if (f.hoveredItem === item) f.hoveredItem = null;
        f.recordLocalOp({ type: 'item.delete', id: item.id });
        this.select(null);
      });
    }
    this.positionActions();
  }
  positionActions() {
    if (this.actions.hidden || !this.selected) return;
    const f = this.fridge, rect = f.canvas.getBoundingClientRect();
    const visible = f.getVisibleCanvasRect();
    const viewport = window.visualViewport;
    const left = Math.max(rect.left + visible.left, viewport?.offsetLeft || 0) + 4;
    const right = Math.min(rect.left + visible.right, (viewport?.offsetLeft || 0) + (viewport?.width || innerWidth)) - 4;
    const top = Math.max(rect.top + visible.top, viewport?.offsetTop || 0) + 4;
    const bottom = Math.min(rect.top + visible.bottom, (viewport?.offsetTop || 0) + (viewport?.height || innerHeight)) - 4;
    this.actions.style.maxWidth = `${Math.max(44, right - left)}px`;
    this.actions.style.maxHeight = `${Math.max(44, bottom - top)}px`;
    // A short landscape canvas has useful space beside the framed demo, not
    // beneath its photos. Keep selected actions in that side gutter rather than
    // covering the very item being reviewed (or its neighboring touch targets).
    if (f.demo && innerHeight <= 500) {
      const bounds = f.getItemsBounds();
      const start = rect.left + f.worldToViewport({ x: bounds.minX, y: bounds.minY }).x;
      const end = rect.left + f.worldToViewport({ x: bounds.maxX, y: bounds.maxY }).x;
      const gutters = [{ left, right: start - 12 }, { left: end + 12, right }];
      const gutter = gutters.sort((a, b) => (b.right - b.left) - (a.right - a.left))[0];
      if (gutter.right - gutter.left >= 180) {
        this.actions.style.maxWidth = `${gutter.right - gutter.left}px`;
        const width = this.actions.offsetWidth, height = this.actions.offsetHeight;
        this.actions.style.left = `${gutter.left + (gutter.right - gutter.left - width) / 2}px`;
        this.actions.style.top = `${top + Math.max(0, (bottom - top - height) / 2)}px`;
        return;
      }
    }
    const bounds = f.getItemBounds(this.selected);
    const point = f.worldToViewport({ x: this.selected.x, y: bounds.maxY });
    const width = this.actions.offsetWidth, height = this.actions.offsetHeight;
    this.actions.style.left = `${f.clamp(rect.left + point.x - width / 2, left, Math.max(left, right - width))}px`;
    this.actions.style.top = `${f.clamp(rect.top + point.y + 12, top, Math.max(top, bottom - height))}px`;
  }
  drawSelection(ctx) {
    const item = this.selected, f = this.fridge;
    if (!item || !f.items.includes(item)) { if (item) this.select(null); return; }
    if (!this.editable(item) && this.rotationEditor) this.cancel();
    ctx.save(); ctx.translate(item.x, item.y); ctx.rotate(item.rotation);
    ctx.lineWidth = 2 / f.camera.scale;
    ctx.strokeStyle = this.gesture?.mode === 'armed' || this.gesture?.mode === 'rotate' ? '#b66a13' : '#276fa0';
    ctx.setLineDash([6 / f.camera.scale, 4 / f.camera.scale]);
    const gap = 6 / f.camera.scale;
    ctx.strokeRect(-item.width / 2 - gap, -item.height / 2 - gap, item.width + gap * 2, item.height + gap * 2);
    ctx.restore();
    this.positionActions();
  }
  commit(item, original) {
    if (!this.editable(item) || !this.fridge.items.includes(item)) return;
    item.isDragging = false; item.vx = 0; item.vy = 0; item.angularVelocity = 0; item.scale = 1;
    if (item.x === original.x && item.y === original.y && item.rotation === original.rotation) return;
    this.fridge.recordLocalOp({ type: 'item.update', id: item.id,
      patch: { x: item.x, y: item.y, rotation: this.wrap(item.rotation) } });
  }
  down(event) {
    if (event.pointerType !== 'touch') return false;
    event.preventDefault();
    const f = this.fridge, point = this.point(event);
    this.contacts.set(event.pointerId, point); this.capture(event.pointerId);
    // Draining, drawing, and extra contacts cannot replace the original owner(s).
    if (this.contacts.size > 2 || (this.contacts.size > 1 && !this.gesture)) return true;
    if (this.gesture) {
      const g = this.gesture;
      if (g.mode === 'edit-toggle') g.editTarget = null;
      if (this.contacts.size !== 2 || !['pending', 'drag', 'pan', 'armed'].includes(g.mode)) return true;
      this.clearHold();
      if (g.mode === 'armed' && this.editable(g.item)) {
        g.mode = 'rotate'; g.ids = [g.id, event.pointerId];
        g.angle = this.pairAngle(g.ids);
      } else {
        this.restore(g);
        const ids = [g.id, event.pointerId], pair = this.pair(ids);
        this.gesture = { mode: 'pinch', ids, distance: pair.distance,
          scale: f.camera.scale, anchor: f.viewportToWorld(pair.center) };
      }
      this.updateCue(); return true;
    }
    if (this.contacts.size !== 1) return true;
    if (f.activeItem || f.activePan) return true; // A mouse owner is already active.
    if (f.drawingBoard || f.editingNote) {
      if (this.allContacts.size > 1 || f._resize) return true;
      const editing = f.drawingBoard || f.editingNote;
      if (editing.editToggleContains(f.viewportToWorld(point), Math.min(34, 24 / Math.max(f.camera.scale, 0.5)))) {
        this.gesture = { mode: 'edit-toggle', id: event.pointerId, start: point, editTarget: editing };
        return true;
      }
      if (f.drawingBoard && !f.activeStroke && f.drawingBoard.contains(f.viewportToWorld(point))) {
        f.drawPointerId = event.pointerId;
        f.activeStroke = { color: f.currentMarkerColor, size: 4, points: [f._worldToBoardLocal(f.viewportToWorld(point), f.drawingBoard)] };
        f.drawingBoard._liveStroke = f.activeStroke;
      } else if (!f.activeStroke) {
        f.exitBoardDrawMode(); f.exitNoteEditMode();
      }
      return true;
    }
    if (this.rotationEditor) { this.cancel(); return true; }
    const world = f.viewportToWorld(point);
    // The explicit pencil remains a deliberate-release shortcut; item-body taps
    // only select. External canvas delete is never a touch target.
    const editTarget = [...f.items].reverse().find(candidate => this.editable(candidate) &&
      candidate.editToggleContains(world, Math.min(34, 24 / Math.max(f.camera.scale, 0.5)))) || null;
    const item = editTarget || [...f.items].reverse().find(candidate => candidate.contains(world)) || null;
    const g = this.gesture = { mode: 'pending', id: event.pointerId, item,
      editTarget, start: point, startWorld: world, camera: { ...f.camera }, original: item ? this.geometry(item) : null };
    if (item) { item.vx = 0; item.vy = 0; item.angularVelocity = 0; }
    if (this.editable(item) && this.rotatable(item)) {
      this.holdTimer = window.setTimeout(() => {
        if (this.gesture === g && g.mode === 'pending' && this.contacts.size === 1 && this.editable(item)) {
          g.mode = 'armed'; this.select(item); this.updateCue();
        }
      }, 400);
    }
    return true;
  }
  pair(ids) {
    const a = this.contacts.get(ids[0]), b = this.contacts.get(ids[1]);
    return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)) };
  }
  pairAngle(ids) {
    const a = this.contacts.get(ids[0]), b = this.contacts.get(ids[1]);
    return Math.atan2(b.y - a.y, b.x - a.x);
  }
  updateCue() {
    const armed = ['armed', 'rotate'].includes(this.gesture?.mode);
    this.fridge.canvas.classList.toggle('is-rotation-armed', armed);
    this.actions.dataset.rotationArmed = String(armed);
    this.actions.setAttribute('aria-label', armed ? 'Rotation ready — add a second finger to turn this item' : 'Selected item actions');
  }
  move(event) {
    if (event.pointerType !== 'touch') return false;
    if (!this.contacts.has(event.pointerId)) return true;
    event.preventDefault();
    const point = this.point(event), f = this.fridge;
    this.contacts.set(event.pointerId, point);
    if (f.activeStroke && f.drawPointerId === event.pointerId) {
      f.activeStroke.points.push(f._worldToBoardLocal(f.viewportToWorld(point), f.drawingBoard)); return true;
    }
    const g = this.gesture;
    if (!g) return true;
    if (g.ids) {
      if (!g.ids.includes(event.pointerId)) return true;
      if (g.mode === 'pinch') {
        const pair = this.pair(g.ids);
        f.zoomCameraAt(g.scale * pair.distance / g.distance, pair.center, g.anchor);
        f.clampCamera(); f.repositionDrawToolbar();
        // Rebase after saturation so reversing a pinch responds immediately,
        // without replaying distance accumulated beyond a scale/door limit.
        g.scale = f.camera.scale; g.distance = pair.distance;
        g.anchor = f.viewportToWorld(pair.center);
      } else if (g.mode === 'rotate' && this.editable(g.item)) {
        const angle = this.pairAngle(g.ids);
        g.item.rotation = this.wrap(g.item.rotation + this.wrap(angle - g.angle));
        f.constrainItem(g.item);
        g.angle = angle;
      }
      return true;
    }
    if (event.pointerId !== g.id) return true;
    const distance = Math.hypot(point.x - g.start.x, point.y - g.start.y);
    if (g.mode === 'edit-toggle' && distance > 8) g.editTarget = null;
    if (['pending', 'armed'].includes(g.mode) && distance > 8) {
      this.clearHold();
      g.mode = this.editable(g.item) ? 'drag' : 'pan';
      this.updateCue();
      if (g.mode === 'drag') { g.item.isDragging = true; this.select(g.item); }
    }
    if (g.mode === 'drag') {
      if (!this.editable(g.item)) { this.cancel(); return true; }
      g.item.x = g.original.x + (point.x - g.start.x) / g.camera.scale;
      g.item.y = g.original.y + (point.y - g.start.y) / g.camera.scale;
      f.constrainItem(g.item);
    } else if (g.mode === 'pan') {
      f.camera.x = g.camera.x - (point.x - g.start.x) / f.camera.scale;
      f.camera.y = g.camera.y - (point.y - g.start.y) / f.camera.scale;
      f.clampCamera();
    }
    return true;
  }
  up(event, cancelled = false) {
    if (event.pointerType !== 'touch') return false;
    if (!this.contacts.has(event.pointerId)) return true;
    const f = this.fridge;
    if (cancelled) { this.cancel(); this.contacts.delete(event.pointerId); return true; }
    const g = this.gesture;
    this.contacts.delete(event.pointerId);
    if (f.activeStroke && f.drawPointerId === event.pointerId) {
      const board = f.drawingBoard;
      board.strokes.push(f.activeStroke); board._liveStroke = null;
      f.activeStroke = null; f.drawPointerId = null;
      if (this.editable(board)) f.recordLocalOp({ type: 'item.update', id: board.id, patch: { strokes: board.strokes } });
    } else if (g?.ids?.includes(event.pointerId)) {
      if (g.mode === 'rotate') {
        this.commit(g.item, g.original); this.gesture = null;
      } else {
        const survivor = g.ids.find(id => id !== event.pointerId);
        this.gesture = { mode: 'pan', id: survivor, start: this.contacts.get(survivor), camera: { ...f.camera } };
      }
    } else if (g?.id === event.pointerId) {
      this.clearHold();
      if (g.mode === 'drag') this.commit(g.item, g.original);
      else if (g.mode === 'pending' || g.mode === 'armed') { this.restore(g); this.select(g.item); }
      this.gesture = null;
      if (['pending', 'edit-toggle'].includes(g.mode) && g.editTarget && this.editable(g.editTarget)) f.toggleItemEditMode(g.editTarget);
    }
    this.release(event.pointerId); this.updateCue();
    if (!this.contacts.size) f.finishInteraction();
    return true;
  }
  cancel({ clearSelection = false, endSession = false } = {}) {
    this.clearHold(); this.restore(this.gesture); this.restore(this.rotationEditor);
    this.gesture = null; this.rotationEditor = null;
    const f = this.fridge;
    if (f._resize) f._endNoteResize(false);
    if (f.drawingBoard) f.drawingBoard._liveStroke = null;
    f.activeStroke = null; f.drawPointerId = null;
    // Keep contact tombstones until UP; remaining fingers cannot start new gestures.
    for (const id of this.contacts.keys()) this.release(id);
    // Backgrounding can permanently drop UP. Retire the entire session only at
    // lifecycle boundaries; ordinary cancel still drains held physical contacts.
    if (endSession) { this.contacts.clear(); this.allContacts.clear(); this.actionPointer = null; }
    if (clearSelection) this.selected = f.selectedItem = null;
    this.updateCue(); this.rebuildActions();
  }
  inspectOps(ops) {
    const f = this.fridge;
    const targets = [this.gesture?.item, this.selected, this.rotationEditor?.item, f.editingNote, f.drawingBoard].filter(Boolean);
    if (ops.some(op => targets.some(item => item.id === op.id) &&
      (op.type === 'item.delete' || (op.type === 'item.setLocked' && op.locked) || (op.type === 'item.update' && op.patch?.locked)))) {
      this.cancel({ clearSelection: true }); f._abortEditModes();
    }
  }
  inspectState(state) {
    const targets = [this.gesture?.item, this.selected, this.rotationEditor?.item, this.fridge.editingNote, this.fridge.drawingBoard].filter(Boolean);
    if (targets.some(item => { const next = state.items?.find(candidate => candidate.id === item.id); return !next || (next.locked && !item.locked); })) {
      this.cancel({ clearSelection: true }); this.fridge._abortEditModes();
    }
  }
}
window.FridgeTouch = FridgeTouch;

const MAX_PHOTO_FILE_BYTES = 1 * 1024 * 1024;

const TRAY_STYLES = [
  { id: "classic", label: "Classic" },
  { id: "corner-chip", label: "Corner" },
  { id: "paint-shelf", label: "Shelf" },
  { id: "pill-fan", label: "Pill" },
  { id: "toybox", label: "Toy Box" },
  { id: "caddy", label: "Art Caddy" },
  { id: "dock", label: "Magnet Dock" },
];
const { FRIDGE_SURFACE_THEMES, fridgeSurfaceThemeById } = window.FridgeThemes;

// Gesture contract: tap selects; one-finger slop drags editable items or pans;
// hold then second finger rotates, otherwise two fingers pinch. Existing cancel
// rollback and edit/permission priority remain authoritative. Camera cover and
// held-item limits share one persisted physical door; item clearance is always
// 20 world units, never dependent on viewport, zoom, or transient drag scale.
// Visible-change thresholds for idle paint suppression (world units / radians).
const PAINT_POSITION_EPSILON = 0.0001;
const PAINT_ROTATION_EPSILON = 0.000001;
const PAINT_PENCIL_EPSILON = 0.0001;
const PHYSICS_ITEM_FIELDS = ['x', 'y', 'rotation', 'width', 'height', 'scale', 'isDragging'];
const PHYSICS_BOUND_FIELDS = ['minX', 'minY', 'maxX', 'maxY', 'width', 'height'];

class FridgeCanvas {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.persistence = options.persistence || new window.FridgeStorage.LocalPersistence();
    this.mode = options.mode || this.persistence.kind || "local";
    this.fridgeId = options.fridgeId || "";
    this.access = options.access || { role: this.mode === 'remote' ? 'viewer' : 'admin', capabilities: { editItems: this.mode !== 'remote', manageBoard: this.mode !== 'remote', manageLocks: this.mode !== 'remote' } };
    this.canEdit = Boolean(this.access.capabilities.editItems);
    this.accessController = options.accessController;
    this.demo = options.demo === true;
    this.writeEpoch = 0;
    this.items = [];
    this.bounds = window.FridgeBounds.createBounds([]); // fallback until hydration
    this.world = { width: 0, height: 0 };
    this.camera = { x: 0, y: 0, scale: 1 };
    this.activeItem = null;
    this.activePan = null;
    this.activeRotationPointerId = null;
    this.pointerOffset = { x: 0, y: 0 };
    this.lastPointer = null;
    this.pointerVelocity = { x: 0, y: 0 };
    this.audioContext = null;
    this.toastTimer = null;

    this.currentMagnetStyle = "classic";
    this.currentMagnetSize = "classic";
    this.currentPaperStyle = "yellow-sticky";
    this.currentNoteSize = "standard";
    this.currentPhotoStyle = "polaroid";
    this.currentPhotoSize = "standard";
    this.currentSurfaceTheme = "classic-white";
    this.currentTrayStyle = "classic";
    this.hoveredItem = null;
    this._paintSnapshot = null; // idle paint suppression; see _needsPaint()
    this.paintStats = { frames: 0, paints: 0, skipped: 0 };
    this.editingNote = null;
    this.editOverlay = null;
    this.lastSeenRevision = null;
    // ACK revisions do not prove that intervening remote changes were read.
    this.changesRevision = null;
    this.unreadPatchAcks = [];
    this.hasPendingLocalSave = false;
    this.hasUnsavedLocalChanges = false;
    this.deferredRemoteState = null;
    this.syncTimer = null;
    this.syncStatusTimer = null;
    this.isApplyingRemoteState = false;
    this.isPollingRemote = false;
    this.localSaveVersion = 0;
    this.clientId = this.getOrCreateClientId();
    // clientId survives same-tab reloads for sync filtering; mutation IDs must not.
    const mutationBytes = new Uint8Array(16);
    crypto.getRandomValues(mutationBytes);
    this.mutationNamespace = Array.from(mutationBytes, byte => byte.toString(16).padStart(2, "0")).join("");
    this.patchSequence = 0;
    this.pendingPatchOps = [];
    this.pendingPatchBatch = null;
    this.patchFlushTimer = null;
    this.patchBatchLimit = 100;
    this.patchRecoveryNeeded = false;
    this.rejectedPatchMessage = null;
    this.isPatchFlushInFlight = false;

    // Draw mode state (dry-erase board)
    this.drawingBoard = null;
    this.activeStroke = null;
    this.drawPointerId = null;
    this.currentMarkerColor = "#1f2522";
    this.drawToolbar = null;

    this.handleResize = this.handleResize.bind(this);
    this.handlePointerDown = this.handlePointerDown.bind(this);
    this.handlePointerMove = this.handlePointerMove.bind(this);
    this.handlePointerUp = this.handlePointerUp.bind(this);
    this.handlePointerLeave = this.handlePointerLeave.bind(this);
    this.handleWheel = this.handleWheel.bind(this);
    this.handleDrop = this.handleDrop.bind(this);
    this.handleDragOver = this.handleDragOver.bind(this);
    this.handleDoubleClick = this.handleDoubleClick.bind(this);
    this.handleKeyDown = this.handleKeyDown.bind(this);
    this.render = this.render.bind(this);
    const debouncedSave = window.FridgeStorage.createDebouncedSave(
      (saveVersion) => this.saveCurrentState(saveVersion),
      this.mode === "remote" ? 650 : 250,
      (error, saveVersion) => this.handleSaveError(error, saveVersion),
      (saveResult) => this.handleSaveSuccess(saveResult)
    );
    this.scheduleSave = () => {
      if (!this.canEdit) {
        return;
      }
      if (this.isApplyingRemoteState) {
        return;
      }
      this.localSaveVersion += 1;
      this.hasUnsavedLocalChanges = true;
      this.hasPendingLocalSave = true;
      if (this.isRemoteMode()) {
        this.updateModePill("Saving");
      }
      debouncedSave(this.localSaveVersion);
    };

    this.touch = new window.FridgeTouch(this);
    this.handleResize();
    this.addEvents();
    this.setupControls();
    this.loadOrSeed();
    requestAnimationFrame(this.render);
  }

  async loadOrSeed() {
    this.updateModePill("Loading");
    try {
      const saved = await this.persistence.load();
      if (saved) {
        this.updateLastSeenRevision(saved);
        this.loadState(saved);
        this.updateModePill(this.canEdit ? "Saved" : "View only");
        this.startRemoteSync();
        return;
      }
    } catch (error) {
      this.showToast("Saved fridge could not be loaded.");
    }

    if (this.canEdit) {
      this.createStarterKit();
      this.scheduleSave();
      this.updateModePill("New");
    } else {
      this.items = [];
      this.updateModePill("View only");
    }
    this.startRemoteSync();
  }

  isRemoteMode() {
    return this.mode === "remote" && this.persistence && this.persistence.kind === "remote";
  }

  getOrCreateClientId() {
    const key = "open-fridge:client-id";
    // randomUUID requires a secure context; getRandomValues also works on LAN HTTP.
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const next = `client-${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;
    try {
      const existing = sessionStorage.getItem(key);
      if (existing) {
        return existing;
      }
      sessionStorage.setItem(key, next);
      return next;
    } catch {
      return next;
    }
  }

  recordLocalOp(op) {
    if (!this.canEdit || this.isApplyingRemoteState) {
      return;
    }
    const item = this.items.find(item => item.id === op.id);
    if (item && !this.canEditItem(item)) return;
    if (op.type === 'item.setLocked' && !this.access.capabilities.manageLocks) return;
    if (op.type === 'board.setTheme' && !this.access.capabilities.manageBoard) return;
    if (!this.isRemoteMode() || typeof this.persistence.saveOps !== "function") {
      this.scheduleSave();
      return;
    }
    this.pendingPatchOps.push(JSON.parse(JSON.stringify(op)));
    this.localSaveVersion += 1;
    this.hasUnsavedLocalChanges = true;
    this.hasPendingLocalSave = true;
    this.updateModePill("Saving");
    window.clearTimeout(this.patchFlushTimer);
    this.patchFlushTimer = window.setTimeout(() => this.flushPatchOps(), 220);
  }

  async flushPatchOps() {
    if (!this.canEdit || !this.isRemoteMode() || this.isPatchFlushInFlight || (!this.pendingPatchBatch && this.pendingPatchOps.length === 0)) {
      return;
    }

    this.isPatchFlushInFlight = true;
    // Retain the exact request until acknowledged: a lost response can follow a
    // committed write. New edits must not change that retry's ID or payload.
    if (!this.pendingPatchBatch) {
      this.observedPatchBatchOpId = null;
      this.pendingPatchBatch = {
        baseRevision: this.lastSeenRevision,
        clientId: this.clientId,
        opId: `${this.clientId}:${this.mutationNamespace}:${++this.patchSequence}`,
        ops: JSON.parse(JSON.stringify(this.pendingPatchOps.splice(0, this.patchBatchLimit))),
      };
    }
    const epoch = this.writeEpoch;
    let acknowledged = false;
    if (this.changesRevision === null) this.changesRevision = this.lastSeenRevision;
    try {
      const savedState = await this.persistence.saveOps(this.pendingPatchBatch);
      if (epoch !== this.writeEpoch) return;
      const ackRevision = savedState.change?.revision ?? savedState.revision;
      if (ackRevision > this.changesRevision) {
        this.unreadPatchAcks.push({ revision: ackRevision, ops: this.pendingPatchBatch.ops });
      }
      this.pendingPatchBatch = null;
      this.updateLastSeenRevision(savedState);
      this.acknowledgeEditSnapshots(savedState);
      acknowledged = true;
      if (this.pendingPatchOps.length > 0) return;
      this.hasUnsavedLocalChanges = false;
      this.hasPendingLocalSave = false;
      this.updateModePill(this.canEdit ? "Saved" : "View only");
      this.tryApplyDeferredRemoteState();
      this.patchBatchLimit = 100;
      await this.recoverRejectedPatch();
    } catch (error) {
      const itemLocked = error?.status === 403 && error.body?.code === 'ITEM_LOCKED';
      if (epoch !== this.writeEpoch || (!itemLocked && this.handleAccessOrResetError(error))) return;
      if (error?.status === 400 || error?.status === 413 || itemLocked) {
        const rejected = this.pendingPatchBatch;
        this.pendingPatchBatch = null;
        acknowledged = true; // definitive response: this ID must never be replayed
        this.patchRecoveryNeeded = true;
        this.rejectedPatchMessage = error.status === 413
          ? "An edit was not saved: this fridge is too large. Delete items or use smaller photos."
          : `An edit was not saved: ${error.message || "the server rejected it."}`;
        // PATCH is atomic. Isolate a rejected group so valid neighbors survive;
        // single-operation failures are retired, not retried under fresh IDs.
        if (rejected.ops.length > 1) {
          this.pendingPatchOps.unshift(...rejected.ops);
          this.patchBatchLimit = 1;
        }
        this.hasPendingLocalSave = this.hasUnsavedLocalChanges = this.pendingPatchOps.length > 0;
        this.updateModePill(this.hasPendingLocalSave ? "Saving" : "Not saved");
        this.showToast(this.rejectedPatchMessage);
        if (!this.hasPendingLocalSave) {
          this.patchBatchLimit = 100;
          await this.recoverRejectedPatch();
        }
        return;
      }
      this.handleSaveError(error, this.localSaveVersion);
    } finally {
      this.isPatchFlushInFlight = false;
      // A fresh epoch's debounce may have fired while this request still owned
      // the lock. Drain only after releasing it, through the current access guards.
      // Same-epoch failures retain their exact batch for an explicit retry, not a loop.
      if ((acknowledged || epoch !== this.writeEpoch) && this.pendingPatchOps.length > 0) {
        await this.flushPatchOps();
      }
    }
  }

  async recoverRejectedPatch() {
    if (!this.patchRecoveryNeeded || !this.canApplyRemoteState() || typeof this.persistence.load !== 'function') return;
    const epoch = this.writeEpoch, version = this.localSaveVersion;
    try {
      const state = await this.persistence.load();
      if (epoch !== this.writeEpoch || version !== this.localSaveVersion || !this.canApplyRemoteState()) return;
      if (this.demo && state?.generation && state.generation !== this.persistence.generation) {
        this.handleAccessOrResetError({ status: 409, body: { code: 'DEMO_RESET' } });
        return;
      }
      if (!state || state.revision < this.lastSeenRevision) return;
      this.applyRemoteState(state);
      this.patchRecoveryNeeded = false;
      this.showToast(this.rejectedPatchMessage);
      this.updateModePill("Not saved");
    } catch (error) {
      if (epoch === this.writeEpoch) this.handleAccessOrResetError(error);
      // A failed recovery read must not requeue definitively rejected writes.
    }
  }

  async saveCurrentState(saveVersion) {
    if (!this.canEdit || saveVersion !== this.localSaveVersion || (this.isRemoteMode() && !this.access.capabilities.manageBoard)) return null;
    const state = this.getState();
    if (this.isRemoteMode()) {
      state.baseRevision = this.lastSeenRevision;
    }
    const savedState = await this.persistence.save(state);
    return { savedState, saveVersion };
  }

  handleSaveSuccess(saveResult) {
    const savedState = saveResult && saveResult.savedState;
    const saveVersion = saveResult && saveResult.saveVersion;
    this.acknowledgeEditSnapshots(savedState);

    if (this.isRemoteMode()) {
      this.updateLastSeenRevision(savedState);
    }

    if (saveVersion !== this.localSaveVersion) {
      this.tryApplyDeferredRemoteState();
      return;
    }

    this.hasUnsavedLocalChanges = false;
    this.hasPendingLocalSave = false;
    this.updateModePill(this.canEdit ? "Saved" : "View only");
    this.tryApplyDeferredRemoteState();
  }

  acknowledgeEditSnapshots(state) {
    // Roll back only the draft after the last acknowledged edit, not the whole
    // session: another stroke/resize can already be pending when a reply arrives.
    if (!Array.isArray(state?.items)) return;
    if (this.drawingBoard) {
      const saved = state.items.find(item => item.id === this.drawingBoard.id);
      if (saved?.strokes) {
        this._strokesAtEntry = structuredClone(saved.strokes);
        this._strokeCountAtEntry = saved.strokes.length;
        this._strokesRefAtEntry = this.drawingBoard.strokes;
      }
    }
    if (this.editingNote) {
      const saved = state.items.find(item => item.id === this.editingNote.id);
      if (saved) {
        this._noteGeomAtEntry = { x: saved.x, y: saved.y, width: saved.width, height: saved.height };
        this._noteTextAtEntry = saved.text;
      }
    }
  }

  handleSaveError(error, saveVersion) {
    if (this.handleAccessOrResetError(error)) return;
    if (saveVersion !== this.localSaveVersion) {
      return;
    }

    if (this.isRemoteMode() && error && error.status === 409) {
      this.resolveRemoteSaveConflict(saveVersion);
      return;
    }

    this.hasUnsavedLocalChanges = true;
    this.hasPendingLocalSave = true;
    if (this.isRemoteMode()) {
      if (error && error.status === 403) {
        this.updateModePill("View only");
        this.showToast("Access changed. Unlock again to continue.");
      } else if (error && error.status === 429) {
        this.updateModePill("Saved locally");
        this.showToast("Too many saves. Try again in a minute.");
      } else {
        this.updateModePill("Offline");
        this.showToast("Connection lost. Your edits will stay here until saving works.");
      }
    } else {
      this.showToast("This fridge is too full for local storage.");
    }
  }

  async resolveRemoteSaveConflict(saveVersion) {
    this.updateModePill("Conflict");
    const sendLocal = window.confirm(
      "This board changed on the server before your edits saved.\n\nOK sends your current board and may overwrite server changes.\nCancel loads the server version and discards your unsaved edits."
    );

    if (saveVersion !== this.localSaveVersion) {
      return;
    }

    if (sendLocal) {
      this.updateModePill("Saving");
      try {
        const state = this.getState();
        state.baseRevision = this.lastSeenRevision;
        state.forceOverwrite = true;
        const savedState = await this.persistence.save(state);
        if (saveVersion !== this.localSaveVersion) {
          return;
        }
        this.updateLastSeenRevision(savedState);
        this.hasUnsavedLocalChanges = false;
        this.hasPendingLocalSave = false;
        this.updateModePill("Saved");
        this.showToast("Your updates were sent.");
      } catch (saveError) {
        if (saveVersion !== this.localSaveVersion) {
          return;
        }
        this.hasUnsavedLocalChanges = true;
        this.hasPendingLocalSave = true;
        this.updateModePill("Offline");
        this.showToast(saveError && saveError.status === 403 ? "Edit link is invalid or missing." : "Could not send your updates.");
      }
      return;
    }

    this.updateModePill("Syncing");
    try {
      const remoteState = await this.persistence.load();
      if (saveVersion !== this.localSaveVersion) {
        return;
      }

      this.hasUnsavedLocalChanges = false;
      this.hasPendingLocalSave = false;
      if (this.isNewerRemoteState(remoteState)) {
        this.applyRemoteState(remoteState);
        this.showToast("Loaded server version.");
      } else {
        this.updateModePill(this.canEdit ? "Saved" : "View only");
      }
    } catch (loadError) {
      if (saveVersion !== this.localSaveVersion) {
        return;
      }
      this.hasUnsavedLocalChanges = true;
      this.hasPendingLocalSave = true;
      this.updateModePill("Offline");
      this.showToast("Could not sync the latest shared fridge.");
    }
  }

  updateLastSeenRevision(state) {
    if (state?.bounds) this.updateBoardBounds(state.bounds, state.items || this.items);
    if (!state || !Number.isSafeInteger(state.revision)) {
      return;
    }
    this.lastSeenRevision = Math.max(this.lastSeenRevision || 0, state.revision);
  }

  startRemoteSync() {
    if (!this.isRemoteMode() || this.syncTimer) {
      return;
    }

    this.syncTimer = window.setInterval(() => this.pollRemoteState(), 4000);
  }

  async pollRemoteState() {
    if (!this.isRemoteMode() || this.isPollingRemote) {
      return;
    }

    this.isPollingRemote = true;
    const epoch = this.writeEpoch;
    try {
      if (this.patchRecoveryNeeded && this.canApplyRemoteState()) {
        await this.recoverRejectedPatch();
        return;
      }
      if (typeof this.persistence.loadChanges === "function" && this.lastSeenRevision !== null) {
        const result = await this.persistence.loadChanges(this.changesRevision ?? this.lastSeenRevision);
        if (epoch !== this.writeEpoch) return;
        if (this.demo && result.generation && result.generation !== this.persistence.generation) {
          this.handleAccessOrResetError({status:409,body:{code:'DEMO_RESET'}});
          return;
        }
        if (result.needsSnapshot && result.state) {
          this.receiveRemoteState(result.state);
        } else if (Array.isArray(result.changes) && result.changes.length) {
          this.receiveRemoteChanges(result);
        } else if (!this.hasPendingLocalSave && !this.hasUnsavedLocalChanges && !this.deferredRemoteState) {
          this.updateModePill(this.canEdit ? "Saved" : "View only");
        }
        return;
      }
      const remoteState = await this.persistence.load();
      if (epoch !== this.writeEpoch) return;
      if (this.isNewerRemoteState(remoteState)) {
        this.receiveRemoteState(remoteState);
      } else if (!this.hasPendingLocalSave && !this.hasUnsavedLocalChanges && !this.deferredRemoteState) {
        this.updateModePill(this.canEdit ? "Saved" : "View only");
      }
    } catch {
      if (epoch === this.writeEpoch) this.updateModePill("Offline");
    } finally {
      this.isPollingRemote = false;
    }
  }

  receiveRemoteChanges(result) {
    if (result.bounds) this.updateBoardBounds(result.bounds);
    // clientId survives reloads: only this page's own operation IDs are echoes.
    const ownPrefix = `${this.clientId}:${this.mutationNamespace}:`;
    const remoteChanges = result.changes.filter(change => !change.opId?.startsWith(ownPrefix));
    this.touch.inspectOps(remoteChanges.flatMap(change => change.ops || []));
    const retired = new Set(remoteChanges.flatMap(change => (change.ops || [])
      .filter(op => op.type === 'item.delete' ||
        (!this.access.capabilities.manageLocks && ((op.type === 'item.setLocked' && op.locked) || op.patch?.locked)))
      .map(op => op.id)));
    // Never rewrite an ambiguous in-flight payload. Unsent writes can be retired
    // narrowly; one remote lock must not discard other items' later edits.
    this.pendingPatchOps = this.pendingPatchOps.filter(op => !retired.has(op.id || op.item?.id));
    if (retired.size && !this.pendingPatchBatch && !this.pendingPatchOps.length) {
      this.hasPendingLocalSave = this.hasUnsavedLocalChanges = false;
    }
    if (this.activeItem && remoteChanges.some(change => (change.ops || []).some(op => op.id === this.activeItem.id &&
        (op.type === 'item.delete' || (op.type === 'item.setLocked' && op.locked) || op.patch?.locked)))) {
      this.handlePointerCancel({ pointerId: this.dragPointerId, pointerType: 'mouse' });
    }
    if (remoteChanges.length && (this.activeItem || this.activePan || this.activeStroke || this.drawingBoard || this.editingNote || this.touch.busy)) return;
    // A committed batch may appear in the feed before its HTTP ACK arrives.
    // Retain its immutable retry payload, but stop treating it as a newer draft:
    // later remote revisions must win, including on subsequent feed pages.
    if (this.pendingPatchBatch && result.changes.some(change => change.opId === this.pendingPatchBatch.opId)) {
      this.observedPatchBatchOpId = this.pendingPatchBatch.opId;
    }
    if (remoteChanges.length) {
      this.isApplyingRemoteState = true;
      try {
        const touched = new Set(), replaced = new Set(), shadowedFields = new Map();
        const laterAcks = this.unreadPatchAcks.filter(ack => ack.revision > result.revision);
        const rememberFields = ops => {
          for (const op of ops) if (op.type === 'item.update') {
            const fields = shadowedFields.get(op.id) || new Set();
            for (const key of Object.keys(op.patch || {})) fields.add(key);
            shadowedFields.set(op.id, fields);
          }
        };
        rememberFields(laterAcks.flatMap(ack => ack.ops));
        const effectiveOps = new Array(result.changes.length);
        // Remove earlier remote fields superseded by our ACKs instead of
        // rewinding settled physics and then replaying the same geometry.
        for (let i = result.changes.length - 1; i >= 0; i--) {
          const change = result.changes[i], ops = change.ops || [];
          if (change.opId?.startsWith(ownPrefix)) {
            rememberFields(ops); effectiveOps[i] = ops;
          } else {
            effectiveOps[i] = ops.map(op => op.type === 'item.update'
              ? { ...op, patch: Object.fromEntries(Object.entries(op.patch || {}).filter(([key]) => !shadowedFields.get(op.id)?.has(key))) }
              : op);
          }
        }
        for (let i = 0; i < result.changes.length; i++) {
          const own = result.changes[i].opId?.startsWith(ownPrefix), ops = effectiveOps[i];
          this.applyRemoteOps(own ? ops.filter(op => touched.has(op.id || op.item?.id) &&
            (op.type !== 'item.update' || replaced.has(op.id))) : ops, result.changes[i].bounds);
          if (!own) for (const op of ops) {
            touched.add(op.id || op.item?.id);
            if (op.type === 'item.add') replaced.add(op.item.id);
          }
        }
        const drafts = [...laterAcks.flatMap(ack => ack.ops).filter(op => op.type !== 'item.update' || replaced.has(op.id)),
          ...(this.pendingPatchBatch?.opId !== this.observedPatchBatchOpId ? this.pendingPatchBatch?.ops || [] : []), ...this.pendingPatchOps]
          .filter(op => !retired.has(op.id || op.item?.id))
          .filter(op => op.type !== 'item.add' || !this.items.some(item => item.id === op.item.id));
        this.applyRemoteOps(drafts);
        this.updateModePill(this.hasPendingLocalSave ? "Saving" : "Synced", { settleToSaved: !this.hasPendingLocalSave });
        this.showToast("Updated from shared fridge.");
      } finally {
        this.isApplyingRemoteState = false;
      }
    }
    if (Number.isSafeInteger(result.revision)) {
      this.changesRevision = Math.max(this.changesRevision || 0, result.revision);
      this.unreadPatchAcks = this.unreadPatchAcks.filter(ack => ack.revision > this.changesRevision);
      this.updateLastSeenRevision({ revision: result.revision });
    }
  }

  applyRemoteOps(ops, bounds) {
    if (bounds) this.updateBoardBounds(bounds);
    const itemsMap = new Map(this.items.map(item => [item.id, item]));
    let itemsChanged = false;

    for (const op of ops) {
      if (op.type === "board.setBounds") {
        this.updateBoardBounds(op.bounds);
      } else if (op.type === "board.setTheme") {
        this.setSurfaceTheme(op.theme, { skipSave: true });
      } else if (op.type === "item.add" && op.item) {
        const item = window.FridgeItems.itemFromJSON(op.item);
        if (!item) {
          continue;
        }
        itemsMap.set(item.id, item);
        itemsChanged = true;
      } else if (op.type === "item.delete") {
        if (itemsMap.has(op.id)) {
          itemsMap.delete(op.id);
          itemsChanged = true;
        }
      } else if (op.type === 'item.setLocked') {
        const item = itemsMap.get(op.id);
        if (item) item.locked = op.locked === true;
      } else if (op.type === "item.update") {
        const item = itemsMap.get(op.id);
        if (item && op.patch) {
          Object.assign(item, op.patch);
          if (item.type === "polaroid" && Object.prototype.hasOwnProperty.call(op.patch, "src")) {
            item.image = new Image();
            item.imageLoaded = false;
            item.image.onload = () => {
              item.imageLoaded = true;
            };
            item.image.src = item.src;
          }
        }
      } else if (op.type === "item.bringToFront") {
        const item = itemsMap.get(op.id);
        if (item) {
          itemsMap.delete(item.id);
          itemsMap.set(item.id, item);
          itemsChanged = true;
        }
      }
    }

    if (itemsChanged) {
      this.items = Array.from(itemsMap.values());
    }
    // A remotely deleted or replaced item can't stay in edit mode (no orphan toolbar/overlay).
    if ((this.editingNote && !this.items.includes(this.editingNote)) || (this.drawingBoard && !this.items.includes(this.drawingBoard))) {
      this._abortEditModes();
    }
  }

  isNewerRemoteState(state) {
    if (!state || !Number.isSafeInteger(state.revision)) {
      return false;
    }
    return this.lastSeenRevision === null || state.revision > this.lastSeenRevision;
  }

  receiveRemoteState(state) {
    // A snapshot already in flight when a PATCH committed cannot roll it back.
    if (state.revision < this.lastSeenRevision) return;
    this.touch.inspectState(state);
    if (!this.canApplyRemoteState()) {
      if (!this.deferredRemoteState || state.revision > this.deferredRemoteState.revision) {
        this.deferredRemoteState = state;
      }
      this.updateModePill("Update pending");
      return;
    }

    this.applyRemoteState(state);
  }

  canApplyRemoteState() {
    return (
      !this.activeItem &&
      !this.touch.busy &&
      !this.activePan &&
      !this.activeStroke &&
      !this.drawingBoard &&
      !this.editingNote &&
      !this.hasPendingLocalSave &&
      !this.hasUnsavedLocalChanges
    );
  }

  tryApplyDeferredRemoteState() {
    if (!this.deferredRemoteState || !this.canApplyRemoteState()) {
      return;
    }

    const remoteState = this.deferredRemoteState;
    this.deferredRemoteState = null;
    if (this.isNewerRemoteState(remoteState) ||
        (remoteState.revision === this.lastSeenRevision && remoteState.revision > (this.changesRevision ?? -1))) {
      this.applyRemoteState(remoteState);
    } else {
      this.updateModePill(this.canEdit ? "Saved" : "View only");
    }
  }

  applyRemoteState(state) {
    this.isApplyingRemoteState = true;
    try {
      // Metadata-only/unchanged snapshots must not discard a held preview or
      // return a visitor's camera to the initial presentation.
      const incomingItems = state.items.map(item => window.FridgeItems.itemFromJSON(item)).filter(Boolean).map(item => item.toJSON());
      const unchanged = this.boundsHydrated && JSON.stringify(this.getState().items) === JSON.stringify(incomingItems);
      if (unchanged) {
        this.updateBoardBounds(state.bounds, state.items);
        this.setSurfaceTheme(state.theme, { skipSave: true });
      } else {
        this.loadState(state, { preserveCamera: this.boundsHydrated });
      }
      this.updateLastSeenRevision(state);
      this.updateModePill("Synced", { settleToSaved: true });
      this.changesRevision = Math.max(this.changesRevision || 0, state.revision);
      this.unreadPatchAcks = this.unreadPatchAcks.filter(ack => ack.revision > this.changesRevision);
      this.showToast("Updated from shared fridge.");
    } finally {
      this.isApplyingRemoteState = false;
    }
  }

  finishInteraction() {
    this.tryApplyDeferredRemoteState();
  }

  createStarterKit() {
    const { AlphabetMagnet, StickyNote, magnetPalettes } = window.FridgeItems;
    const center = this.getVisibleWorldCenter();
    this.items = [
      new AlphabetMagnet({
        x: center.x - 120,
        y: center.y - 70,
        width: 78,
        height: 82,
        label: "A",
        rotation: -0.09,
        palette: magnetPalettes[0],
      }),
      new StickyNote({
        x: center.x + 95,
        y: center.y - 45,
        width: 170,
        height: 170,
        rotation: 0.045,
        text: "fresh start\nadd photos\nmake it yours",
      }),
    ];
  }

  addEvents() {
    window.addEventListener("resize", this.handleResize);
    window.addEventListener("keydown", this.handleKeyDown);
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("pointermove", this.handlePointerMove);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("pointercancel", event => this.handlePointerCancel(event));
    this.canvas.addEventListener("lostpointercapture", event => {
      if (event.pointerType === 'touch' && this.touch.contacts.has(event.pointerId)) this.touch.cancel();
      else if (event.pointerId === this.dragPointerId || event.pointerId === this.drawPointerId) this.handlePointerCancel(event);
    });
    this.canvas.addEventListener('contextmenu', event => event.preventDefault());
    this.canvas.addEventListener("pointerleave", this.handlePointerLeave);
    this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
    this.canvas.addEventListener("dragover", this.handleDragOver);
    this.canvas.addEventListener("drop", this.handleDrop);
    this.canvas.addEventListener("dblclick", this.handleDoubleClick);
  }


  setupHelp() {
    if (document.querySelector("#help-button")) return;
    const wrap = document.createElement("div");
    wrap.className = "help-legend";
    const button = document.createElement("button");
    button.id = "help-button";
    button.type = "button";
    button.className = "help-legend__button";
    button.textContent = "How to use";
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", "help-panel");
    const panel = document.createElement("section");
    panel.id = "help-panel";
    panel.className = "help-legend__panel";
    panel.setAttribute("aria-label", "How to use FridgeShare");
    panel.hidden = true;
    panel.innerHTML = `
      <h2>How to use</h2>
      <ul>
        <li><strong>Move:</strong> drag a magnet, note, photo or whiteboard. Drag empty fridge, or scroll, to pan.</li>
        <li><strong>Fridge door:</strong> the rounded seam marks the finite door. Pan to explore its edges; panning and zooming out stop before showing outside it. On small screens, pan to see more. Held items stop inside the seam and softly highlight the edge when they reach it.</li>
        <li><strong>Notes and whiteboards:</strong> click the pencil in the item's top-right corner to edit a note or draw on a whiteboard. Done or Esc exits.</li>
        <li><strong>Resize a note:</strong> while editing, drag the round handle at its bottom-right corner (120&ndash;400 wide, 100&ndash;400 tall). With the handle focused, arrow keys resize and Shift+arrows take bigger steps.</li>
        <li><strong>Photos:</strong> double-click a photo to edit its caption.</li>
        <li><strong>Rotate letters, emojis, and photos:</strong> new letters, emojis, and photos start with a small random upright tilt. Hold an unlocked letter, emoji, or photo and scroll the mouse wheel to rotate it in either direction. Release to keep its angle.</li>
        <li><strong>Touch:</strong> tap an item to select it and reveal its actions. Tap empty fridge to dismiss. Drag an unlocked item to move it; drag empty fridge or a locked item to pan. Pinch with two fingers to zoom the fridge, not resize items.</li>
        <li><strong>Touch rotation:</strong> hold a letter, emoji, or photo still for 400ms until the amber rotation-ready cue appears, then add a second finger and twist. Lift either finger to keep the angle. Or tap Rotate item and use the labelled slider, then Done rotating.</li>
        <li><strong>Delete:</strong> hover an item to reveal its delete button just outside the left edge. On a touchscreen, tap the item first, then deliberately tap Delete item in its actions.</li>
        <li><strong>Locked items</strong> can't be moved or edited, and view-only visitors can't make changes.</li>
      </ul>`;
    const setOpen = (open, { restoreFocus = false } = {}) => {
      panel.hidden = !open;
      button.setAttribute("aria-expanded", open ? "true" : "false");
      if (!open && restoreFocus) button.focus();
    };
    button.addEventListener("click", () => setOpen(panel.hidden));
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || panel.hidden) return;
      if (!wrap.contains(event.target) && event.target !== document.body) return;
      event.stopPropagation();
      setOpen(false, { restoreFocus: true });
    });
    wrap.append(button, panel);
    document.body.appendChild(wrap);
  }

  setupControls() {

    this.setupHelp();
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const tray = document.querySelector("#alphabet-buttons");
    const { magnetPalettes, MAGNET_STYLES, MAGNET_SIZE_PRESETS, NOTE_SIZE_PRESETS, PAPER_STYLES, PHOTO_SIZE_PRESETS } = window.FridgeItems;

    const themeSelector = document.querySelector("#surface-theme-selector");
    if (themeSelector) {
      for (const theme of FRIDGE_SURFACE_THEMES) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = theme.label;
        btn.title = theme.label;
        btn.setAttribute("aria-label", theme.label);
        btn.dataset.theme = theme.id;
        btn.style.setProperty("--surface-color", theme.swatch);
        btn.setAttribute("aria-pressed", theme.id === this.currentSurfaceTheme ? "true" : "false");
        btn.classList.toggle("is-active", theme.id === this.currentSurfaceTheme);
        btn.addEventListener("click", () => this.setSurfaceTheme(theme.id));
        themeSelector.appendChild(btn);
      }
    }

    // Style selector
    const styleSelector = document.querySelector("#magnet-style-selector");
    for (const style of MAGNET_STYLES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = style.label;
      btn.title = `Style: ${style.label}`;
      btn.setAttribute("aria-label", `Style: ${style.label}`);
      btn.dataset.style = style.id;
      btn.setAttribute("aria-pressed", style.id === "classic" ? "true" : "false");
      btn.classList.toggle("is-active", style.id === "classic");
      btn.addEventListener("click", () => {
        this.currentMagnetStyle = style.id;
        for (const b of styleSelector.querySelectorAll("button[data-style]")) {
          const active = b.dataset.style === style.id;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
        }
      });
      styleSelector.appendChild(btn);
    }

    const magnetSizeSelector = document.querySelector("#magnet-size-selector");
    if (magnetSizeSelector) {
      for (const preset of MAGNET_SIZE_PRESETS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = preset.label;
        btn.title = `Size: ${preset.label}`;
        btn.setAttribute("aria-label", `Size: ${preset.label}`);
        btn.dataset.size = preset.id;
        btn.setAttribute("aria-pressed", preset.id === this.currentMagnetSize ? "true" : "false");
        btn.classList.toggle("is-active", preset.id === this.currentMagnetSize);
        btn.addEventListener("click", () => {
          this.currentMagnetSize = preset.id;
          for (const b of magnetSizeSelector.querySelectorAll("button")) {
            const active = b.dataset.size === preset.id;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-pressed", active ? "true" : "false");
          }
        });
        magnetSizeSelector.appendChild(btn);
      }
    }

    for (const [index, letter] of alphabet.entries()) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = letter;
      button.title = `Add ${letter} magnet`;
      button.setAttribute("aria-label", `Add ${letter} magnet`);
      button.style.setProperty("--magnet-color", magnetPalettes[index % magnetPalettes.length].base);
      button.addEventListener("click", () => this.addAlphabetMagnet(letter));
      tray.appendChild(button);
    }

    const paperSelector = document.querySelector("#paper-style-selector");
    if (paperSelector) {
      for (const style of PAPER_STYLES) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = style.label;
        btn.title = style.label;
        btn.setAttribute("aria-label", style.label);
        btn.dataset.style = style.id;
        btn.style.setProperty("--paper-color", style.swatch);
        btn.setAttribute("aria-pressed", style.id === this.currentPaperStyle ? "true" : "false");
        btn.classList.toggle("is-active", style.id === this.currentPaperStyle);
        btn.addEventListener("click", () => {
          this.currentPaperStyle = style.id;
          for (const b of paperSelector.querySelectorAll("button")) {
            const active = b.dataset.style === style.id;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-pressed", active ? "true" : "false");
          }
        });
        paperSelector.appendChild(btn);
      }
    }

    const { PHOTO_STYLES } = window.FridgeItems;
    const photoSelector = document.querySelector("#photo-style-selector");
    if (photoSelector) {
      for (const style of PHOTO_STYLES) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = style.label;
        btn.title = style.label;
        btn.setAttribute("aria-label", style.label);
        btn.dataset.style = style.id;
        btn.style.setProperty("--photo-color", style.swatch);
        btn.setAttribute("aria-pressed", style.id === this.currentPhotoStyle ? "true" : "false");
        btn.classList.toggle("is-active", style.id === this.currentPhotoStyle);
        btn.addEventListener("click", () => {
          this.currentPhotoStyle = style.id;
          for (const b of photoSelector.querySelectorAll("button")) {
            const active = b.dataset.style === style.id;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-pressed", active ? "true" : "false");
          }
        });
        photoSelector.appendChild(btn);
      }
    }

    const noteSizeSelector = document.querySelector("#note-size-selector");
    if (noteSizeSelector) {
      for (const preset of NOTE_SIZE_PRESETS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = preset.label;
        btn.title = `Size: ${preset.label}`;
        btn.setAttribute("aria-label", `Size: ${preset.label}`);
        btn.dataset.size = preset.id;
        btn.setAttribute("aria-pressed", preset.id === this.currentNoteSize ? "true" : "false");
        btn.classList.toggle("is-active", preset.id === this.currentNoteSize);
        btn.addEventListener("click", () => {
          this.currentNoteSize = preset.id;
          for (const b of noteSizeSelector.querySelectorAll("button")) {
            const active = b.dataset.size === preset.id;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-pressed", active ? "true" : "false");
          }
        });
        noteSizeSelector.appendChild(btn);
      }
    }

    document.querySelector("#add-note-button").addEventListener("click", () => this.addStickyNote());

    const addBoardBtn = document.querySelector("#add-board-button");
    if (addBoardBtn) {
      addBoardBtn.addEventListener("click", () => this.addDryEraseBoard());
    }

    const photoSizeSelector = document.querySelector("#photo-size-selector");
    if (photoSizeSelector) {
      for (const preset of PHOTO_SIZE_PRESETS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = preset.label;
        btn.title = `Size: ${preset.label}`;
        btn.setAttribute("aria-label", `Size: ${preset.label}`);
        btn.dataset.size = preset.id;
        btn.setAttribute("aria-pressed", preset.id === this.currentPhotoSize ? "true" : "false");
        btn.classList.toggle("is-active", preset.id === this.currentPhotoSize);
        btn.addEventListener("click", () => {
          this.currentPhotoSize = preset.id;
          for (const b of photoSizeSelector.querySelectorAll("button")) {
            const active = b.dataset.size === preset.id;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-pressed", active ? "true" : "false");
          }
        });
        photoSizeSelector.appendChild(btn);
      }
    }

    document.querySelector("#export-button").addEventListener("click", () => {
      window.FridgeStorage.exportFile(this.getState());
      this.showToast("Exported open-fridge.fridge.");
    });
    document.querySelector("#reset-button").addEventListener("click", () => this.reset());

    const importInput = document.querySelector("#import-file");
    document.querySelector("#import-button").addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", async () => {
      if (!this.access.capabilities.manageBoard) { importInput.value = ''; return; }
      try {
        const state = await window.FridgeStorage.importFile(importInput.files[0]);
        this.loadState(state);
        this.scheduleSave();
        this.showToast("Fridge imported.");
      } catch (error) {
        this.showToast(error.message || "Import failed.");
      } finally {
        importInput.value = "";
      }
    });

    const photoInput = document.querySelector("#photo-file");
    document.querySelector("#add-photo-button").addEventListener("click", () => photoInput.click());
    photoInput.addEventListener("change", async () => {
      const file = photoInput.files[0];
      if (!file) {
        return;
      }
      try {
        if (!this.canUsePhotoFile(file)) {
          return;
        }
        const point = this.getVisibleWorldCenter();
        const src = await this.createPhotoSource(file);
        if (this.addPolaroid(src, point)) this.showToast("Polaroid added.");
      } catch (error) {
        this.showToast(error.message || "Photo upload failed.");
      } finally {
        photoInput.value = "";
      }
    });

    const kitTray = document.querySelector("#kit-tray");
    const tabs = kitTray.querySelectorAll(".kit-tray__tab");
    const panels = kitTray.querySelectorAll(".kit-tray__panel");
    const setExpanded = (expanded) => {
      kitTray.classList.toggle("is-collapsed", !expanded);
      for (const tab of tabs) {
        tab.setAttribute("aria-expanded", String(expanded && tab.classList.contains("is-active")));
      }
    };
    this.setTrayExpanded = setExpanded;

    for (const tab of tabs) {
      tab.tabIndex = tab.classList.contains("is-active") ? 0 : -1;
      tab.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        const available = Array.from(tabs).filter(candidate => candidate.isConnected && !candidate.hidden);
        const index = available.indexOf(tab);
        const next = event.key === "Home" ? 0 : event.key === "End" ? available.length - 1
          : (index + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + available.length) % available.length;
        event.preventDefault();
        available[next]?.focus();
        if (available[next] === tab) setExpanded(true);
        else available[next]?.click();
      });
      tab.addEventListener("click", () => {
        const expanded = !tab.classList.contains("is-active") || kitTray.classList.contains("is-collapsed");
        const targetPanel = tab.dataset.tab;
        for (const t of tabs) {
          t.classList.toggle("is-active", t === tab);
          t.setAttribute("aria-selected", t === tab ? "true" : "false");
          t.tabIndex = t === tab ? 0 : -1;
        }
        for (const panel of panels) {
          panel.classList.toggle("is-hidden", panel.dataset.panel !== targetPanel);
        }
        setExpanded(expanded);
      });
    }

    const trayToggle = document.querySelector("#tray-toggle");
    trayToggle.addEventListener("click", () => {
      setExpanded(false);
      kitTray.querySelector('.kit-tray__tab.is-active')?.focus({ preventScroll: true });
    });
    setExpanded(!kitTray.classList.contains("is-collapsed"));

    this.initTrayStyle();
    this.setupEmojiPanel();
    this.applyAccessMode();
  }

  async copyText(value) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return;
    }

    const input = document.createElement("textarea");
    input.value = value;
    input.setAttribute("readonly", "");
    input.style.position = "fixed";
    input.style.left = "-9999px";
    document.body.appendChild(input);
    input.select();
    document.execCommand("copy");
    input.remove();
  }

  // Fixed-screen links cannot scale with the papers on compact canvases.
  // Select a linked paper instead; its navigation stays independent of editing.
  compactProjectLinks() {
    if (window.matchMedia('(max-width: 650px), (max-height: 500px)').matches) return true;
    const linked = this.items.filter(item => /^https?:\/\//i.test(item.link || ''));
    if (linked.length < 2) return false;
    // Measure the real fixed-screen label once, including padding. Breakpoints
    // alone miss short desktop windows and user zoom-out on a large canvas.
    if (!this.projectLinkSize) {
      const probe = document.createElement('a');
      probe.className = 'item-project-link'; probe.textContent = 'Open project ↗';
      probe.style.visibility = 'hidden';
      document.body.append(probe);
      const rect = probe.getBoundingClientRect();
      this.projectLinkSize = { width: rect.width, height: rect.height };
      probe.remove();
    }
    const { width, height } = this.projectLinkSize;
    const points = linked.map(item => this.worldToViewport({ x: item.x, y: this.getItemBounds(item).maxY }));
    return points.some((a, i) => points.slice(i + 1).some(b =>
      Math.abs(a.x - b.x) < width && Math.abs(a.y - b.y) < height));
  }

  renderItemLinks() {
    this.itemLinks ||= new Map();
    const compact = this.compactProjectLinks();
    if (this.projectLinksCompact !== compact) {
      this.projectLinksCompact = compact;
      this.touch?.rebuildActions();
    }
    const visible = new Set();
    for (const item of this.items) {
      if (compact || !item.link || !/^https?:\/\//i.test(item.link)) continue;
      visible.add(item.id);
      let anchor = this.itemLinks.get(item.id);
      if (!anchor) {
        anchor = document.createElement('a'); anchor.className = 'item-project-link'; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
        anchor.textContent = 'Open project ↗';
        document.body.append(anchor); this.itemLinks.set(item.id, anchor);
      }
      anchor.href = item.link;
      anchor.setAttribute('aria-label', `Open project: ${item.text || item.caption || item.type}`);
      // Place the control below the rotated paper, never over its last line.
      const bounds = this.getItemBounds(item);
      const point = this.worldToViewport({ x:item.x, y:bounds.maxY });
      point.y += 8;
      const rect = this.canvas.getBoundingClientRect();
      anchor.style.left = `${rect.left + point.x}px`; anchor.style.top = `${rect.top + point.y}px`;
    }
    for (const [id, anchor] of this.itemLinks) if (!visible.has(id)) { anchor.remove(); this.itemLinks.delete(id); }
  }

  canEditItem(item) {
    return this.canEdit && (!item?.locked || Boolean(this.access.capabilities.manageLocks));
  }

  setItemLocked(item, locked) {
    if (!this.access.capabilities.manageLocks) return;
    item.locked = locked;
    this.recordLocalOp({ type: 'item.setLocked', id: item.id, locked });
  }

  discardPendingWrites() {
    this.touch.cancel({ clearSelection: true });
    if (this.activeItem && this.dragOriginal) Object.assign(this.activeItem, this.dragOriginal, { isDragging: false });
    const pointers = [this.dragPointerId, this.activePan?.pointerId, this.pendingDelete?.pointerId];
    this.dragPointerId = null; this.dragOriginal = null; this.activePan = null; this.pendingDelete = null;
    for (const id of pointers) if (id != null && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    this.writeEpoch += 1;
    this.localSaveVersion += 1;
    window.clearTimeout(this.patchFlushTimer);
    const pendingIds = new Set([...this.pendingPatchOps, ...(this.pendingPatchBatch?.ops || [])].map((op) => op.id).filter(Boolean));
    // Whole-board saves (no patch ops) can't be attributed to one item.
    const hadPendingSave = this.hasPendingLocalSave && (!this.isRemoteMode() || typeof this.persistence.saveOps !== "function");
    this.pendingPatchOps = [];
    this.hasUnsavedLocalChanges = false;
    this.pendingPatchBatch = null;
    this.unreadPatchAcks = [];
    this.patchBatchLimit = 100;
    this.patchRecoveryNeeded = false;
    this.rejectedPatchMessage = null;
    this.hasPendingLocalSave = false;
    this.deferredRemoteState = null;
    if (this.activeItem) { this.activeItem.isDragging = false; this.activeItem = null; }
    this.activeRotationPointerId = null;
    this._abortEditModes(hadPendingSave ? true : pendingIds);
  }

  setAccess(access) {
    const previous = this.access;
    this.access = access;
    this.canEdit = Boolean(access.capabilities?.editItems);
    if ((previous.expiresAt && !access.expiresAt) || (previous.capabilities?.manageBoard && !access.capabilities?.manageBoard) || (previous.capabilities?.editItems && !this.canEdit)) {
      this.discardPendingWrites();
      this.persistence.load().then(state => { if (state) this.applyRemoteState(state); }).catch(() => {});
    }
    this.applyAccessMode();
    this.updateModePill(this.canEdit ? (this.hasUnsavedLocalChanges ? 'Saving' : 'Saved') : 'View only');
  }

  handleAccessOrResetError(error) {
    if (error?.status === 409 && (error.body?.code === 'DEMO_RESET' || error.body?.error === 'DEMO_RESET')) {
      this.discardPendingWrites();
      this.canEdit = false;
      location.reload();
      return true;
    }
    if (error?.status === 401 || error?.status === 403) {
      this.discardPendingWrites();
      this.accessController?.refresh().catch(() => {});
      this.persistence.load().then(state => { if (state) this.applyRemoteState(state); }).catch(() => {});
      this.showToast('Access changed. Unlock again to continue.');
      return true;
    }
    return false;
  }

  applyAccessMode() {
    if (!this.canEdit) this.updateModePill("View only");
    for (const selector of [
      "#export-button",
      "#import-button",
      "#reset-button",
      "#alphabet-buttons",
      "#magnet-style-selector",
      "#magnet-size-selector",
      "#paper-style-selector",
      "#note-size-selector",
      "#photo-style-selector",
      "#photo-size-selector",
      "#emoji-category-bar",
      "#emoji-grid",
      "#surface-theme-selector",
      "#add-note-button",
      "#add-photo-button",
      "#add-board-button",
    ]) {
      const el = document.querySelector(selector);
      if (el) {
        el.hidden = ['#import-button','#reset-button','#surface-theme-selector'].includes(selector) ? !this.access.capabilities.manageBoard : !this.canEdit;
      }
    }
    for (const section of document.querySelectorAll("[data-appearance-manage-board]")) {
      section.hidden = !this.access.capabilities.manageBoard;
    }
    for (const section of document.querySelectorAll("[data-appearance-board-files]")) {
      section.hidden = !this.canEdit && !this.access.capabilities.manageBoard;
      const description = section.querySelector('p');
      if (description) description.textContent = this.access.capabilities.manageBoard
        ? 'Export a copy, import a saved fridge, or start fresh.'
        : 'Export a copy of this fridge.';
    }
  }

  setupEmojiPanel() {
    const categoryBar = document.querySelector("#emoji-category-bar");
    const emojiGrid = document.querySelector("#emoji-grid");
    let loaded = false;

    const showGroup = (group, activeCategoryBtn) => {
      emojiGrid.innerHTML = "";
      for (const emoji of group.emojis) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = emoji;
        btn.title = emoji;
        btn.setAttribute("aria-label", emoji);
        btn.addEventListener("click", () => this.addEmojiSticker(emoji));
        emojiGrid.appendChild(btn);
      }
      for (const b of categoryBar.querySelectorAll("button")) {
        b.classList.toggle("is-active", b === activeCategoryBtn);
      }
    };

    const loadEmojis = async () => {
      if (loaded) return;
      loaded = true;
      emojiGrid.textContent = "Loading...";
      try {
        const groups = await window.EmojiData.load();
        categoryBar.innerHTML = "";
        for (const group of groups) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = group.icon;
          btn.title = group.name;
          btn.setAttribute("aria-label", group.name);
          btn.addEventListener("click", () => showGroup(group, btn));
          categoryBar.appendChild(btn);
        }
        if (groups.length) showGroup(groups[0], categoryBar.querySelector("button"));
      } catch {
        emojiGrid.textContent = "Could not load emoji data.";
      }
    };

    // Lazy-load when the emoji tab is first activated.
    const emojiTab = document.querySelector('[data-tab="emoji"]');
    if (emojiTab) emojiTab.addEventListener("click", loadEmojis, { once: true });
  }

  handleResize() {
    const rect = this.canvas.getBoundingClientRect();
    this.width = rect.width;
    this.height = rect.height;
    const oldWorld = { ...this.world };
    const pixelRatio = window.devicePixelRatio || 1;
    this.canvas.width = Math.floor(rect.width * pixelRatio);
    this.canvas.height = Math.floor(rect.height * pixelRatio);
    // Assigning even the same dimensions clears the canvas backing store.
    this.invalidatePaint();
    this.ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    this.refreshWorld(oldWorld);
    this.clampCamera();
    if (this.demo && this.demoViewInitialized) this.fitDemoView();
    this.repositionEditOverlay();
    this.repositionDrawToolbar();
    this.touch.rebuildActions();
  }

  handlePointerDown(event) {
    if (this.touch.down(event)) return;
    // The held magnet owns the interaction until its pointer releases it.
    if (this.activeItem || this.activePan || this.activeStroke || this.pendingDelete || this.touch.contacts.size) return;
    const viewportPoint = this.getViewportPointer(event);
    const worldPoint = this.viewportToWorld(viewportPoint);
    const item = this.getTopItemAt(worldPoint);

    this.unlockAudio();

    if (this.compactProjectLinks() && item?.link && !this.editingNote && !this.drawingBoard) {
      this.touch.select(item);
      if (!this.touch.editable(item)) return;
    } else if (this.compactProjectLinks() && !item) this.touch.select(null);
    if (item && !this.canEditItem(item)) return;
    if (event.pointerType !== 'mouse') {
      if (this.hoveredItem) this.hoveredItem.isHovered = false;
      this.hoveredItem = item;
      if (item) item.isHovered = true;
    }
    if (!this.canEdit) {
      if (!item) {
        this.canvas.setPointerCapture(event.pointerId);
        this.canvas.classList.add("is-dragging");
        this.activePan = {
          pointerId: event.pointerId,
          startPointer: viewportPoint,
          startCamera: { ...this.camera },
        };
      }
      return;
    }

    // Pencil toggle (notes and whiteboards), mouse or touch. Handled before drawing,
    // delete and drag logic so it never starts a stroke, deletion or drag.
    const toggleItem = this._editToggleTargetAt(worldPoint, item, event);
    if (toggleItem) {
      event.preventDefault();
      this.toggleItemEditMode(toggleItem);
      return;
    }

    const deleteHit = Boolean(item && item.deleteContains(worldPoint));

    // Draw mode: the board surface draws; any other press just closes the mode.
    if (this.drawingBoard && !(deleteHit && item === this.drawingBoard)) {
      if (this.activeStroke) return;
      if (this.drawingBoard.contains(worldPoint)) {
        this.drawPointerId = event.pointerId;
        this.canvas.setPointerCapture(event.pointerId);
        const localPt = this._worldToBoardLocal(worldPoint, this.drawingBoard);
        this.activeStroke = { color: this.currentMarkerColor, size: 4, points: [localPt] };
        this.drawingBoard._liveStroke = this.activeStroke;
        return;
      }
      this.exitBoardDrawMode();
      return;
    }

    // Any canvas press while a note is being edited only exits edit mode (no drag, and no
    // click-through delete of another item). The edited note's own delete stays deliberate.
    if (this.editingNote && !(deleteHit && item === this.editingNote)) {
      this.exitNoteEditMode();
      return;
    }

    // Destructive controls activate on deliberate release, never on initial DOWN.
    if (deleteHit) {
      this.pendingDelete = { item, pointerId: event.pointerId };
      this.canvas.setPointerCapture(event.pointerId);
      return;
    }

    // Normal drag / pan from here. Locks never acquire movement ownership,
    // including administrators who can deliberately unlock/delete an item.
    this.canvas.setPointerCapture(event.pointerId);
    this.canvas.classList.add("is-dragging");

    if (!item || item.locked) {
      this.activePan = {
        pointerId: event.pointerId,
        startPointer: viewportPoint,
        startCamera: { ...this.camera },
      };
      return;
    }

    this.activeItem = item;
    this.dragPointerId = event.pointerId;
    this.dragOriginal = this.touch.geometry(item);
    this.activeRotationPointerId = ['alphabet', 'emoji', 'polaroid'].includes(item.type) && event.button === 0 ? event.pointerId : null;
    item.isDragging = true;
    item.vx = 0;
    item.vy = 0;
    item.angularVelocity = 0;
    item.scale = 1.045;
    this.constrainItem(item);

    this.pointerOffset.x = item.x - worldPoint.x;
    this.pointerOffset.y = item.y - worldPoint.y;
    this.lastPointer = { ...worldPoint, time: performance.now() };
    this.pointerVelocity = { x: 0, y: 0 };
    this.bringToFront(item);
    this.recordLocalOp({ type: "item.bringToFront", id: item.id });
  }

  handlePointerMove(event) {
    if (this.touch.move(event)) return;
    if (this.activeItem && event.pointerId !== this.dragPointerId) return;
    if (this.activeRotationPointerId !== null && event.pointerId !== this.activeRotationPointerId) return;
    // Draw mode: extend current stroke
    if (this.drawingBoard && this.activeStroke && event.pointerId === this.drawPointerId) {
      const worldPoint = this.viewportToWorld(this.getViewportPointer(event));
      const localPt = this._worldToBoardLocal(worldPoint, this.drawingBoard);
      this.activeStroke.points.push(localPt);
      return;
    }

    if (this.activePan && this.activePan.pointerId === event.pointerId) {
      const point = this.getViewportPointer(event);
      this.camera.x = this.activePan.startCamera.x - (point.x - this.activePan.startPointer.x) / this.camera.scale;
      this.camera.y = this.activePan.startCamera.y - (point.y - this.activePan.startPointer.y) / this.camera.scale;
      this.clampCamera();
      this.repositionDrawToolbar();
      return;
    }

    if (!this.activeItem && !this.activeStroke && !this.activePan) {
      this._updatePencilHover(event);
    }

    // Hover tracking drives edit affordance visibility and cursor shape.
    // Skipped in draw mode to preserve the crosshair cursor.
    if (!this.activeItem && !this.editingNote && !this.drawingBoard) {
      const worldPoint = this.viewportToWorld(this.getViewportPointer(event));
      const hovered = this.getTopItemAt(worldPoint);

      if (this.hoveredItem !== hovered) {
        if (this.hoveredItem) this.hoveredItem.isHovered = false;
        this.hoveredItem = hovered;
        if (this.hoveredItem) this.hoveredItem.isHovered = true;
      }

      if (hovered && hovered.deleteContains(worldPoint)) {
        this.canvas.style.cursor = "pointer";
      } else if (hovered && hovered.pencilHover) {
        this.canvas.style.cursor = "pointer";
      } else if (hovered && hovered.type === "polaroid") {
        this.canvas.style.cursor = "pointer";
      } else {
        this.canvas.style.cursor = "";
      }

      // Caption tooltip for frame styles that don't render captions inline.
      const tooltipStyles = ["sticker-cutout", "tape-corners", "magnetic-frame"];
      if (
        hovered &&
        hovered.type === "polaroid" &&
        hovered.caption &&
        tooltipStyles.includes(hovered.frameStyle)
      ) {
        this._showCaptionTooltip(hovered.caption, event.clientX, event.clientY);
      } else {
        this._hideCaptionTooltip();
      }
    }

    if (!this.activeItem) {
      return;
    }

    const point = this.viewportToWorld(this.getViewportPointer(event));
    const now = performance.now();
    const elapsed = Math.max(16, now - this.lastPointer.time);

    this.pointerVelocity = {
      x: ((point.x - this.lastPointer.x) / elapsed) * 16.67,
      y: ((point.y - this.lastPointer.y) / elapsed) * 16.67,
    };

    this.activeItem.x = point.x + this.pointerOffset.x;
    this.activeItem.y = point.y + this.pointerOffset.y;
    if (!['alphabet', 'emoji', 'polaroid'].includes(this.activeItem.type)) {
      this.activeItem.rotation += this.pointerVelocity.x * 0.0008;
    }
    this.constrainItem(this.activeItem);
    this.lastPointer = { ...point, time: now };
  }

  handlePointerUp(event) {
    if (this.touch.up(event)) return;
    if (this.pendingDelete?.pointerId === event.pointerId) {
      const { item } = this.pendingDelete;
      this.pendingDelete = null;
      if (this.canvas.hasPointerCapture(event.pointerId)) this.canvas.releasePointerCapture(event.pointerId);
      const point = this.viewportToWorld(this.getViewportPointer(event));
      if (this.items.includes(item) && this.canEditItem(item) && item.deleteContains(point)) {
        if (item === this.editingNote || item === this.drawingBoard) this._abortEditModes();
        this.items = this.items.filter(candidate => candidate !== item);
        if (this.hoveredItem === item) this.hoveredItem = null;
        this.recordLocalOp({ type: 'item.delete', id: item.id });
      }
      return;
    }
    if (this.activeItem && event.pointerId !== this.dragPointerId) return;
    if (this.activeRotationPointerId !== null && event.pointerId !== this.activeRotationPointerId) return;
    // Draw mode: finalize current stroke
    if (this.drawingBoard && this.activeStroke && event.pointerId === this.drawPointerId) {
      this.drawingBoard.strokes.push(this.activeStroke);
      this.drawingBoard._liveStroke = null;
      this.activeStroke = null;
      this.drawPointerId = null;
      this.recordLocalOp({ type: "item.update", id: this.drawingBoard.id, patch: { strokes: this.drawingBoard.strokes } });
      if (this.canvas.hasPointerCapture(event.pointerId)) {
        this.canvas.releasePointerCapture(event.pointerId);
      }
      this.finishInteraction();
      return;
    }

    if (this.activePan && this.activePan.pointerId === event.pointerId) {
      if (this.canvas.hasPointerCapture(event.pointerId)) {
        this.canvas.releasePointerCapture(event.pointerId);
      }
      this.canvas.classList.remove("is-dragging");
      this.activePan = null;
      this.finishInteraction();
      return;
    }

    if (!this.activeItem) {
      return;
    }

    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
    this.canvas.classList.remove("is-dragging");

    this.activeItem.isDragging = false;
    this.activeItem.drop(this.pointerVelocity);
    this.constrainItem(this.activeItem);
    const movedItem = this.activeItem;
    if (['alphabet', 'emoji', 'polaroid'].includes(movedItem.type)) {
      movedItem.angularVelocity = 0; // Keep the chosen item orientation on release.
    }
    this.playClack();
    this.activeItem = null;
    this.dragPointerId = null;
    this.dragOriginal = null;
    this.activeRotationPointerId = null;
    this.lastPointer = null;
    this.recordLocalOp({
      type: "item.update",
      id: movedItem.id,
      patch: {
        x: movedItem.x,
        y: movedItem.y,
        rotation: movedItem.rotation,
      },
    });
    this.finishInteraction();
  }

  handlePointerCancel(event) {
    if (this.touch.up(event, true)) return;
    if (event.pointerId === this.drawPointerId) {
      if (this.drawingBoard) this.drawingBoard._liveStroke = null;
      this.activeStroke = null; this.drawPointerId = null;
    }
    if (event.pointerId === this.dragPointerId) {
      if (this.activeItem && this.dragOriginal) Object.assign(this.activeItem, this.dragOriginal, { isDragging: false });
      this.activeItem = null; this.dragPointerId = null; this.dragOriginal = null;
      this.activeRotationPointerId = null; this.lastPointer = null;
    }
    if (event.pointerId === this.activePan?.pointerId) this.activePan = null;
    if (event.pointerId === this.pendingDelete?.pointerId) this.pendingDelete = null;
    if (this.canvas.hasPointerCapture(event.pointerId)) this.canvas.releasePointerCapture(event.pointerId);
    this.canvas.classList.remove('is-dragging');
    this.finishInteraction();
  }

  handleDragOver(event) {
    event.preventDefault();
  }

  handleWheel(event) {
    event.preventDefault();
    if (this.touch.busy || this.touch.contacts.size || this.activeStroke || this.editingNote || this.drawingBoard) return;
    const magnet = this.activeItem;
    if (this.activeRotationPointerId !== null && magnet && ['alphabet', 'emoji', 'polaroid'].includes(magnet.type) && magnet.isDragging && !magnet.locked && this.canEditItem(magnet)) {
      // Normalize complete turns to stay inside the persisted rotation bounds.
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.canvas.clientHeight : 1;
      const turn = Math.PI * 2;
      const rotation = magnet.rotation + event.deltaY * unit * 0.003;
      magnet.rotation = ((rotation + Math.PI) % turn + turn) % turn - Math.PI;
      magnet.angularVelocity = 0;
      this.constrainItem(magnet);
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
      this.zoomCameraAt(this.camera.scale * Math.exp(-event.deltaY * unit * 0.002), this.getViewportPointer(event));
      this.repositionDrawToolbar();
      return;
    }
    this.camera.x += event.deltaX / this.camera.scale;
    this.camera.y += event.deltaY / this.camera.scale;
    this.clampCamera();
    this.repositionDrawToolbar();
  }

  async handleDrop(event) {
    event.preventDefault();
    if (!this.canEdit) {
      return;
    }
    const file = Array.from(event.dataTransfer.files).find((candidate) => candidate.type.startsWith("image/"));
    if (!file) {
      this.showToast("Drop a local image to make a Polaroid.");
      return;
    }
    if (!this.canUsePhotoFile(file)) {
      return;
    }

    const point = this.viewportToWorld(this.getViewportPointer(event));
    try {
      const src = await this.createPhotoSource(file);
      if (this.addPolaroid(src, point)) this.showToast("Polaroid added.");
    } catch (error) {
      this.showToast(error.message || "Photo upload failed.");
    }
  }

  canUsePhotoFile(file) {
    if (!file.type || !/^image\/(png|jpeg|jpg|gif|webp)$/i.test(file.type)) {
      this.showToast("Use a PNG, JPEG, GIF, or WebP image.");
      return false;
    }
    if (file.size > MAX_PHOTO_FILE_BYTES) {
      this.showToast("Images must be 1 MB or smaller.");
      return false;
    }
    return true;
  }

  async createPhotoSource(file) {
    if (this.persistence && typeof this.persistence.uploadImage === "function") {
      this.showToast("Uploading photo...");
      const epoch = this.writeEpoch;
      try {
        const uploaded = await this.persistence.uploadImage(file);
        if (epoch !== this.writeEpoch) throw new Error('Board access changed. Please try the upload again.');
        return uploaded.src;
      } catch (error) { this.handleAccessOrResetError(error); throw error; }
    }
    return window.FridgeStorage.readFileAsDataUrl(file);
  }

  handleDoubleClick(event) {
    if (!this.canEdit) {
      return;
    }
    const viewportPoint = this.getViewportPointer(event);
    const worldPoint = this.viewportToWorld(viewportPoint);
    const item = this.getTopItemAt(worldPoint);
    if (item && item.type === "polaroid") {
      this.editPolaroidCaption(item);
    }
  }

  editPolaroidCaption(item) {
    if (!this.canEditItem(item)) return;
    const current = item.caption || "";
    const result = window.prompt("Caption:", current);
    if (result === null) return;
    item.caption = result.trim().slice(0, 60);
    this.recordLocalOp({ type: "item.update", id: item.id, patch: { caption: item.caption } });
  }

  handleKeyDown(event) {
    if (document.querySelector("#appearance-dialog")?.open || event.target?.closest?.("#appearance-dialog")) return;
    if (!this.canEdit) {
      return;
    }
    if (event.key === "Escape") {
      if (this.drawingBoard) this.exitBoardDrawMode();
      if (this.editingNote) this.exitNoteEditMode();
    }
  }

  handlePointerLeave(event) {
    if (event?.pointerType === 'touch') return; // Touch selection stays until the next tap.
    if (this.hoveredItem) {
      this.hoveredItem.isHovered = false;
      this.hoveredItem = null;
    }
    this._hideCaptionTooltip();
    this._clearPencilHover();
    // Preserve crosshair when still in draw mode
    if (!this.drawingBoard) {
      this.canvas.style.cursor = "";
    }
  }

  // Alphabet magnets

  canCreateItem() {
    if (!this.canEdit) return false;
    if (this.items.length >= 200) {
      this.showToast("This fridge is full (200 items). Delete an item before adding another.");
      return false;
    }
    return true;
  }

  addAlphabetMagnet(letter) {
    if (!this.canCreateItem()) {
      return;
    }
    const { AlphabetMagnet, magnetPalettes, MAGNET_SIZE_PRESETS } = window.FridgeItems;
    const index = letter.charCodeAt(0) - 65;
    const center = this.getVisibleWorldCenter();
    const magnetPresets = MAGNET_SIZE_PRESETS || [];
    const sizePreset = magnetPresets.find((p) => p.id === this.currentMagnetSize) || { width: 68, height: 72 };
    const item = new AlphabetMagnet({
        x: center.x - 90 + (index % 8) * 18,
        y: center.y - 70 + (index % 5) * 12,
        width: sizePreset.width,
        height: sizePreset.height,
        label: letter,
        rotation: (Math.random() - 0.5) * 0.22,
        palette: magnetPalettes[index % magnetPalettes.length],
        magnetStyle: this.currentMagnetStyle,
        sizePreset: this.currentMagnetSize,
      });
    this.items.push(item);
    this.constrainItem(item);
    this.playClack();
    this.recordLocalOp({ type: "item.add", item: item.toJSON() });
  }

  addStickyNote() {
    if (!this.canCreateItem()) {
      return;
    }
    const { StickyNote, NOTE_SIZE_PRESETS } = window.FridgeItems;
    const center = this.getVisibleWorldCenter();
    const notePresets = NOTE_SIZE_PRESETS || [];
    const sizePreset = notePresets.find((p) => p.id === this.currentNoteSize) || { width: 176, height: 176 };
    const note = new StickyNote({
      x: center.x,
      y: center.y,
      width: sizePreset.width,
      height: sizePreset.height,
      rotation: (Math.random() - 0.5) * 0.18,
      text: "",
      paperStyle: this.currentPaperStyle,
      sizePreset: this.currentNoteSize,
    });
    this.items.push(note);
    this.constrainItem(note);
    this.playClack();
    this.recordLocalOp({ type: "item.add", item: note.toJSON() });
    this.enterNoteEditMode(note);
  }

  addEmojiSticker(emoji) {
    if (!this.canCreateItem()) {
      return;
    }
    const { EmojiSticker } = window.FridgeItems;
    const center = this.getVisibleWorldCenter();
    const item = new EmojiSticker({
        x: center.x + (Math.random() - 0.5) * 140,
        y: center.y + (Math.random() - 0.5) * 80,
        width: 72,
        height: 72,
        rotation: (Math.random() - 0.5) * 0.2,
        emoji,
      });
    this.items.push(item);
    this.constrainItem(item);
    this.playClack();
    this.recordLocalOp({ type: "item.add", item: item.toJSON() });
  }

  // Dry erase board

  addDryEraseBoard() {
    if (!this.canCreateItem()) {
      return;
    }
    const { DryEraseBoardItem } = window.FridgeItems;
    const center = this.getVisibleWorldCenter();
    const board = new DryEraseBoardItem({
      x: center.x + (Math.random() - 0.5) * 100,
      y: center.y + (Math.random() - 0.5) * 60,
      width: 320,
      height: 220,
      rotation: (Math.random() - 0.5) * 0.06,
      strokes: [],
    });
    this.items.push(board);
    this.constrainItem(board);
    this.playClack();
    this.recordLocalOp({ type: "item.add", item: board.toJSON() });
  }

  // Shared helpers for the pencil toggle.
  _editToggleTargetAt(worldPoint, item, event) {
    const touchy = event && event.pointerType && event.pointerType !== "mouse";
    // Larger targets for touch; stay readable when zoomed out.
    const radius = Math.min(34, (touchy ? 24 : 18) / Math.max(this.camera.scale, 0.5));
    for (const candidate of [item, this.editingNote, this.drawingBoard]) {
      if (candidate && this.canEditItem(candidate) && candidate.editToggleContains(worldPoint, radius)) {
        return candidate;
      }
    }
    return null;
  }

  _clearPencilHover() {
    for (const candidate of this.items) candidate.pencilHover = false;
  }

  _updatePencilHover(event) {
    if (event.pointerType && event.pointerType !== "mouse") return;
    const worldPoint = this.viewportToWorld(this.getViewportPointer(event));
    const target = this._editToggleTargetAt(worldPoint, this.getTopItemAt(worldPoint), event);
    for (const candidate of this.items) candidate.pencilHover = candidate === target;
    if (target) this.canvas.style.cursor = "pointer";
    else if (this.drawingBoard) this.canvas.style.cursor = "crosshair";
  }

  toggleItemEditMode(item) {
    if (item.isEditing) {
      if (item === this.drawingBoard) this.exitBoardDrawMode();
      if (item === this.editingNote) this.exitNoteEditMode();
      return;
    }
    if (item.type === "note") this.enterNoteEditMode(item);
    else if (item.type === "dryEraseBoard") this.enterBoardDrawMode(item);
  }

  // Discard in-progress edit/draw state without saving. Used when access is lost.
  // `unsavedIds` (a Set of item ids, or true for "everything") names items whose recent
  // local writes were just discarded unsent; only those revert to their entry snapshot.
  // Strokes already acknowledged/flushed are never rolled back.
  _abortEditModes(unsavedIds) {
    const note = this.editingNote;
    const board = this.drawingBoard;
    const pointerId = this.drawPointerId;
    this.editingNote = null;
    this.drawingBoard = null;
    if (note) {
      note.isEditing = false;
      if (typeof this._noteTextAtEntry === "string") note.text = this._noteTextAtEntry;
      // An in-flight resize never survives; an unsent finished one reverts like text does.
      const resize = this._resize;
      if (resize) {
        Object.assign(note, resize.geom);
      } else if (this._noteGeomAtEntry && (unsavedIds === true || unsavedIds?.has(note.id))) {
        Object.assign(note, this._noteGeomAtEntry);
      }
    }
    if (this._resize) {
      const handle = this.noteResizeHandle;
      if (handle?.hasPointerCapture?.(this._resize.pointerId)) handle.releasePointerCapture(this._resize.pointerId);
      this._resize = null;
    }
    this.noteResizeHandle?.remove();
    this.noteResizeHandle = null;
    this._noteGeomAtEntry = null;
    if (board) {
      board.isEditing = false;
      board._liveStroke = null;
      if (this._strokesAtEntry && (unsavedIds === true || unsavedIds?.has(board.id))) {
        board.strokes = this._strokesAtEntry;
      }
    }
    if (pointerId !== null && pointerId !== undefined && this.canvas.hasPointerCapture?.(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }
    this.activeStroke = null;
    this.drawPointerId = null;
    this.editOverlay?.remove(); this.editOverlay = null;
    this.drawToolbar?.remove(); this.drawToolbar = null;
    this.noteToolbar?.remove(); this.noteToolbar = null;
    this._noteTextAtEntry = null;
    this._strokesAtEntry = null;
    this.canvas.style.cursor = "";
    this.canvas.classList.remove("is-dragging");
    this._clearPencilHover();
  }

  enterBoardDrawMode(board) {
    if (!this.canEditItem(board)) return;
    this.exitBoardDrawMode();
    this.exitNoteEditMode();
    this.drawingBoard = board;
    this.touch.rebuildActions();
    board.isEditing = true;
    board.scale = 1;
    // Independent snapshot: completed strokes are pushed into board.strokes in place.
    this._strokesAtEntry = board.strokes.slice();
    this._strokeCountAtEntry = board.strokes.length;
    this._strokesRefAtEntry = board.strokes;
    this.bringToFront(board);
    this.canvas.style.cursor = "crosshair";
    this._createDrawToolbar();
    this.repositionDrawToolbar();
  }

  exitBoardDrawMode() {
    if (!this.drawingBoard) return;

    const board = this.drawingBoard;
    const pointerId = this.drawPointerId;
    // Finalize any in-progress stroke
    if (this.activeStroke) {
      if (this.activeStroke.points.length >= 1) {
        board.strokes.push(this.activeStroke);
      }
      board._liveStroke = null;
      this.activeStroke = null;
      this.drawPointerId = null;
    }
    if (pointerId !== null && pointerId !== undefined && this.canvas.hasPointerCapture?.(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }

    const changed = board.strokes !== this._strokesRefAtEntry || board.strokes.length !== this._strokeCountAtEntry;
    this.drawingBoard = null;
    board.isEditing = false;
    this._strokesAtEntry = null;
    this.canvas.style.cursor = "";

    if (this.drawToolbar) {
      this.drawToolbar.remove();
      this.drawToolbar = null;
    }

    if (changed) this.recordLocalOp({ type: "item.update", id: board.id, patch: { strokes: board.strokes } });
    this.touch.rebuildActions();
    this.finishInteraction();
  }

  _createDrawToolbar() {
    const MARKER_COLORS = [
      { color: "#1f2522", label: "Black" },
      { color: "#1a5fa8", label: "Blue" },
      { color: "#c0392b", label: "Red" },
      { color: "#27ae60", label: "Green" },
      { color: "#8e44ad", label: "Purple" },
    ];

    const toolbar = document.createElement("div");
    toolbar.className = "draw-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Drawing toolbar");

    const label = document.createElement("span");
    label.className = "draw-toolbar__label";
    label.textContent = "Drawing";
    toolbar.appendChild(label);

    for (const marker of MARKER_COLORS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "draw-toolbar__color";
      btn.style.setProperty("--marker-color", marker.color);
      btn.title = `${marker.label} marker`;
      btn.setAttribute("aria-label", `${marker.label} marker`);
      btn.setAttribute("aria-pressed", marker.color === this.currentMarkerColor ? "true" : "false");
      if (marker.color === this.currentMarkerColor) btn.classList.add("is-active");
      btn.addEventListener("click", () => {
        this.currentMarkerColor = marker.color;
        for (const b of toolbar.querySelectorAll(".draw-toolbar__color")) {
          const isActive = b.style.getPropertyValue("--marker-color") === marker.color;
          b.classList.toggle("is-active", isActive);
          b.setAttribute("aria-pressed", isActive ? "true" : "false");
        }
      });
      toolbar.appendChild(btn);
    }

    const sep = document.createElement("span");
    sep.className = "draw-toolbar__sep";
    sep.setAttribute("aria-hidden", "true");
    toolbar.appendChild(sep);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "draw-toolbar__action";
    clearBtn.textContent = "Clear";
    clearBtn.title = "Erase all strokes";
    clearBtn.addEventListener("click", () => {
      if (this.drawingBoard) {
        this.drawingBoard.clearStrokes();
        this.recordLocalOp({ type: "item.update", id: this.drawingBoard.id, patch: { strokes: [] } });
      }
    });
    toolbar.appendChild(clearBtn);

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "draw-toolbar__action draw-toolbar__action--done";
    doneBtn.textContent = "Done";
    doneBtn.title = "Exit drawing mode (Esc)";
    doneBtn.addEventListener("click", () => {
      this.exitBoardDrawMode();
    });
    toolbar.appendChild(doneBtn);

    document.body.appendChild(toolbar);
    this.drawToolbar = toolbar;
  }

  // World-space midpoint of an item's (rotated) top edge.
  _topCenterWorld(item) {
    return {
      x: item.x + Math.sin(item.rotation) * item.height / 2,
      y: item.y - Math.cos(item.rotation) * item.height / 2,
    };
  }

  repositionDrawToolbar() {
    this.repositionEditOverlay();
    const bar = this.drawToolbar && this.drawingBoard ? this.drawToolbar : (this.noteToolbar && this.editingNote ? this.noteToolbar : null);
    const item = bar === this.drawToolbar ? this.drawingBoard : this.editingNote;
    if (!bar || !item) return;
    const topCenter = this.worldToViewport(this._topCenterWorld(item));
    const canvasRect = this.canvas.getBoundingClientRect();
    const visible = this.getVisibleCanvasRect();
    const halfBarWidth = (bar.offsetWidth || 200) / 2;
    const minLeft = canvasRect.left + visible.left + halfBarWidth;
    const maxLeft = canvasRect.left + visible.right - halfBarWidth;
    const left = maxLeft >= minLeft ? this.clamp(canvasRect.left + topCenter.x, minLeft, maxLeft) : canvasRect.left + (visible.left + visible.right) / 2;
    const minTop = canvasRect.top + visible.top;
    const maxBottom = canvasRect.top + visible.bottom;

    // Keep the bar clear of the item's corner pencil: sit above the highest rotated top
    // corner, or below the lowest bottom corner when there isn't room above.
    const half = { w: item.width / 2, h: item.height / 2 };
    const cos = Math.cos(item.rotation);
    const sin = Math.sin(item.rotation);
    const cornerYs = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([sx, sy]) =>
      canvasRect.top + this.worldToViewport({ x: item.x + sx * half.w * cos - sy * half.h * sin, y: item.y + sx * half.w * sin + sy * half.h * cos }).y);
    const barHeight = bar.offsetHeight || 46;
    const above = Math.min(...cornerYs) - barHeight - 8;
    const below = Math.max(...cornerYs) + 8;
    let top = above;
    if (above < minTop) top = below + barHeight <= maxBottom ? below : minTop;

    Object.assign(bar.style, {
      left: `${left}px`,
      top: `${this.clamp(top, minTop, Math.max(minTop, maxBottom - barHeight))}px`,
      transform: "translateX(-50%)",
    });
  }

  _createNoteToolbar() {
    const toolbar = document.createElement("div");
    toolbar.className = "draw-toolbar note-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Note editing toolbar");

    const label = document.createElement("span");
    label.className = "draw-toolbar__label";
    label.textContent = "Editing note";
    toolbar.appendChild(label);

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "draw-toolbar__action draw-toolbar__action--done";
    doneBtn.textContent = "Done";
    doneBtn.title = "Finish editing (Esc)";
    doneBtn.addEventListener("click", () => this.exitNoteEditMode());
    toolbar.appendChild(doneBtn);

    document.body.appendChild(toolbar);
    this.noteToolbar = toolbar;
  }

  // Convert a world-space point to board-surface-local coordinates.
  // (0,0) = top-left corner of the drawable surface (inside the frame).
  _worldToBoardLocal(worldPoint, board) {
    const frame = 14;
    const dx = worldPoint.x - board.x;
    const dy = worldPoint.y - board.y;
    const cos = Math.cos(-board.rotation);
    const sin = Math.sin(-board.rotation);
    const scale = board.scale || 1;
    const lx = (dx * cos - dy * sin) / scale;
    const ly = (dx * sin + dy * cos) / scale;
    return {
      x: lx + board.width / 2 - frame,
      y: ly + board.height / 2 - frame,
    };
  }

  // Inline note editing

  enterNoteEditMode(note) {
    if (!this.canEditItem(note)) return;
    this.exitNoteEditMode(); // clean up any prior session
    this.exitBoardDrawMode(); // only one item edits at a time

    note.isEditing = true;
    this._noteTextAtEntry = note.text;
    note.scale = 1;
    note.isDragging = false;
    this.editingNote = note;
    this.touch.rebuildActions();
    this.bringToFront(note);

    const { handwrittenFont } = window.FridgeItems;
    const s = this.camera.scale;

    const layout = note.getTextLayout();
    const padH = layout.padH + layout.bulletGap;
    const padTop = layout.padTop;
    const padBot = layout.padBot;
    const w = (note.width - layout.padH * 2 - layout.bulletGap) * s;
    const h = (note.height - padTop - padBot) * s;
    const fontPx = Math.round(layout.fontSize * s);
    const linePx = Math.round(layout.lineHeight * s);

    // The vertical centre of the text area is 4 world units above note centre
    // because padTop (20) differs from padBot (28).
    const textOffsetX = (padH - layout.padH) / 2;
    const textOffsetY = (padTop - padBot) / 2;
    const textCenter = this.worldToViewport({ x: note.x + textOffsetX, y: note.y + textOffsetY });
    const rect = this.canvas.getBoundingClientRect();
    const screenX = rect.left + textCenter.x;
    const screenY = rect.top  + textCenter.y;

    const textarea = document.createElement("textarea");
    textarea.className = "note-edit-overlay";
    textarea.value = note.text;
    textarea.setAttribute("aria-label", "Sticky note text");
    textarea.spellcheck = false;
    textarea.setAttribute("autocomplete", "off");
    textarea.setAttribute("autocorrect", "off");
    textarea.setAttribute("autocapitalize", "off");

    Object.assign(textarea.style, {
      position:        "fixed",
      left:            `${screenX}px`,
      top:             `${screenY}px`,
      width:           `${w}px`,
      height:          `${h}px`,
      transform:       `translate(-50%, -50%) rotate(${note.rotation}rad)`,
      transformOrigin: "center center",
      background:      "transparent",
      border:          "none",
      outline:         "none",
      resize:          "none",
      font:            `${fontPx}px/${linePx}px ${handwrittenFont}`,
      color:           note.getTextColor(),
      caretColor:      note.getTextColor(),
      padding:         "0",
      margin:          "0",
      overflow:        "hidden",
      whiteSpace:      "pre-wrap",
      wordBreak:       "break-word",
      zIndex:          "50",
      cursor:          "text",
      boxSizing:       "border-box",
    });

    textarea.addEventListener("input", () => {
      note.text = textarea.value.slice(0, 220);
    });

    // The overlay can sit on top of the note's pencil; treat presses there as pencil
    // presses so the toggle still works (and doesn't just move the caret).
    textarea.addEventListener("pointerdown", (e) => {
      const world = this.viewportToWorld(this.getViewportPointer(e));
      if (this._editToggleTargetAt(world, note, e) === note) {
        e.preventDefault();
        this.exitNoteEditMode();
      }
    });

    textarea.addEventListener("blur", (e) => {
      // Moving focus to this note's own toolbar/resize handle keeps edit mode open.
      const to = e.relatedTarget;
      // Appearance is presentation-only; retain the draft while focus is in settings.
      if (document.querySelector("#appearance-dialog")?.open || to?.closest?.("#appearance-button, #appearance-dialog")) return;
      if (to && (to === this.noteResizeHandle || this.noteToolbar?.contains(to))) return;
      this.exitNoteEditMode();
    });

    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        textarea.blur();
      }
    });

    document.body.appendChild(textarea);
    this.editOverlay = textarea;
    this._createNoteToolbar();
    this._noteGeomAtEntry = { x: note.x, y: note.y, width: note.width, height: note.height };
    this._createNoteResizeHandle(note);
    this.repositionDrawToolbar();

    // Focus and move cursor to end
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  exitNoteEditMode() {
    if (!this.editingNote) return;

    this._endNoteResize(true);
    const note = this.editingNote;
    note.isEditing = false;
    this.editingNote = null;
    this.noteResizeHandle?.remove();
    this.noteResizeHandle = null;
    this._noteGeomAtEntry = null;

    const overlay = this.editOverlay;
    this.editOverlay = null;
    if (overlay) {
      note.text = overlay.value.slice(0, 220);
      overlay.remove();
    }
    this.noteToolbar?.remove();
    this.noteToolbar = null;
    this._noteTextAtEntry = null;
    this.canvas.style.cursor = "";

    this.recordLocalOp({ type: "item.update", id: note.id, patch: { text: note.text } });
    this.touch.rebuildActions();
    this.finishInteraction();
  }

  repositionEditOverlay() {
    if (!this.editOverlay || !this.editingNote) return;

    const note = this.editingNote;
    const { handwrittenFont } = window.FridgeItems;
    const s = this.camera.scale;
    const layout = note.getTextLayout();
    const padH = layout.padH + layout.bulletGap;
    const padTop = layout.padTop;
    const padBot = layout.padBot;
    const w = (note.width - layout.padH * 2 - layout.bulletGap) * s;
    const h = (note.height - padTop - padBot) * s;
    const fontPx = Math.round(layout.fontSize * s);
    const linePx = Math.round(layout.lineHeight * s);

    // Text-area centre offset is in the note's local frame, so rotate it into world space.
    const textOffsetX = (padH - layout.padH) / 2;
    const textOffsetY = (padTop - padBot) / 2;
    const cosR = Math.cos(note.rotation);
    const sinR = Math.sin(note.rotation);
    const textCenter = this.worldToViewport({
      x: note.x + textOffsetX * cosR - textOffsetY * sinR,
      y: note.y + textOffsetX * sinR + textOffsetY * cosR,
    });
    const rect = this.canvas.getBoundingClientRect();
    this._positionNoteResizeHandle();

    Object.assign(this.editOverlay.style, {
      left:      `${rect.left + textCenter.x}px`,
      top:       `${rect.top  + textCenter.y}px`,
      width:     `${w}px`,
      height:    `${h}px`,
      font:      `${fontPx}px/${linePx}px ${handwrittenFont}`,
      color:     note.getTextColor(),
      caretColor: note.getTextColor(),
      transform: `translate(-50%, -50%) rotate(${note.rotation}rad)`,
    });
  }

  // Note resize handle (DOM, only while a sticky note is in edit mode)

  _createNoteResizeHandle(note) {
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "note-resize-handle";
    handle.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowRight");
    handle.title = "Drag or use arrow keys to resize (Shift for larger steps)";
    this.noteResizeHandle = handle;
    this._refreshNoteResizeHandle();

    handle.addEventListener("pointerdown", (e) => {
      if (!this.editingNote || e.button > 0 || this._resize) return;
      // Keep focus (and the caret) in the textarea; this is not a canvas press.
      e.preventDefault();
      e.stopPropagation();
      const n = this.editingNote;
      handle.setPointerCapture(e.pointerId);
      n.vx = 0; n.vy = 0; n.angularVelocity = 0;
      this._resize = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        geom: { x: n.x, y: n.y, width: n.width, height: n.height },
      };
      handle.classList.add("is-resizing");
    });
    handle.addEventListener("pointermove", (e) => {
      const r = this._resize;
      if (!r || e.pointerId !== r.pointerId || !this.editingNote) return;
      const n = this.editingNote;
      const s = this.camera.scale;
      const dx = (e.clientX - r.startX) / s;
      const dy = (e.clientY - r.startY) / s;
      const cos = Math.cos(n.rotation);
      const sin = Math.sin(n.rotation);
      // World delta -> note-local delta; always measured from the gesture start (no drift).
      Object.assign(n, r.geom);
      n.resizeKeepingTopLeft(r.geom.width + (dx * cos + dy * sin), r.geom.height + (-dx * sin + dy * cos));
      this.constrainItem(n);
      this.repositionDrawToolbar();
      this._refreshNoteResizeHandle();
    });
    const finish = (commit) => (e) => {
      if (this._resize && e.pointerId === this._resize.pointerId) this._endNoteResize(commit);
    };
    handle.addEventListener("pointerup", finish(true));
    handle.addEventListener("pointercancel", finish(false));
    handle.addEventListener("lostpointercapture", finish(false));

    handle.addEventListener("keydown", (e) => {
      const n = this.editingNote;
      if (!n) return;
      if (e.key === "Escape") {
        e.preventDefault();
        this.exitNoteEditMode();
        return;
      }
      const step = e.shiftKey ? 40 : 8;
      const delta = { ArrowRight: [step, 0], ArrowLeft: [-step, 0], ArrowDown: [0, step], ArrowUp: [0, -step] }[e.key];
      if (!delta || this._resize) return;
      e.preventDefault();
      n.resizeKeepingTopLeft(n.width + delta[0], n.height + delta[1]);
      this.constrainItem(n);
      this._commitNoteGeometry(n);
      this.repositionDrawToolbar();
      this._refreshNoteResizeHandle();
    });
    handle.addEventListener("blur", (e) => {
      const to = e.relatedTarget;
      if (document.querySelector("#appearance-dialog")?.open || to?.closest?.("#appearance-button, #appearance-dialog")) return;
      if (this.editingNote && !(to && (to === this.editOverlay || this.noteToolbar?.contains(to)))) {
        this.exitNoteEditMode();
      }
    });

    document.body.appendChild(handle);
    this._positionNoteResizeHandle();
  }

  _refreshNoteResizeHandle() {
    const handle = this.noteResizeHandle;
    const note = this.editingNote;
    if (!handle || !note) return;
    const L = window.FridgeItems.NOTE_LIMITS;
    const atMin = note.width <= L.minWidth || note.height <= L.minHeight;
    const atMax = note.width >= L.maxWidth || note.height >= L.maxHeight;
    handle.dataset.limit = atMin && atMax ? "mixed" : atMin ? "min" : atMax ? "max" : "";
    handle.setAttribute("aria-label", `Resize note, ${Math.round(note.width)} by ${Math.round(note.height)}`
      + (handle.dataset.limit ? " (at size limit)" : ""));
  }

  _positionNoteResizeHandle() {
    const handle = this.noteResizeHandle;
    const note = this.editingNote;
    if (!handle || !note) return;
    const cos = Math.cos(note.rotation);
    const sin = Math.sin(note.rotation);
    const hw = note.width / 2;
    const hh = note.height / 2;
    const p = this.worldToViewport({ x: note.x + hw * cos - hh * sin, y: note.y + hw * sin + hh * cos });
    const rect = this.canvas.getBoundingClientRect();
    handle.style.left = `${rect.left + p.x}px`;
    handle.style.top = `${rect.top + p.y}px`;
  }

  _commitNoteGeometry(note) {
    note.width = Math.round(note.width);
    note.height = Math.round(note.height);
    this.constrainItem(note);
    this.recordLocalOp({
      type: "item.update",
      id: note.id,
      patch: { x: note.x, y: note.y, width: note.width, height: note.height, sizePreset: "" },
    });
  }

  // Finish a pointer resize. commit=false (cancelled gesture) restores the gesture start.
  _endNoteResize(commit) {
    const r = this._resize;
    if (!r) return;
    this._resize = null;
    const handle = this.noteResizeHandle;
    if (handle) {
      handle.classList.remove("is-resizing");
      if (handle.hasPointerCapture?.(r.pointerId)) handle.releasePointerCapture(r.pointerId);
    }
    const note = this.editingNote;
    if (!note) return;
    if (commit) {
      if (note.width !== r.geom.width || note.height !== r.geom.height) this._commitNoteGeometry(note);
    } else {
      Object.assign(note, r.geom);
    }
    this.repositionDrawToolbar();
    this._refreshNoteResizeHandle();
  }

  // Items

  addPolaroid(src, point) {
    if (!this.canCreateItem()) {
      return false;
    }
    const { PolaroidItem, PHOTO_SIZE_PRESETS } = window.FridgeItems;
    const frameStyle = this.currentPhotoStyle || "polaroid";

    // Base dimensions vary by style to look natural from the start
    const baseDimensionsByStyle = {
      "polaroid":       { width: 210, height: 248 },
      "snapshot":       { width: 185, height: 205 },
      "sticker-cutout": { width: 172, height: 172 },
      "tape-corners":   { width: 192, height: 192 },
      "magnetic-frame": { width: 204, height: 224 },
    };
    const base = baseDimensionsByStyle[frameStyle] || baseDimensionsByStyle["polaroid"];
    const photoPresets = PHOTO_SIZE_PRESETS || [];
    const sizePreset = photoPresets.find((p) => p.id === this.currentPhotoSize) || { scale: 1.0 };
    const width = Math.round(base.width * sizePreset.scale);
    const height = Math.round(base.height * sizePreset.scale);

    const item = new PolaroidItem({
        x: point.x,
        y: point.y,
        width,
        height,
        rotation: (Math.random() - 0.5) * 0.16,
        src,
        frameStyle,
        sizePreset: this.currentPhotoSize,
      });
    this.items.push(item);
    this.constrainItem(item);
    this.playClack();
    this.recordLocalOp({ type: "item.add", item: item.toJSON() });
    return true;
  }

  getViewportPointer(event) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  }

  viewportToWorld(point) {
    return {
      x: this.camera.x + point.x / this.camera.scale,
      y: this.camera.y + point.y / this.camera.scale,
    };
  }

  worldToViewport(point) {
    return {
      x: (point.x - this.camera.x) * this.camera.scale,
      y: (point.y - this.camera.y) * this.camera.scale,
    };
  }

  getVisibleCanvasRect() {
    const canvas = this.canvas.getBoundingClientRect();
    const bounds = { left: 16, top: 16, right: this.width - 16, bottom: this.height - 16 };
    for (const selector of [".access-bar", "#demo-notice"]) {
      const element = document.querySelector(selector);
      if (element && !element.hidden) bounds.top = Math.max(bounds.top, element.getBoundingClientRect().bottom - canvas.top + 16);
    }
    const tray = document.querySelector("#kit-tray");
    if (tray) {
      const rect = tray.getBoundingClientRect();
      // Side-mounted trays reserve width; narrow/short screens use a bottom drawer.
      const side = ["caddy", "corner-chip"].includes(this.currentTrayStyle) && window.matchMedia("(min-width: 700px) and (min-height: 600px)").matches;
      if (side) {
        if (rect.left + rect.width / 2 < canvas.left + canvas.width / 2) bounds.left = Math.max(bounds.left, rect.right - canvas.left + 16);
        else bounds.right = Math.min(bounds.right, rect.left - canvas.left - 16);
      } else {
        bounds.bottom = Math.min(bounds.bottom, rect.top - canvas.top - 16);
      }
    }
    bounds.right = Math.max(bounds.left + 1, bounds.right);
    bounds.bottom = Math.max(bounds.top + 1, bounds.bottom);
    return bounds;
  }

  getVisibleWorldCenter() {
    const { left, top, right, bottom } = this.getVisibleCanvasRect();
    return this.viewportToWorld({ x: (left + right) / 2, y: (top + bottom) / 2 });
  }

  refreshWorld(previousWorld = { width: 0, height: 0 }) {
    this.world.width = this.bounds.maxX - this.bounds.minX;
    this.world.height = this.bounds.maxY - this.bounds.minY;

    if (!previousWorld.width || !previousWorld.height) {
      this.camera.x = this.bounds.minX + (this.world.width - this.width / this.camera.scale) / 2;
      this.camera.y = this.bounds.minY + (this.world.height - this.height / this.camera.scale) / 2;
      return;
    }

    // Resizing changes the available surface, not the world-space view origin.
  }

  clampCamera() {
    const bounds = this.bounds;
    const { min, max } = this.getCameraScaleLimits();
    this.camera.scale = this.clamp(this.camera.scale, min, max);
    const visibleWidth = this.width / this.camera.scale;
    const visibleHeight = this.height / this.camera.scale;
    this.camera.x = this.clamp(this.camera.x, bounds.minX, Math.max(bounds.minX, bounds.maxX - visibleWidth));
    this.camera.y = this.clamp(this.camera.y, bounds.minY, Math.max(bounds.minY, bounds.maxY - visibleHeight));
  }

  getCameraScaleLimits() {
    const min = Math.max(this.width / (this.bounds.maxX - this.bounds.minX), this.height / (this.bounds.maxY - this.bounds.minY));
    return { min, max: Math.max(3, min) };
  }

  zoomCameraAt(scale, point, anchor = this.viewportToWorld(point)) {
    const limits = this.getCameraScaleLimits();
    this.camera.scale = this.clamp(scale, limits.min, limits.max);
    this.camera.x = anchor.x - point.x / this.camera.scale;
    this.camera.y = anchor.y - point.y / this.camera.scale;
    this.clampCamera();
  }

  clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  getTopItemAt(point) {
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      const item = this.items[index];
      if (item.contains(point) || (this.canEditItem(item) && item.deleteHoverContains(point))) {
        return item;
      }
    }

    return null;
  }

  bringToFront(item) {
    this.items = this.items.filter((candidate) => candidate !== item);
    this.items.push(item);
  }

  initTrayStyle() {
    let saved = "classic";
    try { saved = localStorage.getItem("fridgeshare:tray-style") || saved; } catch { /* Local preferences are optional. */ }

    const button = document.querySelector("#tray-style-button") || document.createElement("button");
    button.id = "appearance-button";
    button.type = "button";
    button.className = "appearance-button";
    button.textContent = "⚙";
    button.title = "Appearance and settings";
    button.setAttribute("aria-label", "Appearance and settings");
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", "appearance-dialog");
    document.body.appendChild(button);

    // Save status belongs to the board, not the limited category/tool rail.
    const status = document.querySelector('#mode-pill');
    if (status) {
      status.classList.add('board-save-status');
      document.body.appendChild(status);
    }

    const dialog = document.createElement("dialog");
    dialog.id = "appearance-dialog";
    dialog.className = "appearance-dialog";
    dialog.setAttribute("aria-labelledby", "appearance-title");
    const header = document.createElement("div");
    header.className = "appearance-header";
    const title = document.createElement("h2");
    title.id = "appearance-title";
    title.textContent = "Appearance";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "appearance-close";
    close.textContent = "×";
    close.setAttribute("aria-label", "Close appearance");
    header.append(title, close);
    dialog.appendChild(header);

    const section = (heading, description) => {
      const element = document.createElement("section");
      element.className = "appearance-section";
      const label = document.createElement("h3");
      label.textContent = heading;
      const detail = document.createElement("p");
      detail.textContent = description;
      element.append(label, detail);
      dialog.appendChild(element);
      return element;
    };
    const traySection = section("Tray style", "On this device — choose how your tools are arranged.");
    const options = document.createElement("div");
    options.id = "tray-style-selector";
    options.className = "appearance-options";
    options.setAttribute("role", "group");
    options.setAttribute("aria-label", "Tray style");
    for (const style of TRAY_STYLES) {
      const option = document.createElement("button");
      option.type = "button";
      option.dataset.trayStyle = style.id;
      option.textContent = style.label;
      option.addEventListener("click", () => this.applyTrayStyle(style.id));
      options.appendChild(option);
    }
    traySection.appendChild(options);

    const surface = document.querySelector("#surface-theme-selector");
    if (surface) {
      const surfaceSection = section("Fridge surface", "Shared board — changes are visible to everyone.");
      surfaceSection.dataset.appearanceManageBoard = "";
      surfaceSection.appendChild(surface);
    }
    document.querySelector('.kit-tray__tab[data-tab="surface"]')?.remove();
    document.querySelector('#panel-surface')?.remove();

    // Keep category symbols legible even on devices without an emoji font.
    const categoryIcons = {
      letters: '<path d="M5 20 12 4l7 16M8 14h8"/>',
      notes: '<path d="M5 3h10l4 4v14H5zM15 3v5h4M8 12h8M8 16h6"/>',
      photos: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 18 6-6 4 4 3-3 4 5"/>',
      emoji: '<circle cx="12" cy="12" r="9"/><path d="M8 9h.01M16 9h.01M7 14q5 6 10 0"/>',
      boards: '<rect x="3" y="3" width="18" height="15" rx="2"/><path d="M7 22v-4M17 22v-4M7 8h10M7 12h6"/>',
    };
    for (const tab of document.querySelectorAll('.kit-tray__tab')) {
      const icon = document.createElement('span');
      icon.className = 'tray-tab-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${categoryIcons[tab.dataset.tab] || ''}</svg>`;
      tab.prepend(icon);
    }

    const actions = section("Board files", "Export a copy, import a saved fridge, or start fresh.");
    actions.dataset.appearanceBoardFiles = "";
    const actionButtons = document.createElement("div");
    actionButtons.className = "appearance-actions";
    for (const id of ["export-button", "import-button", "reset-button"]) {
      const action = document.getElementById(id);
      if (action) actionButtons.appendChild(action);
    }
    actions.appendChild(actionButtons);
    document.body.appendChild(dialog);

    button.addEventListener("click", () => {
      if (!dialog.open) dialog.showModal();
    });
    close.addEventListener("click", () => dialog.close());
    // Only a press AND release outside the dialog is a backdrop dismissal.
    const outside = (event) => {
      const rect = dialog.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    };
    let backdropPress = false;
    dialog.addEventListener("pointerdown", event => { backdropPress = event.target === dialog && outside(event); });
    dialog.addEventListener("click", event => {
      if (backdropPress && event.target === dialog && outside(event)) dialog.close();
      backdropPress = false;
    });
    dialog.addEventListener("close", () => button.focus({ preventScroll: true }));
    this.applyTrayStyle(saved);
    // Show the seeded board at a readable size before inviting people to add tools.
    if (this.demo) {
      this.setTrayExpanded(false);
    }
  }

  applyTrayStyle(styleId) {
    const selected = TRAY_STYLES.some(style => style.id === styleId) ? styleId : "classic";
    const kitTray = document.querySelector("#kit-tray");
    for (const { id } of TRAY_STYLES) {
      kitTray?.classList.toggle(`kit-tray--${id}`, id === selected);
    }
    this.currentTrayStyle = selected;
    try { localStorage.setItem("fridgeshare:tray-style", selected); } catch { /* Keep the in-session choice. */ }
    for (const option of document.querySelectorAll("#tray-style-selector button[data-tray-style]")) {
      const active = option.dataset.trayStyle === selected;
      option.setAttribute("aria-pressed", active ? "true" : "false");
      option.classList.toggle("is-active", active);
    }
    // Presentation only: leave camera, item edits, active tab, and collapse state intact.
    this.repositionDrawToolbar();
  }

  setSurfaceTheme(themeId, options = {}) {
    if (!this.access.capabilities.manageBoard && !options.skipSave) {
      return;
    }
    this.currentSurfaceTheme = fridgeSurfaceThemeById(themeId).id;
    this.updateSurfaceThemeControls();
    if (!options.skipSave) {
      this.recordLocalOp({ type: "board.setTheme", theme: this.currentSurfaceTheme });
    }
  }

  updateSurfaceThemeControls() {
    const themeSelector = document.querySelector("#surface-theme-selector");
    if (!themeSelector) {
      return;
    }

    for (const btn of themeSelector.querySelectorAll("button")) {
      const active = btn.dataset.theme === this.currentSurfaceTheme;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  getState() {
    return {
      bounds: { ...this.bounds },
      theme: this.currentSurfaceTheme,
      // A previously queued save must never publish an uncommitted touch preview.
      items: this.items.map((item) => {
        const data = item.toJSON();
        const preview = [this.touch.gesture, this.touch.rotationEditor].find(gesture => gesture?.item === item && gesture.original);
        if (preview) for (const key of ['x', 'y', 'width', 'height', 'rotation']) data[key] = preview.original[key];
        return data;
      }),
    };
  }

  updateBoardBounds(bounds, items = this.items) {
    this.bounds = window.FridgeBounds.normalizeBounds(bounds || this.bounds, items);
    this.refreshWorld(this.world);
    this.clampCamera();
  }

  loadState(state, { preserveCamera = false } = {}) {
    if (state.items.length > 200) throw new Error("This fridge is full: at most 200 items can be imported.");
    this.touch.cancel({ clearSelection: true });
    this._abortEditModes();
    this.setSurfaceTheme(state && state.theme, { skipSave: true });
    this.items = state.items
      .map((item) => window.FridgeItems.itemFromJSON(item))
      .filter(Boolean);
    this.bounds = window.FridgeBounds.normalizeBounds(state.bounds, state.items);
    this.boundsHydrated = true;
    this.refreshWorld(this.world);
    this.clampCamera();
    if (preserveCamera) return;
    if (this.demo) {
      if (!this.demoViewInitialized) {
        this.fitDemoView();
        this.demoViewInitialized = true;
      }
    } else {
      this.focusCameraOnItems();
    }
  }

  async reset() {
    if (!this.access.capabilities.manageBoard) return;
    if (!window.confirm("Reset the fridge door?")) {
      return;
    }

    this.touch.cancel({ clearSelection: true });
    this._abortEditModes();

    try {
      if (!this.isRemoteMode()) await this.persistence.clear();
    } catch {
      this.showToast("Could not clear the saved fridge.");
    }
    this.setSurfaceTheme("classic-white", { skipSave: true });
    this.createStarterKit();
    this.clampCamera();
    this.lastSeenRevision = null;
    this.deferredRemoteState = null;
    this.scheduleSave();
    this.showToast("Fridge reset.");
  }

  unlockAudio() {
    if (!this.audioContext) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      this.audioContext = AudioContext ? new AudioContext() : null;
    }

    if (this.audioContext && this.audioContext.state === "suspended") {
      this.audioContext.resume();
    }
  }

  playClack() {
    this.unlockAudio();
    if (!this.audioContext) {
      return;
    }

    const now = this.audioContext.currentTime;
    const oscillator = this.audioContext.createOscillator();
    const gain = this.audioContext.createGain();
    const filter = this.audioContext.createBiquadFilter();

    oscillator.type = "triangle";
    oscillator.frequency.setValueAtTime(210, now);
    oscillator.frequency.exponentialRampToValueAtTime(72, now + 0.06);

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(920, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);

    oscillator.connect(filter);
    filter.connect(gain);
    gain.connect(this.audioContext.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.085);
  }

  drawBackground() {
    const ctx = this.ctx;
    const theme = fridgeSurfaceThemeById(this.currentSurfaceTheme);
    // The fridge surface is viewport chrome, not a bounded world object. Paint
    // both its color and texture before applying the item's pan/zoom transform.
    const gradient = ctx.createLinearGradient(0, 0, this.width, this.height);
    for (const [offset, color] of theme.stops) {
      gradient.addColorStop(offset, color);
    }

    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, this.width, this.height);

    this.drawSurfaceTexture(theme);

    ctx.fillStyle = theme.cap;
    ctx.fillRect(0, 0, this.width, 22);
  }

  drawSurfaceTexture(theme) {
    const ctx = this.ctx;

    if (theme.texture === "brushed-metal") {
      ctx.save();
      for (let y = 3; y < this.height; y += 4) {
        const alpha = y % 16 === 3 ? 0.22 : 0.08;
        ctx.beginPath();
        ctx.moveTo(0, y + Math.sin(y * 0.035) * 1.2);
        ctx.lineTo(this.width, y + Math.sin(y * 0.035 + 1.2) * 1.2);
        ctx.strokeStyle = y % 16 === 3 ? `rgba(255, 255, 255, ${alpha})` : `rgba(49, 60, 60, ${alpha})`;
        ctx.lineWidth = y % 28 === 3 ? 1.1 : 0.55;
        ctx.stroke();
      }

      const sheen = ctx.createLinearGradient(0, 0, this.width, 0);
      sheen.addColorStop(0, "rgba(255, 255, 255, 0)");
      sheen.addColorStop(0.42, "rgba(255, 255, 255, 0.2)");
      sheen.addColorStop(0.55, "rgba(40, 50, 50, 0.08)");
      sheen.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = sheen;
      ctx.fillRect(0, 0, this.width, this.height);
      ctx.restore();
      return;
    }

    if (theme.texture === "clean-enamel") {
      this.drawDiagonalEnamelLines(theme, 0.65);
      this.drawSoftGloss("rgba(255, 255, 255, 0.16)");
      return;
    }

    if (theme.texture === "glossy-enamel") {
      this.drawDiagonalEnamelLines(theme, 0.4);
      this.drawSoftGloss("rgba(255, 255, 255, 0.22)");
      this.drawEnamelMottling("rgba(255, 255, 255, 0.09)", "rgba(64, 120, 98, 0.07)", 56);
      return;
    }

    if (theme.texture === "warm-enamel") {
      this.drawDiagonalEnamelLines(theme, 0.35);
      this.drawSoftGloss("rgba(255, 255, 255, 0.14)");
      this.drawEnamelMottling("rgba(255, 255, 255, 0.1)", "rgba(142, 111, 63, 0.08)", 46);
      return;
    }

    if (theme.texture === "worn-enamel") {
      this.drawDiagonalEnamelLines(theme, 0.28);
      this.drawEnamelMottling("rgba(255, 255, 255, 0.08)", "rgba(90, 82, 68, 0.09)", 64);
      ctx.save();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = "#7b6f5e";
      const scuffs = [
        [220, 180, 42, 5, -0.16],
        [760, 310, 68, 4, 0.08],
        [1180, 820, 54, 4, -0.22],
        [420, 1040, 36, 3, 0.18],
        [1480, 520, 46, 4, 0.2],
      ];
      for (const [x, y, width, height, angle] of scuffs) {
        ctx.save();
        ctx.translate(x % this.width, y % this.height);
        ctx.rotate(angle);
        ctx.beginPath();
        ctx.ellipse(0, 0, width, height, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    }
  }

  drawDiagonalEnamelLines(theme, strength = 1) {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = theme.lineAlpha * strength;
    for (let x = 12; x < this.width + this.height * 0.2; x += 24) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x - this.height * 0.2, this.height);
      ctx.strokeStyle = x % 48 === 12 ? theme.lineA : theme.lineB;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();
  }

  drawSoftGloss(color) {
    const ctx = this.ctx;
    const gloss = ctx.createRadialGradient(
      this.width * 0.22,
      this.height * 0.12,
      0,
      this.width * 0.22,
      this.height * 0.12,
      Math.max(this.width, this.height) * 0.72
    );
    gloss.addColorStop(0, color);
    gloss.addColorStop(0.45, "rgba(255, 255, 255, 0.04)");
    gloss.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = gloss;
    ctx.fillRect(0, 0, this.width, this.height);
  }

  drawEnamelMottling(lightColor, darkColor, gap) {
    const ctx = this.ctx;
    ctx.save();
    for (let y = gap * 0.7; y < this.height; y += gap) {
      for (let x = gap * 0.5; x < this.width; x += gap) {
        const seed = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
        const value = seed - Math.floor(seed);
        const radius = 5 + value * 13;
        ctx.fillStyle = value > 0.48 ? lightColor : darkColor;
        ctx.beginPath();
        ctx.ellipse(
          x + Math.sin(value * 19) * gap * 0.24,
          y + Math.cos(value * 23) * gap * 0.24,
          radius,
          radius * (0.28 + value * 0.32),
          value * Math.PI,
          0,
          Math.PI * 2
        );
        ctx.fill();
      }
    }
    ctx.restore();
  }

  drawBoardEdges() {
    const ctx = this.ctx, b = this.bounds, s = this.camera.scale;
    const theme = fridgeSurfaceThemeById(this.currentSurfaceTheme);

    const path = (inset) => {
      const x = b.minX + inset, y = b.minY + inset;
      const w = b.maxX - b.minX - inset * 2, h = b.maxY - b.minY - inset * 2;
      const r = Math.max(0, Math.min(20 / s, w / 8, h / 8));
      ctx.beginPath();
      ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
    };
    ctx.save();
    // Nothing is shaded outside the physical door. Layered strokes form a
    // restrained inset shadow, independent of camera magnification.
    ctx.beginPath(); ctx.rect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY); ctx.clip();
    for (const [width, alpha] of [[12, 0.025], [8, 0.035], [4, 0.065]]) {
      path(4 / s); ctx.lineWidth = width / s;
      ctx.globalAlpha = alpha; ctx.strokeStyle = theme.lineB; ctx.stroke();
    }
    // Leave a small visible lip: a seam flush against the viewport reads as
    // the browser edge on phones rather than the boundary of the door.
    path(5 / s); ctx.lineWidth = 1.5 / s;
    ctx.globalAlpha = 0.85; ctx.strokeStyle = theme.lineB; ctx.stroke();
    path(6.5 / s); ctx.lineWidth = 1 / s;
    ctx.globalAlpha = 0.8; ctx.strokeStyle = theme.lineA; ctx.stroke();
    ctx.globalAlpha = 1;
    const held = this.activeItem || (['drag', 'rotate'].includes(this.touch.gesture?.mode) ? this.touch.gesture.item : null);
    if (held && this.canEditItem(held)) {
      const e = this.getItemBounds(held), m = this.getMovementBounds(), threshold = 3;
      ctx.strokeStyle = 'rgba(211, 153, 62, 0.65)'; ctx.lineWidth = 2 / s;
      ctx.beginPath();
      const segment = (x1, y1, x2, y2) => { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); };
      if (e.minX <= m.minX + threshold) segment(b.minX + 4 / s, e.minY, b.minX + 4 / s, e.maxY);
      if (e.maxX >= m.maxX - threshold) segment(b.maxX - 4 / s, e.minY, b.maxX - 4 / s, e.maxY);
      if (e.minY <= m.minY + threshold) segment(e.minX, b.minY + 4 / s, e.maxX, b.minY + 4 / s);
      if (e.maxY >= m.maxY - threshold) segment(e.minX, b.maxY - 4 / s, e.maxX, b.maxY - 4 / s);
      ctx.stroke();
    }
    ctx.restore();
  }

  clampItemsToWorld() {
    for (const item of this.items) {
      this.constrainItem(item);
    }
  }

  constrainItem(item) {
    if (item.locked || !this.canEditItem(item)) return;
    const point = window.FridgeBounds.constrainItem(item, this.bounds);
    const e = this.getItemBounds({ ...item, ...point }), b = this.getMovementBounds();
    const atX = e.minX <= b.minX + 1e-7 || e.maxX >= b.maxX - 1e-7;
    const atY = e.minY <= b.minY + 1e-7 || e.maxY >= b.maxY - 1e-7;
    if (point.x !== item.x || atX) {
      item.vx = 0;
      if (this.activeItem === item) this.pointerVelocity.x = 0;
    }
    if (point.y !== item.y || atY) {
      item.vy = 0;
      if (this.activeItem === item) this.pointerVelocity.y = 0;
    }
    if (atX || atY) { item.angularVelocity = 0; item.bounce = 0; item.scale = 1; }
    Object.assign(item, point);
  }

  getMovementBounds() {
    const inset = window.FridgeBounds.BOARD_INSET;
    return {
      minX: this.bounds.minX + inset, minY: this.bounds.minY + inset,
      maxX: this.bounds.maxX - inset, maxY: this.bounds.maxY - inset,
    };
  }

  getItemBounds(item) {
    return window.FridgeBounds.getItemExtents(item);
  }

  getItemsBounds() {
    return this.items.reduce((bounds, item) => {
      const next = this.getItemBounds(item);
      return { minX: Math.min(bounds.minX, next.minX), minY: Math.min(bounds.minY, next.minY), maxX: Math.max(bounds.maxX, next.maxX), maxY: Math.max(bounds.maxY, next.maxY) };
    }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  }

  fitDemoView() {
    if (!this.items.length) return;
    const visible = this.getVisibleCanvasRect();
    const top = visible.top + 8;
    const bottom = visible.bottom - 8;
    const bounds = this.getItemsBounds();
    // Reserve each fixed-size link where it actually falls, not below the
    // entire arrangement: lower unlinked items already provide that space.
    const availableHeight = Math.max(1, bottom - top);
    const linkedBounds = this.compactProjectLinks() ? [] : this.items.filter(item => item.link).map(item => this.getItemBounds(item));
    this.camera.scale = Math.max(this.getCameraScaleLimits().min, Math.min(1.25, Math.max(1, visible.right - visible.left - 32) / (bounds.maxX - bounds.minX), availableHeight / (bounds.maxY - bounds.minY), ...linkedBounds.map(item => (availableHeight - 52) / (item.maxY - bounds.minY))));
    const contentHeight = Math.max((bounds.maxY - bounds.minY) * this.camera.scale, ...linkedBounds.map(item => (item.maxY - bounds.minY) * this.camera.scale + 52));
    // Fixed-size source actions may be wider than a small linked paper. Include
    // their actual horizontal footprint when centering visitor-resized content.
    this.renderItemLinks();
    let minX = bounds.minX, maxX = bounds.maxX;
    for (const item of this.items) {
      const anchor = this.itemLinks.get(item.id);
      if (!anchor) continue;
      const halfWidth = anchor.getBoundingClientRect().width / this.camera.scale / 2;
      minX = Math.min(minX, item.x - halfWidth);
      maxX = Math.max(maxX, item.x + halfWidth);
    }
    this.camera.x = (minX + maxX) / 2 - (visible.left + visible.right) / this.camera.scale / 2;
    this.camera.y = bounds.minY - (top + (availableHeight - contentHeight) / 2) / this.camera.scale;
    this.clampCamera();
  }

  focusCameraOnItems() {
    if (!this.items.length) {
      return;
    }

    const bounds = this.items.reduce(
      (result, item) => ({
        minX: Math.min(result.minX, item.x - item.width / 2),
        minY: Math.min(result.minY, item.y - item.height / 2),
        maxX: Math.max(result.maxX, item.x + item.width / 2),
        maxY: Math.max(result.maxY, item.y + item.height / 2),
      }),
      { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
    );

    // Frame the usable door, not the space hidden underneath an expanded tray.
    const visible = this.getVisibleCanvasRect();
    this.camera.x = (bounds.minX + bounds.maxX) / 2 - (visible.left + visible.right) / this.camera.scale / 2;
    this.camera.y = (bounds.minY + bounds.maxY) / 2 - (visible.top + visible.bottom) / this.camera.scale / 2;
    this.clampCamera();
  }

  showToast(message) {
    const toast = document.querySelector("#toast");
    toast.textContent = message;
    toast.classList.add("is-visible");
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 2200);
  }

  _showCaptionTooltip(text, clientX, clientY) {
    const el = document.querySelector("#caption-tooltip");
    if (!el) return;
    el.textContent = text;
    el.style.left = `${clientX}px`;
    el.style.top = `${clientY + 20}px`;
    el.classList.add("is-visible");
  }

  _hideCaptionTooltip() {
    const el = document.querySelector("#caption-tooltip");
    if (el) el.classList.remove("is-visible");
  }

  updateModePill(status, options = {}) {
    const pill = document.querySelector("#mode-pill");
    if (!pill) {
      return;
    }

    window.clearTimeout(this.syncStatusTimer);

    if (this.mode === "remote") {
      pill.textContent = `${status} - #${this.fridgeId}`;
    } else {
      pill.textContent = `${status} - local`;
    }

    if (options.settleToSaved) {
      this.syncStatusTimer = window.setTimeout(() => {
        if (!this.hasPendingLocalSave && !this.hasUnsavedLocalChanges && !this.deferredRemoteState) {
          this.updateModePill("Saved");
        }
      }, 1400);
    }
  }

  // Idle paint suppression. The rAF loop stays alive (physics, polling-driven
  // changes and DOM overlays keep running) but the expensive canvas redraw is
  // skipped while a bounded, cheap snapshot of everything painted is unchanged.
  // The snapshot is recorded AFTER a paint so painter-owned state (_pencilT)
  // cannot force endless redraws; its convergence is checked explicitly instead.
  // Bias: when unsure, paint.
  invalidatePaint() {
    this._paintSnapshot = null;
  }

  _capturePaintState() {
    const vals = [], tols = [];
    const push = (value, tol = 0) => { vals.push(value); tols.push(tol); };
    const camera = this.camera, bounds = this.bounds || {};
    const cache = window.FridgeItems && window.FridgeItems.EmojiRenderCache;
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    push(this.width); push(this.height); push(this.canvas && this.canvas.width); push(this.canvas && this.canvas.height);
    push(window.devicePixelRatio);
    push(camera.x); push(camera.y); push(camera.scale);
    push(bounds.minX); push(bounds.minY); push(bounds.maxX); push(bounds.maxY);
    push(this.currentSurfaceTheme); push(this.canEdit); push(this.hoveredItem);
    push(this.touch.selected); push(this.touch.gesture && this.touch.gesture.mode);
    // EmojiRenderCache.clear() (cache invalidation) shrinks entries => repaint.
    push(cache && typeof cache.stats === "function" ? cache.stats().entries : -1);
    push(fonts ? fonts.status : ""); push(fonts ? fonts.size : 0);
    push(this.items.length);
    for (const item of this.items) {
      push(item);
      for (const key in item) {
        if (key === "vx" || key === "vy" || key === "angularVelocity" || key === "_pencilT") continue;
        const value = item[key];
        if (typeof value === "function") continue;
        push(key);
        if (value === null || typeof value !== "object") {
          // Sub-epsilon drift of a decaying physics tail is not a visible change.
          push(value, key === "x" || key === "y" ? PAINT_POSITION_EPSILON : key === "rotation" ? PAINT_ROTATION_EPSILON : 0);
        } else if (typeof value.complete === "boolean") {
          push(value); push(value.complete); push(value.naturalWidth);
        } else if (Array.isArray(value)) {
          push(value); push(value.length);
          for (const entry of value) {
            push(entry);
            if (entry && typeof entry === "object") { push(entry.points && entry.points.length); push(entry.color); push(entry.size); }
          }
        } else {
          push(value);
          if (value.points) push(value.points.length);
          for (const nested in value) {
            const inner = value[nested];
            if (inner === null || typeof inner !== "object") push(inner);
          }
        }
      }
    }
    return { vals, tols };
  }

  _paintStateChanged(next) {
    const prev = this._paintSnapshot;
    if (!prev || prev.vals.length !== next.vals.length) return true;
    const a = next.vals, b = prev.vals, tols = next.tols;
    for (let i = 0; i < a.length; i++) {
      if (Object.is(a[i], b[i])) continue;
      if (tols[i] && typeof a[i] === "number" && typeof b[i] === "number" && Math.abs(a[i] - b[i]) <= tols[i]) continue;
      return true;
    }
    return false;
  }

  _hasInteractivePaintState() {
    // Conservative fallbacks: always repaint during direct manipulation or editing.
    return Boolean(this.activeItem || this.activePan || this.activeStroke || this.drawingBoard
      || this.editingNote || this.touch.busy);
  }

  _hasPencilAnimationPending() {
    for (const item of this.items) {
      if (!item.hasEditToggle || item.readOnly) continue;
      const target = item.isEditing === true ? 1 : (item.pencilHover === true ? 0.6 : (item.isHovered ? 0.25 : 0));
      if (Math.abs(target - (item._pencilT || 0)) > PAINT_PENCIL_EPSILON) return true;
    }
    return false;
  }

  _needsPaint() {
    (this.paintStats ||= { frames: 0, paints: 0, skipped: 0 }).frames += 1;
    return this._hasInteractivePaintState() || this._hasPencilAnimationPending()
      || this._paintStateChanged(this._capturePaintState());
  }

  _updateItemPhysics(item, bounds) {
    const cache = this._settledPhysics ||= new WeakMap();
    let previous = cache.get(item);
    const moving = item.vx || item.vy || item.angularVelocity || item.bounce;
    if (!moving && previous
      && PHYSICS_ITEM_FIELDS.every(key => Object.is(previous[key], item[key]))
      && PHYSICS_BOUND_FIELDS.every(key => Object.is(previous.bounds[key], bounds[key]))) return;
    item.update(bounds);
    if (!previous) {
      previous = { bounds: {} };
      cache.set(item, previous);
    }
    for (const key of PHYSICS_ITEM_FIELDS) previous[key] = item[key];
    for (const key of PHYSICS_BOUND_FIELDS) previous.bounds[key] = bounds[key];
  }

  render() {
    if ((this.editingNote && !this.canEditItem(this.editingNote)) || (this.drawingBoard && !this.canEditItem(this.drawingBoard))) {
      this._abortEditModes();
    }
    const movementBounds = this.getMovementBounds();
    for (const item of this.items) {
      item.readOnly = !this.canEditItem(item);
      if (!item.locked && this.canEditItem(item) && this.touch.gesture?.item !== item && this.touch.rotationEditor?.item !== item) this._updateItemPhysics(item, movementBounds);
    }

    if (this._needsPaint()) {
      this.ctx.clearRect(0, 0, this.width, this.height);
      this.drawBackground();
      this.ctx.save();
      this.ctx.scale(this.camera.scale, this.camera.scale);
      this.ctx.translate(-this.camera.x, -this.camera.y);
      this.drawBoardEdges();
      for (const item of this.items) item.draw(this.ctx);
      this.touch.drawSelection(this.ctx);
      this.ctx.restore();
      this._paintSnapshot = this._capturePaintState();
      this.paintStats.paints += 1;
    } else {
      this.paintStats.skipped += 1;
      // Selected touch actions track viewport/scroll movement without a repaint.
      this.touch.positionActions();
    }
    this.renderItemLinks();
    requestAnimationFrame(this.render);
  }
}

window.FridgeCanvas = FridgeCanvas;

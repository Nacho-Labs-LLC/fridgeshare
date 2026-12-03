const { validPin } = require('./pin-auth');
function fail(statusCode, message, code) { throw Object.assign(new Error(message), { statusCode, code }); }

// initialize() must be dispatched inside the server's existing mutation gate,
// after bounded body ingestion. No board/directory/upload state is written here.
function createLegacyPinUpgrade({ auth, getBoard, demo = false }) {
  function owner(request, required = true) {
    const token = request.headers['x-fridge-session'];
    const session = auth.session(token);
    if (required && token !== undefined && !session) fail(401, 'Session expired. Unlock again.', 'SESSION_EXPIRED');
    const allowed = session?.scope === 'instance' && session.role === 'superadmin';
    if (required && !allowed) fail(403, 'Instance owner access required.');
    return allowed;
  }
  return {
    list(boards, request) {
      // Credential status is private to a live instance owner, not board admins.
      return boards.map(board => {
        const { adminPinSetupRequired: ignored, ...publicBoard } = board;
        return !demo && owner(request, false)
          ? { ...publicBoard, adminPinSetupRequired: !auth.hasPin(`board:${board.slug}:admin`) }
          : publicBoard;
      });
    },
    async initialize(request, id, input) {
      owner(request);
      if (demo) fail(403, 'Demo PIN initialization is disabled.');
      if (!validPin(input?.adminPin)) fail(400, 'PIN must be exactly eight digits.');
      const board = await getBoard(id);
      await auth.initializePinIfMissing(`board:${board.id}:admin`, input.adminPin, () => owner(request));
      auth.revoke(session => session.scope === 'board' && session.boardId === board.id && session.role === 'admin');
      return { ok: true, url: `/b/${board.id}` };
    },
  };
}
module.exports = { createLegacyPinUpgrade };

const MODES = new Set(["none", "single_ring", "dual_ring", "value_only"]);

function validate(data) {
  if (!data || data.ok === false || !Array.isArray(data.items) ||
      data.items.some((item) => !item || typeof item.provider !== "string" || !MODES.has(item.displayMode)) ||
      (data.quotaVersion !== undefined && (!Number.isSafeInteger(data.quotaVersion) || data.quotaVersion < 0))) {
    throw new Error("Invalid quota snapshot");
  }
  return data;
}

// Epoch invalidation restarts version comparison after an actual transport reconnect.
// Account changes use invalidate() instead: a response started under the old roster
// is obsolete, but the new request must still not accept a regressed daemon version.
export function createQuotaRefresh({ read, epoch, apply, onError, onLoading }) {
  let state;
  function current() {
    const key = epoch();
    if (!state || state.epoch !== key) state = { epoch: key, seq: 0, version: -1, minimum: -1, active: null, pending: false };
    return state;
  }

  function request(minimum) {
    const turn = current();
    if (Number.isSafeInteger(minimum) && minimum >= 0) turn.minimum = Math.max(turn.minimum, minimum);
    if (turn.active) {
      turn.pending = true;
      return turn.active;
    }
    const run = async () => {
      try {
        if (turn !== current()) return;
        onLoading(true);
        do {
          turn.pending = false;
          const seq = ++turn.seq;
          const valid = () => turn === current() && seq === turn.seq;
          try {
            const data = validate(await read());
            if (valid() && (data.quotaVersion ?? -1) >= Math.max(turn.version, turn.minimum)) {
              turn.version = data.quotaVersion ?? turn.version;
              apply(data.items);
            }
          } catch (error) {
            if (valid()) onError(error);
          }
        } while (turn === current() && turn.pending);
      } finally {
        // Release the slot in the same microtask that decided there was no tail.
        turn.active = null;
        if (turn === current()) onLoading(false);
      }
    };
    turn.active = Promise.resolve().then(run);
    return turn.active;
  }

  function invalidate() {
    const turn = current();
    turn.seq++;
    turn.pending = false;
  }

  return { request, invalidate };
}

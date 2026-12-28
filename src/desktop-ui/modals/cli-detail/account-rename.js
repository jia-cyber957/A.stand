// One draft per dialog. Modal re-renders replace markup; removal of the input is
// not user blur. Keep the draft across re-renders and consume Enter/blur once.
export function createAccountRename({ view, api, scheduleRender, showError }) {
  const pending = new Set();
  let draft = null;

  function begin(profileId, note) {
    const engine = view.engineId;
    const key = JSON.stringify([engine, profileId]);
    if (!engine || !profileId || pending.has(key)) return;
    if (draft?.key === key) return;
    draft = { engine, profileId, key, original: String(note || ""), value: String(note || "") };
    scheduleRender();
    if (typeof requestAnimationFrame === "function") {
      const opened = draft;
      requestAnimationFrame(() => {
        if (draft !== opened) return;
        const input = document.querySelector("[data-cd-rename-input]");
        if (input?.dataset.cdRenameInput !== opened.profileId) return;
        input.focus({ preventScroll: true });
        input.select();
      });
    }
  }

  const owns = (el) => draft && el?.dataset?.cdRenameInput === draft.profileId && view.engineId === draft.engine;
  function onInput(el) {
    if (owns(el)) draft.value = el.value;
  }

  async function commit(el) {
    if (!owns(el)) return;
    const edit = draft;
    const value = String(el.value || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
    draft = null;
    if (value === edit.original) { scheduleRender(); return; }
    pending.add(edit.key);
    const session = view.renameNotes;
    scheduleRender();
    try {
      const path = "/api/cli-engines/" + encodeURIComponent(edit.engine) + "/accounts/" + encodeURIComponent(edit.profileId);
      const response = await api(path, { method: "PATCH", body: { note: value } });
      if (!response?.ok || response.profile?.id !== edit.profileId || typeof response.profile?.note !== "string") {
        throw new Error("Could not save account note");
      }
      if (view.renameNotes === session && view.engineId === edit.engine) session.set(edit.profileId, response.profile.note);
    } catch (err) {
      if (view.renameNotes === session) showError("", err);
    } finally {
      pending.delete(edit.key);
      scheduleRender();
    }
  }

  function onKeydown(event) {
    const el = event.target;
    if (!owns(el) || !["Enter", "Escape"].includes(event.key)) return;
    // Do not commit or dismiss the surrounding dialog during IME confirmation.
    if (event.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") void commit(el);
    else { draft = null; scheduleRender(); }
  }

  function onFocusout(event) {
    const el = event.target;
    if (!owns(el)) return;
    const opened = draft;
    queueMicrotask(() => {
      if (draft === opened && el.isConnected) void commit(el);
    });
  }

  function bind(doc) {
    doc.addEventListener("keydown", onKeydown, true);
    doc.addEventListener("focusout", onFocusout);
  }

  function viewFor(profileId) {
    const key = JSON.stringify([view.engineId, profileId]);
    return {
      editing: draft?.key === key,
      value: draft?.key === key ? draft.value : "",
      saving: pending.has(key),
    };
  }

  return { begin, onInput, onKeydown, onFocusout, bind, viewFor, reset: () => { draft = null; } };
}

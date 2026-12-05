/**
 * <summary>
 * The configuration page: the whole editor for the deck, in one script.
 * </summary>
 * <remarks>
 * Plain JavaScript in one immediately invoked function, no framework and no
 * build step, because the daemon serves this straight from a folder of static
 * files on both platforms and there is nothing on either to build it with.
 *
 * The shape is one way round a loop. The page holds a JSON document of the
 * config, every edit goes through <see cref="change"/> so it can be undone, the
 * document is sent half a second after the last edit, and the daemon answers by
 * redrawing the panels and pushing them back down the event stream. Nothing
 * here draws a panel: the pictures on the grid are JPEGs and GIFs fetched from
 * the daemon, so what this page shows is what the deck itself shows.
 *
 * Two traps for the next person. The document is replaced outright by an undo
 * or by a reload, so an object held across either belongs to a document nothing
 * is looking at: every listener looks its key or action up again when it fires.
 * And a save of our own comes back as a config event just like an edit made in
 * a text editor, which is what <see cref="lastSaved"/> is there to tell apart.
 * </remarks>
 */
(function () {
  "use strict";

  /**
   * <summary>The deck's key grid, and the column the display strip sits in.</summary>
   * <remarks>
   * Fixed to this hardware. STRIP is a column index, not a count: it is one
   * past the last real key, and a cell in it is a strip panel, which can be
   * edited but never pressed.
   * </remarks>
   */
  const ROWS = 3, COLUMNS = 5, STRIP = 5;
  /**
   * <summary>Milliseconds after the last edit before the document is sent.</summary>
   * <remarks>Long enough that dragging a slider is one save rather than fifty,
   * short enough that the deck looks like it followed at once.</remarks>
   */
  const SAVE_DELAY = 500;
  /** <summary>How many steps Undo can go back before the oldest is dropped.</summary> */
  const UNDO_LIMIT = 30;

  /** <summary>querySelector, shortened. Searches within ``root`` when one is given.</summary> */
  const $ = (sel, root) => (root || document).querySelector(sel);
  /**
   * <summary>Build an element from a tag, an attribute object and children.</summary>
   * <param name="tag">Tag name.</param>
   * <param name="attrs">Attributes, with four special keys: class, text and
   * html set the obvious properties, and any key beginning "on" becomes a
   * listener for the event named after it.</param>
   * <param name="children">Nodes or strings to append, in order.</param>
   * <returns>The new element, not yet in the document.</returns>
   * <remarks>
   * false and null leave an attribute off entirely and true sets it empty,
   * which is how a boolean attribute is written. That is the trap: passing
   * ``draggable: false`` does not make an element undraggable, it only omits
   * the attribute. Anything that has to be actively turned off is set as a
   * property afterwards instead, as <see cref="buildGrid"/> does.
   * </remarks>
   */
  const el = (tag, attrs, children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "html") node.innerHTML = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, "");
      else if (v !== false && v != null) node.setAttribute(k, v);
    }
    for (const child of children || []) node.append(child);
    return node;
  };

  // ---- API ----------------------------------------------------------------

  /**
   * <summary>GET a JSON endpoint on the daemon.</summary>
   * <param name="path">Path on the local API, such as "/api/state".</param>
   * <returns>The decoded body.</returns>
   * <exception cref="Error">Any status outside 2xx, carrying the daemon's own
   * message when it sent one and the status text when it did not.</exception>
   */
  async function apiGet(path) {
    const r = await fetch(path);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    return data;
  }
  /**
   * <summary>Send a body to the daemon and decode the JSON answer.</summary>
   * <param name="method">HTTP method, such as "PUT" or "DELETE".</param>
   * <param name="path">Path on the local API.</param>
   * <param name="body">The body, already encoded. Not an object.</param>
   * <param name="type">Content type, JSON when not given.</param>
   * <returns>The decoded body, or an empty object when there was none.</returns>
   * <remarks>The body is taken already encoded because a picture upload sends
   * the chosen file's own bytes through here rather than JSON.</remarks>
   * <exception cref="Error">Any status outside 2xx.</exception>
   */
  async function apiSend(method, path, body, type) {
    const r = await fetch(path, {
      method, body,
      headers: { "Content-Type": type || "application/json" },
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    return data;
  }
  const apiPost = (path, obj) => apiSend("POST", path, JSON.stringify(obj || {}));

  // ---- State ---------------------------------------------------------------

  /**
   * <summary>Everything the page holds between events, kept in one place.</summary>
   * <remarks>
   * ``doc`` is ours to edit and is the only thing ever saved. ``state`` is the
   * daemon's and is read only here; it is null before the first answer and
   * after the deck goes away, so every use has to allow for that. The two are
   * deliberately separate: which page is showing is the daemon's business, what
   * is on the keys is the document's.
   * </remarks>
   */
  let doc = null;          // the config document being edited
  let state = null;        // the daemon's snapshot
  let animated = new Set(); // "row,column" of every panel playing an animation
  let images = [];         // file names in the images folder, uploads only
  let themeCopies = {};    // images folder files that are really theme icons, name to theme reference
  let selected = null;     // {row, column}
  let undoStack = [];
  let saveTimer = null;
  let tileVersion = Date.now();
  let tileScale = 1;       // how many times the deck's image size the page asks panels to be drawn
  let capturing = null;    // hotkey capture callback while active

  /**
   * <summary>What this browser remembers between visits: the panes, the sort, the search.</summary>
   * <remarks>
   * Conveniences for whoever sits at this window, not settings of the deck,
   * so they live in the browser's own storage rather than in the config. Every
   * read and write is wrapped because storage can be off or full, or throw in
   * a private window, and the page has to work exactly the same without it.
   * </remarks>
   */
  const remembered = {
    get(key, fallback) {
      try { const value = localStorage.getItem("deckplate." + key); return value === null ? fallback : JSON.parse(value); }
      catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem("deckplate." + key, JSON.stringify(value)); } catch (e) { /* storage off: nothing to do */ }
    },
  };
  /** <summary>Which side panes are open. Both start open: under the deck the list is the only way to pick a page.</summary> */
  let panes = { pages: remembered.get("pane.pages", true) !== false, editor: remembered.get("pane.editor", true) !== false };
  /** <summary>Whether the editor sits under the deck rather than beside it. Under it unless this window chose otherwise.</summary> */
  let editorBelow = remembered.get("editor.below", true) !== false;
  /**
   * <summary>Put the editor under the deck or beside it, and remember which.</summary>
   * <param name="below">True for under the deck.</param>
   * <remarks>The deck is refitted straight after, since the space it has
   * changes both ways: the column widens when the editor leaves its side,
   * and the height is capped while the editor sits beneath.</remarks>
   */
  function setEditorBelow(below) {
    editorBelow = below;
    remembered.set("editor.below", below);
    document.querySelector("main").classList.toggle("editor-below", below);
    // With the tabs gone the list is the one way to pick a page, so it opens.
    if (below && !panes.pages) setPane("pages", true);
    fitDeck();
  }
  /** <summary>The pages list's order and filter.</summary> */
  let pagesSort = remembered.get("pages.sort", "deck");
  let pagesSearch = "";
  /**
   * <summary>When each page was last showing on the deck, by name, as ISO text.</summary>
   * <remarks>Noted here from the daemon's page events rather than kept by the
   * daemon, since it is only for ordering this list. The daemon's own record
   * of a page is its "changed" stamp, which says when it was last edited.</remarks>
   */
  let shownAt = remembered.get("pages.shown", {}) || {};
  /** <summary>A key to select once the daemon has switched to its page, from a click in the list.</summary> */
  let pendingSelect = null;

  /**
   * <summary>Which page is showing, clamped to one that still exists.</summary>
   * <remarks>The daemon's index can outlive the page it pointed at: deleting
   * the last page leaves it pointing past the end until the next config event
   * arrives, and the clamp is what stops that reading undefined.</remarks>
   */
  const pageIndex = () => Math.min(state ? state.page_index : 0, doc.pages.length - 1);
  const currentPage = () => doc.pages[pageIndex()];
  const keyAt = (page, row, column) => page.keys.find(k => k.row === row && k.column === column) || null;
  /**
   * <summary>The key at a position, created empty and added to the page if absent.</summary>
   * <param name="page">The page to look in and, if need be, add to.</param>
   * <param name="row">Row, counting from zero.</param>
   * <param name="column">Column, counting from zero.</param>
   * <returns>The live key object inside the document.</returns>
   * <remarks>
   * Call it inside the mutator passed to <see cref="change"/> rather than
   * holding what it returns. An undo replaces the whole document, so a key kept
   * from before then belongs to a document nothing is showing. Pair it with
   * <see cref="dropEmptyKey"/> so clearing the last field on a key does not
   * leave an empty entry behind in the saved file.
   * </remarks>
   */
  function ensureKey(page, row, column) {
    let key = keyAt(page, row, column);
    if (!key) {
      key = { row, column, image: null, label: null, action: null };
      page.keys.push(key);
    }
    return key;
  }
  /**
   * <summary>Remove a key from its page once nothing is set on it any more.</summary>
   * <param name="page">The page holding the key.</param>
   * <param name="key">The key to drop if it is now blank.</param>
   * <remarks>Keeps the config file down to what was actually configured. Every
   * field a key can carry has to be listed here: one left out means a key that
   * looks empty in the editor is still written out to the file.</remarks>
   */
  function dropEmptyKey(page, key) {
    if (!key.image && !key.label && !key.action && !key.action_long && !key.action_double
        && !key.animation && !key.background && !key.image_active && !key.label_active && !key.lamp && !key.playing) {
      page.keys = page.keys.filter(k => k !== key);
    }
  }

  /** <summary>The navy behind a key with no colour of its own, matching the daemon's own default.</summary> */
  const BUILT_IN_BACKGROUND = "#141c28";
  const deckBackground = () => (doc.deck && doc.deck.background) || BUILT_IN_BACKGROUND;

  /**
   * <summary>A colour well with a Set to default button beside it.</summary>
   * <param name="labelText">The field's label.</param>
   * <param name="get">Returns the stored colour, or null while it is default.</param>
   * <param name="set">Stores a colour, or null to go back to the default.</param>
   * <param name="fallback">Returns the colour null actually means, for the well
   * to show. A function rather than a value, because the deck wide colour it
   * usually falls back to can change while this field is on screen.</param>
   * <param name="help">Optional help line under the field.</param>
   * <returns>The field element.</returns>
   * <remarks>Storing null rather than a copy of the fallback colour is the
   * whole point: a key that never chose a colour writes nothing to the file and
   * goes on following the deck wide setting when that is changed later.</remarks>
   */
  function colourField(labelText, get, set, fallback, help) {
    const current = get();
    const input = el("input", { type: "color", value: current || fallback(), title: "Background colour" });
    const state = el("span", { class: "muted", text: current ? "custom" : "default" });
    const reset = el("button", { type: "button", class: "ghost small", text: "Set to default", disabled: !current });
    input.addEventListener("input", () => {
      set(input.value);
      state.textContent = "custom";
      reset.disabled = false;
    });
    reset.addEventListener("click", () => {
      set(null);
      input.value = fallback();
      state.textContent = "default";
      reset.disabled = true;
    });
    const field = el("div", { class: "field" }, [
      el("label", { text: labelText }),
      el("div", { class: "inline" }, [input, state, reset]),
    ]);
    if (help) field.append(el("div", { class: "help", text: help }));
    return field;
  }

  // ---- The running border ----------------------------------------------------

  const MARK_DEFAULTS = { style: "auto", colour: null, flash_ms: 500 };
  const MARK_STYLES = [["auto", "Automatic"], ["steady", "Always on"],
                       ["blink", "Blinking"], ["none", "No border"]];
  // The green a running key has always used.
  const MARK_DEFAULT_COLOUR = "#4caf7d";

  /**
   * <summary>Style, colour and blink speed of the selected key's running border.</summary>
   * <remarks>
   * Only a hold, a boost or a repeat ever shows it. Kept as null while every
   * part is default, so a key that never touched it writes nothing to the file.
   * The "none" style reaches one thing beyond the running border: the daemon
   * also leaves the outline off a key with no picture and no label, and the
   * help under the choice says so.
   * </remarks>
   */
  function markFields() {
    const box = el("div");
    const read = () => Object.assign({}, MARK_DEFAULTS,
      (keyAt(currentPage(), selected.row, selected.column) || {}).mark || {});
    const write = patch => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      const next = Object.assign({}, MARK_DEFAULTS, k.mark || {}, patch);
      const plain = next.style === MARK_DEFAULTS.style && next.colour === null
        && next.flash_ms === MARK_DEFAULTS.flash_ms;
      k.mark = plain ? null : next;
      dropEmptyKey(currentPage(), k);
    }, { silent: true });

    const style = el("select");
    for (const [value, text] of MARK_STYLES) style.append(el("option", { value, text }));
    style.value = read().style;
    style.addEventListener("change", () => { write({ style: style.value }); renderEditor(); });
    box.append(el("div", { class: "field" }, [
      el("label", { text: "Running border" }),
      style,
      el("div", { class: "help", text: "Shown while a hold, boost or repeat on this key is running. Automatic blinks a repeat, which only fires now and then, and keeps a steady border for a hold or a boost, which hold a key down. No border also takes away the thin outline a key with no picture and no label is otherwise given, so the key cannot be seen at all." }),
    ]));

    box.append(colourField("Border colour", () => read().colour,
      value => write({ colour: value }), () => MARK_DEFAULT_COLOUR,
      "The colour of the border while the key is running."));

    if (read().style === "auto" || read().style === "blink") {
      const start = read().flash_ms;
      const slider = el("input", { type: "range", min: 100, max: 5000, step: 50, value: start });
      const out = el("output", { text: start + " ms" });
      slider.addEventListener("input", () => {
        const ms = parseInt(slider.value, 10) || MARK_DEFAULTS.flash_ms;
        out.textContent = ms + " ms";
        write({ flash_ms: ms });
      });
      box.append(el("div", { class: "field" }, [
        el("label", { text: "Blink speed" }),
        el("div", { class: "inline slider-row" }, [slider, out]),
        el("div", { class: "help", text: "How long each half of the blink lasts. Only used when the border blinks." }),
      ]));
    }
    return box;
  }

  const ANIMATION_KINDS = [["", "None"], ["pulse", "Pulse"], ["spinner", "Spinner"], ["wave", "Wave"],
    ["rainbow", "Rainbow"], ["scroll", "Scrolling label"], ["shimmer", "Screen shimmer"]];

  /**
   * <summary>Kind, colour and speed for one built in animation.</summary>
   * <param name="get">Returns the live animation object in the document, or null.</param>
   * <param name="set">Stores a new animation object, or null for none.</param>
   * <param name="labelText">The field's label.</param>
   * <param name="help">Optional help line under the field.</param>
   * <returns>The field element.</returns>
   * <remarks>
   * The colour and speed controls are rebuilt whenever the kind changes, and
   * they edit the object ``get`` hands back rather than a copy of it, so an
   * undo takes their edits with it. Rainbow and the shimmer ignore the colour,
   * and its control is disabled rather than hidden so the field does not
   * change height.
   * </remarks>
   */
  function animationField(get, set, labelText, help) {
    const current = get();
    const wrap = el("div", { class: "field" });
    const kind = el("select");
    for (const [value, label] of ANIMATION_KINDS) kind.append(el("option", { value, text: label }));
    kind.value = current ? current.kind : "";
    const controls = el("div", { class: "anim-controls" });
    const build = () => {
      controls.innerHTML = "";
      const a = get();
      if (!a) return;
      const colour = el("input", { type: "color", value: a.colour || "#5c9bde", title: "Colour" });
      colour.addEventListener("input", () => change(d => { get().colour = colour.value; }, { silent: true }));
      const speed = el("input", { type: "range", min: 25, max: 400, step: 5, value: Math.round((a.speed || 1) * 100) });
      const out = el("output", { text: "×" + (a.speed || 1) });
      speed.addEventListener("input", () => {
        const value = parseInt(speed.value, 10) / 100;
        out.textContent = "×" + value;
        change(d => { get().speed = value; }, { silent: true });
      });
      controls.append(
        el("div", { class: "inline" }, [el("span", { class: "muted", text: "Colour" }), colour,
          el("span", { class: "muted", text: "Speed" }), speed, out]),
      );
      if (a.kind === "rainbow" || a.kind === "shimmer") colour.disabled = true;
    };
    kind.addEventListener("change", () => {
      const previous = get();
      set(kind.value ? { kind: kind.value, colour: previous ? previous.colour : "#5c9bde", speed: previous ? previous.speed : 1, fps: 20 } : null);
      build();
    });
    wrap.append(el("label", { text: labelText }), kind, controls);
    if (help) wrap.append(el("div", { class: "help", text: help }));
    build();
    return wrap;
  }

  // ---- Save and undo -------------------------------------------------------

  /** <summary>Put a word in the save area of the header, styled ok or bad.</summary> */
  function setSave(text, cls) {
    const node = $("#saveState");
    node.textContent = text;
    node.className = "save " + (cls || "");
  }

  /**
   * <summary>The only way to edit the document, so every edit can be undone and saved.</summary>
   * <param name="mutator">Called with the document and edits it in place.</param>
   * <param name="options">``{silent: true}`` skips the redraw.</param>
   * <remarks>
   * The snapshot for Undo is taken before the mutator runs and a save is
   * scheduled after it. Nothing may edit the document around this: such an edit
   * cannot be undone and is never saved until some later edit happens to carry
   * it along, which is the sort of bug that only shows up days afterwards.
   *
   * Pass silent from an input the user is still in. A redraw rebuilds the
   * editor pane, taking the focus and the caret with it and abandoning a hotkey
   * capture halfway through. The deck still follows, because the save goes
   * ahead either way.
   * </remarks>
   */
  function change(mutator, options) {
    undoStack.push(JSON.stringify(doc));
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    $("#undoBtn").disabled = false;
    const before = new Map(doc.pages.map(page => [page, pageSignature(page)]));
    mutator(doc);
    stampChanged(before);
    if (!(options && options.silent)) renderAll();
    scheduleSave();
  }

  /**
   * <summary>A page as text, its own stamp left out, for telling whether an edit touched it.</summary>
   * <param name="page">A page of the document.</param>
   * <returns>JSON of everything on the page except "changed".</returns>
   */
  const pageSignature = page => JSON.stringify(page, (key, value) => (key === "changed" ? undefined : value));

  /**
   * <summary>Write the time on every page an edit just changed.</summary>
   * <param name="before">Each page object as it was before the mutator ran,
   * keyed by the object itself.</param>
   * <remarks>
   * Pages are compared by identity and then by content, so a page the mutator
   * edited in place and a page it created both get the stamp, while a page
   * that was only moved along the row of tabs does not: reordering is not an
   * edit of the page. The stamp is what "Last edited" in the pages list sorts
   * by, and it is saved with the page so the order survives a restart. Whole
   * seconds in UTC, which the daemon checks as ISO 8601 and the list shows in
   * local time.
   * </remarks>
   */
  function stampChanged(before) {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    for (const page of doc.pages) {
      const was = before.get(page);
      if (was === undefined || was !== pageSignature(page)) page.changed = now;
    }
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    setSave("saving", "");
    saveTimer = setTimeout(save, SAVE_DELAY);
  }

  let lastSaved = null;   // what we last sent, so our own reload is not mistaken for an outside edit

  /**
   * <summary>Send the document to the daemon and say in the header how it went.</summary>
   * <remarks>
   * What was sent is remembered in <see cref="lastSaved"/>, because the daemon
   * answers a successful save with a config event and the page has to tell that
   * apart from someone editing the config file in a text editor. Without it
   * every save would reload the document and throw the editor away mid
   * keystroke.
   * </remarks>
   */
  async function save() {
    try {
      const body = JSON.stringify(doc);
      await apiSend("PUT", "/api/document", body);
      lastSaved = body;
      setSave("saved", "ok");
      // The save may have changed which pictures are in use; keep an open
      // settings window honest about it.
      if (settingsRoot) { await loadImages(); renderSettings(); }
    } catch (err) {
      setSave("not saved: " + err.message, "bad");
    }
  }

  /**
   * <summary>Step one edit back and save the result.</summary>
   * <remarks>The whole document is replaced, so anything still holding a key or
   * an action object from before now points at an orphan. That is why the
   * editors look their objects up again on every change instead of keeping
   * them.</remarks>
   */
  function undo() {
    const previous = undoStack.pop();
    if (!previous) return;
    doc = JSON.parse(previous);
    $("#undoBtn").disabled = undoStack.length === 0;
    renderAll();
    scheduleSave();
  }

  // ---- Dialog ----------------------------------------------------------------

  /**
   * <summary>A modal in the page's own style, in place of prompt and confirm.</summary>
   * <param name="opts">title, message, input, confirmText, cancelText, danger,
   * validate, and an optional third button in extra.</param>
   * <returns>A promise of the typed text, or true when there is no input, or
   * null when it was cancelled. The string "extra" when the third button was
   * the one pressed, which is the one answer that is never a name.</returns>
   * <remarks>
   * The browser's own boxes are not used: they are drawn from the desktop theme
   * and come out light on a dark page. Enter confirms, Escape cancels, and a
   * click on the backdrop cancels. The key listener goes on the document in the
   * capture phase and is taken off again on every path out, so a dialog that
   * has resolved never leaves one behind swallowing keys.
   * </remarks>
   */
  function dialog(opts) {
    return new Promise(resolve => {
      const backdrop = el("div", { class: "modal-backdrop" });
      const box = el("div", { class: "modal", role: "dialog", "aria-modal": "true" });
      box.append(el("h2", { text: opts.title }));
      if (opts.message) box.append(el("p", { class: "muted", text: opts.message }));
      let input = null;
      if (opts.input) {
        input = el("input", { type: "text", value: opts.input.value || "", placeholder: opts.input.placeholder || "", maxlength: 40 });
        box.append(el("div", { class: "field" }, [input]));
      }
      const cancel = el("button", { type: "button", class: "ghost", text: opts.cancelText || "Cancel" });
      const ok = el("button", { type: "button", class: opts.danger ? "danger-solid" : "", text: opts.confirmText || "OK" });
      const finish = value => { backdrop.remove(); document.removeEventListener("keydown", onKey, true); resolve(value); };
      const confirm = () => {
        if (input) {
          const value = input.value.trim();
          if (!value) { input.focus(); return; }
          if (opts.validate) { const problem = opts.validate(value); if (problem) { showProblem(problem); return; } }
          finish(value);
        } else finish(true);
      };
      let problem = null;
      const showProblem = text => {
        if (!problem) { problem = el("div", { class: "help bad" }); box.insertBefore(problem, box.lastElementChild); }
        problem.textContent = text;
      };
      cancel.addEventListener("click", () => finish(null));
      ok.addEventListener("click", confirm);
      // An optional third button, such as Delete on the rename dialog. It
      // resolves with the string "extra" so the caller can tell it apart.
      const extra = opts.extra ? el("button", { type: "button", class: opts.extra.danger ? "ghost danger" : "ghost", text: opts.extra.text }) : null;
      if (extra) extra.addEventListener("click", () => finish("extra"));
      const onKey = e => {
        if (e.key === "Escape") { e.preventDefault(); finish(null); }
        else if (e.key === "Enter") { e.preventDefault(); confirm(); }
      };
      document.addEventListener("keydown", onKey, true);
      backdrop.addEventListener("click", e => { if (e.target === backdrop) finish(null); });
      box.append(el("div", { class: "row modal-buttons" }, extra ? [extra, cancel, ok] : [cancel, ok]));
      backdrop.append(box);
      document.body.append(backdrop);
      (input || ok).focus();
      if (input) input.select();
    });
  }

  /**
   * <summary>Why a page name cannot be used, or null when it can.</summary>
   * <param name="name">The proposed name.</param>
   * <param name="ignoreIndex">Index of the page being renamed, so its own
   * current name does not count as a clash. Pass -1 when adding.</param>
   * <returns>A sentence to show the user, or null.</returns>
   * <remarks>"next" and "previous" are refused because a page switching action
   * stores its target by name and uses those two words for a relative move, so
   * a page called either could never be reached.</remarks>
   */
  function pageNameProblem(name, ignoreIndex) {
    if (doc.pages.some((p, i) => i !== ignoreIndex && p.name === name)) return "There is already a page called " + name + ".";
    if (name === "next" || name === "previous") return "That name is reserved for page switching.";
    return null;
  }

  // ---- Rendering: header, tabs, grid --------------------------------------

  function setStatus(text, cls) {
    $("#statusText").textContent = text;
    $("#status").className = "status " + (cls || "");
  }

  /**
   * <summary>Put the daemon's brightness, sleep state and device name in the header.</summary>
   * <remarks>Does nothing until the first state has arrived, so it is safe to
   * call from a redraw that runs before the deck has answered.</remarks>
   */
  function renderHeader() {
    if (!state) return;
    $("#brightness").value = state.brightness;
    $("#brightnessValue").value = state.brightness;
    $("#sleepBtn").textContent = state.asleep ? "Wake" : "Sleep";
    setStatus(state.device ? state.device.name + (state.asleep ? " (asleep)" : "") : "deck", "ok");
  }

  let draggingTab = null;

  /**
   * <summary>Rebuild the row of page tabs, with the showing page marked.</summary>
   * <remarks>
   * A click switches page through the daemon rather than locally, so the deck
   * and this page can never disagree about which one is showing. Double click
   * renames and a drag reorders; reordering is an edit to the document, so Undo
   * puts the order back.
   * </remarks>
   */
  function renderTabs() {
    const tabs = $("#pageTabs");
    tabs.innerHTML = "";
    doc.pages.forEach((page, index) => {
      const tab = el("button", {
        class: "tab" + (index === pageIndex() ? " active" : ""),
        type: "button", role: "tab", text: page.name, draggable: "true",
        title: "Click to show, double click to rename, drag to reorder",
        onclick: () => apiPost("/api/page", { page: page.name }).catch(showError),
        ondblclick: () => renamePage(index),
      });
      tab.addEventListener("dragstart", e => { draggingTab = index; e.dataTransfer.effectAllowed = "move"; tab.classList.add("dragging"); });
      tab.addEventListener("dragend", () => { draggingTab = null; tab.classList.remove("dragging"); });
      tab.addEventListener("dragover", e => { if (draggingTab !== null) { e.preventDefault(); tab.classList.add("dragover"); } });
      tab.addEventListener("dragleave", () => tab.classList.remove("dragover"));
      tab.addEventListener("drop", e => {
        e.preventDefault();
        tab.classList.remove("dragover");
        if (draggingTab === null || draggingTab === index) return;
        const from = draggingTab;
        draggingTab = null;
        change(d => {
          const [moved] = d.pages.splice(from, 1);
          d.pages.splice(index, 0, moved);
        });
      });
      tabs.append(tab);
    });
    tabs.append(el("button", {
      class: "tab add", type: "button", text: "+ page",
      onclick: addPage,
    }));
  }

  /** <summary>Ask for a name and add an empty page at the end.</summary> */
  async function addPage() {
    const name = await dialog({
      title: "New page",
      input: { value: "Page " + (doc.pages.length + 1), placeholder: "Page name" },
      confirmText: "Add page",
      validate: value => pageNameProblem(value, -1),
    });
    if (!name) return;
    change(d => d.pages.push({ name, keys: [] }));
  }

  /**
   * <summary>Rename a page, or delete it from the same dialog.</summary>
   * <param name="index">Which page.</param>
   * <remarks>Every page switching action in the whole document is retargeted in
   * the same edit, both second actions as well as the plain one, so a key that
   * pointed at the old name follows it instead of pointing at a page that no
   * longer exists.</remarks>
   */
  async function renamePage(index) {
    const old = doc.pages[index].name;
    const name = await dialog({
      title: "Rename page",
      message: "Keys that switch to this page follow the new name.",
      input: { value: old, placeholder: "Page name" },
      confirmText: "Rename",
      validate: value => pageNameProblem(value, index),
      extra: doc.pages.length > 1 ? { text: "Delete page", danger: true } : null,
    });
    if (name === "extra") { deletePage(index); return; }
    if (!name || name === old) return;
    change(d => {
      d.pages[index].name = name;
      for (const p of d.pages) for (const k of p.keys) {
        retarget(k.action, old, name);
        retarget(k.action_long, old, name);
        retarget(k.action_double, old, name);
      }
    });
  }

  /**
   * <summary>Confirm, then remove a page and the keys on it.</summary>
   * <param name="index">Which page.</param>
   * <remarks>The keys go with it and only Undo brings them back, which is why
   * the confirmation says how many will be lost.</remarks>
   */
  async function deletePage(index) {
    const page = doc.pages[index];
    const yes = await dialog({
      title: "Delete page " + page.name + "?",
      message: page.keys.length ? "Its " + page.keys.length + " key" + (page.keys.length === 1 ? "" : "s") + " will be lost. Undo brings it back." : "It has no keys.",
      confirmText: "Delete",
      danger: true,
    });
    if (!yes) return;
    change(d => { d.pages.splice(index, 1); });
  }

  // ---- Moving a key between pages -------------------------------------------

  /** <summary>The open right click menu, so a second one closes the first.</summary> */
  let keyMenu = null;

  /** <summary>Take the right click menu off the page, if one is up.</summary> */
  function closeKeyMenu() {
    if (!keyMenu) return;
    keyMenu.node.remove();
    document.removeEventListener("mousedown", keyMenu.onAway, true);
    document.removeEventListener("keydown", keyMenu.onKey, true);
    window.removeEventListener("blur", closeKeyMenu);
    window.removeEventListener("resize", closeKeyMenu);
    keyMenu = null;
  }

  /**
   * <summary>Open the right click menu for a key: move it or copy it to another page.</summary>
   * <param name="x">Pointer position across the viewport.</param>
   * <param name="y">Pointer position down the viewport.</param>
   * <param name="row">Row of the key.</param>
   * <param name="column">Column of the key.</param>
   * <remarks>
   * Drawn by the page rather than the browser, like the dialogs, so it matches
   * the dark page and offers only what the page can do. It is placed at the
   * pointer, nudged back inside the viewport when it would spill out, and goes
   * away on a click anywhere else, on Escape, on a resize, or when the window
   * loses focus. A move needs a second page to go to, so with one page that
   * item is disabled and says why; a copy can go to the same page.
   * </remarks>
   */
  function openKeyMenu(x, y, row, column) {
    closeKeyMenu();
    const onlyPage = doc.pages.length < 2;
    const item = (text, enabled, onPick, hint) => {
      const button = el("button", { type: "button", class: "menu-item", role: "menuitem", text, title: hint || null });
      button.disabled = !enabled;
      button.addEventListener("click", () => { closeKeyMenu(); onPick(); });
      return button;
    };
    const node = el("div", { class: "menu", role: "menu" }, [
      item("Move to another page…", !onlyPage, () => openTransfer("move", row, column), onlyPage ? "Add another page first" : null),
      item("Copy to a page…", true, () => openTransfer("copy", row, column)),
    ]);
    const onAway = e => { if (!node.contains(e.target)) closeKeyMenu(); };
    const onKey = e => { if (e.key === "Escape") { e.preventDefault(); closeKeyMenu(); } };
    keyMenu = { node, onAway, onKey };
    document.addEventListener("mousedown", onAway, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", closeKeyMenu);
    window.addEventListener("resize", closeKeyMenu);
    node.style.left = x + "px";
    node.style.top = y + "px";
    document.body.append(node);
    // Only once it is in the document is its size known, so the nudge comes last.
    const box = node.getBoundingClientRect();
    if (box.right > window.innerWidth) node.style.left = Math.max(0, window.innerWidth - box.width - 4) + "px";
    if (box.bottom > window.innerHeight) node.style.top = Math.max(0, window.innerHeight - box.height - 4) + "px";
    const first = node.querySelector("button:not(:disabled)");
    if (first) first.focus();
  }

  /**
   * <summary>A few words saying what is on a key, for the position picker and the replace question.</summary>
   * <param name="key">A key from the document.</param>
   * <returns>Its label; failing that the name of its action; failing that
   * "a picture" or, for a key with only a colour or border, "a key".</returns>
   */
  function keyDescription(key) {
    if (key.label) return key.label;
    const action = key.action || key.action_long || key.action_double;
    if (action && ACTION_META[action.type]) return ACTION_META[action.type].label;
    if (key.image || key.animation) return "a picture";
    return "a key";
  }

  /**
   * <summary>The window that moves or copies a key to a position on a page.</summary>
   * <param name="mode">"move" or "copy".</param>
   * <param name="row">Row of the key being moved or copied.</param>
   * <param name="column">Its column.</param>
   * <param name="startIndex">The page to offer first, when reopening after a
   * cancelled replace question. Otherwise the page after this one.</param>
   * <remarks>
   * A page to go to and the fifteen positions on it, laid out as the deck is.
   * A free position takes the key at once. A taken one asks first: replace what
   * is there, or for a move swap the two keys over, which brings the other key
   * back to the position this one left. The key's own position is outlined and
   * focused, since a key usually wants the same place on each page.
   *
   * The replace question is a second dialog, and this window closes before it
   * opens rather than stacking the two, so there is never a question of which
   * one Escape belongs to. Cancelling the question reopens this window on the
   * same page. The pictures cannot be shown on the picker: the daemon draws
   * panels for the page that is showing and no other, so each position says in
   * words what it holds.
   * </remarks>
   */
  function openTransfer(mode, row, column, startIndex) {
    const fromIndex = pageIndex();
    const source = doc.pages[fromIndex];
    const key = keyAt(source, row, column);
    if (!key) return;
    const choices = doc.pages.map((p, i) => i).filter(i => mode === "copy" || i !== fromIndex);
    if (!choices.length) return;
    const next = (fromIndex + 1) % doc.pages.length;
    let toIndex = choices.includes(startIndex) ? startIndex : choices.includes(next) ? next : choices[0];

    const backdrop = el("div", { class: "modal-backdrop" });
    const box = el("div", { class: "modal", role: "dialog", "aria-modal": "true" });
    const onKey = e => { if (e.key === "Escape") { e.preventDefault(); finish(); } };
    const finish = () => { backdrop.remove(); document.removeEventListener("keydown", onKey, true); };
    box.append(el("h2", { text: mode === "move" ? "Move key" : "Copy key" }));
    box.append(el("p", { class: "muted", text: "Row " + (row + 1) + ", column " + (column + 1) + " on " + source.name + ": " + keyDescription(key) + "." }));

    const pageSelect = el("select", { id: "transferPage" });
    for (const i of choices) pageSelect.append(el("option", { value: String(i), text: doc.pages[i].name }));
    pageSelect.value = String(toIndex);
    box.append(el("div", { class: "field" }, [el("label", { for: "transferPage", text: "To page" }), pageSelect]));

    const slots = el("div", { class: "slot-grid", role: "group", "aria-label": "Position on the page" });
    box.append(el("div", { class: "field" }, [
      el("label", { text: "To position" }), slots,
      el("div", { class: "help", text: "A free position takes the key. A taken one asks whether to replace" + (mode === "move" ? " or swap" : "") + "." }),
    ]));

    const choose = async (r, c, there) => {
      finish();
      let how = "place";
      if (there) {
        const answer = await dialog({
          title: "Row " + (r + 1) + ", column " + (c + 1) + " on " + doc.pages[toIndex].name + " is taken",
          message: "It has " + keyDescription(there) + ". Replace it" + (mode === "move" ? ", or swap the two keys over?" : "?") + " Undo puts it back.",
          confirmText: "Replace",
          danger: true,
          extra: mode === "move" ? { text: "Swap" } : null,
        });
        if (!answer) { openTransfer(mode, row, column, toIndex); return; }
        how = answer === "extra" ? "swap" : "replace";
      }
      transferKey(mode, { page: fromIndex, row, column }, { page: toIndex, row: r, column: c }, how);
    };
    const fillSlots = () => {
      slots.innerHTML = "";
      const target = doc.pages[toIndex];
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLUMNS; c++) {
          const there = keyAt(target, r, c);
          const itself = toIndex === fromIndex && r === row && c === column;
          const slot = el("button", {
            type: "button",
            class: "slot" + (there ? " taken" : " free") + (r === row && c === column ? " same" : ""),
            title: "Row " + (r + 1) + ", column " + (c + 1) + (there ? ": " + keyDescription(there) : ": free"),
          }, [el("span", { text: itself ? "this key" : there ? keyDescription(there) : "free" })]);
          if (itself) slot.disabled = true;
          slot.addEventListener("click", () => choose(r, c, there));
          slots.append(slot);
        }
      }
    };
    pageSelect.addEventListener("change", () => { toIndex = parseInt(pageSelect.value, 10); fillSlots(); });
    fillSlots();

    const cancel = el("button", { type: "button", class: "ghost", text: "Cancel" });
    cancel.addEventListener("click", finish);
    box.append(el("div", { class: "row modal-buttons" }, [cancel]));
    document.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("click", e => { if (e.target === backdrop) finish(); });
    backdrop.append(box);
    document.body.append(backdrop);
    const same = slots.querySelector(".slot.same:not(:disabled)");
    (same || pageSelect).focus();
  }

  /**
   * <summary>Move or copy a key to a position on a page, as one undoable edit.</summary>
   * <param name="mode">"move" takes the key off its page; "copy" leaves it there.</param>
   * <param name="from">{page, row, column} of the key, the page by index.</param>
   * <param name="to">{page, row, column} to put it at.</param>
   * <param name="how">What becomes of a key already at ``to``: "swap" moves it
   * to ``from`` (moves only), anything else drops it.</param>
   * <remarks>
   * A copy is a deep copy through JSON, so the two keys share nothing and an
   * edit to one never reaches the other. A moved key is deselected first,
   * because the editor would otherwise be showing the empty position it left;
   * a copy leaves the selection alone. The page the key went to is not
   * switched to: which page shows is the daemon's business, and the next key
   * to deal with is usually on the page that is open.
   * </remarks>
   */
  function transferKey(mode, from, to, how) {
    if (mode === "move") deselect();
    change(d => {
      const source = d.pages[from.page], target = d.pages[to.page];
      if (!source || !target) return;
      const key = keyAt(source, from.row, from.column);
      if (!key) return;
      if (source === target && from.row === to.row && from.column === to.column) return;
      const moving = mode === "move" ? key : JSON.parse(JSON.stringify(key));
      if (mode === "move") source.keys = source.keys.filter(k => k !== key);
      const there = keyAt(target, to.row, to.column);
      if (there) {
        target.keys = target.keys.filter(k => k !== there);
        if (how === "swap" && mode === "move") {
          there.row = from.row;
          there.column = from.column;
          source.keys.push(there);
        }
      }
      moving.row = to.row;
      moving.column = to.column;
      target.keys.push(moving);
    });
  }

  /** <summary>Every grid cell by "row,column", so a redraw can reach one without a query.</summary> */
  let cells = {};
  let draggingKey = null;

  /**
   * <summary>Build the whole grid of cells once, listeners and all.</summary>
   * <remarks>
   * Called once at startup and not on every redraw: the pictures are swapped by
   * <see cref="refreshTiles"/> and the outline by <see cref="applySelection"/>,
   * so nothing in here needs to run again, and rebuilding it would drop a drag
   * that was in progress.
   *
   * Each row is five keys, a wider spacer cell, then the strip panel, which is
   * why the inner loop runs to STRIP inclusive. Strip cells are not draggable:
   * they are three fixed panels, not keys that can be moved about.
   * </remarks>
   */
  function buildGrid() {
    const grid = $("#grid");
    grid.innerHTML = "";
    cells = {};
    for (let row = 0; row < ROWS; row++) {
      for (let column = 0; column <= STRIP; column++) {
        if (column === STRIP) grid.append(el("div", { class: "gap" }));
        const isStrip = column === STRIP;
        // A picture is draggable by default and its own drag carries the image
        // rather than the key, which is what stopped a key being dropped on an
        // empty space. Set as a property: el() drops attributes that are false.
        const picture = el("img", { alt: "" });
        picture.draggable = false;
        const cell = el("button", {
          class: "cell" + (isStrip ? " strip" : ""),
          type: "button",
          title: isStrip ? "Strip panel " + (row + 1) : "Row " + (row + 1) + ", column " + (column + 1) + ". Drag to move or swap, right click to move or copy it to another page.",
          onclick: () => select(row, column),
        }, [picture]);
        if (isStrip) {
          cell.append(el("div", { class: "crop" }));
        } else {
          cell.draggable = true;
          // The right button opens the menu that moves or copies the key to
          // another page. The browser's own menu is suppressed on every key
          // cell: on an empty one there is nothing to move, and the native
          // menu is painted from the light desktop theme.
          cell.addEventListener("contextmenu", e => {
            e.preventDefault();
            if (!keyAt(currentPage(), row, column)) return;
            if (!selected || selected.row !== row || selected.column !== column) select(row, column);
            openKeyMenu(e.clientX, e.clientY, row, column);
          });
          cell.addEventListener("dragstart", e => {
            if (!keyAt(currentPage(), row, column)) { e.preventDefault(); return; }
            draggingKey = { row, column };
            e.dataTransfer.effectAllowed = "move";
            // Some engines, WebKitGTK among them, refuse to start a drag at all
            // unless the transfer carries something. The text is never read.
            try { e.dataTransfer.setData("text/plain", row + "," + column); } catch (_) { /* older engines */ }
            cell.classList.add("dragging");
          });
          cell.addEventListener("dragend", () => {
            draggingKey = null;
            // Clear every leftover mark: a drag let go outside the grid never
            // sends dragleave, and the stale outline reads as a second selection.
            for (const other of Object.values(cells)) other.classList.remove("dragover", "dragging");
          });
          cell.addEventListener("dragover", e => { if (draggingKey) { e.preventDefault(); cell.classList.add("dragover"); } });
          cell.addEventListener("dragleave", () => cell.classList.remove("dragover"));
          cell.addEventListener("drop", e => {
            e.preventDefault();
            cell.classList.remove("dragover");
            if (!draggingKey || (draggingKey.row === row && draggingKey.column === column)) return;
            const from = draggingKey;
            draggingKey = null;
            change(d => {
              const page = d.pages[pageIndex()];
              const a = keyAt(page, from.row, from.column);
              const b = keyAt(page, row, column);
              if (a) { a.row = row; a.column = column; }
              if (b) { b.row = from.row; b.column = from.column; }
            });
            select(row, column);
          });
        }
        grid.append(cell);
        cells[row + "," + column] = cell;
      }
    }
    // A rebuilt grid carries no marks, so put the one selection back: the grid
    // and the editor must never disagree about what is selected.
    applySelection();
  }

  /**
   * <summary>Shade the edges of each strip panel that the hardware cuts off.</summary>
   * <remarks>
   * The daemon sends a square picture for a strip panel, but the panel behind
   * the plastic shows less than all of it, so the shaded border is the part
   * that will never be seen. The visible size is a measurement of this deck
   * taken with calibrate-strip, which is why it comes from the config and not
   * from the device. Does nothing until one is known.
   * </remarks>
   */
  function updateCropOverlay() {
    const visible = (doc && doc.strip_visible) || (state && state.strip_visible);
    const size = state && state.device ? state.device.image_size : 95;
    if (!visible) return;
    const x = Math.max(0, (size - visible.width) / 2 / size * 100);
    const y = Math.max(0, (size - visible.height) / 2 / size * 100);
    for (const [pos, cell] of Object.entries(cells)) {
      const crop = cell.querySelector(".crop");
      if (crop) crop.style.inset = y + "% " + x + "% " + y + "% " + x + "%";
    }
  }

  /**
   * <summary>Remember which panels are animating, from the state or a tiles event.</summary>
   * <param name="positions">Array of [row, column] pairs, or undefined to leave as is.</param>
   */
  function noteAnimated(positions) {
    if (!positions) return;
    animated = new Set(positions.map(([row, column]) => row + "," + column));
  }

  /**
   * <summary>Reload the panel pictures from the daemon.</summary>
   * <param name="columns">Only these columns, or all when undefined.</param>
   * <remarks>
   * A still panel is one JPEG. An animated one is asked for as a GIF of the
   * whole loop, so the page moves as the deck does instead of showing the
   * first frame forever. The daemon draws both for the page only.
   * </remarks>
   */
  function refreshTiles(columns) {
    tileVersion = Date.now();
    for (const [pos, cell] of Object.entries(cells)) {
      const [row, column] = pos.split(",").map(Number);
      if (columns && !columns.includes(column)) continue;
      const kind = animated.has(pos) ? ".gif" : ".jpg";
      cell.querySelector("img").src =
        "/api/tiles/" + row + "/" + column + kind + "?v=" + tileVersion + "&scale=" + tileScale;
    }
  }

  // ---- Deck sizing ---------------------------------------------------------

  /**
   * <summary>The smallest a panel is ever drawn, whatever the window does.</summary>
   * <remarks>Below this the deck stops being recognisable, so a very short
   * window gets a scrollbar rather than an unreadable grid.</remarks>
   */
  const MIN_TILE = 44;

  /**
   * <summary>Size the deck preview to the space the window actually has.</summary>
   * <remarks>
   * The panels are square, so one number drives the whole grid: the tile edge.
   * It is whichever is smaller of what the pane can fit across and what is left
   * below the tabs, so the deck grows into a big window and still fits whole in
   * a short one. Everything is measured off the live layout rather than assumed,
   * so gaps and padding can change in the stylesheet without this going stale.
   *
   * The cap matters. Panels are drawn by the daemon at the deck's own image
   * size, so a tile shown much larger than that would be a blown up bitmap. The
   * daemon will draw up to max_preview_scale times that size on request, and
   * this asks for the smallest scale that covers the tile at the screen's pixel
   * density, then stops growing the deck at the largest size it can serve
   * sharply.
   * </remarks>
   */
  function fitDeck() {
    const pane = document.querySelector(".deck-pane");
    const deck = document.querySelector(".deck");
    const grid = $("#grid");
    const spacerCell = document.querySelector(".gap");
    if (!pane || !deck || !grid || !spacerCell) return;

    const deckStyle = getComputedStyle(deck);
    const gridStyle = getComputedStyle(grid);
    const px = (value) => parseFloat(value) || 0;
    const device = (state && state.device) || {};
    const native = device.image_size || 95;
    const maxScale = device.max_preview_scale || 1;
    // With the key pitch measured, the gaps between panels follow the real
    // deck as a share of the tile, so a wallpaper reads through them here as
    // it does on the hardware. Otherwise the stylesheet's gaps apply.
    const pitch = (state && state.key_pitch) || null;
    const ratioX = pitch ? Math.max(0, pitch[0] / native - 1) : null;
    const ratioY = pitch ? Math.max(0, pitch[1] / native - 1) : null;
    if (!pitch) { grid.style.columnGap = ""; grid.style.rowGap = ""; }
    const columnGap = px(gridStyle.columnGap);
    const rowGap = px(gridStyle.rowGap) || columnGap;
    const stripGap = spacerCell.getBoundingClientRect().width;
    const frameX = px(deckStyle.paddingLeft) + px(deckStyle.paddingRight)
      + px(deckStyle.borderLeftWidth) + px(deckStyle.borderRightWidth);
    const frameY = px(deckStyle.paddingTop) + px(deckStyle.paddingBottom)
      + px(deckStyle.borderTopWidth) + px(deckStyle.borderBottomWidth);

    // Seven grid columns: five keys, the wider gap before the strip, the strip.
    const GRID_COLUMNS = COLUMNS + 2;
    const byWidth = pitch
      ? (pane.clientWidth - frameX - stripGap) / ((COLUMNS + 1) + ratioX * (GRID_COLUMNS - 1))
      : (pane.clientWidth - frameX - stripGap - columnGap * (GRID_COLUMNS - 1)) / (COLUMNS + 1);

    const hint = document.querySelector(".hint");
    const hintSpace = hint ? hint.offsetHeight + px(getComputedStyle(hint).marginTop) : 0;
    const main = document.querySelector("main");
    const below = hintSpace + (main ? px(getComputedStyle(main).paddingBottom) : 0);
    const top = deck.getBoundingClientRect().top + document.documentElement.scrollTop;
    // With the editor under the deck and open, the deck takes three fifths
    // of what is left of the window, so the editor's top is in view without
    // a scroll and a selected key's fields are seen to appear.
    const share = editorBelow && panes.editor ? 0.6 : 1;
    const room = (document.documentElement.clientHeight - top) * share;
    const byHeight = pitch
      ? (room - frameY - below) / (ROWS + ratioY * (ROWS - 1))
      : (room - frameY - rowGap * (ROWS - 1) - below) / ROWS;

    const tile = Math.max(MIN_TILE, Math.floor(Math.min(byWidth, byHeight, native * maxScale)));
    grid.style.setProperty("--tile", tile + "px");
    if (pitch) {
      grid.style.columnGap = Math.round(ratioX * tile) + "px";
      grid.style.rowGap = Math.round(ratioY * tile) + "px";
    }
    // Under the deck, the pages list stops where the deck pane does and
    // scrolls inside that height, so the editor below starts in a straight
    // line across the page. Measured after the tile is set, so it follows
    // the deck's new size in the same pass.
    const pagesCol = document.querySelector(".pages-col");
    if (pagesCol) {
      pagesCol.style.maxHeight = editorBelow
        ? Math.max(120, Math.round(pane.getBoundingClientRect().bottom - pagesCol.getBoundingClientRect().top)) + "px"
        : "";
    }

    const density = window.devicePixelRatio || 1;
    const wanted = Math.min(maxScale, Math.max(1, Math.ceil(tile * density / native)));
    if (wanted !== tileScale) {
      tileScale = wanted;
      refreshTiles();
    }
  }

  function flash(row, column, pressed) {
    const cell = cells[row + "," + column];
    if (cell) cell.classList.toggle("pressed", pressed);
  }

  /** <summary>Mark the one selected cell, and no other.</summary> */
  function applySelection() {
    const want = selected ? selected.row + "," + selected.column : null;
    for (const [pos, cell] of Object.entries(cells)) {
      cell.classList.toggle("selected", pos === want);
    }
  }

  /**
   * <summary>Select a key for the editor, or deselect it by clicking it again.</summary>
   * <param name="row">Row of the cell that was clicked.</param>
   * <param name="column">Column of the cell that was clicked. STRIP means a
   * display strip panel rather than a key.</param>
   * <remarks>With nothing selected the editor shows the page's own settings,
   * which is where the wallpaper lives.</remarks>
   */
  function select(row, column) {
    const same = selected && selected.row === row && selected.column === column;
    selected = same ? null : { row, column };
    applySelection();
    renderEditor();
    markEditorAttention();
  }

  /** <summary>Back to nothing selected, which is where the page settings live.</summary> */
  function deselect() {
    if (!selected) return;
    selected = null;
    applySelection();
    renderEditor();
    markEditorAttention();
  }

  // ---- Rendering: editor ---------------------------------------------------

  /**
   * <summary>Redraw everything the document feeds, in an order that holds.</summary>
   * <remarks>The deck is sized last because the tabs above it can wrap onto
   * another line, which moves the deck down and changes how much room is left
   * for it.</remarks>
   */
  function renderAll() {
    renderHeader();
    renderTabs();
    renderPageMenu();
    renderEditor();
    renderSettings();
    updateCropOverlay();
    fitDeck();  // the tabs can wrap to another line, which moves the deck down
  }

  // ---- The side panes and the pages list --------------------------------

  /**
   * <summary>Open or close one of the two side panes, with the slide.</summary>
   * <param name="name">"pages" or "editor".</param>
   * <param name="open">True to show it.</param>
   * <remarks>
   * Only ever on a click: nothing opens a pane by itself, which is why the
   * editor's button carries a dot while a key is selected behind a closed
   * editor. The state is a class on main and the stylesheet does the moving;
   * the deck resizes to the room left through its own ResizeObserver, frame
   * by frame as the column changes, so nothing here has to wait for the end.
   * </remarks>
   */
  function setPane(name, open) {
    panes[name] = open;
    remembered.set("pane." + name, open);
    document.querySelector("main").classList.toggle(name + "-closed", !open);
    const button = $(name === "pages" ? "#pagesBtn" : "#editorBtn");
    if (button) button.setAttribute("aria-pressed", open ? "true" : "false");
    markEditorAttention();
    // Under the deck, the editor coming and going changes the deck's height
    // cap and not its pane's width, which the ResizeObserver would not see.
    if (name === "editor" && editorBelow) fitDeck();
  }

  /** <summary>The dot on the editor's button: a key is selected but the editor is away.</summary> */
  function markEditorAttention() {
    const button = $("#editorBtn");
    if (button) button.classList.toggle("attention", !!selected && !panes.editor);
  }

  /**
   * <summary>Note that the page the daemon is showing is showing now.</summary>
   * <remarks>Called on the first state and on every page event, so "Last
   * shown" in the list follows the deck whether the switch came from this
   * page, a key, or the focused window.</remarks>
   */
  function noteShown() {
    if (!state || !state.page) return;
    shownAt[state.page] = new Date().toISOString();
    remembered.set("pages.shown", shownAt);
  }

  /**
   * <summary>Whether a key answers the search, by anything the list could show for it.</summary>
   * <param name="key">A key of a page.</param>
   * <param name="query">Lower case search text, not empty.</param>
   * <returns>True when its labels, its description, an action's name or a page it switches to contain the text.</returns>
   */
  function keyMatches(key, query) {
    const words = [key.label, key.label_active, keyDescription(key)];
    for (const action of [key.action, key.action_long, key.action_double]) {
      if (!action) continue;
      if (ACTION_META[action.type]) words.push(ACTION_META[action.type].label);
      words.push(action.type, action.page, action.url, action.command, action.keys, action.text);
    }
    return words.some(word => typeof word === "string" && word.toLowerCase().includes(query));
  }

  /**
   * <summary>Text with the part that matched the search wrapped in mark.</summary>
   * <param name="text">What to show.</param>
   * <param name="query">Lower case search text, or empty for none.</param>
   * <returns>Nodes to append.</returns>
   */
  function highlight(text, query) {
    const at = query ? text.toLowerCase().indexOf(query) : -1;
    if (at < 0) return [document.createTextNode(text)];
    return [document.createTextNode(text.slice(0, at)), el("mark", { text: text.slice(at, at + query.length) }),
            document.createTextNode(text.slice(at + query.length))];
  }

  /** <summary>An ISO stamp as a date and time for this country, or "" for none.</summary> */
  function whenText(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (isNaN(date)) return "";
    return date.toLocaleString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  /**
   * <summary>The pages in the order the sort asks for, each with its place in the deck.</summary>
   * <returns>Entries of page and index.</returns>
   * <remarks>Ties, and pages with no stamp at all, fall back to deck order,
   * so the list is stable rather than shuffling as stamps appear.</remarks>
   */
  function sortedPages() {
    const entries = doc.pages.map((page, index) => ({ page, index }));
    const stamp = (text) => text || "";
    const orders = {
      deck: (a, b) => a.index - b.index,
      name: (a, b) => a.page.name.localeCompare(b.page.name, "en-GB", { sensitivity: "base" }) || a.index - b.index,
      edited: (a, b) => stamp(b.page.changed).localeCompare(stamp(a.page.changed)) || a.index - b.index,
      shown: (a, b) => stamp(shownAt[b.page.name]).localeCompare(stamp(shownAt[a.page.name])) || a.index - b.index,
    };
    return entries.sort(orders[pagesSort] || orders.deck);
  }

  /**
   * <summary>Switch the deck to a page and then select one of its keys.</summary>
   * <param name="pageName">The page the key is on.</param>
   * <param name="row">The key's row.</param>
   * <param name="column">Its column.</param>
   * <remarks>Which page is showing is the daemon's to change, and its answer
   * comes back as a page event, so the selection waits for that event unless
   * the page is already the one showing.</remarks>
   */
  function goToKey(pageName, row, column) {
    if (currentPage().name === pageName) {
      selected = { row, column };
      applySelection();
      renderEditor();
      markEditorAttention();
      return;
    }
    pendingSelect = { page: pageName, row, column };
    apiPost("/api/page", { page: pageName }).catch(err => { pendingSelect = null; showError(err); });
  }

  /**
   * <summary>Rebuild the pages list from the document, the search and the sort.</summary>
   * <remarks>
   * With no search every page is listed and no keys are. With one, a page is
   * listed when its name matches or when any of its keys does, and the keys
   * that match are listed under it; a page with neither is left out. The
   * showing page is marked whatever the order, and clicking an entry switches
   * the deck to it through the daemon exactly as a tab does.
   * </remarks>
   */
  function renderPageMenu() {
    const menu = $("#pageMenu");
    if (!menu || !doc) return;
    menu.innerHTML = "";
    const query = pagesSearch.trim().toLowerCase();
    let shown = 0;
    for (const { page, index } of sortedPages()) {
      const nameHit = !query || page.name.toLowerCase().includes(query);
      const keyHits = query ? page.keys.filter(key => keyMatches(key, query)) : [];
      if (!nameHit && !keyHits.length) continue;
      shown += 1;
      const parts = [page.keys.length + (page.keys.length === 1 ? " key" : " keys")];
      if (pagesSort === "shown" && shownAt[page.name]) parts.push("shown " + whenText(shownAt[page.name]));
      else if (page.changed) parts.push("edited " + whenText(page.changed));
      const entry = el("button", {
        class: "page-entry" + (index === pageIndex() ? " active" : ""), type: "button", role: "listitem",
        title: "Click to show, double click to rename",
        onclick: () => apiPost("/api/page", { page: page.name }).catch(showError),
        ondblclick: () => renamePage(index),
      }, [el("span", {}, highlight(page.name, query)), el("span", { class: "page-meta", text: parts.join(" \u00b7 ") })]);
      menu.append(entry);
      if (keyHits.length) {
        const keys = el("div", { class: "page-keys" });
        for (const key of keyHits.sort((a, b) => a.row - b.row || a.column - b.column)) {
          keys.append(el("button", {
            class: "page-key", type: "button", title: "Show the page and select this key",
            onclick: () => goToKey(page.name, key.row, key.column),
          }, [el("span", { class: "pos", text: (key.row + 1) + "," + (key.column + 1) }),
              el("span", {}, highlight(keyDescription(key), query))]));
        }
        menu.append(keys);
      }
    }
    if (!shown) menu.append(el("div", { class: "empty", text: query ? "Nothing matches." : "No pages." }));
  }

  /**
   * <summary>Fill the editor pane for whatever is selected.</summary>
   * <remarks>
   * Three different panes come out of here: the page's own settings when
   * nothing is selected, the strip panel editor for a cell in the strip column,
   * and the key editor for anything else.
   *
   * Every listener built here looks its key up again through
   * <see cref="ensureKey"/> when it fires, rather than closing over the key
   * read at build time. An undo or a reload replaces the document underneath,
   * and a captured reference would then write into a document nothing is
   * showing, which looks exactly like an edit being ignored.
   * </remarks>
   */
  function renderEditor() {
    const editor = $("#editor");
    editor.innerHTML = "";
    if (!selected) {
      renderPageEditor(editor);
      return;
    }
    // The way back to the page's own settings, where the wallpaper lives.
    // Clicking the selected key again does it too, and so does Escape, but
    // neither is visible, and the wallpaper was hard to reach without this.
    const back = el("button", { type: "button", class: "ghost small", text: "Page settings" });
    back.addEventListener("click", deselect);
    editor.append(el("div", { class: "editor-back" }, [back]));
    if (selected.column === STRIP) return renderStripEditor(editor);
    const page = currentPage();
    const key = keyAt(page, selected.row, selected.column) || { row: selected.row, column: selected.column, image: null, label: null, action: null };
    const tpl = $("#tpl-editor-key").content.cloneNode(true);
    tpl.querySelector(".pos").textContent = "row " + (selected.row + 1) + ", column " + (selected.column + 1) + " on " + page.name;

    const label = tpl.querySelector("#keyLabel");
    label.value = key.label || "";
    label.addEventListener("input", () => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      k.label = label.value.trim() || null;
      dropEmptyKey(currentPage(), k);
    }, { silent: true }));

    tpl.querySelector("#keyPicture").append(picker(key.image, value => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      k.image = value;
      dropEmptyKey(currentPage(), k);
    })));

    // The other face: shown while a toggle is on, a hold or repeat runs, a
    // timer counts, the sound is muted, or the key's output is in use.
    const activeLabel = tpl.querySelector("#keyLabelActive");
    activeLabel.value = key.label_active || "";
    activeLabel.addEventListener("input", () => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      k.label_active = activeLabel.value.trim() || null;
      dropEmptyKey(currentPage(), k);
    }, { silent: true }));
    tpl.querySelector("#keyPictureActive").append(picker(key.image_active, value => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      k.image_active = value;
      dropEmptyKey(currentPage(), k);
    })));
    const activeFold = tpl.querySelector("details.active-face");
    if (key.image_active || key.label_active) activeFold.open = true;

    tpl.querySelector("#keyAnimation").append(animationField(
      () => (keyAt(currentPage(), selected.row, selected.column) || {}).animation || null,
      value => change(d => {
        const k = ensureKey(currentPage(), selected.row, selected.column);
        k.animation = value;
        dropEmptyKey(currentPage(), k);
      }),
      "Animation", "Drawn by the software in place of the picture, except the screen shimmer, which rolls a band of light down the picture itself. The label stays on top."));

    tpl.querySelector("#keyBackground").append(colourField("Background",
      () => (keyAt(currentPage(), selected.row, selected.column) || {}).background || null,
      value => change(d => {
        const k = ensureKey(currentPage(), selected.row, selected.column);
        k.background = value;
        dropEmptyKey(currentPage(), k);
      }, { silent: true }),
      deckBackground,
      "The colour behind the label, around a picture, and under an animation. Default follows the deck wide colour in Settings."));

    tpl.querySelector("#keyMark").append(markFields());
    tpl.querySelector("#keyLamp").append(lampFields(key));
    if (key.lamp) tpl.querySelector("details.lamp").open = true;
    tpl.querySelector("#keyPlaying").append(keyPlayingFields(key));
    if (key.playing) tpl.querySelector("details.playing-face").open = true;

    // The plain action and the two second actions are edited the same way and
    // differ only in which field of the key they write to.
    const actionSlot = (field, button, fields) => {
      actionButton(button, key[field] ? key[field].type : null, {
        allowNone: true,
        onPick: type => change(d => {
          const k = ensureKey(currentPage(), selected.row, selected.column);
          k[field] = type ? defaultAction(type) : null;
          dropEmptyKey(currentPage(), k);
        }),
      });
      if (key[field]) fields.append(actionFields(key[field], () => {
        const k = ensureKey(currentPage(), selected.row, selected.column);
        return k[field];
      }, false));
    };
    actionSlot("action", tpl.querySelector("#actionType"), tpl.querySelector("#actionFields"));
    actionSlot("action_long", tpl.querySelector("#actionLongType"), tpl.querySelector("#actionLongFields"));
    actionSlot("action_double", tpl.querySelector("#actionDoubleType"), tpl.querySelector("#actionDoubleFields"));
    if (key.action_long || key.action_double) tpl.querySelector("details.second").open = true;

    // "Press now" runs one of the three actions outright. The daemon cannot
    // time a gesture it never felt, so the page says which one it means.
    const tryPress = (button, gesture, show) => {
      button.hidden = !show;
      button.addEventListener("click", () => apiPost("/api/press",
        { row: selected.row, column: selected.column, gesture }).catch(showError));
    };
    tryPress(tpl.querySelector("#pressBtn"), "press", true);
    tryPress(tpl.querySelector("#pressLongBtn"), "long", !!key.action_long);
    tryPress(tpl.querySelector("#pressDoubleBtn"), "double", !!key.action_double);
    tpl.querySelector("#clearBtn").addEventListener("click", () => change(d => {
      const p = currentPage();
      p.keys = p.keys.filter(k => !(k.row === selected.row && k.column === selected.column));
    }));
    editor.append(tpl);
  }

  /**
   * <summary>The page's own settings, shown while no key is selected.</summary>
   * <param name="editor">The editor pane to fill.</param>
   * <remarks>
   * Today that is the wallpaper: one picture cut across all fifteen keys and
   * drawn under every key that has no picture or animation of its own. The
   * daemon does the cutting at the deck's key pitch, so the slices line up
   * through the gaps once the pitch has been measured with calibrate-grid.
   * </remarks>
   */
  function renderPageEditor(editor) {
    const page = currentPage();
    editor.append(el("h2", { text: "Page " + page.name }));
    editor.append(el("p", { class: "muted", text: "Click a key to edit it. What is below applies to the whole page." }));
    const field = el("div", { class: "field" });
    field.append(el("label", { text: "Wallpaper" }));
    field.append(picker(page.wallpaper || null, value => change(d => { d.pages[pageIndex()].wallpaper = value; }),
                        { themes: false }));
    const pitch = state && state.key_pitch;
    field.append(el("div", { class: "help", text:
      "One picture cut across all fifteen keys. Keys with their own picture or animation keep it, and labels sit in a band on top. "
      + (pitch
        ? "The key pitch is set, so the picture runs straight through the gaps between keys."
        : "Measure the key pitch with  deckplate calibrate-grid  and put it in the config so the picture runs straight through the gaps; until then the keys are treated as touching.") }));
    const look = lookField("Look for the drawn tiles",
      () => page.theme || null,
      value => change(d => { d.pages[pageIndex()].theme = value; }),
      "Same as the deck",
      "The clock face of a timer, the weather, the gauges and any label only key on this page drawn in a theme's own look.");
    editor.append(el("div", { class: "editor-groups" }, [
      el("div", { class: "editor-group" }, [field]),
      el("div", { class: "editor-group" }, [look]),
    ]));
  }

  /**
   * <summary>The editor for one of the three display strip panels.</summary>
   * <param name="editor">The editor pane to fill.</param>
   * <remarks>
   * A panel is stored as a plain string while it is only a kind, and as an
   * object once it carries a colour, a picture or an animation. This moves
   * between the two forms as fields are set and cleared, and goes back to the
   * plain string when nothing but the kind is left, so the config file stays
   * down to what was actually configured.
   * </remarks>
   */
  function renderStripEditor(editor) {
    const tpl = $("#tpl-editor-strip").content.cloneNode(true);
    const row = selected.row;
    tpl.querySelector(".pos").textContent = ["top", "middle", "bottom"][row];
    const entry = doc.strip[row];
    const kind = typeof entry === "string" ? entry : (entry.animation ? "animation" : (entry.image !== undefined ? "image" : entry.kind));
    const stripBg = () => (typeof doc.strip[row] === "object" && doc.strip[row].background) || null;
    const setStripBg = value => change(d => {
      let e = d.strip[row];
      if (typeof e === "string") e = d.strip[row] = { kind: e };
      if (value) e.background = value; else delete e.background;
      if (e.kind && !e.background && !e.source && e.art === undefined) d.strip[row] = e.kind;  // back to the plain form
    }, { silent: true });
    const kindSelect = tpl.querySelector("#stripKind");
    kindSelect.value = kind;
    kindSelect.addEventListener("change", () => change(d => {
      const background = stripBg();
      let next;
      if (kindSelect.value === "image") next = { image: null };
      else if (kindSelect.value === "animation") next = { animation: { kind: "pulse", colour: "#5c9bde", speed: 1, fps: 20 } };
      else next = background ? { kind: kindSelect.value } : kindSelect.value;
      if (background && typeof next === "object") next.background = background;
      d.strip[row] = next;
    }));
    tpl.querySelector("#stripBackground").append(colourField("Background", stripBg, setStripBg, deckBackground,
      "Behind the clock, date, weather or picture on this panel."));
    if (kind === "animation") {
      const animField = tpl.querySelector("#stripAnimationField");
      animField.hidden = false;
      animField.append(animationField(
        () => (typeof doc.strip[row] === "object" && doc.strip[row].animation) || null,
        value => change(d => {
          const background = stripBg();
          d.strip[row] = value ? { animation: value } : (background ? { kind: "blank" } : "blank");
          if (background) d.strip[row].background = background;
        }),
        "Animation", "Drawn to fit the visible area of the panel."));
    }
    if (kind === "weather") {
      const weatherField = tpl.querySelector("#stripWeatherField");
      weatherField.hidden = false;
      weatherField.append(weatherFields());
    }
    if (kind === "playing") {
      const sourceField = tpl.querySelector("#stripSourceField");
      sourceField.hidden = false;
      sourceField.append(playingSourceFields(row));
    }
    const pictureField = tpl.querySelector("#stripPictureField");
    if (kind === "image") {
      pictureField.hidden = false;
      tpl.querySelector("#stripPicture").append(picker(entry.image, value => change(d => {
        d.strip[row] = Object.assign({}, d.strip[row], { image: value, fit: !!entry.fit });
      })));
      const fit = el("input", { type: "checkbox", id: "stripFit" });
      fit.checked = !!entry.fit;
      fit.addEventListener("change", () => change(d => { d.strip[row] = Object.assign({}, d.strip[row], { fit: fit.checked }); }, { silent: true }));
      pictureField.append(el("label", { class: "check", for: "stripFit" }, [fit,
        el("span", { text: "Shrink the picture to the visible area" })]));
      pictureField.append(el("div", { class: "help", text: "Off: the picture fills the whole panel and its edges are cut off, which suits some pictures. On: it is scaled to fit inside the part the panel shows, with a border around it." }));
    }
    editor.append(tpl);
  }

  /**
   * <summary>Where a playing panel reads from: this machine's players, or a Kodi player.</summary>
   * <param name="row">Which strip panel.</param>
   * <returns>The fields.</returns>
   * <remarks>
   * The panel's entry in the document is a bare "playing" until a source is
   * chosen, and becomes an object carrying source, url and token_file once a
   * Kodi player is named; back on this machine the three are dropped and the
   * entry folds back to the word. The daemon refuses a Kodi source with no
   * address, so the header says not saved until one is typed, as it does for
   * a status key.
   * </remarks>
   */
  function playingSourceFields(row) {
    const entry = typeof doc.strip[row] === "object" ? doc.strip[row] : {};
    const source = entry.source === "kodi" ? "kodi" : "local";
    const edit = mutate => change(d => {
      let e = d.strip[row];
      if (typeof e === "string") e = d.strip[row] = { kind: e };
      mutate(e);
      if (e.source !== "kodi") { delete e.source; delete e.url; delete e.token_file; }
      if (e.kind && !e.background && !e.source && e.art === undefined) d.strip[row] = e.kind;
    }, { silent: true });
    const art = el("input", { type: "checkbox", id: "playingArt" });
    art.checked = entry.art !== false;
    art.addEventListener("change", () => edit(e => { if (art.checked) delete e.art; else e.art = false; }));
    const pick = el("select", {}, [
      el("option", { value: "local", text: "This machine's media player" }),
      el("option", { value: "kodi", text: "A Kodi player" }),
    ]);
    pick.value = source;
    const url = el("input", { type: "text", value: entry.url || "", placeholder: "http://player:8080/jsonrpc" });
    url.addEventListener("input", () => edit(e => { e.url = url.value.trim(); }));
    const tokenFile = el("input", { type: "text", value: entry.token_file || "", placeholder: "~/.deckplate-tokens/kodi-other" });
    tokenFile.addEventListener("input", () => edit(e => {
      if (tokenFile.value.trim()) e.token_file = tokenFile.value.trim(); else delete e.token_file;
    }));
    const kodiBox = el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Player address" }), url,
        el("div", { class: "help", text: "The player's JSON RPC address, as on a kodi key for another room. Asked every few seconds on a thread of its own, so a player that is off never holds the deck up." })]),
      el("div", { class: "field" }, [el("label", { text: "Its credentials file" }), tokenFile]),
      credentialsFields(() => tokenFile.value.trim(), () => kodiTokenPath(url.value.trim()), path => {
        tokenFile.value = path;
        edit(e => { e.token_file = path; });
      }),
    ]);
    kodiBox.hidden = source !== "kodi";
    pick.addEventListener("change", () => {
      kodiBox.hidden = pick.value !== "kodi";
      edit(e => {
        if (pick.value === "kodi") {
          e.source = "kodi";
          e.url = url.value.trim();
          if (tokenFile.value.trim()) e.token_file = tokenFile.value.trim();
        } else {
          e.source = "local";
        }
      });
    });
    return el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Shows what is playing on" }), pick]),
      kodiBox,
      el("div", { class: "field" }, [el("label", { class: "check", for: "playingArt" }, [art, el("span", { text: "Show a picture of what is playing" })]),
        el("div", { class: "help", text: "The album cover or poster the player names, with the title on a band across it. Untick for words alone." })]),
    ]);
  }

  /**
   * <summary>The player a key follows, to wear the picture of what it is playing.</summary>
   * <param name="key">The key as read at build time, for the starting values.</param>
   * <returns>The fields.</returns>
   * <remarks>
   * Nothing, this machine's players, or a Kodi player with its address and
   * credentials file, as on a playing strip panel. The form is the truth, as
   * on the lamp fold: every save rebuilds the setting from the fields, and
   * "nothing" takes it off the key.
   * </remarks>
   */
  function keyPlayingFields(key) {
    const playing = key.playing || {};
    const hasKodi = ["action", "action_long", "action_double"].some(field => key[field] && key[field].type === "kodi");
    const pick = el("select", {}, [
      el("option", { value: "", text: "Nothing" }),
      el("option", { value: "local", text: "This machine's media player" }),
      el("option", { value: "kodi", text: "A Kodi player" }),
    ]);
    if (hasKodi) pick.append(el("option", { value: "own", text: "The player this key controls" }));
    pick.value = playing.source === "kodi" ? (playing.url || !hasKodi ? "kodi" : "own") : playing.source === "local" ? "local" : "";
    const label = el("select", {}, [
      el("option", { value: "none", text: "Not named" }),
      el("option", { value: "band", text: "On a band along the bottom" }),
      el("option", { value: "scroll", text: "Scrolling along the bottom" }),
    ]);
    label.value = ["band", "scroll"].includes(playing.label) ? playing.label : "none";
    const url = el("input", { type: "text", value: playing.url || "", placeholder: "http://player:8080/jsonrpc" });
    const tokenFile = el("input", { type: "text", value: playing.token_file || "", placeholder: "~/.deckplate-tokens/kodi-other" });
    const save = () => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      if (!pick.value) { k.playing = null; dropEmptyKey(currentPage(), k); return; }
      const next = { source: pick.value === "own" ? "kodi" : pick.value };
      if (pick.value === "kodi") {
        next.url = url.value.trim();
        if (tokenFile.value.trim()) next.token_file = tokenFile.value.trim();
      }
      if (label.value !== "none") next.label = label.value;
      k.playing = next;
    }, { silent: true });
    url.addEventListener("input", save);
    tokenFile.addEventListener("input", save);
    label.addEventListener("change", save);
    const kodiBox = el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Player address" }), url,
        el("div", { class: "help", text: "The player's JSON RPC address, as on a kodi key for another room." })]),
      el("div", { class: "field" }, [el("label", { text: "Its credentials file" }), tokenFile]),
      credentialsFields(() => tokenFile.value.trim(), () => kodiTokenPath(url.value.trim()), path => {
        tokenFile.value = path;
        save();
      }),
    ]);
    const show = () => { kodiBox.hidden = pick.value !== "kodi"; };
    pick.addEventListener("change", () => { show(); save(); });
    show();
    return el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Follows" }), pick,
        el("div", { class: "help", text: "While that player has something on, the key's whole face is the cover or poster of it, with the lamp still in the corner. The rest of the time the key looks as it does now." })]),
      kodiBox,
      el("div", { class: "field" }, [el("label", { text: "Name of what is playing" }), label,
        el("div", { class: "help", text: "The title, with the artist or show in brackets, over the picture. Scrolling slides it along when it is too long to fit, and sits still when it fits." })]),
    ]);
  }

  /**
   * <summary>A lamp of the key's own: the address it watches and how.</summary>
   * <param name="key">The key as read at build time, for the starting values.</param>
   * <returns>The fields.</returns>
   * <remarks>
   * The lamp exists while the address does: clearing the address takes the
   * lamp off the key, which is also what makes a fresh fold harmless. Three
   * kinds: a web address, with the status key's fields, a WLED device,
   * which needs only the address and hides the rest, or the keys on another
   * page, which has no address at all and is instead the sum of that page's
   * lamps, so the key that leads to a page of services shows at a glance
   * whether they are all up; it has a button to take it off, since there
   * is no address to clear. Every
   * edit looks the key up again through <see cref="ensureKey"/>, as the rest
   * of the editor does. The interval is edited in seconds and stored in
   * milliseconds, in the status key's range.
   * </remarks>
   */
  function lampFields(key) {
    const lamp = key.lamp || {};
    const wledAtStart = lamp.kind === "wled";
    const kind = el("select", {}, [
      el("option", { value: "web", text: "A web address" }),
      el("option", { value: "wled", text: "WLED lights" }),
      el("option", { value: "page", text: "The keys on a page" }),
    ]);
    kind.value = lamp.kind === "page" ? "page" : (wledAtStart ? "wled" : "web");
    const url = el("input", { type: "text", value: lamp.url || "" });
    // The page kind: which page, and which of its lamp wearing keys count.
    const ownTarget = [key.action, key.action_long, key.action_double]
      .map(a => a && a.type === "page" && a.page !== "next" && a.page !== "previous" ? a.page : null)
      .find(Boolean);
    const pageSelect = el("select");
    for (const page of doc.pages) pageSelect.append(el("option", { value: page.name, text: page.name }));
    pageSelect.value = lamp.page || ownTarget || (doc.pages.find(p => p !== currentPage()) || doc.pages[0]).name;
    const chosen = new Set((lamp.keys || []).map(([r, c]) => r + "," + c));
    const keyList = el("div", { class: "lamp-keys" });
    const listKeys = () => {
      keyList.innerHTML = "";
      const page = doc.pages.find(p => p.name === pageSelect.value);
      const wearers = page ? page.keys.filter(wearsLamp).sort((a, b) => a.row - b.row || a.column - b.column) : [];
      if (!wearers.length) {
        keyList.append(el("p", { class: "muted", text: "No key on that page wears a lamp yet." }));
        return;
      }
      for (const k of wearers) {
        const id = "lampKey" + k.row + "_" + k.column;
        const box = el("input", { type: "checkbox", id });
        box.checked = chosen.has(k.row + "," + k.column);
        box.addEventListener("change", () => {
          const at = k.row + "," + k.column;
          if (box.checked) chosen.add(at); else chosen.delete(at);
          save();
        });
        keyList.append(el("label", { class: "check", for: id }, [box, el("span", { text: keyName(k) })]));
      }
    };
    const offBtn = el("button", { type: "button", class: "ghost small", text: "Take the lamp off" });
    const pageBox = el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Page to sum up" }), pageSelect]),
      el("div", { class: "field" }, [el("label", { text: "Keys that count" }), keyList,
        el("div", { class: "help", text: "Tick none and every key on the page that wears a lamp counts. Green while every one is green, red while every one is red, amber in between, grey while none has answered." })]),
      el("div", { class: "field" }, [offBtn]),
    ]);
    const seconds = el("input", { type: "number", min: 5, max: 3600, step: 5, value: Math.round((lamp.every_ms || (wledAtStart ? 10000 : 60000)) / 1000) });
    const expect = el("input", { type: "text", value: lamp.expect || "", placeholder: "Leave empty for any answer" });
    const insecure = el("input", { type: "checkbox", id: "lampInsecure" });
    insecure.checked = !!lamp.insecure;
    const tokenFile = el("input", { type: "text", value: lamp.token_file || "", placeholder: "~/.deckplate-tokens/kodi-other" });
    // The form is the truth: every save rebuilds the lamp from what the
    // fields say now, so a kind chosen before the address is typed is not
    // lost when the address arrives.
    const save = () => change(d => {
      const k = ensureKey(currentPage(), selected.row, selected.column);
      if (kind.value === "page") {
        k.lamp = { kind: "page", page: pageSelect.value,
          keys: [...chosen].map(at => at.split(",").map(Number)).filter(([r, c]) =>
            (doc.pages.find(p => p.name === pageSelect.value) || { keys: [] }).keys.some(x => x.row === r && x.column === c)) };
        return;
      }
      const address = url.value.trim();
      if (!address) { k.lamp = null; dropEmptyKey(currentPage(), k); return; }
      const next = { kind: kind.value, url: address,
        every_ms: Math.max(5, Math.min(3600, parseInt(seconds.value, 10) || 60)) * 1000,
        insecure: insecure.checked, expect: expect.value };
      if (tokenFile.value.trim()) next.token_file = tokenFile.value.trim();
      k.lamp = next;
    }, { silent: true });
    for (const input of [url, seconds, expect, tokenFile]) input.addEventListener("input", save);
    insecure.addEventListener("change", save);
    pageSelect.addEventListener("change", () => { chosen.clear(); listKeys(); save(); });
    offBtn.addEventListener("click", () => {
      change(d => {
        const k = ensureKey(currentPage(), selected.row, selected.column);
        k.lamp = null;
        dropEmptyKey(currentPage(), k);
      }, { silent: true });
      kind.value = "web";
      url.value = "";
      show();
    });
    const help = el("div", { class: "help" });
    const webBox = el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Text the page must contain" }), expect]),
      el("div", { class: "field" }, [el("label", { class: "check", for: "lampInsecure" }, [insecure, el("span", { text: "Accept a certificate that does not verify" })])]),
      el("div", { class: "field" }, [el("label", { text: "Credentials file" }), tokenFile,
        el("div", { class: "help", text: "Sent as the Authorization header, as a kodi key sends it. Leave empty for an address that asks for none." })]),
      credentialsFields(() => tokenFile.value.trim(), () => kodiTokenPath(url.value.trim()), path => {
        tokenFile.value = path;
        save();
      }),
    ]);
    const show = () => {
      const wled = kind.value === "wled";
      const page = kind.value === "page";
      webBox.hidden = wled || page;
      pageBox.hidden = !page;
      urlField.hidden = page;
      secondsField.hidden = page;
      if (page) listKeys();
      url.placeholder = wled ? "http://lights.local/" : "http://player:8080/jsonrpc";
      help.textContent = wled
        ? "The WLED device's own address, as on a lights key. Green while the lights are on, red while they are off, grey while the device cannot be reached. Clear the address to take the lamp off."
        : "Green while the address answers, red while it does not, whatever the key does when pressed. For a machine with no web page, a remote desktop say, give tcp://host:port and the lamp is green while that port accepts a connection. For the key that opens the Kodi page, give the player's JSON RPC address and its credentials file. Clear the address to take the lamp off.";
    };
    const urlField = el("div", { class: "field" }, [el("label", { text: "Address to watch" }), url, help]);
    const secondsField = el("div", { class: "field" }, [el("label", { text: "Ask every (seconds)" }), seconds]);
    kind.addEventListener("change", () => {
      show();
      seconds.value = kind.value === "wled" ? 10 : 60;
      save();
    });
    show();
    return el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Watches" }), kind]),
      urlField,
      secondsField,
      webBox,
      pageBox,
    ]);
  }

  /**
   * <summary>Whether a key wears a status lamp in its corner.</summary>
   * <param name="key">A key from the document.</param>
   * <returns>True for a key with a lamp of its own, a status key that does
   * not swap its face, a kodi key with its own player, a pihole key or a
   * synology key.</returns>
   * <remarks>Mirrors the daemon's own rule for the lamp, so the list of
   * keys a page lamp can count matches what the deck shows.</remarks>
   */
  function wearsLamp(key) {
    if (key.lamp) return true;
    for (const action of [key.action, key.action_long, key.action_double]) {
      if (!action) continue;
      if (action.type === "status" && !key.image_active && !key.label_active) return true;
      if (action.type === "kodi" && action.url) return true;
      if (action.type === "pihole" || action.type === "synology" || action.type === "homeassistant") return true;
    }
    return false;
  }

  /**
   * <summary>How a key is named in a list: its label, else what it does, with its position.</summary>
   * <param name="key">A key from the document.</param>
   * <returns>Text such as "Sonarr (row 1, column 2)".</returns>
   */
  function keyName(key) {
    const what = key.label || (key.action && key.action.type) || "key";
    return what + " (row " + (key.row + 1) + ", column " + (key.column + 1) + ")";
  }

  /**
   * <summary>A new action of the given type, with sensible starting values.</summary>
   * <param name="type">One of the types offered in the Action select.</param>
   * <returns>A fresh action object.</returns>
   * <remarks>These values have to stay inside the ranges the sliders in
   * <see cref="actionFields"/> allow, or a brand new action opens with its
   * slider already pinned at one end and no way to see why.</remarks>
   */
  function defaultAction(type) {
    switch (type) {
      case "hotkey": return { type, keys: "" };
      case "sequence": return { type, keys: [], delay_ms: 100 };
      case "chord": return { type, hold: "", keys: [], delay_min_ms: 50, delay_max_ms: 200 };
      case "hold": return { type, keys: "", hold_min_ms: 3000, hold_max_ms: 8000, release_min_ms: 150, release_max_ms: 600 };
      case "boost": return { type, hold: "", keys: "", on_ms: 10000, on_max_ms: 10000, off_ms: 12000, off_max_ms: 12000,
                             start_ms: 0, start_max_ms: 0, between: "", between_after_ms: 1000, between_after_max_ms: 1000 };
      case "repeat": return { type, keys: "", every_ms: 30000 };
      case "text": return { type, text: "", enter: false, delay_ms: 0 };
      case "launch": return { type, command: "" };
      case "url": return { type, url: "https://" };
      case "request": return { type, url: "https://", method: "GET", timeout_s: 10 };
      case "toggle": return { type, on: { type: "hotkey", keys: "" }, off: { type: "hotkey", keys: "" } };
      case "volume": return { type, delta: 5 };
      case "audio_output": return { type, cycle: true };
      case "window": return { type, match: "", operation: "focus" };
      case "timer": return { type, seconds: 300 };
      case "stopwatch": return { type };
      case "counter": return { type, step: 1 };
      case "page": return { type, page: "next" };
      case "brightness": return { type, delta: -10 };
      case "sleep": return { type };
      case "multi": return { type, delay_ms: 0, steps: [{ type: "hotkey", keys: "" }] };
      case "stay_awake": return { type, inhibit: true, nudge: true, every_ms: 60000 };
      case "dnd": return { type };
      case "status": return { type, url: "https://", every_ms: 60000, insecure: false, expect: "", open: true };
      case "wled": return { type, url: "http://", do: "toggle", every_ms: 10000 };
      case "kodi": return { type, do: "play_pause" };
      case "pihole": return { type, url: "http://", do: "toggle", seconds: 300, every_ms: 10000, insecure: false };
      case "synology": return { type, url: "http://", show: "space", do: "open", every_ms: 30000, insecure: false };
      case "homeassistant": return { type, url: "http://", do: "toggle", every_ms: 10000, insecure: false };
      case "weather": return { type };
      case "system": return { type };
    }
    return { type };
  }

  /**
   * <summary>The action types that may sit inside another: a multi's steps, a
   * toggle's halves, a timer's done.</summary>
   * <remarks>The toggling types are left out because they run until pressed
   * again, and the positional ones because a step has no key of its own. The
   * daemon refuses the same set, so this is the page agreeing rather than
   * deciding.</remarks>
   */
  /**
   * <summary>Every action type: its name, what it does in one line, the glyph
   * that stands for it, and whether it may sit inside another action.</summary>
   * <remarks>
   * The single place the page describes the action types. The chooser window,
   * the button that opens it and the nested slots all read this, so a new type
   * is added here once and appears everywhere.
   *
   * ``nested: false`` marks the types that cannot be a step of a multi action,
   * a toggle's half or a timer's done: the toggling ones run until pressed
   * again, and the ones that keep state have no key of their own inside
   * another action. The daemon refuses the same set, so this is the page
   * agreeing with it rather than deciding.
   *
   * The glyphs are inline SVG drawn on a 24 grid in the current text colour,
   * not pictures from an icon theme: they label the editor, and a theme is a
   * set of pictures for the deck's own keys.
   * </remarks>
   */
  const ACTION_META = {
    hotkey: { label: "Send a hotkey", help: "Send a key combination to whatever has focus.",
      icon: '<rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M7 10h.01M11 10h.01M15 10h.01M7.5 14h9"/>' },
    sequence: { label: "Send several keys", help: "Send key combinations one after another.",
      icon: '<rect x="1.5" y="8" width="6" height="8" rx="1.5"/><rect x="9" y="8" width="6" height="8" rx="1.5"/><rect x="16.5" y="8" width="6" height="8" rx="1.5"/>' },
    chord: { label: "Hold one key, tap others", help: "Keep one key down while tapping the rest.",
      icon: '<rect x="1.5" y="7" width="8" height="10" rx="2" fill="currentColor" opacity=".4"/><rect x="12.5" y="7" width="10" height="10" rx="2"/><path d="M15.5 12h4"/>' },
    hold: { label: "Hold a key down", help: "Holds a key until the deck key is pressed again.", nested: false,
      icon: '<rect x="4" y="10" width="16" height="10" rx="2.5"/><path d="M12 2v6M9 5.5L12 8.5l3-3"/>' },
    boost: { label: "Hold a key and pulse another", help: "One key held, a second tapped on and off, until pressed again.", nested: false,
      icon: '<rect x="1.5" y="9" width="9" height="11" rx="2.5"/><path d="M17 3l-3 7h4l-3 8"/>' },
    repeat: { label: "Press a key over and over", help: "Taps a key on a timer, until pressed again.", nested: false,
      icon: '<path d="M4 10a8 8 0 0113.4-4M20 14A8 8 0 016.6 18"/><path d="M4 5v5h5M20 19v-5h-5"/>' },
    text: { label: "Type some text", help: "Types a piece of text, exactly as written.",
      icon: '<path d="M5 7V5h14v2M12 5v14M9 19h6"/>' },
    launch: { label: "Launch a program", help: "Starts a program or a script.",
      icon: '<path d="M14 3h7v7M21 3l-9 9"/><path d="M18 14v6a1 1 0 01-1 1H4a1 1 0 01-1-1V7a1 1 0 011-1h6"/>' },
    url: { label: "Open a web address", help: "Opens a page in the browser.",
      icon: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 010 18A14 14 0 0112 3"/>' },
    request: { label: "Call a web address", help: "Calls an address with no browser, for anything with an API.",
      icon: '<path d="M3 8h13M12 4l4 4-4 4"/><path d="M21 16H8M12 12l-4 4 4 4"/>' },
    volume: { label: "Volume", help: "Set the level, step it up or down, or mute.",
      icon: '<path d="M3 9.5v5h4l5 4v-13l-5 4H3z"/><path d="M16.5 8.5a5 5 0 010 7M19.5 6a9 9 0 010 12"/>' },
    audio_output: { label: "Audio output", help: "Switch the sound to the headphones, the speakers or the next output.",
      icon: '<path d="M4 15v-3.5a8 8 0 0116 0V15"/><rect x="1.5" y="14" width="5" height="7" rx="2"/><rect x="17.5" y="14" width="5" height="7" rx="2"/>' },
    window: { label: "A program's window", help: "Bring a window to the front, or minimise, maximise or close it.",
      icon: '<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="M2.5 9h19"/><path d="M12 18v-5M9.5 15.5L12 13l2.5 2.5"/>' },
    toggle: { label: "Toggle between two actions", help: "One action on the first press, another on the next.", nested: false,
      icon: '<rect x="1.5" y="7" width="21" height="10" rx="5"/><circle cx="17" cy="12" r="3.2" fill="currentColor"/>' },
    timer: { label: "Timer", help: "Counts down on the key, with a ring that empties.", nested: false,
      icon: '<path d="M7 3h10M7 21h10M8.5 3v3.5L12 11l3.5-4.5V3M8.5 21v-3.5L12 13l3.5 4.5V21"/>' },
    stopwatch: { label: "Stopwatch", help: "Counts up on the key. Hold the key to put it back to zero.", nested: false,
      icon: '<circle cx="12" cy="14" r="7.5"/><path d="M12 10.5V14l2.5 1.5M9.5 2h5M19 6.5l1.5-1.5"/>' },
    counter: { label: "Counter", help: "Counts presses and shows the number on the key.", nested: false,
      icon: '<path d="M6.5 6v12M10.5 6v12M14.5 6v12M18.5 6v12M4 18L20 6"/>' },
    page: { label: "Switch page", help: "Shows another page of keys.",
      icon: '<rect x="2.5" y="4" width="11" height="16" rx="2"/><path d="M6 9h4M6 13h4"/><path d="M17 8l4 4-4 4z" fill="currentColor"/>' },
    brightness: { label: "Deck brightness", help: "Sets the backlight, or steps it up or down.",
      icon: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>' },
    sleep: { label: "Sleep the deck", help: "Turns the screens off until a key is pressed.",
      icon: '<path d="M20.5 14.8A9 9 0 019.2 3.5 9 9 0 1020.5 14.8z"/>' },
    multi: { label: "Several steps", help: "Do several of these, one after another.", nested: false,
      icon: '<path d="M4 7h16M4 12h16M4 17h10"/><circle cx="19" cy="17" r="1.6" fill="currentColor"/>' },
    stay_awake: { label: "Stay awake", help: "Keeps the machine from going idle until pressed again.", nested: false,
      icon: '<path d="M5 9h11v6a4 4 0 01-4 4H9a4 4 0 01-4-4V9z"/><path d="M16 11h2a2 2 0 010 4h-2M8 3v3M11 3v3M14 3v3"/>' },
    dnd: { label: "Do not disturb", help: "Holds notifications back until pressed again.", nested: false,
      icon: '<path d="M6 16V11a6 6 0 0110-4.5M18 11v5l2 2H4l2-2"/><path d="M10 21h4M3 3l18 18"/>' },
    status: { label: "Watch a web address", help: "Lights the key while an address answers; the press opens it.", nested: false,
      icon: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>' },
    weather: { label: "Weather", help: "Shows the conditions, temperature and wind on the key; the press opens a weather site.", nested: false,
      icon: '<path d="M7 17a4 4 0 010-8 5.5 5.5 0 0110.5 1.5A3.5 3.5 0 0117 17H7z"/><path d="M8 20h2M12 20h2M16 20h2"/>' },
    system: { label: "The machine", help: "Shows the processor temperature, load and memory on the key; the press opens the system monitor.", nested: false,
      icon: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><path d="M6 13l3-4 3 2 3-5 3 4"/>' },
    wled: { label: "Lights", help: "Shows a WLED light's state and colour on the key; the press toggles it, picks a preset or steps the brightness.", nested: false,
      icon: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 00-3.5 10.9c.8.6 1.5 1.6 1.5 2.6h4c0-1 .7-2 1.5-2.6A6 6 0 0012 3z"/>' },
    pihole: { label: "Pi-hole", help: "Shows today's queries and the share blocked; the press pauses blocking for a while and resumes it.", nested: false,
      icon: '<path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/>' },
    homeassistant: { label: "Home Assistant", help: "Shows one entity's state, a light, a sensor, a door; the press toggles it, turns it on or off, or calls a service.", nested: false,
      icon: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M12 7v9"/><circle cx="12" cy="12" r="1.5"/><circle cx="9" cy="15" r="1.2"/><circle cx="15" cy="15" r="1.2"/>' },
    synology: { label: "Synology NAS", help: "Shows free space, the load or the temperature of a Synology NAS; the press opens DSM.", nested: false,
      icon: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7.5h8M8 11.5h8M8 15.5h4"/><circle cx="16" cy="16.5" r="0.9"/>' },
    kodi: { label: "Media centre", help: "Sends play, pause, stop or a remote control key to Kodi.",
      icon: '<rect x="7" y="2.5" width="10" height="19" rx="3"/><path d="M12 7v4M10 9h4M12 15h.01M10 18h4"/>' },
  };

  /** <summary>The chooser's sections, in the order they are shown.</summary>
   * <remarks>Every type in ACTION_META appears in exactly one section. A type
   * added to the map and not to a section is not offered, which is a quiet
   * enough failure to be worth saying out loud here.</remarks> */
  const ACTION_GROUPS = [
    { title: "Keys and text", types: ["hotkey", "sequence", "chord", "text", "hold", "boost", "repeat"] },
    { title: "Programs and the web", types: ["launch", "url", "request", "status", "weather", "system", "kodi", "wled", "pihole", "synology", "homeassistant"] },
    { title: "Sound and windows", types: ["volume", "audio_output", "window"] },
    { title: "The desktop", types: ["stay_awake", "dnd"] },
    { title: "Keys that remember", types: ["toggle", "timer", "stopwatch", "counter"] },
    { title: "The deck", types: ["page", "brightness", "sleep", "multi"] },
  ];

  /** <summary>A glyph element for an action type, or the empty slot's own.</summary>
   * <param name="type">An action type, or "" for nothing chosen.</param>
   * <returns>A span holding the inline SVG.</returns> */
  function actionIcon(type) {
    const glyph = type && ACTION_META[type] ? ACTION_META[type].icon
      : '<circle cx="12" cy="12" r="9"/><path d="M6 6l12 12"/>';
    return el("span", { class: "action-glyph",
      html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" '
        + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + glyph + '</svg>' });
  }

  /**
   * <summary>The action chooser: a window of tiles, each a glyph, a name and a
   * line saying what it does.</summary>
   * <param name="opts">``nested`` leaves out the types that cannot sit inside
   * another action, ``allowNone`` offers an empty tile, ``current`` marks the
   * one in use, and ``onPick`` is called with the chosen type, or "" for none.</param>
   * <remarks>
   * Replaces a dropdown of twenty odd names, which said nothing about what any
   * of them did. Searching hides tiles in place and hides a section whose tiles
   * have all gone, the same way the icon gallery does.
   *
   * ``onPick`` is not called at all when the window is closed without choosing,
   * so a cancelled chooser leaves the key exactly as it was.
   * </remarks>
   */
  function openActionChooser(opts) {
    const backdrop = el("div", { class: "modal-backdrop" });
    const box = el("div", { class: "modal gallery-modal", role: "dialog", "aria-modal": "true", "aria-label": "Choose an action" });
    const close = el("button", { type: "button", class: "ghost icon", "aria-label": "Close", text: "\u2715" });
    const finish = () => { backdrop.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = e => { if (e.key === "Escape") { e.preventDefault(); finish(); } };
    close.addEventListener("click", finish);
    backdrop.addEventListener("click", e => { if (e.target === backdrop) finish(); });
    document.addEventListener("keydown", onKey, true);
    box.append(el("div", { class: "modal-head" }, [el("h2", { text: "What should this key do?" }), close]));
    const search = el("input", { type: "search", class: "gallery-search", placeholder: "Search actions", "aria-label": "Search actions" });
    box.append(search);
    const body = el("div");
    box.append(body);

    const tile = (type, label, help) => {
      const button = el("button", { type: "button", class: "action-tile" }, [
        actionIcon(type),
        el("span", { class: "action-name", text: label }),
        el("span", { class: "action-help", text: help }),
      ]);
      if (type === (opts.current || "")) button.classList.add("chosen");
      button.addEventListener("click", () => { finish(); opts.onPick(type); });
      return { el: button, text: (label + " " + help + " " + type).toLowerCase() };
    };

    const sections = [];
    if (opts.allowNone) {
      const grid = el("div", { class: "action-grid" });
      const only = tile("", "Nothing", "The key does nothing when pressed.");
      grid.append(only.el);
      body.append(grid);
      sections.push({ heading: null, grid, tiles: [only] });
    }
    for (const group of ACTION_GROUPS) {
      const types = group.types.filter(type => !(opts.nested && ACTION_META[type].nested === false));
      if (!types.length) continue;
      const heading = el("h3", { text: group.title });
      const grid = el("div", { class: "action-grid" });
      const tiles = types.map(type => {
        const made = tile(type, ACTION_META[type].label, ACTION_META[type].help);
        grid.append(made.el);
        return made;
      });
      body.append(heading, grid);
      sections.push({ heading, grid, tiles });
    }
    const empty = el("p", { class: "muted", text: "No action matches that." });
    empty.style.display = "none";
    body.append(empty);
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      let anyAtAll = false;
      for (const section of sections) {
        let visible = 0;
        for (const one of section.tiles) {
          const match = !query || one.text.includes(query);
          one.el.style.display = match ? "" : "none";
          if (match) visible += 1;
        }
        if (section.heading) section.heading.style.display = visible ? "" : "none";
        section.grid.style.display = visible ? "" : "none";
        anyAtAll = anyAtAll || visible > 0;
      }
      empty.style.display = anyAtAll ? "none" : "";
    });
    backdrop.append(box);
    document.body.append(backdrop);
    search.focus();
  }

  /**
   * <summary>Fill a button with the action it stands for and have it open the
   * chooser.</summary>
   * <param name="button">The button element to fill and wire.</param>
   * <param name="current">The action type now, or null for none.</param>
   * <param name="opts">``nested`` and ``allowNone`` as the chooser takes them,
   * and ``onPick`` called with the chosen type.</param>
   * <returns>The same button.</returns>
   * <remarks>The button is emptied first, so this can refill one that is
   * already on screen rather than only a fresh one.</remarks>
   */
  function actionButton(button, current, opts) {
    button.innerHTML = "";
    button.classList.add("action-pick");
    button.type = "button";
    const meta = current ? ACTION_META[current] : null;
    button.append(actionIcon(current || ""), el("span", { text: meta ? meta.label : "Nothing" }),
      el("span", { class: "action-pick-more", text: "Change" }));
    button.addEventListener("click", () => openActionChooser(Object.assign({ current: current || "" }, opts)));
    return button;
  }

  /**
   * <summary>One nested action slot: a type select and, below it, the fields
   * for the action chosen, or nothing for "Nothing".</summary>
   * <param name="labelText">The slot's label.</param>
   * <param name="get">Returns the nested action object now, or null.</param>
   * <param name="set">Stores a new nested action object, or null for none.</param>
   * <param name="help">Optional help line.</param>
   * <returns>The field element.</returns>
   * <remarks>Used for a toggle's on and off and a timer's done. The fields are
   * rebuilt by the editor's own re-render when the type changes, which is why
   * the pick handler goes through change() without a silent flag.</remarks>
   */
  function nestedAction(labelText, get, set, help) {
    const current = get();
    const button = actionButton(el("button", {}), current ? current.type : null, {
      nested: true, allowNone: true,
      onPick: type => change(d => { set(type ? defaultAction(type) : null); }),
    });
    const field = el("div", { class: "field" }, [el("label", { text: labelText }), button]);
    if (help) field.append(el("div", { class: "help", text: help }));
    const box = el("div", { class: "step" }, [field]);
    if (current) box.append(actionFields(current, get, true));
    return box;
  }

  /**
   * <summary>The inputs for one action, whichever type it is.</summary>
   * <param name="action">The action as it is now, read for starting values only.</param>
   * <param name="getAction">Returns the live action object in the document.</param>
   * <param name="nested">True when this is a step inside a multi action.</param>
   * <returns>A box of fields.</returns>
   * <remarks>
   * ``action`` is only ever read; every edit goes through ``getAction`` so it
   * lands in the document that is current when the input fires, not the one
   * that was current when the field was built. An undo between the two is the
   * case that breaks otherwise.
   *
   * A multi action inside a multi action is refused by ignoring it when
   * ``nested`` is set, which is what stops the editor recursing for ever.
   * </remarks>
   */
  function actionFields(action, getAction, nested) {
    const box = el("div");
    const text = (name, labelText, placeholder, help) => {
      const input = el("input", { type: "text", value: action[name] || "", placeholder: placeholder || "" });
      input.addEventListener("input", () => change(d => { getAction()[name] = input.value; }, { silent: true }));
      const field = el("div", { class: "field" }, [el("label", { text: labelText }), input]);
      if (help) field.append(el("div", { class: "help", text: help }));
      return field;
    };
    // A millisecond slider that reads in seconds once it is past a second, so
    // a ten second boost says "10 s" rather than "10000 ms".
    const millis = (name, labelText, opts) => {
      const fallback = opts.fallback ?? 0;
      const show = value => {
        if (!value) return opts.zero || "0 ms";
        if (value < 1000) return value + " ms";
        return (value / 1000).toFixed(value % 1000 ? 1 : 0) + " s";
      };
      const start = action[name] ?? fallback;
      const input = el("input", { type: "range", min: opts.min, max: opts.max, step: opts.step, value: start });
      const out = el("output", { text: show(start) });
      input.addEventListener("input", () => {
        const value = parseInt(input.value, 10) || 0;
        out.textContent = show(value);
        change(d => { getAction()[name] = value; }, { silent: true });
      });
      const field = el("div", { class: "field" }, [
        el("label", { text: labelText }),
        el("div", { class: "inline slider-row" }, [input, out]),
      ]);
      if (opts.help) field.append(el("div", { class: "help", text: opts.help }));
      return field;
    };
    switch (action.type) {
      case "hotkey":
        box.append(keyField({
          label: "Key",
          many: false,
          get: () => (getAction().keys ? [getAction().keys] : []),
          set: list => { getAction().keys = list[0] || ""; },
          help: "Click Capture, then press the key or combination once.",
        }));
        box.append(millis("hold_ms", "Hold it down for", {
          min: 0, max: 10000, step: 100, fallback: 0, zero: "a tap",
          help: "A tap by default. Slide it up to hold the key down for that long, for a game that wants the key held rather than tapped.",
        }));
        break;
      case "sequence": {
        box.append(keyField({
          label: "Keys, in order",
          many: true,
          get: () => {
            const keys = getAction().keys;
            return Array.isArray(keys) ? keys.slice() : String(keys || "").split(/\s+/).filter(Boolean);
          },
          set: list => { getAction().keys = list; },
          help: "Click Capture, then press every key in turn. Escape or Capture again finishes. Click a key to remove it.",
        }));
        const slider = el("input", { type: "range", min: 0, max: 2000, step: 10, value: action.delay_ms ?? 100 });
        const out = el("output", { text: (action.delay_ms ?? 100) + " ms" });
        slider.addEventListener("input", () => {
          out.textContent = slider.value + " ms";
          change(d => { getAction().delay_ms = parseInt(slider.value, 10) || 0; }, { silent: true });
        });
        box.append(el("div", { class: "field" }, [
          el("label", { text: "Pause between keys" }),
          el("div", { class: "inline slider-row" }, [slider, out]),
        ]));
        break;
      }
      case "chord": {
        box.append(keyField({
          label: "Key held down throughout",
          many: false,
          get: () => (getAction().hold ? [getAction().hold] : []),
          set: list => { getAction().hold = list[0] || ""; },
          help: "Pressed first and not let go until the last tap is done. Usually a modifier such as alt: click Capture, then tap alt on its own.",
        }));
        box.append(keyField({
          label: "Keys tapped while it is held",
          many: true,
          get: () => {
            const keys = getAction().keys;
            return Array.isArray(keys) ? keys.slice() : String(keys || "").split(/\s+/).filter(Boolean);
          },
          set: list => { getAction().keys = list; },
          help: "Capture just the keys to tap, without the held key.",
        }));
        box.append(dualSlider("Pause before each tap", 0, 3000, 10, "delay_min_ms", "delay_max_ms", getAction, action,
          "A random time in this range before every tap. The held key is never let go in between."));
        break;
      }
      case "hold": {
        box.append(keyField({
          label: "Key to hold",
          many: false,
          get: () => (getAction().keys ? [getAction().keys] : []),
          set: list => { getAction().keys = list[0] || ""; },
          help: "Press the deck key once to start holding, again to let go. The key shows a green mark while it is held.",
        }));
        box.append(dualSlider("Hold for", 500, 60000, 100, "hold_min_ms", "hold_max_ms", getAction, action,
          "Each time this runs out, the key is let go for a moment."));
        box.append(dualSlider("Let go for", 0, 5000, 10, "release_min_ms", "release_max_ms", getAction, action,
          "A random time in this range, then the key is pressed again. Both at zero means never let go."));
        break;
      }
      case "boost": {
        box.append(keyField({
          label: "Key held down throughout",
          many: false,
          get: () => (getAction().hold ? [getAction().hold] : []),
          set: list => { getAction().hold = list[0] || ""; },
          help: "Held from the moment you press the deck key until you press it again. The forward key, usually.",
        }));
        box.append(keyField({
          label: "Key pulsed for the boost",
          many: false,
          get: () => (getAction().keys ? [getAction().keys] : []),
          set: list => { getAction().keys = list[0] || ""; },
          help: "Pressed and let go over and over while the first key stays down.",
        }));
        // A boost saved before the ranges existed has no maximums; shown and
        // stored as equal to the minimums, which is what the daemon takes
        // them to be, so the sliders say what the key does.
        const ranged = { ...action,
          on_max_ms: action.on_max_ms ?? action.on_ms, off_max_ms: action.off_max_ms ?? action.off_ms,
          start_ms: action.start_ms ?? 0, start_max_ms: action.start_max_ms ?? action.start_ms ?? 0,
          between_after_ms: action.between_after_ms ?? 1000, between_after_max_ms: action.between_after_max_ms ?? action.between_after_ms ?? 1000 };
        box.append(dualSlider("Build up first for", 0, 60000, 500, "start_ms", "start_max_ms", getAction, ranged,
          "The held key alone, before the first boost. Zero boosts straight away."));
        box.append(dualSlider("Boost on for", 500, 120000, 500, "on_ms", "on_max_ms", getAction, ranged,
          "How long the boost key is held each time: a random time in this range, or a fixed one when both ends are equal."));
        box.append(dualSlider("Then off for", 0, 120000, 500, "off_ms", "off_max_ms", getAction, ranged,
          "How long before it boosts again, again anywhere in the range. The cycle repeats until you press the deck key again."));
        box.append(keyField({
          label: "Key tapped while off",
          many: false,
          get: () => (getAction().between ? [getAction().between] : []),
          set: list => { getAction().between = list[0] || ""; },
          help: "Optional. Tapped once in each off phase, for a scan ping between boosts. Leave empty for none.",
        }));
        box.append(dualSlider("Tap it after", 0, 30000, 100, "between_after_ms", "between_after_max_ms", getAction, ranged,
          "How far into the off phase the tap comes. It is skipped when the off phase is too short to fit it."));
        break;
      }
      case "repeat": {
        box.append(keyField({
          label: "Key to press",
          many: false,
          get: () => (getAction().keys ? [getAction().keys] : []),
          set: list => { getAction().keys = list[0] || ""; },
          help: "Press the deck key once to start, again to stop. The key shows a green mark while it is running.",
        }));
        box.append(millis("every_ms", "Press it every", {
          min: 1000, max: 300000, step: 1000, fallback: 30000,
          help: "Tapped, then again after this long, over and over until you press the deck key again.",
        }));
        break;
      }
      case "text": {
        const area = el("textarea", { rows: 3, placeholder: "Typed into whatever has focus" });
        area.value = action.text || "";
        area.addEventListener("input", () => change(d => { getAction().text = area.value; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Text" }), area,
          el("div", { class: "help", text: "Sent as written, so ctrl+c here types those six characters. A new line presses enter." })]));
        const enter = el("input", { type: "checkbox" });
        enter.checked = !!action.enter;
        enter.addEventListener("change", () => change(d => { getAction().enter = enter.checked; }, { silent: true }));
        // Wrapped one level down so the field spacing applies without the
        // field's own label styling turning the checkbox text into a heading.
        box.append(el("div", { class: "field" }, [el("div", {}, [el("label", { class: "check" }, [enter, el("span", { text: "Press enter afterwards" })])])]));
        box.append(millis("delay_ms", "Pause between characters", {
          min: 0, max: 1000, step: 10, fallback: 0, zero: "none",
          help: "For a program that drops characters typed too fast, such as a game's chat box or a remote desktop.",
        }));
        break;
      }
      case "launch":
        box.append(text("command", "Command", "gedit", "Used on both platforms unless overridden below."));
        box.append(text("command_windows", "Windows override", "notepad.exe"));
        box.append(text("command_linux", "Linux override", "xed"));
        break;
      case "url":
        box.append(text("url", "Web address", "https://"));
        break;
      case "request": {
        const method = el("select");
        for (const verb of ["GET", "POST", "PUT", "PATCH", "DELETE"]) method.append(el("option", { value: verb, text: verb }));
        method.value = action.method || "GET";
        method.addEventListener("change", () => change(d => { getAction().method = method.value; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Method" }), method]));
        box.append(text("url", "Web address", "https://", "Called without opening a browser. Nothing that comes back is shown; a failure goes to the daemon's log."));
        const body = el("textarea", { rows: 3, placeholder: '{"entity_id": "light.desk"}' });
        body.value = action.body || "";
        body.addEventListener("input", () => change(d => {
          const a = getAction();
          if (body.value) a.body = body.value; else delete a.body;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Body" }), body,
          el("div", { class: "help", text: "Sent as JSON unless a Content-Type header below says otherwise. Leave empty for none." })]));
        // Headers are edited as one "Name: value" line each, which is how
        // people already write them, and stored as the table the file wants.
        const headers = el("textarea", { rows: 2, placeholder: "X-Custom: value" });
        headers.value = Object.entries(action.headers || {}).map(([k, v]) => k + ": " + v).join("\n");
        headers.addEventListener("input", () => change(d => {
          const table = {};
          for (const line of headers.value.split("\n")) {
            const at = line.indexOf(":");
            if (at > 0) table[line.slice(0, at).trim()] = line.slice(at + 1).trim();
          }
          const a = getAction();
          if (Object.keys(table).length) a.headers = table; else delete a.headers;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Headers, one per line" }), headers]));
        const token = el("input", { type: "text", value: action.token_file || "", placeholder: "~/.deckplate-tokens/home-assistant" });
        token.addEventListener("input", () => change(d => {
          const a = getAction();
          if (token.value.trim()) a.token_file = token.value.trim(); else delete a.token_file;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Token file" }), token,
          el("div", { class: "help", text: "A file holding just the token, kept outside the config folder. Its contents are sent as a Bearer token; write the scheme yourself (Basic ...) to use another. The token is never written into the config." })]));
        const timeout = el("input", { type: "number", min: 1, max: 120, value: action.timeout_s || 10 });
        timeout.addEventListener("input", () => change(d => { getAction().timeout_s = parseInt(timeout.value, 10) || 10; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Give up after (seconds)" }), timeout]));
        break;
      }
      case "stay_awake": {
        const tick = (name, label, help) => {
          const input = el("input", { type: "checkbox", id: "awake_" + name });
          input.checked = action[name] !== false;
          input.addEventListener("change", () => change(d => { getAction()[name] = input.checked; }, { silent: true }));
          return el("div", { class: "field" }, [el("label", { class: "check", for: "awake_" + name }, [input, el("span", { text: label })]),
            el("div", { class: "help", text: help })]);
        };
        box.append(tick("inhibit", "Ask the desktop not to go idle",
          "The screensaver inhibit, as a caffeine program takes. Works on X11 and Wayland."));
        box.append(tick("nudge", "Nudge the pointer on a timer",
          "Moves the pointer one pixel and back, for programs that watch for input. Reaches X programs only under Wayland."));
        box.append(millis("every_ms", "Nudge every", {
          min: 1000, max: 3600000, step: 1000, fallback: 60000,
          help: "Press the deck key once to start, again to stop. The key shows its active face while it is on.",
        }));
        break;
      }
      case "dnd": {
        box.append(el("div", { class: "help", text: "Press once to hold notifications back, again to let them through. The key shows its active face while it is on." }));
        break;
      }
      case "status": {
        const url = el("input", { type: "text", value: action.url || "", placeholder: "https://" });
        url.addEventListener("input", () => change(d => { getAction().url = url.value.trim(); }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Address to watch" }), url,
          el("div", { class: "help", text: "Asked on a timer. The key shows its active face while the address answers." })]));
        box.append(millis("every_ms", "Ask every", { min: 5000, max: 3600000, step: 5000, fallback: 60000 }));
        const expect = el("input", { type: "text", value: action.expect || "", placeholder: "Leave empty for any answer" });
        expect.addEventListener("input", () => change(d => { getAction().expect = expect.value; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Text the page must contain" }), expect]));
        const tick = (name, label, fallback, help) => {
          const input = el("input", { type: "checkbox", id: "status_" + name });
          input.checked = name in action ? !!action[name] : fallback;
          input.addEventListener("change", () => change(d => { getAction()[name] = input.checked; }, { silent: true }));
          return el("div", { class: "field" }, [el("label", { class: "check", for: "status_" + name }, [input, el("span", { text: label })]),
            el("div", { class: "help", text: help })]);
        };
        box.append(tick("insecure", "Accept a certificate that does not verify", false, "For a firewall or server with its own certificate."));
        box.append(tick("open", "Open the address when pressed", true, "Untick for a key that only shows the state."));
        break;
      }
      case "wled": {
        const url = el("input", { type: "text", value: action.url || "", placeholder: "http://lights.local/" });
        url.addEventListener("input", () => change(d => { getAction().url = url.value.trim(); }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Device address" }), url,
          el("div", { class: "help", text: "The WLED device's own address. The key draws its state and colour; give it no picture, or the picture wins and the active face shows on instead." })]));
        const doings = [["toggle", "Toggle the lights"], ["on", "Turn on"], ["off", "Turn off"],
          ["preset", "Pick a preset"], ["brighter", "Brighter"], ["dimmer", "Dimmer"]];
        const pick = el("select");
        for (const [value, text] of doings) pick.append(el("option", { value, text }));
        pick.value = action.do || "toggle";
        const preset = el("input", { type: "number", min: 1, max: 250, value: action.preset || 1 });
        const step = el("input", { type: "number", min: 1, max: 254, value: action.step || 32 });
        const presetField = el("div", { class: "field" }, [el("label", { text: "Preset number" }), preset,
          el("div", { class: "help", text: "As numbered in WLED's presets page." })]);
        const stepField = el("div", { class: "field" }, [el("label", { text: "Step" }), step,
          el("div", { class: "help", text: "Out of 255. 32 is an eighth of the range." })]);
        const show = () => { presetField.hidden = pick.value !== "preset"; stepField.hidden = !["brighter", "dimmer"].includes(pick.value); };
        const apply = () => change(d => {
          const a = getAction();
          a.do = pick.value;
          delete a.preset; delete a.step;
          if (pick.value === "preset") a.preset = Math.max(1, Math.min(250, parseInt(preset.value, 10) || 1));
          if (pick.value === "brighter" || pick.value === "dimmer") a.step = Math.max(1, Math.min(254, parseInt(step.value, 10) || 32));
        }, { silent: true });
        pick.addEventListener("change", () => { show(); apply(); });
        preset.addEventListener("input", apply);
        step.addEventListener("input", apply);
        show();
        box.append(el("div", { class: "field" }, [el("label", { text: "On press" }), pick]), presetField, stepField);
        box.append(millis("every_ms", "Ask every", { min: 5000, max: 3600000, step: 5000, fallback: 10000 }));
        break;
      }
      case "pihole": {
        const url = el("input", { type: "text", value: action.url || "", placeholder: "http://pi.hole/" });
        url.addEventListener("input", () => change(d => { getAction().url = url.value.trim(); }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Pi-hole address" }), url,
          el("div", { class: "help", text: "The box's own address. The key draws today's figures and wears a lamp that is green while blocking is on and red while it is paused; give it no picture, or the picture wins and only the lamp shows." })]));
        const tokenFile = el("input", { type: "text", value: action.token_file || "", placeholder: "~/.deckplate-tokens/pihole" });
        tokenFile.addEventListener("input", () => change(d => {
          const a = getAction();
          if (tokenFile.value.trim()) a.token_file = tokenFile.value.trim(); else delete a.token_file;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Password file" }), tokenFile,
          el("div", { class: "help", text: "Holds the web password, or an app password made on Pi-hole's settings page, and nothing else." })]));
        box.append(passwordFields(() => tokenFile.value.trim(), () => "~/.deckplate-tokens/pihole", path => {
          tokenFile.value = path;
          change(d => { getAction().token_file = path; }, { silent: true });
        }));
        const pick = el("select", {}, [
          el("option", { value: "toggle", text: "Pause blocking for a while, or resume it" }),
          el("option", { value: "open", text: "Open the admin page" }),
        ]);
        pick.value = action.do || "toggle";
        const seconds = el("input", { type: "number", min: 10, max: 86400, step: 10, value: action.seconds || 300 });
        const secondsField = el("div", { class: "field" }, [el("label", { text: "Pause for (seconds)" }), seconds]);
        const show = () => { secondsField.hidden = pick.value !== "toggle"; };
        pick.addEventListener("change", () => { show(); change(d => { getAction().do = pick.value; }, { silent: true }); });
        seconds.addEventListener("input", () => change(d => {
          getAction().seconds = Math.max(10, Math.min(86400, parseInt(seconds.value, 10) || 300));
        }, { silent: true }));
        show();
        box.append(el("div", { class: "field" }, [el("label", { text: "On press" }), pick]), secondsField);
        const insecure = el("input", { type: "checkbox", id: "pihole_insecure" });
        insecure.checked = !!action.insecure;
        insecure.addEventListener("change", () => change(d => { getAction().insecure = insecure.checked; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { class: "check", for: "pihole_insecure" }, [insecure, el("span", { text: "Accept a certificate that does not verify" })]),
          el("div", { class: "help", text: "For a box reached over https with its own certificate." })]));
        box.append(millis("every_ms", "Ask every", { min: 5000, max: 3600000, step: 5000, fallback: 10000 }));
        break;
      }
      case "homeassistant": {
        const url = el("input", { type: "text", value: action.url || "", placeholder: "http://homeassistant.local:8123/" });
        url.addEventListener("input", () => change(d => { getAction().url = url.value.trim(); }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Home Assistant address" }), url,
          el("div", { class: "help", text: "The address Home Assistant is opened at, port and all. The key draws the entity's state and wears a lamp that is green while it is on and red while it is off; a figure such as a temperature gets no lamp. Give it no picture, or the picture wins and only the lamp shows." })]));
        const tokenFile = el("input", { type: "text", value: action.token_file || "", placeholder: "~/.deckplate-tokens/homeassistant" });
        tokenFile.addEventListener("input", () => change(d => {
          const a = getAction();
          if (tokenFile.value.trim()) a.token_file = tokenFile.value.trim(); else delete a.token_file;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Token file" }), tokenFile,
          el("div", { class: "help", text: "Holds a long lived access token, made under your profile's Security tab in Home Assistant, and nothing else." })]));
        box.append(passwordFields(() => tokenFile.value.trim(), () => "~/.deckplate-tokens/homeassistant", path => {
          tokenFile.value = path;
          change(d => { getAction().token_file = path; }, { silent: true });
        }, "token"));
        const entity = el("input", { type: "text", value: action.entity || "", placeholder: "light.lounge", autocomplete: "off" });
        entity.addEventListener("input", () => change(d => {
          const a = getAction();
          if (entity.value.trim()) a.entity = entity.value.trim(); else delete a.entity;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Entity" }), entity,
          el("div", { class: "help", text: "The entity id as Home Assistant shows it under the entity's settings: light.lounge, sensor.office_temperature, cover.garage." })]));
        const pick = el("select", {}, [
          el("option", { value: "toggle", text: "Toggle it" }),
          el("option", { value: "turn_on", text: "Turn it on" }),
          el("option", { value: "turn_off", text: "Turn it off" }),
          el("option", { value: "service", text: "Call a service" }),
          el("option", { value: "open", text: "Open Home Assistant" }),
        ]);
        pick.value = action.do || "toggle";
        const service = el("input", { type: "text", value: action.service || "", placeholder: "script.turn_on" });
        const data = el("input", { type: "text", value: action.data || "", placeholder: '{"brightness_pct": 40}' });
        const serviceField = el("div", {}, [
          el("div", { class: "field" }, [el("label", { text: "Service" }), service,
            el("div", { class: "help", text: "domain.service, as the developer tools name it. The entity above is sent with it unless the data names one." })]),
          el("div", { class: "field" }, [el("label", { text: "Service data" }), data,
            el("div", { class: "help", text: "A JSON object of extra fields for the service, or empty." })]),
        ]);
        const show = () => { serviceField.hidden = pick.value !== "service"; };
        pick.addEventListener("change", () => { show(); change(d => { getAction().do = pick.value; }, { silent: true }); });
        service.addEventListener("input", () => change(d => {
          const a = getAction();
          if (service.value.trim()) a.service = service.value.trim(); else delete a.service;
        }, { silent: true }));
        data.addEventListener("input", () => change(d => {
          const a = getAction();
          if (data.value.trim()) a.data = data.value.trim(); else delete a.data;
        }, { silent: true }));
        show();
        box.append(el("div", { class: "field" }, [el("label", { text: "On press" }), pick]), serviceField);
        const insecure = el("input", { type: "checkbox", id: "homeassistant_insecure" });
        insecure.checked = !!action.insecure;
        insecure.addEventListener("change", () => change(d => { getAction().insecure = insecure.checked; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { class: "check", for: "homeassistant_insecure" }, [insecure, el("span", { text: "Accept a certificate that does not verify" })]),
          el("div", { class: "help", text: "For a server reached over https with its own certificate." })]));
        box.append(millis("every_ms", "Ask every", { min: 5000, max: 3600000, step: 5000, fallback: 10000 }));
        break;
      }
      case "synology": {
        const url = el("input", { type: "text", value: action.url || "", placeholder: "http://nas.local:5000/" });
        url.addEventListener("input", () => change(d => { getAction().url = url.value.trim(); }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "DSM address" }), url,
          el("div", { class: "help", text: "The address DSM is opened at, port and all. The key draws the reading and wears a lamp that is green while every volume and disk is normal and red when DSM is reporting trouble; give it no picture, or the picture wins and only the lamp shows." })]));
        const account = el("input", { type: "text", value: action.account || "", placeholder: "an account without two step verification", autocomplete: "off" });
        account.addEventListener("input", () => change(d => {
          const a = getAction();
          if (account.value.trim()) a.account = account.value.trim(); else delete a.account;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Account" }), account,
          el("div", { class: "help", text: "A DSM user. One with two step verification cannot sign in from a key; make a separate one for the deck if need be." })]));
        const tokenFile = el("input", { type: "text", value: action.token_file || "", placeholder: "~/.deckplate-tokens/synology" });
        tokenFile.addEventListener("input", () => change(d => {
          const a = getAction();
          if (tokenFile.value.trim()) a.token_file = tokenFile.value.trim(); else delete a.token_file;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Password file" }), tokenFile,
          el("div", { class: "help", text: "Holds the account's password and nothing else." })]));
        box.append(passwordFields(() => tokenFile.value.trim(), () => "~/.deckplate-tokens/synology", path => {
          tokenFile.value = path;
          change(d => { getAction().token_file = path; }, { silent: true });
        }));
        const show = el("select", {}, [
          el("option", { value: "space", text: "Free space, with a gauge" }),
          el("option", { value: "load", text: "Processor and memory load" }),
          el("option", { value: "system", text: "Temperature and uptime" }),
        ]);
        show.value = action.show || "space";
        const volume = el("input", { type: "text", value: action.volume || "", placeholder: "Leave empty for every volume together" });
        const volumeField = el("div", { class: "field" }, [el("label", { text: "Volume" }), volume,
          el("div", { class: "help", text: "DSM's name for it, such as volume_1." })]);
        const showVolume = () => { volumeField.hidden = show.value !== "space"; };
        show.addEventListener("change", () => { showVolume(); change(d => { getAction().show = show.value; }, { silent: true }); });
        volume.addEventListener("input", () => change(d => {
          const a = getAction();
          if (volume.value.trim()) a.volume = volume.value.trim(); else delete a.volume;
        }, { silent: true }));
        showVolume();
        box.append(el("div", { class: "field" }, [el("label", { text: "Shows" }), show]), volumeField);
        const insecure = el("input", { type: "checkbox", id: "synology_insecure" });
        insecure.checked = !!action.insecure;
        insecure.addEventListener("change", () => change(d => { getAction().insecure = insecure.checked; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { class: "check", for: "synology_insecure" }, [insecure, el("span", { text: "Accept a certificate that does not verify" })]),
          el("div", { class: "help", text: "For a box reached over https with its own certificate." })]));
        box.append(millis("every_ms", "Ask every", { min: 5000, max: 3600000, step: 5000, fallback: 30000 }));
        box.append(el("p", { class: "muted", text: "The press opens DSM in the browser." }));
        break;
      }
      case "weather": {
        const url = el("input", { type: "text", value: action.url || "", placeholder: "Leave empty for a map site at the weather coordinates" });
        url.addEventListener("input", () => change(d => {
          const a = getAction();
          if (url.value.trim()) a.url = url.value.trim(); else delete a.url;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Site to open" }), url,
          el("div", { class: "help", text: "The key draws the reading from the weather settings below the pages. Give it no picture, or the picture wins." })]));
        break;
      }
      case "system": {
        const command = el("input", { type: "text", value: action.command || "", placeholder: "Leave empty for the first system monitor found" });
        command.addEventListener("input", () => change(d => {
          const a = getAction();
          if (command.value.trim()) a.command = command.value.trim(); else delete a.command;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Program to open" }), command,
          el("div", { class: "help", text: "The key draws the temperature, processor and memory from the machine itself. Give it no picture, or the picture wins." })]));
        break;
      }
      case "kodi": {
        const mode = el("select", {}, [
          el("option", { value: "do", text: "A remote control action" }),
          el("option", { value: "method", text: "A raw JSON RPC method" }),
        ]);
        mode.value = action.method && !action.do ? "method" : "do";
        const shorthand = ["play_pause", "pause", "play", "stop", "next", "previous", "up", "down", "left", "right", "select",
          "back", "home", "info", "context", "osd", "volume_up", "volume_down", "mute"];
        const pick = el("select");
        for (const name of shorthand) pick.append(el("option", { value: name, text: name.replace("_", " ") }));
        pick.value = action.do || "play_pause";
        pick.addEventListener("change", () => change(d => { const a = getAction(); a.do = pick.value; delete a.method; delete a.params; }, { silent: true }));
        const method = el("input", { type: "text", value: action.method || "", placeholder: "Player.PlayPause" });
        method.addEventListener("input", () => change(d => { const a = getAction(); a.method = method.value.trim(); delete a.do; }, { silent: true }));
        const doField = el("div", { class: "field" }, [el("label", { text: "Do" }), pick]);
        const methodField = el("div", { class: "field" }, [el("label", { text: "Method" }), method,
          el("div", { class: "help", text: "Any method from Kodi's JSON RPC. Parameters are edited in the config file." })]);
        const show = () => { doField.hidden = mode.value !== "do"; methodField.hidden = mode.value !== "method"; };
        mode.addEventListener("change", () => { show(); change(d => {
          const a = getAction();
          if (mode.value === "do") { a.do = pick.value; delete a.method; delete a.params; } else { a.method = method.value.trim(); delete a.do; }
        }, { silent: true }); });
        show();
        const url = el("input", { type: "text", value: action.url || "", placeholder: "http://player:8080/jsonrpc" });
        url.addEventListener("input", () => change(d => {
          const a = getAction();
          if (url.value.trim()) a.url = url.value.trim(); else delete a.url;
        }, { silent: true }));
        const tokenFile = el("input", { type: "text", value: action.token_file || "", placeholder: "~/.deckplate-tokens/kodi-other" });
        tokenFile.addEventListener("input", () => change(d => {
          const a = getAction();
          if (tokenFile.value.trim()) a.token_file = tokenFile.value.trim(); else delete a.token_file;
        }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Send" }), mode]), doField, methodField);
        box.append(el("div", { class: "field" }, [el("label", { text: "Another player" }), url,
          el("div", { class: "help", text: "Leave empty for the Kodi in the settings below the pages. Give an address and this key talks to that player instead, with only the credentials file beside it, and wears a lamp in its corner that is green while that player answers." })]));
        box.append(el("div", { class: "field" }, [el("label", { text: "Its credentials file" }), tokenFile]));
        box.append(credentialsFields(() => tokenFile.value.trim(), () => kodiTokenPath(url.value.trim()), path => {
          tokenFile.value = path;
          change(d => { getAction().token_file = path; }, { silent: true });
        }));
        break;
      }
      case "page": {
        const select = el("select");
        for (const name of ["next", "previous", ...doc.pages.map(p => p.name)]) {
          select.append(el("option", { value: name, text: name }));
        }
        select.value = action.page || "next";
        select.addEventListener("change", () => change(d => { getAction().page = select.value; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Go to" }), select]));
        break;
      }
      case "brightness": {
        const mode = el("select", {}, [
          el("option", { value: "delta", text: "Change by" }),
          el("option", { value: "value", text: "Set to" }),
        ]);
        mode.value = "value" in action ? "value" : "delta";
        const number = el("input", { type: "number", min: mode.value === "value" ? 0 : -100, max: 100,
          value: "value" in action ? action.value : action.delta });
        const apply = () => change(d => {
          const a = getAction();
          delete a.value; delete a.delta;
          a[mode.value] = parseInt(number.value, 10) || 0;
        }, { silent: true });
        mode.addEventListener("change", () => { number.min = mode.value === "value" ? 0 : -100; apply(); });
        number.addEventListener("input", apply);
        box.append(el("div", { class: "field" }, [el("label", { text: "Brightness" }), el("div", { class: "inline" }, [mode, number])]));
        break;
      }
      case "sleep":
        box.append(el("p", { class: "muted", text: "Turns the screens off until a key is pressed." }));
        break;
      case "toggle": {
        box.append(el("p", { class: "muted", text: "Press once for the first action, again for the second, and so on. While it is on the key wears its active picture and label, set above." }));
        box.append(nestedAction("When switched on", () => getAction().on || null, value => { const a = getAction(); if (value) a.on = value; else delete a.on; }));
        box.append(nestedAction("When switched off", () => getAction().off || null, value => { const a = getAction(); if (value) a.off = value; else delete a.off; }));
        break;
      }
      case "volume": {
        const mode = el("select", {}, [
          el("option", { value: "delta", text: "Change by" }),
          el("option", { value: "value", text: "Set to" }),
          el("option", { value: "mute", text: "Mute" }),
        ]);
        mode.value = "value" in action ? "value" : "mute" in action ? "mute" : "delta";
        const number = el("input", { type: "number", min: mode.value === "value" ? 0 : -100, max: mode.value === "value" ? 150 : 100,
          value: "value" in action ? action.value : (action.delta ?? 5) });
        const mute = el("select", {}, [
          el("option", { value: "toggle", text: "Toggle" }),
          el("option", { value: "on", text: "Mute" }),
          el("option", { value: "off", text: "Unmute" }),
        ]);
        mute.value = action.mute || "toggle";
        const apply = () => change(d => {
          const a = getAction();
          delete a.value; delete a.delta; delete a.mute;
          if (mode.value === "mute") a.mute = mute.value;
          else a[mode.value] = parseInt(number.value, 10) || (mode.value === "delta" ? 5 : 0);
        }, { silent: true });
        const show = () => { number.hidden = mode.value === "mute"; mute.hidden = mode.value !== "mute";
          number.min = mode.value === "value" ? 0 : -100; number.max = mode.value === "value" ? 150 : 100; };
        show();
        mode.addEventListener("change", () => { show(); apply(); });
        number.addEventListener("input", apply);
        mute.addEventListener("change", apply);
        box.append(el("div", { class: "field" }, [el("label", { text: "Volume" }), el("div", { class: "inline" }, [mode, number, mute]),
          el("div", { class: "help", text: "Percent. A mute key wears its active picture and label while the sound is muted. On Windows the level needs pycaw; without it the media keys are used for changes and mute." })]));
        break;
      }
      case "audio_output": {
        const mode = el("select", {}, [
          el("option", { value: "cycle", text: "Next output" }),
          el("option", { value: "device", text: "Named output" }),
        ]);
        mode.value = "device" in action ? "device" : "cycle";
        const device = el("input", { type: "text", value: action.device || "", placeholder: "headphones" });
        device.hidden = mode.value !== "device";
        const apply = () => change(d => {
          const a = getAction();
          delete a.cycle; delete a.device;
          if (mode.value === "cycle") a.cycle = true; else a.device = device.value;
        }, { silent: true });
        mode.addEventListener("change", () => { device.hidden = mode.value !== "device"; apply(); });
        device.addEventListener("input", apply);
        box.append(el("div", { class: "field" }, [el("label", { text: "Output" }), el("div", { class: "inline" }, [mode, device]),
          el("div", { class: "help", text: "A named output is matched by a pattern against its name, ignoring case. The key wears its active picture and label while that output is in use. On Windows this needs the AudioDeviceCmdlets PowerShell module." })]));
        break;
      }
      case "window": {
        box.append(text("match", "Window", "firefox", "A pattern matched against the window's class and title, ignoring case, like a page's application match."));
        const operation = el("select");
        for (const [value, label] of [["focus", "Bring to the front"], ["minimise", "Minimise"], ["maximise", "Maximise"], ["close", "Close"]]) {
          operation.append(el("option", { value, text: label }));
        }
        operation.value = action.operation || "focus";
        operation.addEventListener("change", () => change(d => { getAction().operation = operation.value; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Do" }), operation]));
        const command = el("input", { type: "text", value: action.command || "", placeholder: "firefox" });
        command.addEventListener("input", () => change(d => { const a = getAction(); if (command.value.trim()) a.command = command.value; else delete a.command; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Or launch" }), command,
          el("div", { class: "help", text: "Started when no window matches and the key brings to the front. Linux needs xdotool, and wmctrl to maximise." })]));
        break;
      }
      case "timer": {
        const reset = el("input", { type: "checkbox" });
        reset.checked = !!action.reset;
        const seconds = el("input", { type: "number", min: 1, max: 86400, value: action.seconds || 300 });
        seconds.addEventListener("input", () => change(d => { getAction().seconds = parseInt(seconds.value, 10) || 300; }, { silent: true }));
        reset.addEventListener("change", () => change(d => {
          const a = getAction();
          if (reset.checked) { a.reset = true; delete a.seconds; delete a.done; } else { delete a.reset; a.seconds = parseInt(seconds.value, 10) || 300; }
        }));
        box.append(el("div", { class: "field" }, [el("div", {}, [el("label", { class: "check" }, [reset, el("span", { text: "Reset the timer on this key" })])]),
          el("div", { class: "help", text: "Put a reset on the long press of the timer's own key." })]));
        if (!action.reset) {
          box.append(el("div", { class: "field" }, [el("label", { text: "Seconds" }), seconds,
            el("div", { class: "help", text: "Press to start, again to pause. The key shows the time left with a ring that empties, then 0:00 in red for a moment. A key with no picture shows the time large; with one, in the band." })]));
          box.append(nestedAction("When it reaches zero", () => getAction().done || null, value => { const a = getAction(); if (value) a.done = value; else delete a.done; },
            "Play a sound with Launch a program, or anything else."));
        }
        break;
      }
      case "stopwatch": {
        const reset = el("input", { type: "checkbox" });
        reset.checked = !!action.reset;
        reset.addEventListener("change", () => change(d => { const a = getAction(); if (reset.checked) a.reset = true; else delete a.reset; }));
        box.append(el("div", { class: "field" }, [el("div", {}, [el("label", { class: "check" }, [reset, el("span", { text: "Reset the stopwatch on this key" })])]),
          el("div", { class: "help", text: "Press to start, again to pause. The ring goes round once a minute. Holding the key puts it back to zero without anything being set here, so tick this only to put a reset somewhere else, such as the double press." })]));
        break;
      }
      case "counter": {
        const reset = el("input", { type: "checkbox" });
        reset.checked = !!action.reset;
        const step = el("input", { type: "number", min: -1000, max: 1000, value: action.step ?? 1 });
        step.addEventListener("input", () => change(d => { getAction().step = parseInt(step.value, 10) || 1; }, { silent: true }));
        reset.addEventListener("change", () => change(d => {
          const a = getAction();
          if (reset.checked) { a.reset = true; delete a.step; } else { delete a.reset; a.step = parseInt(step.value, 10) || 1; }
        }));
        box.append(el("div", { class: "field" }, [el("div", {}, [el("label", { class: "check" }, [reset, el("span", { text: "Reset the count on this key" })])])]));
        if (!action.reset) box.append(el("div", { class: "field" }, [el("label", { text: "Count by" }), step,
          el("div", { class: "help", text: "Negative to count down. The count shows large on the key, with the label in the band under it. Put a reset on the long press, or a minus one on the double press." })]));
        break;
      }
      case "multi": {
        if (nested) break;
        const delay = el("input", { type: "number", min: 0, max: 60000, value: action.delay_ms || 0 });
        delay.addEventListener("input", () => change(d => { getAction().delay_ms = parseInt(delay.value, 10) || 0; }, { silent: true }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Pause between steps (ms)" }), delay]));
        const steps = el("div", { class: "steps" });
        (action.steps || []).forEach((step, index) => {
          const head = el("div", { class: "step-head" });
          // The toggling and remembering types are not offered as steps: they
          // run until pressed again, or have no key of their own inside a multi.
          const typeButton = actionButton(el("button", {}), step.type, {
            nested: true,
            onPick: type => change(d => { getAction().steps[index] = defaultAction(type); }),
          });
          const remove = el("button", { type: "button", class: "ghost small danger", text: "Remove" });
          remove.addEventListener("click", () => change(d => { getAction().steps.splice(index, 1); }));
          head.append(el("span", { class: "muted", text: String(index + 1) }), typeButton, remove);
          steps.append(el("div", { class: "step" }, [head, actionFields(step, () => getAction().steps[index], true)]));
        });
        const add = el("button", { type: "button", class: "ghost small", text: "+ step" });
        add.addEventListener("click", () => change(d => { getAction().steps.push({ type: "hotkey", keys: "" }); }));
        box.append(el("div", { class: "field" }, [el("label", { text: "Steps" }), steps, el("div", { class: "row" }, [add])]));
        break;
      }
    }
    return box;
  }

  /**
   * <summary>Captured key combinations, shown as chips.</summary>
   * <param name="opts">label, many, get, set and help. ``many`` keeps the
   * capture running for a list of keys instead of stopping after one.</param>
   * <returns>The field element.</returns>
   * <remarks>
   * Filled by pressing keys rather than typing names, because the names the
   * daemon wants are not the ones a keyboard is labelled with. Some keys never
   * reach the page at all: a media key the desktop swallows, or a combination
   * the window manager takes first. The type it instead link is the way round
   * that, and it is why this field cannot simply be made read only.
   * </remarks>
   */
  function keyField(opts) {
    const chips = el("div", { class: "keys" });
    const field = el("div", { class: "field" });
    let textBox = null;

    const commit = list => change(d => opts.set(list), { silent: true });
    const render = () => {
      chips.innerHTML = "";
      const list = opts.get();
      if (!list.length) {
        chips.append(el("span", { class: "muted", text: capturing && capturing.field === field ? "listening" : "nothing captured yet" }));
      }
      list.forEach((combo, index) => {
        const chip = el("button", { type: "button", class: "chip", text: combo,
          title: opts.many ? "Remove this key" : "Remove" });
        chip.addEventListener("click", () => {
          const next = opts.get();
          next.splice(index, 1);
          commit(next);
          render();
        });
        chips.append(chip);
      });
      if (textBox) textBox.value = list.join(" ");
    };

    const capture = el("button", { type: "button", class: "ghost small", text: "Capture" });
    capture.addEventListener("click", () => {
      if (capturing && capturing.field === field) { stopCapture(); render(); return; }
      startCapture(capture, combo => {
        const next = opts.many ? [...opts.get(), combo] : [combo];
        commit(next);
        render();
      }, opts.many);
      capturing.field = field;
      capturing.onStop = render;
      // Where the capture was started. The setter looks its action up afresh
      // on every key, by the selected key on the current page, so a capture
      // still listening after either has changed would write into whichever
      // key is selected by then. A chord capture left running on one key once
      // turned a hotkey on another page into a list, which the daemon
      // refused to save.
      capturing.context = captureContext();
      render();
    });
    const clear = el("button", { type: "button", class: "ghost small", text: "Clear" });
    clear.addEventListener("click", () => { commit([]); render(); });
    const typeIt = el("button", { type: "button", class: "link", text: "type it instead" });
    typeIt.addEventListener("click", () => {
      if (textBox) { textBox.parentElement.remove(); textBox = null; typeIt.textContent = "type it instead"; return; }
      textBox = el("input", { type: "text", value: opts.get().join(" "),
        placeholder: opts.many ? "ctrl+l h e l l o enter" : "ctrl+alt+t" });
      textBox.addEventListener("input", () => {
        const list = textBox.value.split(/\s+/).filter(Boolean);
        commit(opts.many ? list : list.slice(0, 1));
        const keep = textBox;
        render();
        textBox = keep;
      });
      field.append(el("div", { class: "typed" }, [textBox,
        el("div", { class: "help", text: "Names: ctrl, alt, shift, cmd, enter, esc, tab, space, up, f1 to f24, media_volume_mute, media_play_pause and so on. Join a combination with +. ctrl, alt and shift are the left hand key; write alt_r, ctrl_r or shift_r (or ralt, altgr, rctrl, rshift) for the right hand one." })]));
      typeIt.textContent = "hide";
      textBox.focus();
    });

    field.append(
      el("label", { text: opts.label }),
      chips,
      el("div", { class: "row" }, [capture, clear, typeIt]),
    );
    if (opts.help) field.append(el("div", { class: "help", text: opts.help }));
    render();
    return field;
  }

  /**
   * <summary>One track with two handles: the low and high end of a random time.</summary>
   * <param name="labelText">The field's label.</param>
   * <param name="min">Lowest value either handle can take.</param>
   * <param name="max">Highest value either handle can take.</param>
   * <param name="step">Slider step, in milliseconds.</param>
   * <param name="lowName">Field of the action holding the low end.</param>
   * <param name="highName">Field of the action holding the high end.</param>
   * <param name="getAction">Returns the live action object in the document.</param>
   * <param name="action">The action as it is now, read for starting values.</param>
   * <param name="help">Optional help line under the field.</param>
   * <returns>The field element.</returns>
   * <remarks>Each handle pushes the other rather than passing it, so the pair
   * can never end up the wrong way round and the daemon is never left to guess
   * what a reversed range was meant to mean.</remarks>
   */
  function dualSlider(labelText, min, max, step, lowName, highName, getAction, action, help) {
    const low = el("input", { type: "range", min, max, step, value: action[lowName] ?? min, "aria-label": labelText + " at least" });
    const high = el("input", { type: "range", min, max, step, value: action[highName] ?? max, "aria-label": labelText + " at most" });
    const out = el("output");
    const fmt = ms => (ms >= 1000 ? (ms / 1000).toFixed(ms % 1000 ? 1 : 0) + " s" : ms + " ms");
    const show = () => { out.textContent = fmt(+low.value) + " to " + fmt(+high.value); };
    const store = () => change(d => {
      const a = getAction();
      a[lowName] = parseInt(low.value, 10);
      a[highName] = parseInt(high.value, 10);
    }, { silent: true });
    low.addEventListener("input", () => { if (+low.value > +high.value) high.value = low.value; show(); store(); });
    high.addEventListener("input", () => { if (+high.value < +low.value) low.value = high.value; show(); store(); });
    show();
    const field = el("div", { class: "field" }, [
      el("label", { text: labelText }),
      el("div", { class: "dual" }, [low, high]),
      el("div", { class: "inline" }, [out]),
    ]);
    if (help) field.append(el("div", { class: "help", text: help }));
    return field;
  }

  // ---- Picture picker --------------------------------------------------------

  /**
   * <summary>The thumbnail URL for a picker value.</summary>
   * <param name="value">A theme icon as "theme:slug/id", an uploaded picture as
   * "images/name", or null.</param>
   * <returns>A URL on the local API, or null when there is no picture.</returns>
   */
  function imageUrl(value) {
    if (!value) return null;
    if (value.startsWith("theme:")) {
      const [slug, id] = value.slice("theme:".length).split("/");
      return "/api/themes/" + encodeURIComponent(slug) + "/" + encodeURIComponent(id);
    }
    return "/api/images/" + encodeURIComponent(value.replace(/^images\//, ""));
  }

  let themeData = null;  // the shipped themes, fetched once and reused
  /**
   * <summary>The shipped icon themes, fetched once and kept.</summary>
   * <remarks>They cannot change while the daemon is running, and the gallery is
   * opened often enough that fetching the whole list each time showed.</remarks>
   */
  async function loadThemes() {
    if (themeData) return themeData;
    const data = await apiGet("/api/themes");
    themeData = data.themes || [];
    return themeData;
  }

  /**
   * <summary>The searchable icon gallery, grouped by theme.</summary>
   * <param name="onPick">Called with "theme:slug/id" when an icon is chosen,
   * and not called at all when the gallery is closed without picking.</param>
   * <remarks>
   * Searching hides tiles in place rather than rebuilding the grid, so the
   * lazily loaded thumbnails are not fetched again on every keystroke. A theme
   * with nothing matching hides its heading too, or the modal fills up with
   * headings over empty space.
   * </remarks>
   */
  async function openThemeGallery(onPick) {
    const backdrop = el("div", { class: "modal-backdrop" });
    const box = el("div", { class: "modal gallery-modal", role: "dialog", "aria-modal": "true", "aria-label": "Choose an icon" });
    const close = el("button", { type: "button", class: "ghost icon", "aria-label": "Close", text: "✕" });
    const finish = () => { backdrop.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = e => { if (e.key === "Escape") { e.preventDefault(); finish(); } };
    close.addEventListener("click", finish);
    backdrop.addEventListener("click", e => { if (e.target === backdrop) finish(); });
    document.addEventListener("keydown", onKey, true);
    box.append(el("div", { class: "modal-head" }, [el("h2", { text: "Choose an icon" }), close]));
    const search = el("input", { type: "search", class: "gallery-search", placeholder: "Search icons", "aria-label": "Search icons" });
    box.append(search);
    const body = el("div");
    box.append(body);
    backdrop.append(box);
    document.body.append(backdrop);
    try {
      const themes = await loadThemes();
      if (!themes.length) { body.append(el("p", { class: "muted", text: "No icon themes are installed." })); return; }
      const sections = [];  // {heading, grid, tiles: [{el, text}]} so search can filter in place
      for (const theme of themes) {
        const heading = el("h3", { text: theme.name });
        const grid = el("div", { class: "icon-grid" });
        const tiles = [];
        for (const icon of theme.icons) {
          const tile = el("button", { type: "button", class: "icon-tile", title: icon.label });
          tile.append(
            el("img", { src: "/api/themes/" + encodeURIComponent(theme.slug) + "/" + encodeURIComponent(icon.id), alt: icon.label, loading: "lazy" }),
            el("span", { text: icon.animated ? icon.label + " (animated)" : icon.label }),
          );
          tile.addEventListener("click", () => { onPick("theme:" + theme.slug + "/" + icon.id); finish(); });
          grid.append(tile);
          tiles.push({ el: tile, text: (icon.label + " " + icon.id).toLowerCase() });
        }
        body.append(heading, grid);
        sections.push({ heading, grid, tiles });
      }
      const empty = el("p", { class: "muted", text: "No icon matches that." });
      empty.style.display = "none";
      body.append(empty);
      const applyFilter = () => {
        const query = search.value.trim().toLowerCase();
        let anyAtAll = false;
        for (const section of sections) {
          let visible = 0;
          for (const tile of section.tiles) {
            const match = !query || tile.text.includes(query);
            tile.el.style.display = match ? "" : "none";
            if (match) visible += 1;
          }
          section.heading.style.display = visible ? "" : "none";
          section.grid.style.display = visible ? "" : "none";
          anyAtAll = anyAtAll || visible > 0;
        }
        empty.style.display = anyAtAll ? "none" : "";
      };
      search.addEventListener("input", applyFilter);
      search.focus();
    } catch (err) {
      body.append(el("p", { class: "help bad", text: "Could not load themes: " + err.message }));
    }
  }

  /**
   * <summary>Choose a picture: none, an uploaded one, or a theme icon.</summary>
   * <param name="current">The value now, or null.</param>
   * <param name="onChange">Called with the new value, or null for no picture.</param>
   * <param name="options">``{themes: false}`` leaves the theme gallery out. The
   * wallpaper spans every key and is the user's own picture, not an icon, so
   * the built in themes are offered on key and strip panels only.</param>
   * <returns>The picker element.</returns>
   * <remarks>A value that is neither a theme icon nor a file still in the
   * images folder is added to the select exactly as it stands, so a picture
   * deleted from disk shows as itself rather than quietly becoming No
   * picture. A file the daemon reports as a theme icon living in the images
   * folder is shown as a theme icon too, never as an upload: the dropdown
   * lists uploads only, and theme icons are chosen from the gallery.</remarks>
   */
  function picker(current, onChange, options) {
    const wrap = el("div", { class: "picker" });
    const preview = el("img", { class: "preview", alt: "" });
    const src = imageUrl(current);
    if (src) preview.src = src;
    else preview.hidden = true;  // no broken image icon when there is no picture
    const select = el("select");
    select.append(el("option", { value: "", text: "No picture" }));
    for (const file of images) select.append(el("option", { value: "images/" + file, text: file }));
    const name = current ? current.replace(/^images\//, "") : "";
    const isTheme = current && (current.startsWith("theme:") || Object.prototype.hasOwnProperty.call(themeCopies, name));
    if (isTheme) select.append(el("option", { value: current, text: "Theme icon" }));
    else if (current && !images.includes(name)) select.append(el("option", { value: current, text: current }));
    select.value = current || "";
    select.addEventListener("change", () => onChange(select.value || null));
    const wantThemes = !(options && options.themes === false);
    const themesBtn = wantThemes ? el("button", { type: "button", class: "ghost small", text: "Choose from a theme" }) : null;
    if (themesBtn) themesBtn.addEventListener("click", () => openThemeGallery(value => { if (value) onChange(value); }));
    const file = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif" });
    const upload = el("button", { type: "button", class: "ghost small", text: "Upload a picture" });
    upload.addEventListener("click", () => file.click());
    file.addEventListener("change", async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      try {
        const r = await fetch("/api/images", {
          method: "POST", body: chosen,
          headers: { "Content-Type": chosen.type || "image/png", "X-Filename": chosen.name },
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || r.statusText);
        await loadImages();
        onChange(data.path);
      } catch (err) {
        showError(err);
      }
    });
    wrap.append(preview, el("div", { class: "controls" },
      themesBtn ? [select, themesBtn, upload, file] : [select, upload, file]));
    return wrap;
  }

  // ---- Hotkey capture ------------------------------------------------------

  /**
   * <summary>Browser key names mapped to the names the daemon understands.</summary>
   * <remarks>Only the keys whose two names differ are listed. A plain letter or
   * digit is lowercased and sent as it is, so it never needs an entry
   * here.</remarks>
   */
  const KEY_NAMES = {
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Escape: "esc", Enter: "enter", " ": "space", Tab: "tab", Backspace: "backspace",
    Delete: "delete", Home: "home", End: "end", PageUp: "page_up", PageDown: "page_down",
    Insert: "insert", PrintScreen: "print_screen", CapsLock: "caps_lock", "+": "plus",
    AudioVolumeUp: "media_volume_up", AudioVolumeDown: "media_volume_down",
    AudioVolumeMute: "media_volume_mute", MediaPlayPause: "media_play_pause",
    MediaTrackNext: "media_next", MediaTrackPrevious: "media_previous",
  };
  // Older names some engines and automation tools still send for the same keys.
  Object.assign(KEY_NAMES, {
    Return: "enter", Up: "up", Down: "down", Left: "left", Right: "right", Esc: "esc",
    Spacebar: "space", space: "space", Del: "delete", Prior: "page_up", Next: "page_down",
  });
  // By physical key code, as a fallback when the key name is not recognised.
  const CODE_NAMES = {
    Enter: "enter", NumpadEnter: "enter", Space: "space", Escape: "esc", Tab: "tab",
    Backspace: "backspace", Delete: "delete", Insert: "insert", Home: "home", End: "end",
    PageUp: "page_up", PageDown: "page_down", ArrowUp: "up", ArrowDown: "down",
    ArrowLeft: "left", ArrowRight: "right", PrintScreen: "print_screen", CapsLock: "caps_lock",
    NumpadAdd: "plus", Equal: "=", Minus: "-",
  };
  const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "OS", "AltGraph"]);

  /**
   * <summary>Start listening for a key press to capture.</summary>
   * <param name="button">The Capture button, relabelled while it listens.</param>
   * <param name="done">Called with each captured combination, such as "ctrl+l".</param>
   * <param name="keepGoing">Keep listening after the first key, for a list.</param>
   * <remarks>Only one capture runs at a time: starting another stops the one
   * before it, so a Capture button left listening in a pane that has since been
   * rebuilt cannot go on swallowing keystrokes.</remarks>
   */
  function startCapture(button, done, keepGoing) {
    if (capturing) stopCapture();
    button.textContent = keepGoing ? "Press keys, Esc to finish" : "Press a key";
    button.classList.add("capturing");
    capturing = { button, done, keepGoing };
  }
  /**
   * <summary>Stop listening, put the button back and let the field redraw.</summary>
   * <remarks>Safe to call when nothing is capturing, which is what lets Escape
   * and the teardown of a pane both call it without checking first.</remarks>
   */
  function stopCapture() {
    if (!capturing) return;
    const was = capturing;
    capturing = null;
    pendingModifier = null;
    heldModifiers.clear();
    was.button.textContent = "Capture";
    was.button.classList.remove("capturing");
    if (was.onStop) was.onStop();
  }
  const MODIFIER_NAMES = { Control: "ctrl", Alt: "alt", AltGraph: "alt", Shift: "shift", Meta: "cmd", OS: "cmd" };
  let pendingModifier = null;  // a modifier pressed on its own, captured when released

  /**
   * <summary>What a capture is writing into: the page shown and the key selected.</summary>
   * <returns>A string that changes when either does.</returns>
   */
  function captureContext() {
    return pageIndex() + ":" + (selected ? selected.row + "," + selected.column : "page");
  }

  /**
   * <summary>True while the running capture still belongs to the field and the
   * key it was started on.</summary>
   * <remarks>
   * Three things end a capture's claim: its field has been rebuilt out of the
   * editor, another key has been selected, or the deck has moved to another
   * page, which the editor follows. In every one of those the setter would
   * now resolve to a different action, so the capture is stopped and the key
   * press is left alone rather than captured into the wrong place.
   * </remarks>
   */
  function captureStillValid() {
    if (!capturing) return false;
    if (capturing.field && !capturing.field.isConnected) return false;
    return capturing.context === undefined || capturing.context === captureContext();
  }
  // The modifiers currently held, by their sided names, kept from keydown and
  // keyup so a combination can say which alt it was. The event flags
  // (ctrlKey, altKey) cannot tell left from right.
  const heldModifiers = new Set();

  /**
   * <summary>The house name for a modifier key event, telling right from left.</summary>
   * <param name="event">A keydown or keyup for a key in MODIFIER_KEYS.</param>
   * <returns>"alt" for a left or unplaced alt, "alt_r" for the right one, and
   * so on; cmd has no sides. Null for a key that is not a modifier.</returns>
   * <remarks>The left key keeps the bare name because that is what the daemon
   * has always sent for it, so a combination captured before this existed
   * reads the same as one captured now. AltGraph is the right alt and is
   * named so whatever location the browser reports for it.</remarks>
   */
  function modifierName(event) {
    const base = MODIFIER_NAMES[event.key];
    if (!base) return null;
    if (base === "cmd") return base;
    const right = event.key === "AltGraph" || event.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT;
    return right ? base + "_r" : base;
  }

  /** <summary>Hand one captured combination to the field, stopping unless a list is wanted.</summary> */
  function finishCapture(combo) {
    const done = capturing.done;
    if (!capturing.keepGoing) stopCapture();
    done(combo);
  }

  // A modifier tapped on its own (alt, ctrl, shift, cmd) is a key too: the
  // chord's held key usually is one. It counts when released without any
  // other key having been pressed while it was down.
  document.addEventListener("keyup", event => {
    if (!capturing) return;
    if (!captureStillValid()) { stopCapture(); return; }
    const name = modifierName(event);
    if (name) heldModifiers.delete(name);
    if (!pendingModifier) return;
    if (name === pendingModifier) {
      event.preventDefault();
      pendingModifier = null;
      finishCapture(name);
    }
  }, true);
  // Keys let go while the page was not in front never send a keyup here, so
  // the held set would otherwise remember a modifier that is up.
  window.addEventListener("blur", () => { heldModifiers.clear(); pendingModifier = null; });

  document.addEventListener("keydown", event => {
    if (!capturing) return;
    if (!captureStillValid()) { stopCapture(); return; }
    event.preventDefault();
    if (event.key === "Escape") { pendingModifier = null; stopCapture(); return; }
    if (MODIFIER_KEYS.has(event.key)) {
      const name = modifierName(event);
      if (name) heldModifiers.add(name);
      if (!event.repeat) pendingModifier = name;
      return;
    }
    pendingModifier = null;
    let name = KEY_NAMES[event.key];
    if (!name) {
      if (/^F\d{1,2}$/.test(event.key)) name = event.key.toLowerCase();
      else if (event.key.length === 1) name = event.key.toLowerCase();
      else if (CODE_NAMES[event.code]) name = CODE_NAMES[event.code];
      else if (/^Key[A-Z]$/.test(event.code)) name = event.code.slice(3).toLowerCase();
      else if (/^Digit\d$/.test(event.code)) name = event.code.slice(5);
      else if (/^F\d{1,2}$/.test(event.code)) name = event.code.toLowerCase();
    }
    if (!name) return;
    // The event flags say which modifiers are down but not which side, so
    // each one is spelled from the held set when it was seen going down and
    // from the flag otherwise, which is what happens when the modifier was
    // already held before Capture was pressed.
    const parts = [];
    const sided = (base, flag) => {
      if (!flag) return;
      const held = ["", "_l", "_r"].map(side => base + side).filter(n => heldModifiers.has(n));
      parts.push(...(held.length ? held : [base]));
    };
    sided("ctrl", event.ctrlKey);
    sided("alt", event.altKey || event.getModifierState("AltGraph"));
    sided("shift", event.shiftKey);
    if (event.metaKey) parts.push("cmd");
    parts.push(name);
    finishCapture(parts.join("+"));
  }, true);

  // ---- Settings ------------------------------------------------------------

  /**
   * <summary>A number input bound to one field of the document.</summary>
   * <param name="section">Top level section of the document, such as "deck".</param>
   * <param name="name">Field within that section.</param>
   * <param name="labelText">The field's label.</param>
   * <param name="min">Lowest value the browser will accept.</param>
   * <param name="max">Highest value the browser will accept.</param>
   * <param name="help">Optional help line under the field.</param>
   * <returns>The field element.</returns>
   * <remarks>Saved silently, so the input keeps the caret while it is being
   * typed in and the deck follows when the save lands. The limits here are the
   * browser's only: the daemon checks the value again when it parses the
   * config, and is the one that decides.</remarks>
   */
  const numberField = (section, name, labelText, min, max, help) => {
    const input = el("input", { type: "number", min, max, value: doc[section][name] });
    input.addEventListener("input", () => change(d => { d[section][name] = parseFloat(input.value) || 0; }, { silent: true }));
    const field = el("div", { class: "field" }, [el("label", { text: labelText }), input]);
    if (help) field.append(el("div", { class: "help", text: help }));
    return field;
  };
  /**
   * <summary>A text input bound to one field of the document, saved silently.</summary>
   * <param name="section">Top level section of the document.</param>
   * <param name="name">Field within that section.</param>
   * <param name="labelText">The field's label.</param>
   * <returns>The field element.</returns>
   */
  /**
   * <summary>
   * Username and password boxes that write a credentials file through the
   * daemon, so a Kodi key or the Kodi settings can carry the file's path and
   * never the password.
   * </summary>
   * <param name="currentPath">Gives the credentials file path held now, or "".</param>
   * <param name="defaultPath">Gives the path to write when none is held.</param>
   * <param name="onWritten">Called with the path once the file exists, to store it.</param>
   * <returns>The field element.</returns>
   * <remarks>
   * The password is sent once, to the daemon on this machine, which writes
   * "Basic" and the base64 of user:password with owner only permissions. It is
   * never put in the document, and the box is emptied once the file is written.
   * </remarks>
   */
  function credentialsFields(currentPath, defaultPath, onWritten) {
    const user = el("input", { type: "text", autocomplete: "off", placeholder: "username" });
    const pass = el("input", { type: "password", autocomplete: "new-password", placeholder: "password" });
    const write = el("button", { type: "button", class: "ghost small", text: "Write credentials file" });
    const note = el("span", { class: "muted", text: "" });
    write.addEventListener("click", async () => {
      const path = currentPath() || defaultPath();
      note.textContent = "writing";
      try {
        const reply = await apiPost("/api/credentials", { path, username: user.value, password: pass.value });
        pass.value = "";
        onWritten(reply.path);
        note.textContent = "written to " + reply.path;
      } catch (err) {
        note.textContent = "not written: " + err.message;
      }
    });
    return el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: "Username" }), user]),
      el("div", { class: "field" }, [el("label", { text: "Password" }), pass]),
      el("div", { class: "field" }, [el("div", { class: "inline" }, [write, note]),
        el("div", { class: "help", text: "Written once, by the daemon on this machine, to the credentials file above with owner only permissions. The password is never kept in the config." })]),
    ]);
  }
  /**
   * <summary>A password box and a button that has the daemon write the password alone to a file.</summary>
   * <param name="currentPath">Returns the path typed in the file field, or "".</param>
   * <param name="defaultPath">Returns the path to use when none is typed.</param>
   * <param name="onWritten">Called with the path once the file is written.</param>
   * <returns>The fields.</returns>
   * <remarks>The credentials writer's twin for an API that takes the bare
   * password rather than a Basic header, which is Pi-hole's. The daemon
   * writes the file with owner only permissions and the password is never
   * kept in the config.</remarks>
   */
  function passwordFields(currentPath, defaultPath, onWritten, what = "password") {
    const pass = el("input", { type: "password", autocomplete: "new-password", placeholder: what });
    const write = el("button", { type: "button", class: "ghost small", text: "Write " + what + " file" });
    const note = el("span", { class: "muted", text: "" });
    write.addEventListener("click", async () => {
      const path = currentPath() || defaultPath();
      note.textContent = "writing";
      try {
        const reply = await apiPost("/api/credentials", { path, password: pass.value, raw: true });
        pass.value = "";
        onWritten(reply.path);
        note.textContent = "written to " + reply.path;
      } catch (err) {
        note.textContent = "not written: " + err.message;
      }
    });
    return el("div", {}, [
      el("div", { class: "field" }, [el("label", { text: what.charAt(0).toUpperCase() + what.slice(1) }), pass]),
      el("div", { class: "field" }, [el("div", { class: "inline" }, [write, note]),
        el("div", { class: "help", text: "Written once, by the daemon on this machine, to the " + what + " file above with owner only permissions. The " + what + " is never kept in the config." })]),
    ]);
  }
  /**
   * <summary>The default credentials file for a Kodi address: one per player, under the tokens folder.</summary>
   * <param name="url">The player's JSON RPC address, or "" for the Kodi in the settings.</param>
   * <returns>A path under ~/.deckplate-tokens.</returns>
   */
  function kodiTokenPath(url) {
    let host = "";
    try { host = new URL(url).hostname; } catch (err) { host = ""; }
    return "~/.deckplate-tokens/kodi" + (host ? "-" + host.replace(/[^A-Za-z0-9.]/g, "_") : "");
  }
  const textField = (section, name, labelText) => {
    const input = el("input", { type: "text", value: doc[section][name] || "" });
    input.addEventListener("input", () => change(d => { d[section][name] = input.value; }, { silent: true }));
    return el("div", { class: "field" }, [el("label", { text: labelText }), input]);
  };
  /**
   * <summary>A select bound to one field of the document, saved silently.</summary>
   * <param name="section">Top level section of the document.</param>
   * <param name="name">Field within that section.</param>
   * <param name="labelText">The field's label.</param>
   * <param name="options">Pairs of stored value and label, in the order shown.</param>
   * <returns>The field element.</returns>
   */
  /**
   * <summary>A choice of theme look for the drawn tiles, filled in once the
   * themes have loaded.</summary>
   * <param name="labelText">The field's label.</param>
   * <param name="get">Reads the current slug, or null for none.</param>
   * <param name="set">Writes a slug, or null for none.</param>
   * <param name="noneText">What the empty choice is called: plain for the
   * deck, following the deck for a page.</param>
   * <param name="help">The help line under the field.</param>
   * <returns>The field element.</returns>
   * <remarks>
   * Only themes whose manifest carries a look are offered, which is what the
   * themes listing's look flag is for; a theme of icons alone cannot draw a
   * clock. The select is built with the current value as its only option
   * first, so a slug the daemon reported stays shown while the listing is
   * fetched, and is kept if the listing fails.
   * </remarks>
   */
  const lookField = (labelText, get, set, noneText, help) => {
    const select = el("select");
    const current = get() || "";
    select.append(el("option", { value: "", text: noneText }));
    if (current) select.append(el("option", { value: current, text: current }));
    select.value = current;
    select.addEventListener("change", () => set(select.value || null));
    loadThemes().then(themes => {
      select.innerHTML = "";
      select.append(el("option", { value: "", text: noneText }));
      let seen = false;
      for (const theme of themes) {
        if (!theme.look) continue;
        select.append(el("option", { value: theme.slug, text: theme.name }));
        if (theme.slug === current) seen = true;
      }
      if (current && !seen) select.append(el("option", { value: current, text: current }));
      select.value = current;
    }).catch(() => {});
    const parts = [el("label", { text: labelText }), select];
    if (help) parts.push(el("div", { class: "help", text: help }));
    return el("div", { class: "field" }, parts);
  };

  const selectField = (section, name, labelText, options) => {
    const select = el("select");
    for (const [value, label] of options) select.append(el("option", { value, text: label }));
    select.value = doc[section][name];
    select.addEventListener("change", () => change(d => { d[section][name] = select.value; }, { silent: true }));
    return el("div", { class: "field" }, [el("label", { text: labelText }), select]);
  };

  /**
   * <summary>The weather place, the name to show for it, and the units.</summary>
   * <returns>The fields, for the editor of a strip panel showing the weather.</returns>
   * <remarks>
   * One setting shared by every panel that shows the weather rather than a per
   * panel one, which is why the last field says so out loud. The place search
   * goes through the daemon rather than straight to a geocoder, so the page
   * never talks to anything off the machine.
   * </remarks>
   */
  function weatherFields() {
    const search = el("input", { type: "search", placeholder: "Find a place" });
    const results = el("ul", { class: "places" });
    const find = el("button", { type: "button", class: "ghost small", text: "Search" });
    const lookup = async () => {
      results.innerHTML = "";
      if (!search.value.trim()) return;
      try {
        const data = await apiGet("/api/geocode?name=" + encodeURIComponent(search.value.trim()));
        if (!data.places.length) results.append(el("li", { class: "muted", text: "Nothing found" }));
        for (const place of data.places) {
          const label = [place.name, place.region, place.country].filter(Boolean).join(", ");
          results.append(el("li", { text: label, onclick: () => change(d => {
            d.weather.latitude = place.latitude;
            d.weather.longitude = place.longitude;
            d.weather.location_name = place.name;
          }) }));
        }
      } catch (err) { results.append(el("li", { class: "muted", text: err.message })); }
    };
    find.addEventListener("click", lookup);
    search.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); lookup(); } });
    return el("div", { class: "weather-fields" }, [
      el("div", { class: "field" }, [el("label", { text: "Place" }), el("div", { class: "inline" }, [search, find]), results]),
      textField("weather", "location_name", "Shown as"),
      el("div", { class: "row" }, [numberField("weather", "latitude", "Latitude", -90, 90), numberField("weather", "longitude", "Longitude", -180, 180)]),
      selectField("weather", "units", "Units", [["metric", "Celsius"], ["imperial", "Fahrenheit"]]),
      (() => {
        const select = el("select", {}, [
          el("option", { value: "", text: "Follow the units above" }),
          el("option", { value: "kmh", text: "km/h" }),
          el("option", { value: "mph", text: "mph" }),
        ]);
        select.value = doc.weather.wind_units || "";
        select.addEventListener("change", () => change(d => { d.weather.wind_units = select.value || null; }, { silent: true }));
        return el("div", { class: "field" }, [el("label", { text: "Wind speed" }), select]);
      })(),
      numberField("weather", "refresh_minutes", "Refresh every (minutes)", 1, 1440,
        "The weather is one setting, shared by every panel that shows it."),
    ]);
  }

  /**
   * <summary>The settings window's content while it is open, otherwise null.</summary>
   * <remarks>
   * Doubles as the flag for whether the window is open, which a save checks
   * before refreshing the picture list. The window holds only what applies to
   * the whole deck: anything about one key or one panel is edited by clicking
   * that key or panel.
   * </remarks>
   */
  let settingsRoot = null;

  /**
   * <summary>The sections of the settings window, in the order the list down its left shows them.</summary>
   * <remarks>
   * Each has the id <see cref="settingsSection"/> holds, the name on its entry
   * in the list and over its page, the line that stands under that heading,
   * and a picture: the inside of a 24 unit svg, drawn in strokes so it takes
   * the colour of the text beside it. What goes on each page is decided in
   * <see cref="renderSettings"/>, under the same id.
   *
   * Six, not one for each box, so the list stays short enough to read at a
   * glance: the strip's measurement sits with the deck it is a measurement
   * of, and the tray, this window and the local API share one page as the
   * three things that are about the program and not the deck.
   * </remarks>
   */
  const SETTINGS_SECTIONS = [
    { id: "deck", name: "Deck",
      about: "Brightness, sleep and the look of the whole deck. One key or one panel is changed by clicking it on the deck view.",
      icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v16M3 12h18"/>' },
    { id: "presses", name: "Presses",
      about: "How long a hold is and how quick a double press is, for every key that has either.",
      icon: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>' },
    { id: "pages", name: "Pages",
      about: "Bring a page up by itself when the program it belongs to is in front.",
      icon: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/>' },
    { id: "pictures", name: "Pictures",
      about: "Every picture uploaded for a key, and which keys show it.",
      icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>' },
    { id: "media", name: "Media centre",
      about: "Where Kodi answers, for every key that sends it a remote control action.",
      icon: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M10 8l5 2.5-5 2.5z"/><path d="M8 21h8"/>' },
    { id: "application", name: "Application",
      about: "The tray icon, how this window is arranged, and where the daemon listens.",
      icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>' },
  ];

  /**
   * <summary>The id of the section the settings window shows, or will show when next opened.</summary>
   * <remarks>Kept outside the window so closing it and opening it again
   * comes back to the same section. It lasts as long as the page does and is
   * not saved anywhere.</remarks>
   */
  let settingsSection = SETTINGS_SECTIONS[0].id;

  /**
   * <summary>Open the settings window with a fresh picture list.</summary>
   * <remarks>
   * The picture list says which keys use each picture, and that changes every
   * time a key's picture is set or cleared, so it is fetched again here rather
   * than shown as it was when the page loaded. A stale list left a picture
   * marked as in use, with its Delete button off, after the key had let go of
   * it.
   *
   * The window is two columns. Down the left is the list of sections, which a
   * screen reader hears as page tabs: it is one stop for the Tab key, the up
   * and down arrows move through it with Home and End for its two ends, and
   * moving shows that section at once. On the right, and always in view, are
   * the line saying changes are saved as they are made, the section's name
   * and what it is for, and Close at the foot; only the section's own page
   * between them scrolls. Control with Page Down or Page Up changes section
   * from anywhere in the window and takes the keyboard to the list. This
   * file builds the frame once; <see cref="renderSettings"/> fills it.
   *
   * While it is open the page behind is inert, so the keyboard cannot wander
   * out under the backdrop, and closing it by any route gives the keyboard
   * back to whatever opened it, the cog unless that has gone.
   * </remarks>
   */
  async function openSettings() {
    if (settingsRoot) return;
    const opener = document.activeElement;
    await loadImages();
    const backdrop = el("div", { class: "modal-backdrop" });
    const box = el("div", { class: "modal settings", role: "dialog", "aria-modal": "true", "aria-label": "Settings" });
    const close = el("button", { type: "button", class: "ghost", text: "Close" });
    const tabs = SETTINGS_SECTIONS.map(section => {
      const tab = el("button", { type: "button", class: "settings-tab", role: "tab",
        id: "settingsTab-" + section.id }, [
        el("span", { class: "settings-tab-icon", "aria-hidden": "true",
          html: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + section.icon + "</svg>" }),
        el("span", { text: section.name }),
      ]);
      tab.addEventListener("click", () => showSettingsSection(section.id, false));
      return tab;
    });
    const list = el("div", { class: "settings-nav", role: "tablist", "aria-orientation": "vertical", "aria-label": "Settings sections" }, tabs);
    settingsRoot = el("div", { class: "settings-page", id: "settingsPanel", role: "tabpanel", tabindex: "0" });
    box.append(list, el("div", { class: "settings-main" }, [
      el("p", { class: "settings-note", text: "Changes take effect straight away and are saved as you make them." }),
      el("h2", { id: "settingsHeading" }),
      el("p", { id: "settingsAbout", class: "settings-about" }),
      settingsRoot,
      el("div", { class: "settings-foot" }, [close]),
    ]));
    /**
     * <summary>Move the given number of sections along the list and take the keyboard there.</summary>
     * <param name="by">1 for the next section, -1 for the one before. The
     * list wraps, so the next after the last is the first.</param>
     */
    const step = by => {
      const at = SETTINGS_SECTIONS.findIndex(section => section.id === settingsSection);
      const count = SETTINGS_SECTIONS.length;
      showSettingsSection(SETTINGS_SECTIONS[(at + by + count) % count].id, true);
    };
    list.addEventListener("keydown", e => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === "ArrowDown") step(1);
      else if (e.key === "ArrowUp") step(-1);
      else if (e.key === "Home") showSettingsSection(SETTINGS_SECTIONS[0].id, true);
      else if (e.key === "End") showSettingsSection(SETTINGS_SECTIONS[SETTINGS_SECTIONS.length - 1].id, true);
      else return;
      e.preventDefault();
    });
    box.addEventListener("keydown", e => {
      if (!e.ctrlKey || capturing) return;
      if (e.key === "PageDown") step(1);
      else if (e.key === "PageUp") step(-1);
      else return;
      e.preventDefault();
    });
    // The page behind is made inert while the window is open, so the Tab key
    // stays inside it. Only what was live before is switched off, and only
    // that is switched back on. A dialog opened from in here adds its own
    // backdrop to the body afterwards and so is not touched.
    const behind = [...document.body.children].filter(node => !node.inert);
    const finish = () => {
      backdrop.remove();
      settingsRoot = null;
      document.removeEventListener("keydown", onKey, true);
      for (const node of behind) node.inert = false;
      const back = opener && opener.isConnected && opener !== document.body ? opener : $("#settingsBtn");
      back.focus();
    };
    const onKey = e => { if (e.key === "Escape" && !capturing) { e.preventDefault(); finish(); } };
    close.addEventListener("click", finish);
    backdrop.addEventListener("click", e => { if (e.target === backdrop) finish(); });
    document.addEventListener("keydown", onKey, true);
    for (const node of behind) node.inert = true;
    backdrop.append(box);
    document.body.append(backdrop);
    showSettingsSection(settingsSection, true);
  }

  /**
   * <summary>Show one section of the open settings window.</summary>
   * <param name="id">An id from <see cref="SETTINGS_SECTIONS"/>.</param>
   * <param name="focus">True to put the keyboard on that section's entry in
   * the list, which is what moving by key wants. A click leaves the focus
   * where the click put it.</param>
   */
  function showSettingsSection(id, focus) {
    settingsSection = id;
    renderSettings();
    if (focus && settingsRoot) document.getElementById("settingsTab-" + settingsSection).focus();
  }

  /**
   * <summary>Fill the open settings window, or do nothing while it is shut.</summary>
   * <remarks>
   * Rebuilt whole rather than patched, so it can never drift from the document.
   * Its fields save silently for that very reason: a redraw here would take the
   * caret out of whatever was being typed in. The follow the focused window
   * checkbox is the deliberate exception, because it enables the row of per
   * page match boxes below it and they have to appear at once.
   *
   * Only the section in <see cref="settingsSection"/> is built. The list is
   * marked to match, the heading and the line under it are set, and the page
   * is filled with that section's boxes. A redraw of the section already
   * showing keeps how far down it was scrolled; a change of section starts
   * at the top. Last, every field's label is tied to its control. A section id that is not in the list falls back to the first.
   * </remarks>
   */
  function renderSettings() {
    const root = settingsRoot;
    if (!root) return;
    const section = SETTINGS_SECTIONS.find(entry => entry.id === settingsSection) || SETTINGS_SECTIONS[0];
    settingsSection = section.id;
    for (const tab of root.closest(".modal").querySelectorAll(".settings-tab")) {
      const current = tab.id === "settingsTab-" + section.id;
      tab.setAttribute("aria-selected", current ? "true" : "false");
      if (current) tab.setAttribute("aria-controls", "settingsPanel");
      else tab.removeAttribute("aria-controls");
      tab.tabIndex = current ? 0 : -1;
    }
    document.getElementById("settingsHeading").textContent = section.name;
    document.getElementById("settingsAbout").textContent = section.about;
    root.setAttribute("aria-labelledby", "settingsTab-" + section.id);
    const scrolled = root.dataset.section === section.id ? root.scrollTop : 0;
    root.dataset.section = section.id;
    root.innerHTML = "";

    // Counts the boxes made in this redraw, so each heading gets an id of its own.
    let groups = 0;
    /**
     * <summary>One bordered box of related settings, announced with its heading.</summary>
     * <param name="heading">The box's h3, built by the caller so each heading
     * stays findable in this file by its text.</param>
     * <param name="children">The fields and notes inside, in order.</param>
     * <returns>The box.</returns>
     */
    const group = (heading, children) => {
      heading.id = "settingsGroup-" + (++groups);
      return el("div", { class: "group", role: "group", "aria-labelledby": heading.id }, [heading, ...children]);
    };

    /**
     * <summary>What each section's page holds, by the section's id.</summary>
     * <remarks>Each entry builds its boxes when called and returns them in
     * order, so only the section showing costs anything to draw and every
     * redraw reads the document as it is at that moment.</remarks>
     */
    const pages = {
      deck: () => {
        // Strip panels: the visible area is a measurement of the deck, shared by all three
        const visible = doc.strip_visible || { width: 78, height: 78 };
        const visibleField = (name, labelText) => {
          const input = el("input", { type: "number", min: 8, max: 200, value: visible[name] });
          input.addEventListener("input", () => change(d => {
            d.strip_visible = d.strip_visible || { width: 78, height: 78 };
            d.strip_visible[name] = parseInt(input.value, 10) || visible[name];
            updateCropOverlay();
          }, { silent: true }));
          return el("div", { class: "field" }, [el("label", { text: labelText }), input]);
        };
        return [
          group(el("h3", { text: "Brightness and sleep" }), [
            numberField("deck", "brightness", "Brightness at start", 0, 100),
            numberField("deck", "sleep_after_minutes", "Screens off after (minutes)", 0, 1440, "0 never sleeps. Any key wakes the deck."),
            numberField("deck", "night_brightness", "Brightness after sunset", 0, 100,
              "0 leaves the brightness alone. Otherwise the deck dims to this between sunset and sunrise at the weather coordinates."),
          ]),
          group(el("h3", { text: "Look" }), [
            colourField("Background for the whole deck",
              () => (doc.deck.background && doc.deck.background !== BUILT_IN_BACKGROUND) ? doc.deck.background : null,
              value => change(d => { d.deck.background = value || BUILT_IN_BACKGROUND; }, { silent: true }),
              () => BUILT_IN_BACKGROUND,
              "Used by every key and strip panel without its own colour. Set to default restores the original navy."),
            lookField("Look for the drawn tiles",
              () => doc.deck.theme || null,
              value => change(d => { d.deck.theme = value; }, { silent: true }),
              "Plain",
              "The clock, date, weather and gauges drawn in a theme's own colours and finish, so they match its icons. A page can choose its own."),
            (() => {
              const flash = el("input", { type: "checkbox", id: "pressFlash" });
              flash.checked = doc.deck.press_flash !== false;
              flash.addEventListener("change", () => change(d => { d.deck.press_flash = flash.checked; }, { silent: true }));
              return el("label", { class: "check", for: "pressFlash" }, [flash, el("span", { text: "Flash a key briefly when it is pressed" })]);
            })(),
          ]),
          group(el("h3", { text: "Official software" }), [
            selectField("deck", "official_software", "If the official app is running", [
              ["ask", "Ask in the terminal"], ["stop", "Stop it"], ["keep", "Leave it running"]]),
          ]),
          group(el("h3", { text: "Strip panels" }), [
            el("p", { class: "muted", text: "The three panels on the right show less than the picture they are sent. Clock, date and weather are drawn to fit this visible area; the shaded edges on the deck view are the part that is cut off." }),
            visibleField("width", "Visible width (px)"),
            visibleField("height", "Visible height (px)"),
            el("div", { class: "help", html: "Measure it with <span class='kbd'>deckplate calibrate-strip</span> while the daemon is stopped." }),
          ]),
        ];
      },

      // Long press and double press, deck wide. The actions themselves are set
      // on each key; these are only the two thresholds that decide what a
      // gesture was.
      presses: () => [
        group(el("h3", { text: "Long press and double press" }), [
          el("p", { class: "muted", text: "Keys with nothing set for a hold or a double press are unaffected and still act the moment they are pressed." }),
          numberField("deck", "long_press_ms", "A hold counts after (ms)", 120, 5000,
            "The long press action runs as soon as this passes, without waiting for you to let go."),
          numberField("deck", "double_press_ms", "A second press still counts within (ms)", 100, 2000,
            "A key with a double press action waits this long after you let go before doing its plain action."),
        ]),
      ],

      // Per application pages
      pages: () => {
        const focusState = (state && state.focus) || {};
        const followBox = el("input", { type: "checkbox", id: "followFocus" });
        followBox.checked = doc.deck.follow_focus === true;
        followBox.addEventListener("change", () => {
          change(d => { d.deck.follow_focus = followBox.checked; }, { silent: true });
          renderSettings();
          const again = document.getElementById("followFocus");
          if (again) again.focus();
        });
        const matchRows = doc.pages.map((page, index) => {
          const input = el("input", { type: "text", value: page.match_window || "",
            placeholder: "e.g. firefox", disabled: !followBox.checked });
          input.addEventListener("input", () => change(d => {
            d.pages[index].match_window = input.value.trim() || null;
          }, { silent: true }));
          return el("div", { class: "field" }, [el("label", { text: page.name }), input]);
        });
        return [
          group(el("h3", { text: "Per application pages" }), [
            el("label", { class: "check", for: "followFocus" }, [followBox, el("span", { text: "Follow the window that has focus" })]),
            el("p", { class: "muted", text: "Give a page the name of the program it belongs to and the deck brings it up when that program is in front. It is matched against the window class, the program name and the title, ignoring case, and it is a pattern: firefox|chromium matches either. A page left empty is only reached by hand, and the first empty one is where the deck goes when nothing matches. Switching page yourself sticks until you change window." }),
            ...matchRows,
          ]),
          group(el("h3", { text: "Watching" }), [
            numberField("deck", "focus_poll_ms", "Check the focused window every (ms)", 50, 5000,
              "200 is five times a second, which feels immediate and costs almost nothing."),
            el("p", { class: "muted", text: focusState.window ? "In front now: " + focusState.window
              : "Nothing is being watched. On Linux this needs an X11 session with xprop installed; a Wayland session cannot be asked." }),
          ]),
        ];
      },

      pictures: () => {
        const gallery = el("div", { class: "gallery" });
        if (!imageDetails.length) gallery.append(el("p", { class: "muted", text: "No pictures uploaded yet. Upload one from a key's picture picker." }));
        for (const detail of imageDetails) {
          const used = detail.used_by.length > 0;
          const remove = el("button", { type: "button", class: "ghost small danger", text: "Delete", disabled: used,
            "aria-label": "Delete " + detail.name,
            title: used ? "Remove it from the keys that use it first" : "Delete this picture" });
          remove.addEventListener("click", () => deleteImage(detail));
          gallery.append(el("div", { class: "gallery-item" }, [
            el("img", { src: "/api/images/" + encodeURIComponent(detail.name), alt: "" }),
            el("div", { class: "gallery-text" }, [
              el("div", { class: "gallery-name", text: detail.name, title: detail.name }),
              el("div", { class: "help", text: Math.max(1, Math.round(detail.bytes / 1024)) + " KB" + (used ? " · used by " + detail.used_by.join(", ") : " · not used") }),
            ]),
            remove,
          ]));
        }
        return [
          group(el("h3", { text: "Pictures" }), [
            el("p", { class: "muted", html: "Uploaded pictures live in <span class='kbd'>" + (imageFolder || "the images folder next to the config") + "</span>. A picture in use cannot be deleted until no key shows it." }),
            gallery,
          ]),
        ];
      },

      media: () => {
        const kodiTokenField = textField("kodi", "token_file", "Credentials file");
        return [
          group(el("h3", { text: "Media centre" }), [
            textField("kodi", "url", "JSON RPC address"),
            kodiTokenField,
            el("div", { class: "help", text: "A file outside the config folder holding \"Basic\" and the base64 of user:password, as Kodi's web interface wants. Leave empty for none, or write one from a username and password below." }),
            credentialsFields(() => (doc.kodi.token_file || "").trim(), () => kodiTokenPath(doc.kodi.url || ""), path => {
              kodiTokenField.querySelector("input").value = path;
              change(d => { d.kodi.token_file = path; }, { silent: true });
            }),
          ]),
        ];
      },

      application: () => [
        // The tray icon. The daemon follows the saved config, so the tick works
        // without a restart; whether the machine can show one is the daemon's
        // log's business.
        group(el("h3", { text: "Tray icon" }), [
          (() => {
            const tray = el("input", { type: "checkbox", id: "trayEnabled" });
            tray.checked = !doc.tray || doc.tray.enabled !== false;
            tray.addEventListener("change", () => change(d => { d.tray = d.tray || {}; d.tray.enabled = tray.checked; }, { silent: true }));
            return el("label", { class: "check", for: "trayEnabled" }, [tray, el("span", { text: "Show a Deckplate icon in the system tray while the daemon runs" })]);
          })(),
          el("p", { class: "muted", text: "The icon opens this window or quits the daemon. It needs the pystray package, and on Linux a tray to sit in; the daemon says in its log when it cannot show one." }),
        ]),
        // This window's own arrangement: the viewer's, kept in the browser,
        // not a setting of the deck.
        group(el("h3", { text: "This window" }), [
          (() => {
            const where = el("select", {}, [
              el("option", { value: "below", text: "Under the deck" }),
              el("option", { value: "beside", text: "Beside the deck" }),
            ]);
            where.value = editorBelow ? "below" : "beside";
            where.addEventListener("change", () => setEditorBelow(where.value === "below"));
            return el("div", { class: "field" }, [el("label", { text: "Editor position" }), where,
              el("div", { class: "help", text: "Under the deck the editor has the full width and the deck is drawn smaller to leave it in view. Remembered by this browser only." })]);
          })(),
        ]),
        // Server, read only
        group(el("h3", { text: "Local API" }), [
          el("p", { class: "muted", html: "Listening on <span class='kbd'>" + doc.server.bind + ":" + doc.server.port + "</span>. Change <span class='kbd'>[server]</span> in the config file and restart the daemon to alter it." }),
          el("p", { class: "muted", html: "Config file: <span class='kbd'>" + (state && state.config_path ? state.config_path : "") + "</span>" }),
        ]),
      ],
    };

    root.append(...pages[section.id]());
    // Tie each field's label to its control. The field builders are shared
    // with the key editor and put the two side by side with nothing joining
    // them, which leaves the control without a name for a screen reader and
    // makes a click on the label do nothing. The first control in the field
    // is the one the label is for.
    let fields = 0;
    for (const field of root.querySelectorAll(".field")) {
      const label = field.querySelector(":scope > label");
      const control = field.querySelector("input, select, textarea");
      if (!label || label.htmlFor || !control) continue;
      if (!control.id) control.id = "settingsField-" + (++fields);
      label.htmlFor = control.id;
    }
    root.scrollTop = scrolled;
  }

  /**
   * <summary>Point a page switching action at a page's new name.</summary>
   * <param name="action">Any action, or null.</param>
   * <param name="oldName">The name the page had.</param>
   * <param name="newName">The name it has now.</param>
   * <remarks>Recurses into the steps of a multi action, so a rename reaches a
   * page switch buried inside one. Relative switches, next and previous, are
   * left alone: they are not names.</remarks>
   */
  function retarget(action, oldName, newName) {
    if (!action) return;
    if (action.type === "page" && action.page === oldName) action.page = newName;
    if (action.type === "multi") for (const step of action.steps || []) retarget(step, oldName, newName);
    for (const inner of ["on", "off", "done"]) if (action[inner]) retarget(action[inner], oldName, newName);
  }

  // ---- Events from the daemon ---------------------------------------------

  /**
   * <summary>Open the event stream and keep the page in step with the deck.</summary>
   * <remarks>
   * An EventSource reconnects by itself, so an error is shown and otherwise not
   * acted on. The daemon also holds the stream open with no deck plugged in: a
   * "waiting" event says so, and a "hello" arrives by itself when the deck
   * comes back, which is why nothing here tries to reconnect.
   *
   * A config event is the one that needs care. Our own save comes back as one,
   * and reloading then would throw away the editor pane along with the focus
   * and any capture in progress, so only an edit made outside the page reloads.
   * </remarks>
   */
  function connectEvents() {
    const source = new EventSource("/api/events");
    source.onopen = () => setStatus(state && state.device ? state.device.name : "connected", "ok");
    source.onerror = () => setStatus("reconnecting", "");
    source.onmessage = async event => {
      const data = JSON.parse(event.data);
      switch (data.type) {
        case "hello":
          state = data.state;
          noteAnimated(state.animated);
          noteShown();
          fitDeck();
          renderHeader();
          renderTabs();
          renderPageMenu();
          refreshTiles();
          updateCropOverlay();
          break;
        case "key":
          flash(data.row, data.column, data.pressed);
          break;
        case "tiles":
          noteAnimated(data.animated);
          refreshTiles(data.columns);
          break;
        case "page":
          state.page = data.page;
          state.page_index = data.page_index;
          noteShown();
          if (pendingSelect && pendingSelect.page === data.page) {
            selected = { row: pendingSelect.row, column: pendingSelect.column };
            pendingSelect = null;
            applySelection();
            markEditorAttention();
          }
          renderTabs();
          renderPageMenu();
          renderEditor();
          break;
        case "brightness":
          state.brightness = data.value;
          renderHeader();
          break;
        case "sleep":
          state.asleep = data.asleep;
          renderHeader();
          break;
        case "config": {
          // Our own save comes back as a config event too. Rebuilding the
          // editor then would throw away focus and any capture in progress,
          // so only an edit made elsewhere (a text editor on the file) reloads.
          try { state = await apiGet("/api/state"); } catch (e) { /* keep the old state */ }
          noteAnimated(state.animated);
          fitDeck();
          const ours = lastSaved !== null && JSON.stringify(doc) === lastSaved;
          if (ours) {
            renderHeader();
            renderTabs();
            renderPageMenu();
          } else {
            await loadDocument();
            renderAll();
          }
          refreshTiles();
          break;
        }
        case "waiting":
          // The stream is held open with no deck connected. It stays open and
          // a "hello" arrives by itself when the deck comes back, so there is
          // nothing to reconnect here.
          setStatus("deck disconnected", "bad");
          break;
        case "closed":
          setStatus("deck disconnected", "bad");
          break;
      }
    };
  }

  // ---- Loading -------------------------------------------------------------

  /**
   * <summary>Show a failure in the header's save area and log it.</summary>
   * <remarks>That area is used because it is the one part of the page that is
   * always visible and already means something went wrong.</remarks>
   */
  function showError(err) {
    setSave(err.message, "bad");
    console.error(err);
  }

  /** <summary>The pictures in the images folder, each with its size and the keys that use it.</summary> */
  let imageDetails = [];
  let imageFolder = "";

  /**
   * <summary>Fetch the picture list from the daemon.</summary>
   * <remarks>Never throws: a failure leaves the lists empty and the pickers
   * offering nothing, rather than stopping whatever was being done.</remarks>
   */
  async function loadImages() {
    try {
      const data = await apiGet("/api/images");
      images = data.images;
      imageDetails = data.details || [];
      imageFolder = data.folder || "";
      themeCopies = data.theme_copies || {};
    } catch (e) { images = []; imageDetails = []; themeCopies = {}; }
  }

  /**
   * <summary>Confirm, then delete a picture from the images folder.</summary>
   * <param name="detail">The entry from the picture list.</param>
   * <remarks>The file itself goes and Undo cannot bring it back, which is why
   * this is one of the few places in the page that asks first. The daemon
   * refuses to delete a picture a key still shows, and the button is disabled
   * for one too.</remarks>
   */
  async function deleteImage(detail) {
    const yes = await dialog({
      title: "Delete " + detail.name + "?",
      message: "The file is removed from the pictures folder. This cannot be undone.",
      confirmText: "Delete",
      danger: true,
    });
    if (!yes) return;
    try {
      await apiSend("DELETE", "/api/images/" + encodeURIComponent(detail.name), "{}");
      await loadImages();
      renderSettings();
      renderEditor();
    } catch (err) {
      showError(err);
    }
  }

  async function loadDocument() {
    doc = await apiGet("/api/document");
  }

  /**
   * <summary>Start the page: build the grid, wire the header, then load and connect.</summary>
   * <remarks>
   * With no deck connected the document cannot be fetched, so the editor says
   * so and this calls itself again a few seconds later rather than leaving a
   * dead page behind. That is the reconnect; there is no other retry loop.
   *
   * The grid is built before anything is loaded so there is something to look
   * at at once. The deck is resized from a ResizeObserver on its pane rather
   * than the window's resize event, because the pane also changes width when
   * the editor appears or the header wraps, and neither of those resizes the
   * window.
   * </remarks>
   */
  async function init() {
    buildGrid();
    $("#undoBtn").addEventListener("click", undo);
    $("#settingsBtn").addEventListener("click", openSettings);

    // The side panes come up as they were left, without being seen to slide
    // there: "booting" holds the transitions off until the first paint is done.
    const main = document.querySelector("main");
    main.classList.toggle("editor-below", editorBelow);
    setPane("pages", panes.pages);
    setPane("editor", panes.editor);
    requestAnimationFrame(() => requestAnimationFrame(() => main.classList.remove("booting")));
    $("#pagesBtn").addEventListener("click", () => setPane("pages", !panes.pages));
    $("#editorBtn").addEventListener("click", () => setPane("editor", !panes.editor));
    const search = $("#pagesSearch");
    search.addEventListener("input", () => { pagesSearch = search.value; renderPageMenu(); });
    search.addEventListener("keydown", e => { if (e.key === "Escape" && search.value) { e.preventDefault(); e.stopPropagation(); search.value = ""; pagesSearch = ""; renderPageMenu(); } });
    const sort = $("#pagesSort");
    sort.value = pagesSort;
    if (sort.value !== pagesSort) { pagesSort = "deck"; sort.value = pagesSort; }
    sort.addEventListener("change", () => { pagesSort = sort.value; remembered.set("pages.sort", pagesSort); renderPageMenu(); });
    $("#pagesAdd").addEventListener("click", addPage);

    // Two more ways back to nothing selected, so the page settings and the
    // wallpaper are always one obvious move away: click the empty space around
    // the keys, or press Escape.
    const deckPane = document.querySelector(".deck-pane");
    if (deckPane) {
      deckPane.addEventListener("click", e => { if (!e.target.closest(".cell")) deselect(); });
    }
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // A dialog, the settings window or a key capture owns Escape while it is
      // open, and each of those marks the event handled before this runs.
      if (document.querySelector(".modal-backdrop")) return;
      deselect();
    });
    $("#sleepBtn").addEventListener("click", () => {
      apiPost(state && state.asleep ? "/api/wake" : "/api/sleep").catch(showError);
    });
    let brightnessTimer = null;
    $("#brightness").addEventListener("input", () => {
      $("#brightnessValue").value = $("#brightness").value;
      clearTimeout(brightnessTimer);
      brightnessTimer = setTimeout(() => apiPost("/api/brightness", { value: parseInt($("#brightness").value, 10) }).catch(showError), 150);
    });
    document.addEventListener("keydown", event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && !capturing) {
        const tag = document.activeElement && document.activeElement.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") { event.preventDefault(); undo(); }
      }
      if (event.key === "Escape" && capturing) stopCapture();
    });

    try {
      state = await apiGet("/api/state");
      noteAnimated(state.animated);
      noteShown();
    } catch (err) {
      setStatus("deck not connected", "bad");
    }
    try {
      await loadDocument();
      await loadImages();
    } catch (err) {
      $("#editor").innerHTML = "";
      $("#editor").append(el("p", { class: "muted", text: "The daemon is running but the deck is not connected. Plug it in; this page will follow." }));
      setStatus("deck not connected", "bad");
      setTimeout(init, 3000);
      return;
    }
    renderAll();
    fitDeck();
    refreshTiles();
    connectEvents();

    // The deck follows the window. A ResizeObserver rather than a resize
    // listener because the pane also changes width when the editor appears or
    // the header wraps, neither of which resizes the window.
    const pane = document.querySelector(".deck-pane");
    if (pane && window.ResizeObserver) new ResizeObserver(() => fitDeck()).observe(pane);
    window.addEventListener("resize", fitDeck);
  }

  init();
})();

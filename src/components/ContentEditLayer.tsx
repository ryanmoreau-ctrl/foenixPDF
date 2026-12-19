/**
 * The on-page half of content editing: picking, dragging and reshaping the
 * page's own text and vector geometry.
 *
 * Kept out of `PageView` deliberately. That file is already the largest in the
 * app and its gesture state machine serves the markup layer; this is a second,
 * *mutually exclusive* mode — when a content toggle is armed the markup gestures
 * do not run at all — so bolting another set of `kind`s onto `Gesture` would
 * have interleaved two state machines that never run together.
 *
 * The interaction mirrors markup editing so it needs no separate explanation:
 * click a path to select it, drag to move, drag a node to reshape, Del to remove.
 *
 * ## Text is a page of text boxes, not a page of operators
 *
 * With Edit Text armed the page's own text is **presented as the text boxes it
 * looks like**: every line outlined, the one under the pointer lit and the
 * pointer an I-beam over it, one click to put a caret where it was clicked,
 * type, Tab to the next line, Enter or a click away to save. Nothing about the
 * content stream shows through — which matters, because a line of a drawing is
 * rarely one operator. It is however many shows the producer emitted, often one
 * per word, and editing those one at a time is not editing text: it is editing
 * whichever fragment the click happened to hit. `core/contentText.ts` groups the
 * runs back into lines and this file only ever deals in those.
 *
 * The fields are listed **whole-page, once**, rather than picked per click, so
 * everything above happens without a round trip to the engine — a click that has
 * to ask Rust what it hit cannot light up on hover, and could not put the caret
 * where the pointer was without a visible pause.
 *
 * One thing here is unlike anything else in the app: **every commit rewrites the
 * PDF and reopens it under a new document id** (`replaceBytes`). So a gesture
 * previews locally and commits exactly once, on release — a per-frame commit
 * would rewrite a 2.3MB file sixty times a second — and a text edit replays
 * itself onto the cached fields so the caret is back in the page before the
 * engine's own answer arrives.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../store/appStore";
import {
  applyContentEdit,
  deltaToUser,
  flatAnchors,
  MAX_OUTLINED_FIELDS,
  pageSpace,
  pickContentItem,
  refetchContentItem,
  refreshTextFields,
  seedEditedFields,
  textFields,
  type PageSpace,
} from "../core/contentEdit";
import { caretAt, fieldAt, fieldEdits, fieldFont, groupTextRuns, measureInField, type TextField } from "../core/contentText";
import { adaptColorForDarkWorkspace, normalizeDarkBg } from "../core/workspaceDark";
import type { ContentItem, ContentPath, Point } from "../types";

/** Node handle size in CSS px — matched to the markup vertex handles. */
const HANDLE_PX = 7;
/** How close, in CSS px, the pointer must be to grab a node rather than the path. */
const NODE_GRAB_PX = 9;
/** How far outside a line, in view points, still counts as clicking it. */
const FIELD_SLACK_PT = 1.5;

type Drag =
  | { kind: "move"; from: Point; to: Point; moved: boolean }
  | { kind: "node"; subpath: number; anchor: number; to: Point; moved: boolean };

export interface ContentEditApi {
  /** Either toggle is armed, so this mode owns the pointer. */
  active: boolean;
  item: ContentItem | null;
  /** What the pointer should look like — `"text"` over an editable line. */
  cursor: "text" | null;
  /** Handlers return true when they have consumed the event. */
  onPointerDown: (p: Point, e: React.PointerEvent) => boolean;
  onPointerMove: (p: Point, e: React.PointerEvent) => boolean;
  onPointerUp: (p: Point, e: React.PointerEvent) => boolean;
  onDoubleClick: (p: Point, e: React.MouseEvent) => boolean;
  /** SVG chrome, drawn inside the markup layer's point-space viewBox. */
  layer: React.ReactNode;
  /** HTML overlay (the text editor), drawn over the page box. */
  overlay: React.ReactNode;
}

/** Shift the geometry a live drag is showing, without touching the file. */
function previewed(item: ContentItem, drag: Drag | null): ContentItem {
  if (!drag || item.kind !== "path") return item;
  if (drag.kind === "move") {
    const dx = drag.to.x - drag.from.x;
    const dy = drag.to.y - drag.from.y;
    return {
      ...item,
      subpaths: item.subpaths.map((s) => ({ ...s, points: s.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) })),
    };
  }
  return {
    ...item,
    subpaths: item.subpaths.map((s, si) => ({
      ...s,
      points: s.points.map((p, ai) => (si === drag.subpath && ai === drag.anchor ? drag.to : p)),
    })),
  };
}

/** `d` for a subpath, so a selected path is outlined by its real shape. */
function subpathD(points: Point[], closed: boolean): string {
  if (!points.length) return "";
  const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
  return closed ? `${d} Z` : d;
}

export function useContentEdit(docId: string, pageIndex: number, scale: number): ContentEditApi {
  const textOn = useAppStore((s) => s.contentTextEdit);
  const vectorOn = useAppStore((s) => s.contentVectorEdit);
  const setStatus = useAppStore((s) => s.setStatus);
  const setSelection = useAppStore((s) => s.setContentSelection);
  const workspaceDark = useAppStore((s) => !!s.preferences.workspaceDarkMode);
  const workspaceDarkBg = useAppStore((s) => normalizeDarkBg(s.preferences.workspaceDarkBg));

  const [item, setItem] = useState<ContentItem | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** Every line of page text, or null until the page has been listed. */
  const [fields, setFields] = useState<TextField[] | null>(null);
  /** The line under the pointer, so it can light up before it is clicked. */
  const [hover, setHover] = useState<number | null>(null);
  /**
   * The open editor: the line it is on, and what has been typed into it so far.
   *
   * The field is held rather than looked up by index, because the first click
   * on a page whose text has not finished listing opens a field built from that
   * one pick and no list contains it yet.
   */
  const [editing, setEditing] = useState<{ field: TextField; value: string } | null>(null);
  /** Where the caret goes when the editor opens — the character that was clicked. */
  const [caret, setCaret] = useState(0);
  const spaceRef = useRef<PageSpace | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const busy = useRef(false);
  const editingRef = useRef<{ field: TextField; value: string } | null>(null);
  const fieldsRef = useRef<TextField[] | null>(null);
  /** Document id whose authoritative engine listing `fields` came from. */
  const fieldsDocRef = useRef<string | null>(null);
  const itemRef = useRef<ContentItem | null>(null);
  /** The document the page is showing — a commit's reopen makes it a new one. */
  const docRef = useRef(docId);
  docRef.current = docId;
  /**
   * Where to put the caret once the reopen has happened.
   *
   * Committing rewrites the file and reopens it under a new id, which tears this
   * state down — so a click that landed on *another* line, or a Tab, is parked
   * here and served on the far side. Without it, retyping a title block costs a
   * click per field to get back into.
   */
  const pendingOpenRef = useRef<{ at: Point } | { afterIndex: number } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const active = textOn || vectorOn;

  editingRef.current = editing;
  itemRef.current = item;
  fieldsRef.current = fields;

  useEffect(() => {
    if (!active) {
      setItem(null);
      setEditing(null);
      setHover(null);
      return;
    }
    let dead = false;
    void pageSpace(docId, pageIndex).then((sp) => {
      if (!dead) spaceRef.current = sp;
    });
    return () => {
      dead = true;
    };
  }, [active, docId, pageIndex]);

  /**
   * List the page's text the moment the mode is armed.
   *
   * Everything the mode does — the outlines, the hover, the caret landing where
   * the pointer did — needs the geometry in hand rather than a click away, and
   * this is the one call that fetches it. It is cached per document id, and an
   * edit reopens the document under a new one, so this also runs after every
   * commit and finds the list the commit already seeded.
   */
  useEffect(() => {
    if (!textOn) {
      fieldsDocRef.current = null;
      setFields(null);
      return;
    }
    let dead = false;
    // the hover names a position in the list that is being replaced
    setHover(null);
    void textFields(docId, pageIndex).then((f) => {
      if (!dead) {
        fieldsDocRef.current = docId;
        setFields(f);
      }
    });
    return () => {
      dead = true;
    };
  }, [docId, pageIndex, textOn]);

  /**
   * Open the caret in a line.
   *
   * The caret lands on the character that was clicked rather than at either end:
   * a click into the middle of a word means "here", and selecting the whole line
   * would turn the next keystroke into a deletion.
   */
  const openField = useCallback(
    (f: TextField, at: Point | null) => {
      setItem(null);
      setEditing({ field: f, value: f.text });
      setSelection({ docId, page: pageIndex, index: f.index, kind: "text" });
      setCaret(at ? caretAt(f, at) : f.text.length);
      setStatus(
        f.encoding === "substitute"
          ? (f.note ?? "This font cannot be extended — new characters will use a matching font")
          : "Type to change this text — Enter or a click elsewhere saves it, Tab moves on, Esc cancels",
      );
    },
    [docId, pageIndex, setSelection, setStatus],
  );

  /**
   * Open whatever line is at `at`, listing the page first if that has not
   * happened yet — the mode is usable from the first click, before the listing
   * that makes it fast has landed.
   */
  const openTextAt = useCallback(
    async (at: Point) => {
      const known = fieldsRef.current;
      if (known) {
        const i = fieldAt(known, at, FIELD_SLACK_PT);
        if (i === null) return false;
        openField(known[i], at);
        return true;
      }
      const hit = await pickContentItem(docId, pageIndex, at, { text: true, paths: false });
      if (!hit || hit.kind !== "text") return false;
      openField(groupTextRuns([hit])[0], at);
      return true;
    },
    [docId, openField, pageIndex],
  );

  // The document id changes on every commit (replaceBytes reopens it), so a
  // selection made before an edit refers to a document that no longer exists.
  // Whatever was waiting on that commit — a click on another line, or a Tab —
  // is served here, against the document the edit produced.
  useEffect(() => {
    setItem(null);
    setEditing(null);
    const pending = pendingOpenRef.current;
    pendingOpenRef.current = null;
    if (!pending) return;
    void textFields(docId, pageIndex).then((f) => {
      if (docRef.current !== docId) return;
      if ("at" in pending) {
        const i = fieldAt(f, pending.at, FIELD_SLACK_PT);
        if (i !== null) openField(f[i], pending.at);
        return;
      }
      // Tab: named by the marking it follows rather than by a position in the
      // list, because a line typed empty leaves the list and shifts the rest.
      const next = f.find((x) => x.index > pending.afterIndex) ?? f[0];
      if (next) openField(next, null);
    });
  }, [docId, openField, pageIndex]);

  const clear = useCallback(() => {
    setItem(null);
    setEditing(null);
    setSelection(null);
  }, [setSelection]);

  /**
   * Commit one edit. Returns the new document id, or null.
   *
   * After a move or a text change the item's ordinal is unchanged — neither adds
   * or removes a marking — so the selection is re-established on the reopened
   * document and the handles stay where the user left them. A delete *does*
   * renumber everything after it, so that one clears instead of guessing.
   */
  const commit = useCallback(
    async (edit: Parameters<typeof applyContentEdit>[2], keepSelection: boolean) => {
      if (busy.current) return;
      busy.current = true;
      try {
        const newId = await applyContentEdit(docId, pageIndex, edit);
        if (!newId) return;
        if (!keepSelection || !("index" in edit)) {
          clear();
          return;
        }
        const again = await refetchContentItem(newId, pageIndex, edit.index);
        setItem(again);
        setSelection(again ? { docId: newId, page: pageIndex, index: again.index, kind: again.kind } : null);
        spaceRef.current = await pageSpace(newId, pageIndex);
      } finally {
        busy.current = false;
      }
    },
    [clear, docId, pageIndex, setSelection],
  );

  /**
   * Close the text editor, writing the line to the page if it changed.
   *
   * `next` is what closed it — the click that went to another line, or the Tab
   * that asked for the one after. Neither can be served here, because the commit
   * rewrites the file and reopens it under a new id, so it is parked for the
   * effect on the far side of that.
   *
   * The whole line goes to the engine in **one** `setTexts`, however many show
   * operators it turned out to be made of. Committing them one at a time would
   * rewrite and reopen the file once per word.
   */
  const commitText = useCallback(
    (next?: { at: Point } | { afterIndex: number }) => {
      const open = editingRef.current;
      const target = open?.field;
      if (!open || !target) return;
      // cleared here as well as in state: the input's own `blur` fires as it
      // unmounts and would otherwise commit the same line a second time
      editingRef.current = null;
      setEditing(null);
      if (open.value === target.text) {
        // nothing changed, so nothing is rewritten and no reopen is coming:
        // whatever asked to be opened next has to be opened here instead
        if (next && "at" in next) void openTextAt(next.at);
        else if (next) {
          const f = fieldsRef.current ?? [];
          const after = f.find((x) => x.index > next.afterIndex) ?? f[0];
          if (after) openField(after, null);
        }
        return;
      }
      pendingOpenRef.current = next ?? null;
      const edits = fieldEdits(target, open.value);
      const before = fieldsRef.current ?? [];
      if (busy.current) return;
      busy.current = true;
      void (async () => {
        try {
          const newId = await applyContentEdit(docId, pageIndex, { op: "setTexts", edits });
          if (!newId) return;
          // Replay the edit onto the fields we already have so an immediate
          // click-back sees the newly typed text while the engine's own listing
          // is still in flight; the authoritative list replaces this on arrival.
          const seededNext = seedEditedFields(newId, pageIndex, before, target.index, open.value);
          if (docRef.current === newId && fieldsDocRef.current !== newId) {
            fieldsRef.current = seededNext;
            setFields(seededNext);
          }
          spaceRef.current = await pageSpace(newId, pageIndex);
          setStatus(
            target.encoding === "substitute"
              ? "Text replaced — matched to the closest font because the page's font could not be extended. Ctrl+Z undoes it"
              : // A line the producer drew in pieces is written back as one, so
                // whatever spacing it had between those pieces is gone. Said
                // plainly rather than left to be noticed: on a letter-spaced
                // title-block label it is the whole look of the label.
                target.runs.length > 2
                ? `Text replaced — this line was drawn in ${target.runs.length} pieces and is now one, so its letter spacing has gone. Ctrl+Z undoes it`
                : "Text replaced in the page content — Ctrl+Z undoes it",
          );
          void refreshTextFields(newId, pageIndex).then((f) => {
            // only if the page is still showing that document — a second edit
            // has already moved on, and its own listing is the current one
            if (docRef.current === newId) {
              fieldsDocRef.current = newId;
              setFields(f);
            }
          });
        } finally {
          busy.current = false;
        }
      })();
    },
    [docId, openField, openTextAt, pageIndex, setStatus],
  );

  // Del removes the selected item. Only while this mode owns the page, or the
  // key would fight the markup layer's own delete.
  useEffect(() => {
    if (!active || !item || editing !== null) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "Escape") {
        clear();
        return;
      }
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      e.preventDefault();
      if (item.kind === "path" && !item.editable) {
        setStatus(item.note ?? "That path cannot be removed");
        return;
      }
      void commit({ op: "deleteItem", index: item.index }, false).then(() =>
        setStatus("Removed from the page content — Ctrl+Z undoes it"),
      );
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, clear, commit, editing, item, setStatus]);

  const onPointerDown = useCallback(
    (p: Point, e: React.PointerEvent): boolean => {
      if (!active || e.button !== 0) return false;

      // A press outside the editor closes it, exactly as it does for a markup
      // text box. Taken here rather than left to the input's own blur, because
      // the order of blur against a pointer handler is not something to bet an
      // unsaved edit on.
      if (editingRef.current !== null) {
        commitText({ at: p });
        return true;
      }

      // A text commit is still rewriting the file: park the click for the
      // reopened document instead of opening the stale pre-edit fields.
      if (busy.current && textOn) {
        pendingOpenRef.current = { at: p };
        return true;
      }

      // A line of page text takes the press before anything else: with Edit
      // Text armed the words are the thing being clicked, and the leader line
      // under a label is still reachable by the rest of its length.
      if (textOn && fieldsRef.current) {
        const i = fieldAt(fieldsRef.current, p, FIELD_SLACK_PT);
        if (i !== null) {
          openField(fieldsRef.current[i], p);
          return true;
        }
        if (!vectorOn) {
          clear();
          return true;
        }
      }

      // a node of the already-selected path takes the press first
      if (item && item.kind === "path" && item.editable && vectorOn) {
        const grab = NODE_GRAB_PX / scale;
        for (const a of flatAnchors(item)) {
          if (Math.hypot(a.x - p.x, a.y - p.y) <= grab) {
            const d: Drag = { kind: "node", subpath: a.subpath, anchor: a.anchor, to: p, moved: false };
            setDrag(d);
            dragRef.current = d;
            return true;
          }
        }
      }

      void (async () => {
        // Only reached before the page's text has been listed, or with Edit
        // Vectors on: the listing answers text clicks without asking the engine.
        const hit = await pickContentItem(docId, pageIndex, p, { text: textOn && !fieldsRef.current, paths: vectorOn });
        setItem(hit);
        setEditing(null);
        setSelection(hit ? { docId, page: pageIndex, index: hit.index, kind: hit.kind } : null);
        if (!hit) return;
        // Text opens for typing on the click that found it — there is nothing a
        // selected-but-not-editing word would let you do that this doesn't.
        if (hit.kind === "text") {
          openField(groupTextRuns([hit])[0], p);
          return;
        }
        if (hit.note) setStatus(hit.note);
        else setStatus("Vector path selected — drag to move, drag a node to reshape, Del to remove");
        // a press that landed on a path begins a move straight away
        if (hit.editable && vectorOn) {
          const d: Drag = { kind: "move", from: p, to: p, moved: false };
          setDrag(d);
          dragRef.current = d;
        }
      })();
      return true;
    },
    [active, clear, commitText, docId, item, openField, pageIndex, scale, setSelection, setStatus, textOn, vectorOn],
  );

  const onPointerMove = useCallback(
    (p: Point): boolean => {
      const d = dragRef.current;
      if (!active) return false;
      // Light the line under the pointer. This is the whole reason the page's
      // text is listed up front: a hover that had to ask the engine what it was
      // over would arrive after the pointer had left.
      if (!d && textOn && fieldsRef.current && editingRef.current === null) {
        const i = fieldAt(fieldsRef.current, p, FIELD_SLACK_PT);
        setHover((prev) => (prev === i ? prev : i));
      }
      if (!d) return false;
      const next: Drag = d.kind === "move" ? { ...d, to: p, moved: true } : { ...d, to: p, moved: true };
      setDrag(next);
      dragRef.current = next;
      return true;
    },
    [active, textOn],
  );

  const onPointerUp = useCallback((): boolean => {
    const d = dragRef.current;
    if (!active || !d) return false;
    dragRef.current = null;
    setDrag(null);
    const sp = spaceRef.current;
    if (!item || !sp || !d.moved) return true;

    if (d.kind === "move") {
      const { dx, dy } = deltaToUser(sp, d.from, d.to);
      if (dx === 0 && dy === 0) return true;
      void commit({ op: "movePath", index: item.index, dx, dy }, true).then(() => setStatus("Moved — Ctrl+Z undoes it"));
    } else {
      const u = sp.toUser(d.to.x, d.to.y);
      void commit({ op: "moveNode", index: item.index, subpath: d.subpath, anchor: d.anchor, x: u.x, y: u.y }, true).then(() =>
        setStatus("Node moved — Ctrl+Z undoes it"),
      );
    }
    return true;
  }, [active, commit, item, setStatus]);

  /**
   * The first click already opened the caret, so this only has to select the
   * word under it — the ordinary meaning of a double-click in a text field, and
   * the quickest way to replace one word of a run.
   */
  const onDoubleClick = useCallback(
    (p: Point): boolean => {
      if (!active || !textOn) return false;
      const el = inputRef.current;
      if (editingRef.current === null || !el) {
        void openTextAt(p);
        return true;
      }
      const value = el.value;
      const i = Math.max(0, Math.min(value.length, el.selectionStart ?? 0));
      const isWord = (c: string) => /\S/.test(c);
      let a = i;
      let b = i;
      while (a > 0 && isWord(value[a - 1])) a--;
      while (b < value.length && isWord(value[b])) b++;
      el.setSelectionRange(a, b);
      return true;
    },
    [active, openTextAt, textOn],
  );

  /**
   * Take the focus and place the caret, once, when the editor opens on a run.
   *
   * **Not `autoFocus`**, and not a focus from inside the commit either: focus
   * taken while React is committing does not survive — the element is blurred
   * again a moment later with nowhere for the focus to go, and the `onBlur`
   * below then closes the editor on the same frame it appeared. That is what
   * "editing page text doesn't work" was: the box opened and vanished, so
   * nothing could ever be typed into it. Focusing in a task of its own, after
   * the commit, holds.
   *
   * The caret goes where it was clicked and stays there — running this on every
   * keystroke would drag it back to the click position as you type.
   */
  const openedFor = useRef<number | null>(null);
  useEffect(() => {
    const el = inputRef.current;
    if (!el || !editing) {
      openedFor.current = null;
      return;
    }
    if (openedFor.current === editing.field.index) return;
    openedFor.current = editing.field.index;
    const t = window.setTimeout(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    }, 0);
    return () => window.clearTimeout(t);
  }, [caret, editing]);

  // ---------------------------------------------------------------- chrome

  const shown = item ? previewed(item, drag) : null;

  /**
   * The corners of a line's box, as an SVG polygon in view space.
   *
   * A polygon and not a rect: text on a drawing is not always upright, and a
   * rect around a 90° label outlines a column of the sheet rather than the
   * label. `up` and `down` already carry the rotation, so the four corners are
   * the two baseline ends plus each of them.
   */
  const fieldQuad = useCallback((f: TextField) => {
    const w = Math.max(f.width, f.emSize * 0.4);
    const d = { x: Math.cos(f.angle) * w, y: Math.sin(f.angle) * w };
    const c = [
      { x: f.origin.x + f.up.x, y: f.origin.y + f.up.y },
      { x: f.origin.x + d.x + f.up.x, y: f.origin.y + d.y + f.up.y },
      { x: f.origin.x + d.x + f.down.x, y: f.origin.y + d.y + f.down.y },
      { x: f.origin.x + f.down.x, y: f.origin.y + f.down.y },
    ];
    return c.map((p) => `${p.x},${p.y}`).join(" ");
  }, []);

  /**
   * Every line, outlined faintly.
   *
   * This is what says "these are text boxes" without a word of explanation, and
   * it is the whole difference between a mode that looks like it does nothing
   * and one whose targets are visible before they are clicked. Past
   * `MAX_OUTLINED_FIELDS` it is dropped: a rect per line stops being free, and a
   * page with that much text on it is a table nobody is hunting a label in.
   */
  const textOutlines = useMemo(() => {
    if (!textOn || !fields || fields.length > MAX_OUTLINED_FIELDS) return null;
    return (
      <g className="content-text-fields" pointerEvents="none" fill="none" stroke="#f59e0b" strokeWidth={0.7 / scale} opacity={0.32}>
        {fields.map((f) => (
          <polygon key={f.index} points={fieldQuad(f)} />
        ))}
      </g>
    );
  }, [fieldQuad, fields, scale, textOn]);

  /** The line under the pointer, drawn as the box it is about to become. */
  const hovered = hover !== null && fields && !editing ? fields[hover] : null;

  const chrome = !shown ? null : (
    <g className="content-edit-chrome" pointerEvents="none">
      {shown.kind === "path" ? (
        <>
          {shown.subpaths.map((s, i) => (
            <path
              key={i}
              d={subpathD(s.points, s.closed)}
              fill="none"
              stroke="#f59e0b"
              strokeWidth={2 / scale}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
          {shown.editable &&
            flatAnchors(shown as ContentPath).map((a, i) => (
              <rect
                key={i}
                x={a.x - HANDLE_PX / 2 / scale}
                y={a.y - HANDLE_PX / 2 / scale}
                width={HANDLE_PX / scale}
                height={HANDLE_PX / scale}
                fill="#ffffff"
                stroke="#f59e0b"
                strokeWidth={1.4 / scale}
              />
            ))}
        </>
      ) : (
        <rect
          x={shown.bbox.x}
          y={shown.bbox.y}
          width={Math.max(shown.bbox.w, 1)}
          height={Math.max(shown.bbox.h, 1)}
          fill="none"
          stroke="#f59e0b"
          strokeWidth={1.5 / scale}
          strokeDasharray={`${4 / scale} ${3 / scale}`}
        />
      )}
    </g>
  );

  const layer = (
    <>
      {textOutlines}
      {hovered && (
        <polygon
          className="content-text-hover"
          points={fieldQuad(hovered)}
          fill="rgba(245, 158, 11, 0.10)"
          stroke="#f59e0b"
          strokeWidth={1.2 / scale}
          pointerEvents="none"
        />
      )}
      {chrome}
    </>
  );

  /**
   * The editor sits **on** the line, turned with it, at its size and in its ink.
   *
   * The page is a picture by the time it reaches the screen, so covering the old
   * text is the only way to show the new — and matching the type is what makes
   * this read as editing the drawing rather than filling in a form about it. The
   * box is anchored at the line's top-left corner and rotated about that corner,
   * because a rotated line's `left`/`top` are not the corner of its extent.
   */
  const overlay = !editing
    ? null
    : (() => {
        const f = editing.field;
        const em = Math.max(f.emSize * scale, 6);
        const h = Math.max(f.height * scale, em * 1.1);
        // Grow the box live as text is typed, and cover whichever is wider of
        // the PDF's own glyph advance or the webview's fallback font so added
        // characters are never clipped or scrolled out of view.
        const typedW = measureInField(f, editing.value);
        const w = Math.max(f.width * scale, typedW * scale, em * 2) + em * 3;
        return (
          <input
            ref={inputRef}
            className="content-text-edit"
            value={editing.value}
            spellCheck={false}
            style={{
              left: (f.origin.x + f.up.x) * scale,
              top: (f.origin.y + f.up.y) * scale,
              width: w,
              height: h,
              font: fieldFont(f, em),
              color: workspaceDark ? adaptColorForDarkWorkspace(f.color, workspaceDarkBg, "stroke") : f.color,
              caretColor: workspaceDark ? adaptColorForDarkWorkspace(f.color, workspaceDarkBg, "stroke") : f.color,
              transform: `rotate(${f.angle}rad)`,
              transformOrigin: "0 0",
            }}
            onChange={(ev) => setEditing((e) => (e ? { ...e, value: ev.target.value } : e))}
            onPointerDown={(ev) => ev.stopPropagation()}
            onDoubleClick={(ev) => ev.stopPropagation()}
            onKeyDown={(ev) => {
              ev.stopPropagation();
              if (ev.key === "Escape") {
                ev.preventDefault();
                setEditing(null);
                return;
              }
              if (ev.key === "Enter") {
                ev.preventDefault();
                commitText();
                return;
              }
              // Tab walks the page's text the way it walks a form's fields —
              // the quickest way through a title block, and the reason this
              // mode is worth arming for more than one label.
              if (ev.key === "Tab") {
                ev.preventDefault();
                commitText({ afterIndex: f.index });
              }
            }}
            onBlur={() => commitText()}
          />
        );
      })();

  return {
    active,
    item: shown,
    cursor: textOn && hover !== null ? "text" : null,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onDoubleClick,
    layer,
    overlay,
  };
}


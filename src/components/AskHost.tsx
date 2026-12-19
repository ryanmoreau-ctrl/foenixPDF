import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { answerAsk, currentAsk, subscribeAsk, type AskRequest } from "../core/ask";

/**
 * Draws whatever `core/ask.ts` is asking. Mounted once, in `App`.
 *
 * Above every other modal on purpose (`.ask-backdrop` outranks
 * `.modal-backdrop`): the commonest thing to report is a failure *from inside*
 * a dialog — "Combine failed", "Save failed" — and it has to land on top of the
 * dialog that raised it.
 */
export function AskHost() {
  const req = useSyncExternalStore(subscribeAsk, currentAsk, currentAsk);
  if (!req) return null;
  // Keyed on the question's id so a queued second question starts clean rather
  // than inheriting the first one's typing.
  return <AskModal key={req.id} req={req} />;
}

function AskModal({ req }: { req: AskRequest }) {
  const [text, setText] = useState(req.initial ?? "");
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const focusRef = useRef<HTMLButtonElement>(null);

  const cancel = () => answerAsk(req.id, { choice: null });
  const choose = (id: string) => answerAsk(req.id, { choice: id, text });
  const canConfirm = req.kind !== "text" || text.trim().length > 0;

  const primary = req.choices.find((c) => c.primary) ?? null;
  /**
   * What starts focused. The recommended answer if there is one — but a
   * destructive question deliberately has no recommended answer, and there the
   * safe button takes the focus so that leaning on Enter cannot delete
   * anything. `boxRef` is the backstop: *something* must hold focus or Escape
   * never reaches this component's handler at all.
   */
  const focusChoice = primary ?? req.choices.find((c) => !c.danger && c.id !== "ok") ?? req.choices[0];

  useEffect(() => {
    (inputRef.current ?? focusRef.current ?? boxRef.current)?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div className="ask-backdrop" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div
        ref={boxRef}
        className="modal ask"
        role="alertdialog"
        aria-label={req.title}
        tabIndex={-1}
        onKeyDown={(e) => {
          // The app binds a lot of bare keys; none of them may fire while a
          // question is up.
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            cancel();
          } else if (e.key === "Enter" && e.target === inputRef.current && canConfirm && primary) {
            // Enter in the text field means "the recommended answer". Enter on
            // a focused button is left to the browser, which activates *that*
            // button — overriding it would answer a different question from the
            // one the keyboard is pointing at.
            e.preventDefault();
            choose(primary.id);
          }
        }}
      >
        <div className="modal-title">
          <span>{req.title}</span>
          <button className="modal-x" title="Dismiss" onClick={cancel}>×</button>
        </div>
        <div className="modal-body">
          {req.message && <p className="ask-message">{req.message}</p>}
          {req.kind === "text" && (
            <input
              ref={inputRef}
              className="ask-input"
              value={text}
              placeholder={req.placeholder}
              onChange={(e) => setText(e.target.value)}
            />
          )}
          {req.hint && <p className="scale-hint ask-hint">{req.hint}</p>}
          <div className="form-row ask-buttons">
            {req.choices.map((c) => (
              <button
                key={c.id}
                ref={c === focusChoice ? focusRef : undefined}
                className={`btn ${c.primary ? "primary" : ""} ${c.danger ? "danger" : ""}`}
                disabled={c.id === "ok" && !canConfirm}
                onClick={() => choose(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Content Editing panel — unlocks the page's *own* content.
 *
 * Everything else in this app edits the markup layer: a non-destructive
 * annotation sitting over a page that is never touched. These two toggles edit
 * the page itself — the text and vector geometry in the content stream, whether
 * it was authored by the CAD package, flattened by whoever sent the file, or
 * flattened here — and each edit rewrites the PDF's bytes.
 *
 * They are **modes, not tools**. A tool is picked and put down again; these stay
 * on until switched off and change what an ordinary click on the page means, so
 * they need somewhere that shows their state at a glance rather than a button in
 * the tool row. Both start off at every launch (see `appStore.contentTextEdit`).
 */
import React from "react";
import { useAppStore } from "../../store/appStore";
import { useDocStore } from "../../store/docStore";
import { Icon } from "../Toolbar";
import { Section } from "./Section";

/** A latching mode row: reads as pressed, not as selected. */
function ModeRow({
  on,
  onChange,
  icon,
  label,
  hint,
  detail,
  disabled,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  icon: string;
  label: string;
  hint: string;
  detail: string;
  disabled?: boolean;
}) {
  return (
    <button className={`ce-row ${on ? "on" : ""}`} aria-pressed={on} disabled={disabled} title={hint} onClick={() => onChange(!on)}>
      <span className="ce-row-icon">
        <Icon name={icon} />
      </span>
      <span className="ce-row-text">
        <span className="ce-row-label">{label}</span>
        <span className="ce-row-detail">{detail}</span>
      </span>
      <span className="ce-row-state">{on ? "On" : "Off"}</span>
    </button>
  );
}

export function ContentEditPanel() {
  const textOn = useAppStore((s) => s.contentTextEdit);
  const vectorOn = useAppStore((s) => s.contentVectorEdit);
  const setText = useAppStore((s) => s.setContentTextEdit);
  const setVector = useAppStore((s) => s.setContentVectorEdit);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));

  const armed = textOn || vectorOn;

  if (!doc) return <div className="panel-empty">No document open</div>;

  return (
    <>
      <Section id="content:edit" title="Edit Page Content">
        <ModeRow
          on={textOn}
          onChange={setText}
          icon="edit-text"
          label="Edit text"
          detail="Every line becomes a text box — click one and type"
          hint={
            "Turn the page's own text into text boxes.\n\n" +
            "Every line is outlined, lights up under the pointer and takes a caret on " +
            "one click — including text that was already flattened when the file " +
            "reached you. Editing rewrites the PDF; Ctrl+Z undoes it."
          }
        />
        <ModeRow
          on={vectorOn}
          onChange={setVector}
          icon="edit-vector"
          label="Edit vectors"
          detail="Click a line or shape to move, reshape or remove it"
          hint={
            "Move the page's own vector geometry — click to select, drag to move, " +
            "drag a node to reshape, Del to remove.\n\n" +
            "Editing rewrites the PDF; Ctrl+Z undoes it."
          }
        />

        {armed ? (
          <p className="ce-warn">
            Editing page content — a click on the page now changes the PDF itself, not the markup layer. Ctrl+Z undoes each
            change.
          </p>
        ) : (
          <p className="ce-help">
            Off by default: these change the file rather than the markups laid over it, so they are switched on deliberately
            and reset each time the app starts.
          </p>
        )}
      </Section>

      {armed && (
        <Section id="content:howto" title="How it works">
          <ul className="ce-tips">
            {vectorOn && <li>Click a line or shape to select it; drag it to move, or drag one of its square nodes to reshape.</li>}
            {textOn && (
              <li>
                Every line of the page's text is a text box: it outlines as you pass over it, one click puts the caret where
                you clicked, and you type. Enter or a click elsewhere saves, <b>Tab</b> saves and moves to the next line, Esc
                leaves the line as it was. Clearing a box and saving removes that text from the page.
              </li>
            )}
            {vectorOn && <li>Del removes the selected shape. Esc clears the selection.</li>}
            <li>
              A run drawn in a subset-embedded or composite font cannot take new characters, so an edit to it is redrawn in
              Helvetica — the status bar says so before you commit.
            </li>
            <li>Geometry that also clips other content is left alone; it cannot be deleted without releasing the clip.</li>
          </ul>
        </Section>
      )}
    </>
  );
}

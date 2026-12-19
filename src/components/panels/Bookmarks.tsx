import React, { useState } from "react";
import { useDocStore } from "../../store/docStore";
import type { BookmarkNode } from "../../types";
import { uid } from "../../core/id";
import { navigate } from "../Viewport";
import { askText } from "../../core/ask";

function Node({ node, depth, onNav, onDelete, onRename }: { node: BookmarkNode; depth: number; onNav: (p: number) => void; onDelete?: (id: string) => void; onRename?: (id: string, t: string) => void }) {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <div className="bookmark-row" style={{ paddingLeft: 8 + depth * 14 }}>
        {node.children.length > 0 ? (
          <button className="bm-toggle" onClick={() => setOpen(!open)}>{open ? "▾" : "▸"}</button>
        ) : (
          <span className="bm-toggle" />
        )}
        <button
          className="bm-title"
          title={node.page >= 0 ? `Page ${node.page + 1}` : "No destination"}
          onClick={() => node.page >= 0 && onNav(node.page)}
          onDoubleClick={async () => {
            if (!node.isPdfOutline && onRename) {
              const t = await askText({ title: "Rename bookmark", message: "New title:", initial: node.title, confirmLabel: "Rename" });
              if (t) onRename(node.id, t);
            }
          }}
        >
          {node.isPdfOutline ? "📑 " : "🔖 "}
          {node.title}
        </button>
        {!node.isPdfOutline && onDelete && (
          <button className="bm-del" title="Delete bookmark" onClick={() => onDelete(node.id)}>×</button>
        )}
      </div>
      {open && node.children.map((c) => <Node key={c.id} node={c} depth={depth + 1} onNav={onNav} onDelete={onDelete} onRename={onRename} />)}
    </div>
  );
}

export function Bookmarks() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const updateDoc = useDocStore((s) => s.updateDoc);
  const [filter, setFilter] = useState("");

  if (!doc) return <div className="panel-empty">No document open</div>;

  const removeNode = (nodes: BookmarkNode[], id: string): BookmarkNode[] =>
    nodes.filter((n) => n.id !== id).map((n) => ({ ...n, children: removeNode(n.children, id) }));
  const renameNode = (nodes: BookmarkNode[], id: string, t: string): BookmarkNode[] =>
    nodes.map((n) => (n.id === id ? { ...n, title: t } : { ...n, children: renameNode(n.children, id, t) }));
  const matches = (n: BookmarkNode): boolean => !filter || n.title.toLowerCase().includes(filter.toLowerCase()) || n.children.some(matches);

  const addBookmark = async () => {
    const title = await askText({
      title: "New bookmark",
      message: "Title for the bookmark:",
      initial: `Page ${doc.currentPage + 1}`,
      confirmLabel: "Add",
    });
    if (!title) return;
    const bm: BookmarkNode = { id: uid(), title, page: doc.currentPage, children: [] };
    updateDoc(doc.id, { bookmarks: [...doc.bookmarks, bm], dirty: true });
  };

  return (
    <div className="bookmarks">
      <div className="panel-toolbar">
        <input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button className="mini-btn" title="Add bookmark at current page" onClick={() => void addBookmark()}>+ Add</button>
      </div>
      {doc.bookmarks.length === 0 && <div className="panel-empty">No bookmarks. Add one with "+ Add".</div>}
      {doc.bookmarks.filter(matches).map((n) => (
        <Node
          key={n.id}
          node={n}
          depth={0}
          onNav={(p) => navigate(p)}
          onDelete={(id) => updateDoc(doc.id, { bookmarks: removeNode(doc.bookmarks, id), dirty: true })}
          onRename={(id, t) => updateDoc(doc.id, { bookmarks: renameNode(doc.bookmarks, id, t), dirty: true })}
        />
      ))}
    </div>
  );
}

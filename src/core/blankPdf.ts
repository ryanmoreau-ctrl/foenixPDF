/**
 * Minimal blank-PDF generator (browser/dev fallback when the Tauri backend
 * is not available). Produces a valid PDF 1.7 file with N empty pages.
 */

function fmt(n: number): string {
  // MediaBox numbers: at most 2 decimals, no trailing zeros
  return String(Math.round(n * 100) / 100);
}

export function blankPdf(widthPt: number, heightPt: number, pages: number): ArrayBuffer {
  const n = Math.max(1, Math.floor(pages));
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let len = 0;
  const push = (s: string) => {
    const b = enc.encode(s);
    chunks.push(b);
    len += b.length;
  };

  const totalObjs = 2 + n * 2; // catalog, pages tree, then (page, content) per page
  const offsets: number[] = new Array(totalObjs + 1).fill(0);
  const beginObj = (id: number) => {
    offsets[id] = len;
    push(`${id} 0 obj\n`);
  };

  push("%PDF-1.7\n% foenixPDF\n");

  beginObj(1);
  push("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  beginObj(2);
  const kids = Array.from({ length: n }, (_, i) => `${3 + i * 2} 0 R`).join(" ");
  push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>\nendobj\n`);

  for (let i = 0; i < n; i++) {
    beginObj(3 + i * 2);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(widthPt)} ${fmt(heightPt)}] /Resources << >> /Contents ${4 + i * 2} 0 R >>\nendobj\n`);
    beginObj(4 + i * 2);
    push("<< /Length 0 >>\nstream\n\nendstream\nendobj\n");
  }

  const xrefPos = len;
  push(`xref\n0 ${totalObjs + 1}\n`);
  push("0000000000 65535 f \n");
  for (let i = 1; i <= totalObjs; i++) {
    push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out.buffer;
}

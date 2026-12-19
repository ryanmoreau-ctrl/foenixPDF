//! Markdown and plain text as a printable HTML page, for `convert.rs` to hand
//! to a browser engine.
//!
//! The aim is a PDF that looks like clean Markdown export. clean Markdown is a browser
//! (Electron) printing HTML under its stock GitHub theme, so this does the same:
//! the document is parsed with clean Markdown dialect switched on (GFM tables, task
//! lists, strikethrough, footnotes, `~sub~`, `^sup^`, `$math$`, YAML front
//! matter, which is hidden), fenced code is syntax-highlighted here with
//! syntect's GitHub colours, and the page is styled by [`CSS`], modelled on
//! clean Markdown `github.css` and adjusted for paper. Relative image paths resolve
//! against the source file's folder through `<base href>`.
//!
//! Not reproduced: maths is shown as TeX source in a code face (clean Markdown runs
//! MathJax, which would need a bundled JS engine and network or ~1MB of fonts),
//! Mermaid/flowchart blocks are shown as code, and `[TOC]` and `==highlight==`
//! are left as typed.

use std::path::Path;
use std::sync::OnceLock;

use pulldown_cmark::{html, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use syntect::easy::HighlightLines;
use syntect::highlighting::{Theme, ThemeSet};
use syntect::html::{styled_line_to_highlighted_html, IncludeBackground};
use syntect::parsing::SyntaxSet;
use syntect::util::LinesWithEndings;

/// A Markdown document as a complete HTML page.
pub fn markdown_page(source: &str, title: &str, base_dir: Option<&Path>) -> String {
    let body = markdown_body(source);
    let title = first_heading(source).unwrap_or_else(|| title.to_string());
    page(&title, &body, base_dir)
}

/// A plain-text file as a page: kept exactly as typed, wrapped to the paper.
pub fn text_page(source: &str, title: &str) -> String {
    let body = format!("<pre class=\"plain\">{}</pre>", escape(source));
    page(title, &body, None)
}

/// Decode a text file: UTF-8 (BOM or not), or UTF-16 with a BOM, which is what
/// Notepad writes as "Unicode". Anything else is read as UTF-8, lossily.
pub fn decode_text(bytes: &[u8]) -> String {
    let utf16 = |le: bool| {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
            .collect();
        String::from_utf16_lossy(&units)
    };
    match bytes {
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        [0xFF, 0xFE, ..] => utf16(true),
        [0xFE, 0xFF, ..] => utf16(false),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_HEADING_ATTRIBUTES
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM
        | Options::ENABLE_DEFINITION_LIST
        | Options::ENABLE_SUPERSCRIPT
        | Options::ENABLE_SUBSCRIPT
}

fn markdown_body(source: &str) -> String {
    let mut events: Vec<Event> = Vec::new();
    let mut code: Option<(String, String)> = None; // (language, text)
    let mut in_meta = false;
    // Consecutive text, joined: the parser splits a run like `H~2~O` at the
    // delimiters, and `inline_extras` needs to see it whole.
    let mut text = String::new();
    for ev in Parser::new_ext(source, options()) {
        if (!matches!(ev, Event::Text(_)) || code.is_some() || in_meta) && !text.is_empty() {
            events.extend(inline_extras(&std::mem::take(&mut text)));
        }
        match ev {
            // Front matter is the document's settings, not its content; clean Markdown hides it.
            Event::Start(Tag::MetadataBlock(_)) => in_meta = true,
            Event::End(TagEnd::MetadataBlock(_)) => in_meta = false,
            _ if in_meta => {}
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(l) => l.split_whitespace().next().unwrap_or("").to_string(),
                    CodeBlockKind::Indented => String::new(),
                };
                code = Some((lang, String::new()));
            }
            Event::Text(t) if code.is_some() => code.as_mut().unwrap().1.push_str(&t),
            Event::Text(t) => text.push_str(&t),
            Event::End(TagEnd::CodeBlock) => {
                let (lang, text) = code.take().unwrap_or_default();
                events.push(Event::Html(code_block(&lang, &text).into()));
            }
            Event::InlineMath(m) => {
                events.push(Event::Html(format!("<code class=\"math\">{}</code>", escape(&m)).into()))
            }
            Event::DisplayMath(m) => {
                events.push(Event::Html(format!("<pre class=\"math\">{}</pre>", escape(m.trim())).into()))
            }
            other => events.push(other),
        }
    }
    if !text.is_empty() {
        events.extend(inline_extras(&text));
    }
    let mut out = String::new();
    html::push_html(&mut out, events.into_iter());
    out
}

/// clean Markdown inline extensions the parser does not cover: `==highlight==`, and
/// `~sub~` / `^sup^` *inside* a word (`H~2~O`, `x^2^`) — pulldown-cmark only
/// takes those between word boundaries. Sub- and superscript may not contain
/// a space, as in clean Markdown; `~~` is strikethrough and already parsed.
fn inline_extras(text: &str) -> Vec<Event<'static>> {
    let mut out = Vec::new();
    let mut plain = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let found = match chars[i] {
            '=' if chars.get(i + 1) == Some(&'=') => close(&chars, i + 2, "==", true).map(|e| (e, 2, "mark")),
            '~' if chars.get(i + 1) != Some(&'~') => close(&chars, i + 1, "~", false).map(|e| (e, 1, "sub")),
            '^' => close(&chars, i + 1, "^", false).map(|e| (e, 1, "sup")),
            _ => None,
        };
        match found {
            Some((end, w, tag)) => {
                if !plain.is_empty() {
                    out.push(Event::Text(std::mem::take(&mut plain).into()));
                }
                let inner: String = chars[i + w..end].iter().collect();
                out.push(Event::InlineHtml(format!("<{tag}>").into()));
                out.push(Event::Text(inner.into()));
                out.push(Event::InlineHtml(format!("</{tag}>").into()));
                i = end + w;
            }
            None => {
                plain.push(chars[i]);
                i += 1;
            }
        }
    }
    if !plain.is_empty() {
        out.push(Event::Text(plain.into()));
    }
    out
}

/// Where `delim` closes a span opened just before `from`: not empty, not
/// padded with spaces, and — unless `spaces` — without any.
fn close(chars: &[char], from: usize, delim: &str, spaces: bool) -> Option<usize> {
    let d: Vec<char> = delim.chars().collect();
    if chars.get(from).map_or(true, |c| c.is_whitespace()) {
        return None;
    }
    let mut j = from + 1;
    while j + d.len() <= chars.len() {
        if chars[j..j + d.len()] == d[..] {
            // `~` must not be the first of a `~~`.
            let doubled = d.len() == 1 && chars.get(j + 1) == Some(&d[0]);
            if !doubled && !chars[j - 1].is_whitespace() {
                return Some(j);
            }
        }
        if !spaces && chars[j].is_whitespace() {
            return None;
        }
        j += 1;
    }
    None
}

fn syntaxes() -> &'static SyntaxSet {
    static S: OnceLock<SyntaxSet> = OnceLock::new();
    S.get_or_init(SyntaxSet::load_defaults_newlines)
}

fn theme() -> &'static Theme {
    static T: OnceLock<Theme> = OnceLock::new();
    T.get_or_init(|| {
        let mut set = ThemeSet::load_defaults();
        set.themes.remove("InspiredGitHub").expect("syntect ships InspiredGitHub")
    })
}

/// Common fence names syntect's bundled grammars do not answer to by name.
fn grammar_alias(lang: &str) -> &str {
    match lang {
        "ts" | "typescript" | "tsx" | "jsx" => "js",
        "sh" | "shell" | "zsh" | "console" => "bash",
        "yml" => "yaml",
        "toml" | "ini" | "conf" => "ini",
        "c++" => "cpp",
        "cs" | "csharp" | "c#" => "cs",
        "py" | "python3" => "python",
        "rs" => "rust",
        "md" => "markdown",
        "html" | "xml" | "svg" | "vue" => "html",
        "jsonc" | "json5" => "json",
        other => other,
    }
}

fn code_block(lang: &str, text: &str) -> String {
    let lower = lang.to_ascii_lowercase();
    let ss = syntaxes();
    let syntax = (!lower.is_empty())
        .then(|| ss.find_syntax_by_token(grammar_alias(&lower)).or_else(|| ss.find_syntax_by_token(&lower)))
        .flatten();
    let class = if lower.is_empty() { String::new() } else { format!(" class=\"lang-{}\"", escape(&lower)) };
    let Some(syntax) = syntax else {
        return format!("<pre><code{class}>{}</code></pre>\n", escape(text));
    };
    let mut h = HighlightLines::new(syntax, theme());
    let mut out = format!("<pre><code{class}>");
    for line in LinesWithEndings::from(text) {
        match h
            .highlight_line(line, ss)
            .ok()
            .and_then(|ranges| styled_line_to_highlighted_html(&ranges, IncludeBackground::No).ok())
        {
            Some(html) => out.push_str(&html),
            None => out.push_str(&escape(line)),
        }
    }
    out.push_str("</code></pre>\n");
    out
}

/// The first `# Heading`, as the PDF's title (what a browser puts in `/Title`).
fn first_heading(source: &str) -> Option<String> {
    let mut in_h1 = false;
    let mut title = String::new();
    for ev in Parser::new_ext(source, options()) {
        match ev {
            Event::Start(Tag::Heading { level: pulldown_cmark::HeadingLevel::H1, .. }) => in_h1 = true,
            Event::End(TagEnd::Heading(_)) if in_h1 => break,
            Event::Text(t) | Event::Code(t) if in_h1 => title.push_str(&t),
            _ => {}
        }
    }
    let t = title.trim();
    (!t.is_empty()).then(|| t.to_string())
}

fn page(title: &str, body: &str, base_dir: Option<&Path>) -> String {
    let base = base_dir
        .map(|d| {
            let mut url = crate::convert::file_url(d);
            if !url.ends_with('/') {
                url.push('/');
            }
            format!("<base href=\"{}\">", escape(&url))
        })
        .unwrap_or_default();
    format!(
        "<!doctype html>\n<html><head><meta charset=\"utf-8\">{base}<title>{}</title>\n<style>{CSS}</style>\n</head>\n\
         <body><article class=\"markdown-body\">\n{body}\n</article></body></html>\n",
        escape(title)
    )
}

pub fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

/// clean Markdown GitHub theme, for paper: A4 with clean Markdown export margins, and the
/// things a page break must not split (a heading from its paragraph, a table
/// row, an image) kept together.
const CSS: &str = r#"
@page { size: A4; margin: 18mm 18mm 20mm; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  margin: 0; color: #333; background: #fff;
  font-family: "Open Sans", "Clear Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue",
    Helvetica, Arial, "Noto Sans", sans-serif, "Apple Color Emoji", "Segoe UI Emoji";
  font-size: 15px; line-height: 1.6; word-wrap: break-word;
}
.markdown-body > *:first-child { margin-top: 0 !important; }
p, blockquote, ul, ol, dl, table, pre { margin: 0.8em 0; }
h1, h2, h3, h4, h5, h6 {
  position: relative; margin-top: 1.2em; margin-bottom: 0.6em; font-weight: bold; line-height: 1.4;
  break-after: avoid; page-break-after: avoid;
}
h1 { font-size: 2.25em; line-height: 1.2; border-bottom: 1px solid #eee; padding-bottom: 0.3em; }
h2 { font-size: 1.75em; line-height: 1.225; border-bottom: 1px solid #eee; padding-bottom: 0.3em; }
h3 { font-size: 1.5em; line-height: 1.43; }
h4 { font-size: 1.25em; }
h5 { font-size: 1em; }
h6 { font-size: 1em; color: #777; }
a { color: #4183c4; text-decoration: none; }
strong { font-weight: bold; }
ul, ol { padding-left: 30px; }
li > ul, li > ol { margin: 0; }
li p { margin: 0.3em 0; }
li.task-list-item, ul:has(> li > input[type=checkbox]) > li { list-style-type: none; }
li > input[type=checkbox] { margin: 0 0.4em 0.2em -1.4em; vertical-align: middle; }
blockquote { border-left: 4px solid #dfe2e5; padding: 0 15px; color: #777; margin-left: 0; }
blockquote > :first-child { margin-top: 0; }
blockquote > :last-child { margin-bottom: 0; }
hr { height: 2px; padding: 0; margin: 16px 0; background-color: #e7e7e7; border: 0; overflow: hidden; }
table { padding: 0; word-break: initial; border-collapse: collapse; }
table tr { border: 1px solid #dfe2e5; margin: 0; padding: 0; break-inside: avoid; page-break-inside: avoid; }
table tr:nth-child(2n), thead { background-color: #f8f8f8; }
table th { font-weight: bold; border: 1px solid #dfe2e5; border-bottom: 0; margin: 0; padding: 6px 13px; }
table td { border: 1px solid #dfe2e5; margin: 0; padding: 6px 13px; }
table th:first-child, table td:first-child { margin-top: 0; }
table th:last-child, table td:last-child { margin-bottom: 0; }
code, tt, pre, kbd {
  font-family: "SFMono-Regular", Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", Courier, monospace;
}
code, tt {
  border: 1px solid #e7eaed; background-color: #f8f8f8; border-radius: 3px;
  padding: 0 2px; font-size: 0.9em;
}
pre {
  background-color: #f8f8f8; border: 1px solid #e7eaed; border-radius: 3px;
  padding: 8px 12px; font-size: 0.9em; line-height: 1.45;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
pre code { border: 0; background: none; padding: 0; font-size: 1em; }
pre.plain {
  background: none; border: 0; padding: 0; margin: 0; font-size: 10.5pt; line-height: 1.4; color: #222;
}
pre.math, code.math { color: #555; }
kbd {
  margin: 0 0.1em; padding: 0.1em 0.6em; font-size: 0.8em; color: #242729; background: #fff;
  border: 1px solid #adb3b9; border-radius: 3px; box-shadow: 0 1px 0 rgba(12,13,14,0.2), 0 0 0 2px #fff inset;
}
img { max-width: 100%; break-inside: avoid; page-break-inside: avoid; }
mark { background: #ff0; color: #000; }
del { color: #777; }
sup, sub { line-height: 0; }
dt { font-weight: bold; }
dd { margin-left: 2em; }
.footnote-definition { font-size: 0.9em; color: #555; margin: 0.4em 0; }
.footnote-definition p { display: inline; }
.footnote-definition-label { vertical-align: super; font-size: 0.75em; margin-right: 0.3em; }
.markdown-alert, blockquote.markdown-alert-note { border-left-color: #0969da; }
blockquote.markdown-alert-tip { border-left-color: #1a7f37; }
blockquote.markdown-alert-important { border-left-color: #8250df; }
blockquote.markdown-alert-warning { border-left-color: #9a6700; }
blockquote.markdown-alert-caution { border-left-color: #cf222e; }
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_renders_gfm_dialect() {
        let md = "---\ntitle: frontmattervalue\n---\n# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\n~~gone~~ H~2~O x^2^ ==hi there==\n\n```rust\nfn main() {}\n```\n";
        let page = markdown_page(md, "file", None);
        assert!(page.contains("<title>Title</title>"));
        assert!(page.contains("<table>"));
        assert!(page.contains("checkbox"));
        assert!(page.contains("<del>gone</del>"));
        assert!(page.contains("<sub>2</sub>"));
        assert!(page.contains("<sup>2</sup>"));
        assert!(page.contains("<mark>hi there</mark>"));
        assert!(page.contains("style=\"color:"), "code is highlighted");
        assert!(!page.contains("frontmattervalue"), "front matter is not shown");
    }

    #[test]
    fn utf16_text_is_decoded() {
        assert_eq!(decode_text(&[0xFF, 0xFE, b'h', 0, b'i', 0]), "hi");
        assert_eq!(decode_text(&[0xEF, 0xBB, 0xBF, b'h']), "h");
    }
}

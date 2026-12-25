// Core .docx logic: find bullet paragraphs, then rewrite them in place.
// Runs in the browser (uses the page's JSZip and DOM) and in Node (for tests).
(function (root) {
"use strict";
const isBrowser = typeof window !== "undefined";
const JSZip = isBrowser ? root.JSZip : require("jszip");
const { DOMParser, XMLSerializer } = isBrowser ? root : require("@xmldom/xmldom");
const XML_NS = "http://www.w3.org/XML/1998/namespace";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const FAKE_BULLET = /^\s*([•▪◦‣●○■□➢►✓\-–*·])(\s*)/;

function children(node, name) {
  const out = [];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 1 && c.nodeName === name) out.push(c);
  }
  return out;
}
function child(node, name) {
  return children(node, name)[0] || null;
}
function hasAncestor(node, names) {
  for (let p = node.parentNode; p; p = p.parentNode) {
    if (names.includes(p.nodeName)) return true;
  }
  return false;
}

// Style ids whose definition (or a parent style) carries list numbering.
function listStyleIds(stylesXml) {
  const ids = new Set();
  if (!stylesXml) return ids;
  const doc = new DOMParser().parseFromString(stylesXml, "text/xml");
  const styles = Array.from(doc.getElementsByTagName("w:style"));
  const byId = {};
  for (const s of styles) byId[s.getAttribute("w:styleId")] = s;
  const isList = (id, seen = new Set()) => {
    const s = byId[id];
    if (!s || seen.has(id)) return false;
    seen.add(id);
    const pPr = child(s, "w:pPr");
    if (pPr && child(pPr, "w:numPr")) return true;
    const based = child(s, "w:basedOn");
    return based ? isList(based.getAttribute("w:val"), seen) : false;
  };
  for (const id of Object.keys(byId)) if (isList(id)) ids.add(id);
  return ids;
}

// The paragraph's visible text as pieces, in order: each w:t (its text), w:tab ("\t") and w:br (" ").
// Deleted text (tracked changes), paragraph properties and pictures/text boxes are skipped.
const SKIP = new Set(["w:pPr", "w:rPr", "w:del", "w:drawing", "w:pict", "w:object", "mc:AlternateContent"]);
function segments(p) {
  const out = [];
  const walk = (n) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1 || SKIP.has(c.nodeName)) continue;
      if (c.nodeName === "w:t") out.push({ node: c, kind: "t", text: c.textContent });
      else if (c.nodeName === "w:tab") out.push({ node: c, kind: "tab", text: "\t" });
      else if (c.nodeName === "w:br") out.push({ node: c, kind: "br", text: " " });
      else walk(c);
    }
  };
  walk(p);
  let pos = 0;
  for (const s of out) { s.start = pos; pos += s.text.length; s.end = pos; }
  return out;
}
const paraText = (p) => segments(p).map((s) => s.text).join("");
// The bullet's text as the app shows it: no typed bullet character, no surrounding spaces.
const bulletText = (p) => paraText(p).trim().replace(FAKE_BULLET, "").trim();
const norm = (t) => (t || "").replace(/\s+/g, " ").trim();
const runOf = (node) => { let n = node; while (n && n.nodeName !== "w:r") n = n.parentNode; return n; };

function bulletKind(p, listIds) {
  const pPr = child(p, "w:pPr");
  if (pPr) {
    const numPr = child(pPr, "w:numPr");
    if (numPr) {
      const numId = child(numPr, "w:numId");
      // numId 0 means "numbering explicitly turned off", even if the style has it
      const off = numId && numId.getAttribute("w:val") === "0";
      if (!off) return "list";
    } else {
      const style = child(pPr, "w:pStyle");
      // Headings often carry outline numbering in their style; those are not bullets.
      const sid = style && style.getAttribute("w:val");
      if (sid && listIds.has(sid) && !/^heading|title/i.test(sid)) return "list";
    }
  }
  if (FAKE_BULLET.test(paraText(p))) return "fake";
  return null;
}

async function load(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file("word/document.xml").async("string");
  const stylesFile = zip.file("word/styles.xml");
  const stylesXml = stylesFile ? await stylesFile.async("string") : null;
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  // Body paragraphs in document order, skipping text boxes and nested paragraphs.
  const paras = Array.from(doc.getElementsByTagName("w:p")).filter(
    (p) => !hasAncestor(p, ["w:txbxContent", "w:p", "mc:Fallback"])
  );
  return { zip, doc, paras, listIds: listStyleIds(stylesXml) };
}

// Returns groups of consecutive bullets, each labeled by the lines above it.
async function parse(buffer) {
  const { paras, listIds } = await load(buffer);
  const groups = [];
  let current = null;
  let recentLines = [];
  paras.forEach((p, i) => {
    const text = paraText(p).trim();
    const kind = bulletKind(p, listIds);
    if (kind && text) {
      if (!current) {
        current = { label: recentLines.slice(-2).join(" | ") || "Untitled", bullets: [] };
        groups.push(current);
        recentLines = [];
      }
      current.bullets.push({ index: i, kind, text: bulletText(p) });
    } else if (text) {
      current = null;
      recentLines.push(text.replace(/\s+/g, " "));
      if (recentLines.length > 2) recentLines.shift();
    }
    // Blank lines don't break a group.
  });
  return { paragraphCount: paras.length, groups };
}

// Change a bullet paragraph's text, touching as little as possible. Characters the old and new text share keep
// their runs, so a bold lead-in, a link, fonts and a typed bullet character stay as they were. The changed part
// goes into the run where the change starts, or, when the whole text is replaced, into the run that held most of
// the old text. Paragraph properties (spacing, indents, tabs, numbering) are never touched.
function editParagraph(doc, p, text) {
  const segs = segments(p);
  const old = segs.map((s) => s.text).join("");
  // Protected ends: leading spaces and a typed bullet ("•" plus its gap) before the text, spaces after it.
  let lead = old.length - old.trimStart().length;
  const fm = old.slice(lead).match(FAKE_BULLET);
  if (fm) {
    const rest = old.slice(lead + fm[0].length);
    lead += fm[0].length + (rest.length - rest.trimStart().length);
  }
  let trail = old.length - old.trimEnd().length;
  if (lead + trail > old.length) trail = old.length - lead;
  const bodyEnd = old.length - trail;
  const target = old.slice(0, lead) + text + old.slice(bodyEnd);
  if (target === old) return;

  // The one changed stretch: old[from, to) becomes ins.
  let a = 0;
  while (a < old.length && a < target.length && old[a] === target[a]) a++;
  let s = 0;
  while (s < old.length - a && s < target.length - a && old[old.length - 1 - s] === target[target.length - 1 - s]) s++;
  const from = a, to = old.length - s, ins = target.slice(a, target.length - s);
  const whole = from <= lead && to >= bodyEnd;

  // Which w:t gets the new characters.
  const texts = segs.filter((g) => g.kind === "t");
  let host = null;
  if (whole) {
    const chars = new Map();
    for (const g of texts) {
      const n = Math.min(g.end, bodyEnd) - Math.max(g.start, lead);
      if (n > 0) { const r = runOf(g.node); chars.set(r, (chars.get(r) || 0) + n); }
    }
    let best = null, most = 0;
    for (const [r, n] of chars) if (n > most) { most = n; best = r; }
    host = texts.find((g) => runOf(g.node) === best && g.end > lead && g.start < bodyEnd) || null;
  } else if (from < to) {
    host = texts.find((g) => g.start < to && g.end > from) || null;
  }
  if (!host) {
    // Pure insertion: join the text just before it, unless that is the typed bullet; else the text just after.
    host = (from > lead && texts.find((g) => g.start < from && g.end >= from)) ||
      texts.find((g) => g.start >= from && g.start < Math.max(bodyEnd, from + 1)) || null;
  }

  const clamp = (x, len) => Math.min(Math.max(x, 0), len);
  for (const g of segs) {
    const cut0 = clamp(from - g.start, g.text.length), cut1 = clamp(to - g.start, g.text.length);
    if (g === host) writeText(doc, g.node, g.text.slice(0, cut0), ins, g.text.slice(cut1));
    else if (g.start < to && g.end > from) {
      if (g.kind === "t") setNodeText(g.node, g.text.slice(0, cut0) + g.text.slice(cut1));
      else g.node.parentNode.removeChild(g.node);
    }
  }
  if (!host && ins) {
    // No text to join (an empty bullet): add a run, formatted like the paragraph's first run.
    const first = p.getElementsByTagName("w:r")[0];
    const rPr = first && child(first, "w:rPr");
    const run = doc.createElementNS(W, "w:r");
    if (rPr) run.appendChild(rPr.cloneNode(true));
    const t = doc.createElementNS(W, "w:t");
    run.appendChild(t);
    p.appendChild(run);
    writeText(doc, t, "", ins, "");
  }
  tidy(p);
}

function setNodeText(node, text) {
  while (node.firstChild) node.removeChild(node.firstChild);
  node.appendChild(node.ownerDocument.createTextNode(text));
  node.setAttributeNS(XML_NS, "xml:space", "preserve");
}
// Put before + ins + after in a w:t. Tabs in ins become w:tab elements in the same run.
function writeText(doc, node, before, ins, after) {
  const parts = ins.split("\t");
  setNodeText(node, before + parts[0] + (parts.length === 1 ? after : ""));
  let at = node;
  for (let i = 1; i < parts.length; i++) {
    const tab = doc.createElementNS(W, "w:tab");
    at.parentNode.insertBefore(tab, at.nextSibling);
    const t = doc.createElementNS(W, "w:t");
    tab.parentNode.insertBefore(t, tab.nextSibling);
    setNodeText(t, parts[i] + (i === parts.length - 1 ? after : ""));
    at = t;
  }
}
// Remove what an edit emptied: blank w:t, runs left with only formatting, links left with no runs.
function tidy(p) {
  for (const t of Array.from(p.getElementsByTagName("w:t"))) if (!t.textContent) t.parentNode.removeChild(t);
  for (const r of Array.from(p.getElementsByTagName("w:r"))) {
    let content = false;
    for (let c = r.firstChild; c; c = c.nextSibling) if (c.nodeType === 1 && c.nodeName !== "w:rPr") content = true;
    if (!content) r.parentNode.removeChild(r);
  }
  for (const h of Array.from(p.getElementsByTagName("w:hyperlink"))) {
    if (!h.getElementsByTagName("w:r").length) h.parentNode.removeChild(h);
  }
}
function clearParagraph(p) {
  const pPr = child(p, "w:pPr");
  for (let c = p.firstChild; c; ) { const next = c.nextSibling; if (c !== pPr) p.removeChild(c); c = next; }
}

// Share of two texts that is identical at the start and the end, 0 to 1.
function similarity(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return (i + j) / Math.max(a.length, b.length, 1);
}
// For each new bullet, the original paragraph to build it from: the one with the same text if there is one (so a
// moved bullet keeps its own formatting), else the most similar unused one (an edited bullet), else one formatted
// like most bullets in the group (new text).
function pickSources(originals, texts) {
  const old = originals.map((p) => norm(bulletText(p)));
  const looks = originals.map(mainLook);
  const usual = mostCommon(looks);
  const used = new Set();
  const found = texts.map((t) => {
    const j = old.findIndex((o, k) => !used.has(k) && o === norm(t));
    if (j < 0) return null;
    used.add(j);
    return { j, edit: false };
  });
  return found.map((f, i) => {
    if (f) return f;
    const t = norm(texts[i]);
    let best = -1, score = 0.4;
    old.forEach((o, k) => {
      if (used.has(k)) return;
      const sc = similarity(o, t);
      if (sc > score) { score = sc; best = k; }
    });
    if (best >= 0) { used.add(best); return { j: best, edit: true }; }
    // New text: start from the paragraph in that slot if it looks like most bullets here, else one that does.
    const slot = Math.min(i, originals.length - 1);
    return { j: looks[slot] === usual ? slot : looks.indexOf(usual), edit: true };
  });
}
// A key for how a paragraph's text looks: the formatting of the run holding most of its text.
function mainLook(p) {
  const chars = new Map();
  for (const g of segments(p)) {
    if (g.kind !== "t" || !g.text.trim()) continue;
    const r = runOf(g.node);
    chars.set(r, (chars.get(r) || 0) + g.text.length);
  }
  let best = null, most = 0;
  for (const [r, n] of chars) if (n > most) { most = n; best = r; }
  const rPr = best && child(best, "w:rPr");
  return rPr ? new XMLSerializer().serializeToString(rPr) : "";
}
function mostCommon(list) {
  const n = new Map();
  for (const x of list) n.set(x, (n.get(x) || 0) + 1);
  let best = list[0], most = 0;
  for (const [x, c] of n) if (c > most) { most = c; best = x; }
  return best;
}

function stripIds(p) {
  for (const el of [p, ...Array.from(p.getElementsByTagName("*"))]) {
    if (el.removeAttribute) {
      el.removeAttribute("w14:paraId");
      el.removeAttribute("w14:textId");
    }
  }
}

// plan: [{ indices: [paragraph indexes of the original group], texts: [new bullets in order] }]
// Each group's paragraphs are replaced by copies of its original paragraphs (see pickSources), edited only where
// the text changed. Unchanged bullets come out exactly as they went in.
async function rebuild(buffer, plan) {
  const { zip, doc, paras } = await load(buffer);
  for (const g of plan) {
    const originals = g.indices.map((i) => paras[i]).filter(Boolean);
    if (!originals.length) continue;
    const texts = g.texts.map((t) => (t || "").trim()).filter(Boolean);
    const uses = originals.map(() => 0);
    const out = pickSources(originals, texts).map(({ j, edit }, i) => {
      const node = originals[j].cloneNode(true);
      if (uses[j]++) stripIds(node);   // a second copy of one paragraph can't share its ids
      if (edit) editParagraph(doc, node, texts[i]);
      return node;
    });
    // Same places as before; extra bullets go after the last one.
    let prev = null;
    out.forEach((node, i) => {
      if (i < originals.length) originals[i].parentNode.replaceChild(node, originals[i]);
      else prev.parentNode.insertBefore(node, prev.nextSibling);
      prev = node;
    });
    // Fewer bullets: remove the leftovers (a table cell must keep one paragraph).
    for (let i = out.length; i < originals.length; i++) {
      const p = originals[i], parent = p.parentNode;
      if (parent.nodeName === "w:tc" && children(parent, "w:p").length === 1) clearParagraph(p);
      else parent.removeChild(p);
    }
  }
  let xml = new XMLSerializer().serializeToString(doc);
  // Browsers drop the XML declaration when serializing; Word expects it.
  if (!xml.startsWith("<?xml")) xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + xml;
  zip.file("word/document.xml", xml);
  return zip.generateAsync({
    type: "uint8array", compression: "DEFLATE",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}

// ---------- Preview copy ----------
// docx-preview differs from Word on tabs: a tab character typed inside the text (w:t) is drawn as a plain
// browser tab, and right-aligned tab stops aren't reliably honored. This makes a copy for the preview only
// (the saved file is never touched):
// - every tab character inside w:t becomes a w:tab element, so docx-preview treats it as a tab
// - each paragraph with a right tab stop gets a bookmark named rtab_<position in twips>_<n> at its start;
//   docx-preview draws a bookmark as <span id="...">, and the page then pushes the text after the
//   paragraph's last tab to that position (alignRightTabs in index.html).
const PREVIEW_PARTS = /^word\/(document|header\d*|footer\d*)\.xml$/;
// Tab stops defined by each paragraph style, with the style it's based on.
function styleTabs(stylesXml) {
  const map = {};
  if (!stylesXml) return map;
  const doc = new DOMParser().parseFromString(stylesXml, "text/xml");
  for (const s of Array.from(doc.getElementsByTagName("w:style"))) {
    const pPr = child(s, "w:pPr");
    const tabs = pPr && child(pPr, "w:tabs");
    const based = child(s, "w:basedOn");
    map[s.getAttribute("w:styleId")] = { tabs: tabs ? children(tabs, "w:tab") : [], basedOn: based && based.getAttribute("w:val") };
  }
  return map;
}
// Position (twips) of the paragraph's rightmost right-aligned tab stop, or 0. Style tab stops apply first, then
// the paragraph's own; w:val="clear" removes a stop inherited from the style.
function rightTabPos(p, styles) {
  const stops = new Map();
  const apply = (tabs) => tabs.forEach((t) => {
    const pos = +t.getAttribute("w:pos"), val = t.getAttribute("w:val");
    if (val === "clear") stops.delete(pos); else stops.set(pos, val);
  });
  const pPr = child(p, "w:pPr");
  const chain = [];
  const ps = pPr && child(pPr, "w:pStyle");
  for (let id = ps && ps.getAttribute("w:val"), seen = 0; id && styles[id] && seen < 20; id = styles[id].basedOn, seen++) chain.unshift(styles[id]);
  chain.forEach((s) => apply(s.tabs));
  const own = pPr && child(pPr, "w:tabs");
  if (own) apply(children(own, "w:tab"));
  let best = 0;
  for (const [pos, val] of stops) if ((val === "right" || val === "end") && pos > best) best = pos;
  return best;
}
// Split each w:t holding tab characters into w:t / w:tab / w:t ... in the same run.
function tabsToElements(doc, p) {
  for (const t of Array.from(p.getElementsByTagName("w:t"))) {
    const text = t.textContent;
    if (!text.includes("\t")) continue;
    const parts = text.split("\t");
    setNodeText(t, parts[0]);
    let at = t;
    for (let i = 1; i < parts.length; i++) {
      const tab = doc.createElementNS(W, "w:tab");
      at.parentNode.insertBefore(tab, at.nextSibling);
      at = tab;
      if (parts[i]) {
        const nt = doc.createElementNS(W, "w:t");
        at.parentNode.insertBefore(nt, at.nextSibling);
        setNodeText(nt, parts[i]);
        at = nt;
      }
    }
    if (!parts[0]) t.parentNode.removeChild(t);
  }
}
async function forPreview(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const stylesFile = zip.file("word/styles.xml");
  const styles = styleTabs(stylesFile ? await stylesFile.async("string") : null);
  let n = 0;
  for (const name of Object.keys(zip.files).filter((f) => PREVIEW_PARTS.test(f))) {
    const doc = new DOMParser().parseFromString(await zip.file(name).async("string"), "text/xml");
    for (const p of Array.from(doc.getElementsByTagName("w:p"))) {
      tabsToElements(doc, p);
      const pos = rightTabPos(p, styles);
      if (!pos) continue;
      const mark = doc.createElementNS(W, "w:bookmarkStart");
      mark.setAttributeNS(W, "w:id", String(900000 + n));
      mark.setAttributeNS(W, "w:name", `rtab_${pos}_${n++}`);
      const pPr = child(p, "w:pPr");
      p.insertBefore(mark, pPr ? pPr.nextSibling : p.firstChild);
    }
    let xml = new XMLSerializer().serializeToString(doc);
    if (!xml.startsWith("<?xml")) xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + xml;
    zip.file(name, xml);
  }
  return zip.generateAsync({ type: "uint8array" });
}

const api = { parse, rebuild, forPreview };
if (isBrowser) root.BulletDocx = api;
else module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

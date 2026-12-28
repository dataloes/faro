"use strict";
// Markdown as a page to read. Submissions are untrusted: every node is made here and gets its words as text, never as
// HTML; a link goes only to http(s), and nothing is loaded from anywhere (a picture is named, not fetched).
// shortcut: the Markdown people write in reports and READMEs, not all of CommonMark; swap in a library if that falls short.
(() => {
  const DEEP = 8, LONG = 8000;  // nesting and paragraph length after which the text is shown as it is
  const FENCE = /^ {0,3}(`{3,}|~{3,})/, HEAD = /^ {0,3}(#{1,6})(?:\s+(.*))?$/, RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+|$)/, SPLIT = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const INLINE = new RegExp([
    /\\([!-/:-@[-`{-~])/,                                   // escaped
    /(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)/,                    // the ticks, code
    /!\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/,               // a picture's name
    /\[((?:\[[^\[\]]*\]|[^\[\]])+)\](?:\(<?([^)\s>]*)>?(?:\s+"[^"]*")?\)|\[([^\]]*)\])/,  // link: words, address, reference
    /<(https?:\/\/[^\s<>]+)>/, /(https?:\/\/[^\s<>()\[\]"'`*]+)/,
    /\*\*\*(?=\S)([^*]+)\*\*\*/,                             // both
    /\*\*(?=\S)((?:`[^`]*`|\\.|[^*`\\]|\*(?!\*))+?)\*\*/, /(?<!\w)__(?=\S)([^_]+(?:_[^_]+)*?)__(?!\w)/,
    /\*(?=[^\s*])((?:`[^`]*`|\\.|[^*`\\])+)\*/, /(?<!\w)_(?=[^\s_])([^_]+)_(?!\w)/,
    /~~([^~]+)~~/,
    /<!--[^\n]*?(-->)/,
    /<\/?(a|abbr|b|blockquote|br|center|code|d[dlt]|del|details|div|em|figcaption|figure|font|h[1-6]|hr|i|iframe|img|input|ins|kbd|li|ol|p|picture|pre|q|s|samp|script|section|small|source|span|strong|style|su[bp]|summary|svg|t[dhr]|table|tbody|tfoot|thead|u|ul|video)(?:\s[^<>]*)?\/?>/i,
    /&(#\d{1,7}|#x[\da-fA-F]{1,6}|\w{2,8});/
  ].map(r => r.source).join("|"), "gi");
  const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", mdash: "—", ndash: "–", hellip: "…", rarr: "→", larr: "←", middot: "·", bull: "•", times: "×", trade: "™", reg: "®" };

  const make = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  function inline(into, text, refs, links, depth = 0) {
    if (depth > DEEP || text.length > LONG) { into.append(text); return into; }
    const inner = (node, words) => inline(node, words, refs, links, depth + 1);
    const link = (address, words) => {
      if (!links || !/^https?:\/\//i.test(address)) return inner(make("span"), words);
      const a = make("a");
      a.href = address;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      return inner(a, words);
    };
    let from = 0;
    for (const m of text.matchAll(INLINE)) {
      into.append(text.slice(from, m.index));
      from = m.index + m[0].length;
      const [all, escaped, , code, alt, words, url, ref, auto, bare, both, strong, strong2, em, em2, gone, comment, tag, entity] = m;
      if (escaped) into.append(escaped);
      else if (code != null) into.append(make("code", null, code.trim() || code));
      else if (alt != null) { if (alt) into.append(make("span", "picture", alt)); }
      else if (words != null && (url != null || refs.has((ref || words).toLowerCase()))) into.append(link(url ?? refs.get((ref || words).toLowerCase()), words));
      else if (auto) into.append(link(auto, auto.replace(/^https?:\/\//, "")));
      else if (bare) {
        const end = bare.match(/[.,;:!?]+$/)?.[0] || "", address = bare.slice(0, bare.length - end.length), a = link(address, "");
        a.textContent = address.replace(/^https?:\/\//, "").replace(/\/$/, "");
        into.append(a, end);
      }
      else if (comment) continue;
      else if (both) into.append(inner(make("strong"), "*" + both + "*"));
      else if (strong || strong2) into.append(inner(make("strong"), strong || strong2));
      else if (em || em2) into.append(inner(make("em"), em || em2));
      else if (gone) into.append(inner(make("del"), gone));
      else if (tag) { if (/^br$/i.test(tag)) into.append(make("br")); }  // other tags go, their words stay
      else if (entity) {
        const n = entity[0] !== "#" ? 0 : entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        into.append(n && n < 0x110000 ? String.fromCodePoint(n) : NAMED[entity] || all);
      } else into.append(all);
    }
    into.append(text.slice(from));
    return into;
  }

  const cells = line => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(c => c.trim().replaceAll("\\|", "|"));

  function blocks(into, lines, refs, links, depth = 0) {
    const say = (node, words) => inline(node, words, refs, links);
    if (depth > DEEP) { into.append(make("p", null, lines.join("\n"))); return into; }
    const inner = (node, some) => blocks(node, some, refs, links, depth + 1);
    const begins = i => FENCE.test(lines[i]) || HEAD.test(lines[i]) || RULE.test(lines[i]) || /^ {0,3}>/.test(lines[i]) || ITEM.test(lines[i]);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if (!line.trim()) { i++; continue; }
      if (/^ {0,3}<!--/.test(line)) {  // a comment of its own, when it ends somewhere
        const end = lines.findIndex((l, n) => n >= i && l.includes("-->"));
        if (end >= 0) {
          lines[end] = lines[end].slice(lines[end].indexOf("-->") + 3);
          i = end;
          continue;
        }
      }
      if ((m = line.match(FENCE))) {
        const code = [], indent = line.search(/\S/);
        for (i++; i < lines.length && !(lines[i].trim().startsWith(m[1]) && !lines[i].trim().replaceAll(m[1][0], "")); i++) code.push(lines[i].replace(new RegExp("^ {0," + indent + "}"), ""));
        i++;
        into.append(make("pre", null, code.join("\n")));
      } else if ((m = line.match(HEAD))) {
        // the window's own title is above them: # starts at h3
        const words = (m[2] || "").replace(/\s+#+\s*$/, "");
        if (words) into.append(say(make("h" + Math.min(6, m[1].length + 2)), words));
        i++;
      } else if (RULE.test(line)) {
        into.append(make("hr"));
        i++;
      } else if (/^ {0,3}>/.test(line)) {
        const some = [];
        while (i < lines.length && lines[i].trim() && (/^ {0,3}>/.test(lines[i]) || !begins(i))) some.push(lines[i++].replace(/^ {0,3}> ?/, ""));
        if (/^\[!\w+\]\s*$/.test(some[0])) some[0] = "**" + some[0].trim()[2] + some[0].trim().slice(3, -1).toLowerCase() + "**\n";
        into.append(inner(make("blockquote"), some));
      } else if ((m = line.match(ITEM))) {
        const numbered = /\d/.test(m[2]), list = make(numbered ? "ol" : "ul");
        if (numbered && parseInt(m[2]) !== 1) list.start = parseInt(m[2]);
        while (i < lines.length && (m = lines[i].match(ITEM)) && /\d/.test(m[2]) === numbered && !RULE.test(lines[i])) {
          const wide = m[1].length + m[2].length + Math.min(4, Math.max(1, m[3].length)), some = [lines[i++].slice(m[0].length)];
          while (i < lines.length) {
            const lead = lines[i].search(/\S/);
            if (lead < 0) {  // a gap stays in the item only when what follows is still its own
              const next = lines.slice(i, i + 3).find(l => l.trim());
              if (!next || next.search(/\S/) < Math.min(wide, 2)) break;
              some.push("");
            } else if (lead >= Math.min(wide, 2) && (lead >= wide || !ITEM.test(lines[i]) || lead > m[1].length + 1)) some.push(lines[i].slice(Math.min(lead, wide)));
            else if (!begins(i) && some.at(-1)) some.push(lines[i].trim());
            else break;
            i++;
          }
          while (i < lines.length && !lines[i].trim() && ITEM.test(lines[i + 1] || "")) i++;
          const item = make("li"), box = some[0].match(/^\[([ xX])\]\s+/);
          if (box) { some[0] = some[0].slice(box[0].length); item.className = box[1] === " " ? "todo" : "todo did"; }
          inner(item, some);
          if (item.firstChild?.tagName === "P") item.firstChild.replaceWith(...item.firstChild.childNodes);
          list.append(item);
        }
        into.append(list);
      } else if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("-") && SPLIT.test(lines[i + 1]) && cells(line).length === cells(lines[i + 1]).length) {
        const table = make("table"), head = make("thead"), body = make("tbody"), first = cells(line), box = make("div", "scroll");
        const row = (tag, some) => {
          const tr = make("tr");
          tr.append(...first.map((_, n) => say(make(tag), some[n] || "")));
          return tr;
        };
        head.append(row("th", first));
        for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) body.append(row("td", cells(lines[i])));
        table.append(head, body);
        box.append(table);
        into.append(box);
      } else if (/^ {4}/.test(line)) {
        const code = [];
        while (i < lines.length && (/^ {4}/.test(lines[i]) || !lines[i].trim())) code.push(lines[i++].slice(4));
        into.append(make("pre", null, code.join("\n").trimEnd()));
      } else {
        const some = [];
        let level = 0;
        while (i < lines.length && lines[i].trim() && !(some.length && begins(i) && !/^ {0,3}(=+|-+)\s*$/.test(lines[i]))) {
          if (some.length && (m = lines[i].match(/^ {0,3}(=+|-+)\s*$/))) { level = m[1][0] === "=" ? 3 : 4; i++; break; }
          some.push(lines[i++]);
        }
        const words = some.map(l => /( {2,}|\\)$/.test(l) ? l.replace(/( +|\\)$/, "<br>") : l.trim()).join("\n");
        const node = say(make(level ? "h" + level : "p"), words);
        if (node.textContent.trim()) into.append(node);  // a line of nothing but tags leaves nothing
      }
    }
    return into;
  }

  // -> an article; without links (a picture of the page inside a button) nothing in it can be clicked
  window.boardWords = (text, links = true) => {
    const refs = new Map(), page = make("article", "words");
    const lines = text.replace(/\r\n?/g, "\n").replace(/^\ufeff?---\n[\s\S]{0,4000}?\n---(\n|$)/, "")
      .replaceAll("\t", "    ").split("\n").filter(line => {
        const m = line.match(/^ {0,3}\[([^\]]+)\]:\s+<?(\S+?)>?(\s+["(].*)?$/);
        if (m) refs.set(m[1].toLowerCase(), m[2]);
        return !m;
      });
    return blocks(page, lines, refs, links);
  };
})();

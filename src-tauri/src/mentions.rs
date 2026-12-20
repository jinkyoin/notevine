//! Unlinked mentions (SCR-07, FR-LNK-08): places where another note writes this note's name
//! or one of its other names (`aliases`) as plain text, and turning them into links.
//!
//! Candidates come from the search index (`notes_fts`, the same rules as search); only those
//! notes are read and scanned line by line. Front matter, code, links, addresses and tags are
//! skipped. Korean takes particles right after a name ("LX홀딩스와"), so only the left edge
//! needs a word boundary there; a name ending in Latin letters or digits needs one on both.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::time::Instant;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::index::{Index, link_key, usable_alias};
use crate::paths::normalize_rel;
use crate::rewrite::{body_start, code_spans, fence_open, is_fence_close, matching};
use crate::search::{fts_phrase, like_contains};
use crate::vault::Vault;

/// Names this long or shorter (in characters) are left out unless asked for: "AI", "LX"
/// match too much ordinary text.
pub const SHORT_NAME: usize = 2;
/// Most mentions returned for one note; the total still counts every one.
const MAX_ITEMS: usize = 300;
/// Characters of the line shown before and after a mention.
const BEFORE_CHARS: usize = 40;
const AFTER_CHARS: usize = 60;

/// One unlinked mention, for the backlinks panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mention {
    pub path: String,
    pub title: String,
    /// 1-based line in the file (front matter counted).
    pub line: u32,
    /// Byte offset of the mention in that line; with `text`, how [`link_mentions`] finds it again.
    pub at: usize,
    /// The words as written.
    pub text: String,
    /// What the mention becomes: `[[KYWA]]` or `[[청소년활동진흥원|KYWA]]`.
    pub link: String,
    /// Line text around it, for display.
    pub before: String,
    pub after: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Mentions {
    pub items: Vec<Mention>,
    /// Every mention found, also past [`MAX_ITEMS`].
    pub total: u32,
    pub took_ms: u32,
}

/// A mention to link, as [`Mention`] gave it.
#[derive(Debug, Clone, Deserialize)]
pub struct MentionAt {
    pub path: String,
    pub line: u32,
    pub at: usize,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Linked {
    /// Mentions turned into links.
    pub linked: u32,
    /// Asked-for mentions no longer found as they were (the note changed meanwhile).
    pub skipped: u32,
    /// Notes written.
    pub notes: Vec<String>,
    /// The text written to each of `notes`, for an editor that opened one meanwhile.
    pub texts: Vec<String>,
    /// Notes that could not be written, with why.
    pub failed: Vec<String>,
}

/// A name to look for.
#[derive(Debug, Clone)]
struct Name {
    /// Lowercased, one char per char of the original.
    chars: Vec<char>,
    /// From `aliases`, not the file name.
    alias: bool,
    /// A bare `[[written]]` opens the note.
    bare_ok: bool,
    /// Ends in a script written without spaces (Korean, CJK): particles may follow.
    open_end: bool,
}

/// The note a search is for: its names and how links to it are written.
struct Target {
    /// `[[canonical|…]]`: the title when it opens the note, otherwise the path without `.md`.
    canonical: String,
    /// Path without `.md`, for a title that another note's name wins.
    path_key: String,
    names: Vec<Name>,
}

fn fold(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

fn title_of(rel: &str) -> &str {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name.strip_suffix(".md").unwrap_or(name)
}

/// Scripts that put particles straight after a word, so no right boundary is needed.
fn no_space_script(c: char) -> bool {
    matches!(c as u32,
        0xAC00..=0xD7A3 | 0x1100..=0x11FF | 0x3130..=0x318F // Hangul
        | 0x3040..=0x30FF | 0x4E00..=0x9FFF)
}

/// A link target the app opens as a file, not a note: ends in `.` and 1–8 letters or digits,
/// other than `.md` (store `followLink`, `looksLikeFile` in `lib/aliases.ts`).
fn looks_like_file(t: &str) -> bool {
    let Some((_, ext)) = t.rsplit_once('.') else { return false };
    (1..=8).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric()) && !ext.eq_ignore_ascii_case("md")
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

impl Target {
    fn new(ix: &Index, rel: &str, with_short: bool) -> AppResult<Self> {
        let title = title_of(rel).to_string();
        let path_key = rel.strip_suffix(".md").unwrap_or(rel).to_string();
        let opens = |name: &str| -> AppResult<bool> { Ok(ix.resolve(name)?.as_deref() == Some(rel)) };
        let canonical = if opens(&title)? { title.clone() } else { path_key.clone() };
        let mut seen = HashSet::new();
        let mut names = Vec::new();
        let mut add = |text: &str, alias: bool, bare_ok: bool| {
            let text = text.trim();
            let n = text.chars().count();
            if !usable_alias(text) || (!with_short && n <= SHORT_NAME) || !seen.insert(link_key(text)) {
                return;
            }
            let chars: Vec<char> = text.chars().map(fold).collect();
            let open_end = chars.last().is_some_and(|&c| no_space_script(c));
            names.push(Name { chars, alias, bare_ok, open_end });
        };
        add(&title, false, opens(&title)?);
        for (_, alias) in ix.alias_rows(Some(rel))? {
            let ok = opens(&alias)?;
            add(&alias, true, ok);
        }
        // Longest first, so "청소년활동진흥원" wins over a shorter name inside it.
        names.sort_by_key(|n| std::cmp::Reverse(n.chars.len()));
        Ok(Self { canonical, path_key, names })
    }

    /// What `written` (a mention of `name`) becomes. `None` in a table row when the link
    /// would need a `|`, which would split the cell.
    /// Text that looks like a file (`Node.js`, `ASP.NET`) is written `[[Node.js.md|Node.js]]`,
    /// since a bare `[[Node.js]]` opens as an attachment.
    fn link(&self, name: &Name, written: &str, in_table: bool) -> Option<String> {
        if name.bare_ok && (!name.alias || in_table) && !looks_like_file(written) {
            return Some(format!("[[{written}]]"));
        }
        if in_table {
            return None;
        }
        let target = if name.alias { &self.canonical } else { &self.path_key };
        let md = if looks_like_file(target) { ".md" } else { "" };
        Some(format!("[[{target}{md}|{written}]]"))
    }
}

/// A mention found in a file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Found {
    line: u32,
    /// Byte range in the whole file.
    start: usize,
    end: usize,
    /// Byte offset in the line.
    at: usize,
    name: usize,
    in_table: bool,
    line_text: (usize, usize),
}

/// One line of a paragraph (or heading): bytes `start..end` of the note, inside its block
/// quotes and list items, and the whole line it is on.
#[derive(Debug, Clone, Copy)]
struct Seg {
    start: usize,
    end: usize,
    no: u32,
    line: (usize, usize),
}

/// A block that holds others: a block quote, or a list item whose text starts at a column
/// (counted from where the containers around it end).
#[derive(Debug, Clone, Copy)]
enum Container {
    Quote,
    Item(usize),
}

/// The block being read inside the containers.
enum Leaf {
    None,
    Para(Vec<Seg>),
    Fence(char, usize),
    Code,
}

/// Columns of leading white space (a tab goes to the next multiple of 4).
fn indent_cols(s: &str) -> usize {
    let mut cols = 0;
    for c in s.chars() {
        match c {
            ' ' => cols += 1,
            '\t' => cols += 4 - cols % 4,
            _ => break,
        }
    }
    cols
}

/// Bytes of leading white space that make up `cols` columns (a tab is taken whole).
fn strip_cols(s: &str, cols: usize) -> usize {
    let (mut col, mut i) = (0, 0);
    for c in s.chars() {
        if col >= cols {
            break;
        }
        match c {
            ' ' => col += 1,
            '\t' => col += 4 - col % 4,
            _ => break,
        }
        i += 1;
    }
    i
}

/// Bytes of a block quote marker (`>` after up to 3 spaces, and one space after it).
fn quote_marker(s: &str) -> Option<usize> {
    let sp = s.len() - s.trim_start_matches(' ').len();
    if sp > 3 || !s[sp..].starts_with('>') {
        return None;
    }
    let n = sp + 1;
    Some(n + usize::from(s[n..].starts_with([' ', '\t'])))
}

/// A list item marker (`- `, `* `, `+ `, `1. `, `1) `): the column its text starts at, the bytes
/// up to there, and whether the item's first line is empty. With 5 or more spaces after the
/// marker the text starts one column after it (the rest is indented code).
fn list_start(s: &str) -> Option<(usize, usize, bool)> {
    let lead = indent_cols(s);
    if lead > 3 {
        return None;
    }
    let lead_bytes = s.len() - s.trim_start().len();
    let t = &s[lead_bytes..];
    let marker = if t.starts_with(['-', '*', '+']) {
        1
    } else {
        let digits = t.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 9 || !t[digits..].starts_with(['.', ')']) {
            return None;
        }
        digits + 1
    };
    let after = &t[marker..];
    if after.trim().is_empty() {
        return Some((lead + marker + 1, s.len(), true));
    }
    if !after.starts_with([' ', '\t']) {
        return None;
    }
    let spaces = indent_cols(after);
    if spaces > 4 {
        return Some((lead + marker + 1, lead_bytes + marker + 1, false));
    }
    let sp_bytes = after.len() - after.trim_start().len();
    Some((lead + marker + spaces, lead_bytes + marker + sp_bytes, false))
}

/// `***`, `- - -`, `___`: a thematic break.
fn thematic_break(s: &str) -> bool {
    if indent_cols(s) > 3 {
        return false;
    }
    let t = s.trim();
    let Some(c) = t.chars().next().filter(|c| matches!(c, '*' | '-' | '_')) else { return false };
    t.chars().all(|x| x == c || x == ' ' || x == '\t') && t.chars().filter(|&x| x == c).count() >= 3
}

/// `===` or `---` under a paragraph: it becomes a (Setext) heading.
fn setext_underline(s: &str) -> bool {
    if indent_cols(s) > 3 {
        return false;
    }
    let t = s.trim();
    !t.is_empty() && (t.chars().all(|c| c == '=') || t.chars().all(|c| c == '-'))
}

/// `# 제목`: an ATX heading.
fn atx_heading(s: &str) -> bool {
    if indent_cols(s) > 3 {
        return false;
    }
    let t = s.trim_start();
    let hashes = t.bytes().take_while(|&b| b == b'#').count();
    (1..=6).contains(&hashes) && (t.len() == hashes || t[hashes..].starts_with([' ', '\t']))
}

/// A code fence opening (up to 3 spaces in front).
fn fence_at(s: &str) -> Option<(char, usize)> {
    if indent_cols(s) > 3 { None } else { fence_open(s) }
}

/// A line that starts a block of its own, so it can't carry on a paragraph lazily.
fn starts_block(s: &str) -> bool {
    quote_marker(s).is_some()
        || (indent_cols(s) <= 3 && list_start(s).is_some_and(|(_, _, empty)| !empty))
        || fence_at(s).is_some()
        || atx_heading(s)
        || thematic_break(s)
}

/// Link labels match ignoring case and runs of white space.
fn fold_label(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().map(fold).collect()
}

/// The paragraphs and headings of `content` from byte `start` (whose line is `lines_before` + 1),
/// read as Markdown blocks: block quotes and list items (also nested) hold other blocks, and
/// what is inside fenced or indented code, thematic breaks and Setext underlines is left out.
/// Lazy continuation lines carry on a paragraph.
fn paragraphs(content: &str, start: usize, lines_before: u32) -> Vec<Vec<Seg>> {
    let mut out = Vec::new();
    let mut stack: Vec<Container> = Vec::new();
    let mut leaf = Leaf::None;
    let finish = |leaf: &mut Leaf, out: &mut Vec<Vec<Seg>>| {
        if let Leaf::Para(segs) = std::mem::replace(leaf, Leaf::None) {
            out.push(segs);
        }
    };
    let mut offset = start;
    for (no, raw) in (lines_before + 1..).zip(content[start..].split('\n')) {
        let line_start = offset;
        offset += raw.len() + 1;
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let span = (line_start, line_start + line.len());
        let seg = |from: usize| Seg { start: line_start + from, end: span.1, no, line: span };
        // The containers this line carries on.
        let mut pos = 0;
        let mut matched = 0;
        for c in &stack {
            let rest = &line[pos..];
            match *c {
                Container::Quote => match quote_marker(rest) {
                    Some(n) => pos += n,
                    None => break,
                },
                Container::Item(col) => {
                    if !rest.trim().is_empty() {
                        if indent_cols(rest) < col {
                            break;
                        }
                        pos += strip_cols(rest, col);
                    }
                }
            }
            matched += 1;
        }
        if matched < stack.len() {
            let rest = &line[pos..];
            if let Leaf::Para(segs) = &mut leaf
                && !rest.trim().is_empty()
                && !starts_block(rest)
            {
                segs.push(seg(pos));
                continue;
            }
            finish(&mut leaf, &mut out);
            stack.truncate(matched);
        }
        if let Leaf::Fence(ch, len) = leaf {
            let rest = &line[pos..];
            if indent_cols(rest) <= 3 && is_fence_close(rest, ch, len) {
                leaf = Leaf::None;
            }
            continue;
        }
        // Containers this line opens.
        loop {
            let rest = &line[pos..];
            if indent_cols(rest) >= 4 {
                break;
            }
            if let Some(n) = quote_marker(rest) {
                finish(&mut leaf, &mut out);
                stack.push(Container::Quote);
                pos += n;
                continue;
            }
            if !thematic_break(rest)
                && let Some((col, n, empty)) = list_start(rest)
            {
                // An empty item can't break a paragraph (nor can a "2." list).
                let digits: String = rest.trim_start().chars().take_while(char::is_ascii_digit).collect();
                let ordered_not_one = !digits.is_empty() && digits.parse::<u32>().ok() != Some(1);
                if matches!(leaf, Leaf::Para(_)) && (empty || ordered_not_one) {
                    break;
                }
                finish(&mut leaf, &mut out);
                stack.push(Container::Item(col));
                pos += n;
                continue;
            }
            break;
        }
        let rest = &line[pos..];
        if rest.trim().is_empty() {
            finish(&mut leaf, &mut out);
            continue;
        }
        let indent = indent_cols(rest);
        if let Leaf::Para(segs) = &mut leaf {
            if setext_underline(rest) {
                finish(&mut leaf, &mut out);
                continue;
            }
            if indent >= 4 {
                segs.push(seg(pos));
                continue;
            }
        }
        if indent >= 4 {
            leaf = Leaf::Code;
            continue;
        }
        if let Some((ch, len)) = fence_at(rest) {
            finish(&mut leaf, &mut out);
            leaf = Leaf::Fence(ch, len);
            continue;
        }
        if atx_heading(rest) {
            finish(&mut leaf, &mut out);
            out.push(vec![seg(pos)]);
            continue;
        }
        if thematic_break(rest) {
            finish(&mut leaf, &mut out);
            continue;
        }
        match &mut leaf {
            Leaf::Para(segs) => segs.push(seg(pos)),
            _ => leaf = Leaf::Para(vec![seg(pos)]),
        }
    }
    finish(&mut leaf, &mut out);
    out
}

/// A link reference definition at byte `p` of a paragraph's text (`[ref]: 주소 "제목"`, which
/// may run over lines): where it ends (after its line break) and its folded label. Footnotes
/// (`[^1]: …`) are text, not definitions.
fn definition_at(s: &str, p: usize) -> Option<(usize, String)> {
    let b = s.as_bytes();
    let n = b.len();
    let mut i = p;
    let sp = b[i..].iter().take_while(|&&c| c == b' ').count();
    if sp > 3 {
        return None;
    }
    i += sp;
    if b.get(i) != Some(&b'[') {
        return None;
    }
    let mut j = i + 1;
    loop {
        match *b.get(j)? {
            b'\\' => j += 2,
            b'[' => return None,
            b']' => break,
            _ => j += 1,
        }
    }
    let label = s.get(i + 1..j)?;
    if label.trim().is_empty() || label.starts_with('^') || label.chars().count() > 999 || b.get(j + 1) != Some(&b':') {
        return None;
    }
    // White space with at most one line break.
    let skip_ws = |mut k: usize| {
        let mut breaks = 0;
        while k < n && matches!(b[k], b' ' | b'\t' | b'\n') {
            if b[k] == b'\n' {
                breaks += 1;
                if breaks > 1 {
                    break;
                }
            }
            k += 1;
        }
        k
    };
    let line_end = |k: usize| {
        let t = k + b[k..].iter().take_while(|&&c| c == b' ' || c == b'\t').count();
        (t == n || b[t] == b'\n').then(|| (t + 1).min(n))
    };
    let mut k = skip_ws(j + 2);
    if k >= n {
        return None;
    }
    if b[k] == b'<' {
        let close = k + 1 + s[k + 1..].find(['>', '\n'])?;
        if b[close] != b'>' {
            return None;
        }
        k = close + 1;
    } else {
        let from = k;
        while k < n && !b[k].is_ascii_whitespace() {
            k += 1;
        }
        if k == from {
            return None;
        }
    }
    let after_dest = line_end(k);
    // An optional title after white space: "…", '…' or (…), maybe over lines.
    let t = skip_ws(k);
    if t > k && t < n && matches!(b[t], b'"' | b'\'' | b'(') {
        let close = if b[t] == b'(' { b')' } else { b[t] };
        let mut m = t + 1;
        while m < n && b[m] != close {
            m += if b[m] == b'\\' { 2 } else { 1 };
        }
        if m < n
            && let Some(end) = line_end(m + 1)
        {
            return Some((end, fold_label(label)));
        }
    }
    after_dest.map(|end| (end, fold_label(label)))
}

/// Where the link, HTML tag, web address or tag that starts at byte `i` of `text` ends, if one does.
fn link_at(text: &str, i: usize, defs: &HashSet<String>) -> Option<usize> {
    let b = text.as_bytes();
    let rest = &text[i..];
    if rest.starts_with("[[") || rest.starts_with("![[") {
        let from = i + if b[i] == b'!' { 3 } else { 2 };
        text[from..].find("]]").map(|c| from + c + 2)
    } else if b[i] == b'[' || (b[i] == b'!' && b.get(i + 1) == Some(&b'[')) {
        let text_start = i + if b[i] == b'!' { 2 } else { 1 };
        matching(b, text_start, b.len(), b'[', b']').and_then(|te| match b.get(te + 1) {
            // [text](dest)
            Some(b'(') => matching(b, te + 2, b.len(), b'(', b')').map(|de| de + 1),
            // [text][ref], [text][]
            Some(b'[') => matching(b, te + 2, b.len(), b'[', b']').map(|re| re + 1),
            // [ref] alone, when the note defines it
            _ => defs.contains(&fold_label(&text[text_start..te])).then_some(te + 1),
        })
    } else if b[i] == b'<' && b.get(i + 1).is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, b'/' | b'!')) {
        rest.find('>').map(|c| i + c + 1)
    } else if is_address(rest) || is_tag(text, i) {
        // To the next space: the address, or the tag.
        Some(i + rest.find(char::is_whitespace).unwrap_or(rest.len()))
    } else {
        None
    }
}

/// Byte ranges of a paragraph's text where a mention can't be: `code` (code spans, as given),
/// links of every kind (wiki, inline, reference: full, collapsed, and shortcut when `defs` has
/// the label; any of them over lines), autolinks and HTML tags, web addresses and tags.
/// `code` comes in order and apart; so do the ranges given back, for one pass over the text.
fn skipped_ranges(text: &str, code: Vec<(usize, usize)>, defs: &HashSet<String>) -> Vec<(usize, usize)> {
    let b = text.as_bytes();
    let mut links = Vec::new();
    // The first code range not yet passed.
    let mut c = 0;
    let mut i = 0;
    while i < b.len() {
        while code.get(c).is_some_and(|&(_, e)| e <= i) {
            c += 1;
        }
        if let Some(&(s, e)) = code.get(c)
            && s <= i
        {
            i = e;
            continue;
        }
        match link_at(text, i, defs) {
            Some(e) if e > i => {
                links.push((i, e));
                i = e;
            }
            _ => i += text[i..].chars().next().map_or(1, char::len_utf8),
        }
    }
    merged(code, links)
}

/// Both lists of ranges as one: in order, with overlapping ones joined and empty ones left out.
fn merged(mut ranges: Vec<(usize, usize)>, more: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    ranges.extend(more);
    ranges.retain(|&(s, e)| s < e);
    ranges.sort_unstable();
    let mut out: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (s, e) in ranges {
        match out.last_mut() {
            Some(last) if s < last.1 => last.1 = last.1.max(e),
            _ => out.push((s, e)),
        }
    }
    out
}

/// `rest` starts a web address.
fn is_address(rest: &str) -> bool {
    ["http://", "https://", "www."].iter().any(|p| starts_with_ci(rest, p))
}

/// A `#tag` starts at byte `i` of `line`: `#` at the start or after a space or `(`, then a non-space.
fn is_tag(line: &str, i: usize) -> bool {
    line.as_bytes()[i] == b'#'
        && line[..i].chars().next_back().is_none_or(|c| c.is_whitespace() || c == '(')
        && line[i + 1..].chars().next().is_some_and(|c| !c.is_whitespace() && c != '#')
}

fn starts_with_ci(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len() && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// Every mention of `names` in a note's whole text (front matter skipped), in order.
fn find_in(content: &str, names: &[Name]) -> Vec<Found> {
    let start = body_start(content);
    find_from(content, start, content[..start].matches('\n').count() as u32, names)
}

/// A paragraph's text with its lines joined by `\n`, and where each line starts in it.
struct Joined {
    text: String,
    starts: Vec<usize>,
    /// Bytes at the start that are link reference definitions.
    defs_end: usize,
}

/// [`find_in`] from byte `start` of `content`, whose line is `lines_before` + 1. Listing and
/// linking both come here, so they agree on what counts as code or a link.
fn find_from(content: &str, start: usize, lines_before: u32, names: &[Name]) -> Vec<Found> {
    let mut out = Vec::new();
    if names.is_empty() {
        return out;
    }
    let paras = paragraphs(content, start, lines_before);
    // Definitions first: a shortcut link may come before the definition it uses.
    let mut defs = HashSet::new();
    let joined: Vec<Joined> = paras
        .iter()
        .map(|segs| {
            let mut text = String::new();
            let mut starts = Vec::with_capacity(segs.len());
            for s in segs {
                starts.push(text.len());
                text.push_str(&content[s.start..s.end]);
                text.push('\n');
            }
            let mut p = 0;
            while let Some((end, label)) = definition_at(&text, p) {
                defs.insert(label);
                p = end;
                if p >= text.len() {
                    break;
                }
            }
            Joined { text, starts, defs_end: p }
        })
        .collect();
    for (segs, j) in paras.iter().zip(&joined) {
        let text = &j.text;
        let p = j.defs_end;
        let mut code = vec![(0, p)];
        code.extend(code_spans(&text[p..]).into_iter().map(|(a, b)| (p + a, p + b)));
        let skip = skipped_ranges(text, code, &defs);
        let chars: Vec<(usize, char)> = text.char_indices().collect();
        let byte_at = |k: usize| chars.get(k).map_or(text.len(), |&(b, _)| b);
        let mut k = 0;
        // The first skipped range that ends after `at`; those after it start later still.
        let mut sk = 0;
        'pos: while k < chars.len() {
            let (at, _) = chars[k];
            while skip.get(sk).is_some_and(|&(_, e)| e <= at) {
                sk += 1;
            }
            let next_skip = skip.get(sk).copied();
            if let Some((_, e)) = next_skip.filter(|&(s, _)| s <= at) {
                while k < chars.len() && chars[k].0 < e {
                    k += 1;
                }
                continue;
            }
            // Part of a word, of an address or path ("a@kywa.kr", "x.kywa", "자료/KYWA"), or
            // right after `[`: `[[[KYWA]]]` would not read as a link.
            if k > 0 && (is_word(chars[k - 1].1) || matches!(chars[k - 1].1, '@' | '.' | '/' | '\\' | '[')) {
                k += 1;
                continue;
            }
            for (ni, name) in names.iter().enumerate() {
                let n = name.chars.len();
                if k + n > chars.len() || !(0..n).all(|x| fold(chars[k + x].1) == name.chars[x]) {
                    continue;
                }
                let end = byte_at(k + n);
                // A name never runs over a line break: the lines of a paragraph are joined with
                // `\n`, and a match across one would not map back onto one line of the note.
                if text[at..end].contains('\n') || next_skip.is_some_and(|(s, _)| s < end) {
                    continue;
                }
                let next = chars.get(k + n).map(|&(_, c)| c);
                if (!name.open_end && next.is_some_and(|c| is_word(c) && !no_space_script(c))) || next == Some(']') {
                    continue;
                }
                // "kywa.or.kr", "KYWA@mail": an address, not the name.
                let after = chars.get(k + n + 1).map(|&(_, c)| c);
                if matches!(next, Some('.' | '@' | '/')) && after.is_some_and(|c| c.is_ascii_alphanumeric()) {
                    continue;
                }
                let li = j.starts.partition_point(|&s| s <= at) - 1;
                let seg = segs[li];
                let doc = seg.start + (at - j.starts[li]);
                out.push(Found {
                    line: seg.no,
                    start: doc,
                    end: doc + (end - at),
                    at: doc - seg.line.0,
                    name: ni,
                    in_table: content[seg.start..seg.end].trim_start().starts_with('|'),
                    line_text: seg.line,
                });
                k += n;
                continue 'pos;
            }
            k += 1;
        }
    }
    out.sort_by_key(|f| f.start);
    out
}

/// A note that may mention the names: path, title, lines before its body, and its body as
/// indexed (the text after the front matter, exactly as in the file).
type Candidate = (String, String, u32, String);

/// Notes whose indexed text holds any of the names, except `rel` itself: the same
/// trigram/LIKE rules as search (3+ characters MATCH, shorter LIKE). The body comes from the
/// index too, so no file is read to list mentions.
fn candidates(ix: &Index, rel: &str, names: &[String]) -> AppResult<Vec<Candidate>> {
    let conn = ix.conn();
    let mut found: Vec<Candidate> = Vec::new();
    let mut seen = HashSet::new();
    let (long, short): (Vec<&String>, Vec<&String>) = names.iter().partition(|n| n.chars().count() >= 3);
    let mut push = |rows: Vec<Candidate>| {
        for r in rows {
            if r.0 != rel && seen.insert(r.0.clone()) {
                found.push(r);
            }
        }
    };
    if !long.is_empty() {
        let expr = long.iter().map(|t| fts_phrase(t)).collect::<Vec<_>>().join(" OR ");
        let mut st = conn.prepare_cached(
            "SELECT n.path, n.title, n.fm_lines, notes_fts.body FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid
             WHERE notes_fts MATCH ?1",
        )?;
        let rows = st.query_map(params![expr], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        push(rows.collect::<Result<_, _>>()?);
    }
    for t in short {
        let mut st = conn.prepare_cached(
            "SELECT n.path, n.title, n.fm_lines, notes_fts.body FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid
             WHERE notes_fts.body LIKE ?1 ESCAPE '\\'",
        )?;
        let rows = st.query_map(params![like_contains(t)], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        push(rows.collect::<Result<_, _>>()?);
    }
    found.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    Ok(found)
}

fn tail_chars(s: &str, n: usize) -> String {
    let count = s.chars().count();
    if count <= n {
        return s.trim_start().to_string();
    }
    format!("…{}", s.chars().skip(count - n).collect::<String>())
}

fn head_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.trim_end().to_string();
    }
    format!("{}…", s.chars().take(n).collect::<String>())
}

/// Unlinked mentions of the note `rel` in other notes. `with_short` also looks for names of
/// [`SHORT_NAME`] characters or fewer.
pub fn unlinked_mentions(v: &Vault, rel: &str, with_short: bool) -> AppResult<Mentions> {
    let started = Instant::now();
    let rel = normalize_rel(rel);
    let ix = v.index();
    let target = Target::new(ix, &rel, with_short)?;
    let words: Vec<String> = target.names.iter().map(|n| n.chars.iter().collect()).collect();
    let mut items = Vec::new();
    let mut total = 0u32;
    if !words.is_empty() {
        for (path, title, fm_lines, content) in candidates(ix, &rel, &words)? {
            for f in find_from(&content, 0, fm_lines, &target.names) {
                // Never a panic here (it would take the vault lock down with it): a range that is
                // not on the note's text is left out.
                let (Some(written), Some(before), Some(after)) = (
                    content.get(f.start..f.end),
                    content.get(f.line_text.0..f.start),
                    content.get(f.end..f.line_text.1),
                ) else {
                    continue;
                };
                let Some(link) = target.link(&target.names[f.name], written, f.in_table) else { continue };
                total += 1;
                if items.len() >= MAX_ITEMS {
                    continue;
                }
                items.push(Mention {
                    path: path.clone(),
                    title: title.clone(),
                    line: f.line,
                    at: f.at,
                    text: written.to_string(),
                    link,
                    before: tail_chars(before, BEFORE_CHARS),
                    after: head_chars(after, AFTER_CHARS),
                });
            }
        }
    }
    let took_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
    Ok(Mentions { items, total, took_ms })
}

/// The text of `content` with the asked-for mentions of `target` linked, and how many were
/// linked and skipped. Each is looked for again; one not found as it was is skipped.
fn link_in(content: &str, target: &Target, asked: &[&MentionAt]) -> (String, u32, u32) {
    let found = find_in(content, &target.names);
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    let mut skipped = 0;
    for a in asked {
        let hit = found
            .iter()
            .find(|f| f.line == a.line && f.at == a.at && content.get(f.start..f.end) == Some(a.text.as_str()));
        match hit.and_then(|f| Some((f, target.link(&target.names[f.name], &a.text, f.in_table)?))) {
            Some((f, link)) if !edits.iter().any(|e| e.0 == f.start) => edits.push((f.start, f.end, link)),
            Some(_) => {}
            None => skipped += 1,
        }
    }
    edits.sort_by_key(|e| e.0);
    // Mentions never overlap; should two ever do, the later one is left out rather than cut into.
    edits.dedup_by(|b, a| b.0 < a.1);
    let mut out = String::with_capacity(content.len() + edits.len() * 8);
    let mut pos = 0;
    for (s, e, new) in &edits {
        out.push_str(&content[pos..*s]);
        out.push_str(new);
        pos = *e;
    }
    out.push_str(&content[pos..]);
    (out, edits.len() as u32, skipped)
}

/// The text of an open note with its asked-for mentions of `rel` linked, without writing:
/// `content` is what the editor holds (typed text not yet saved included), and the editor puts
/// the result in itself, so its saving goes on as usual. Each mention is looked for again in
/// `content`, as [`link_mentions`] does on disk.
pub fn link_text(v: &Vault, rel: &str, content: &str, items: &[MentionAt], with_short: bool) -> AppResult<Planned> {
    let rel = normalize_rel(rel);
    let target = Target::new(v.index(), &rel, with_short)?;
    let asked: Vec<&MentionAt> = items.iter().collect();
    let (text, linked, skipped) = link_in(content, &target, &asked);
    Ok(Planned { text, linked, skipped })
}

/// What [`link_text`] gives back.
#[derive(Debug, Serialize)]
pub struct Planned {
    pub text: String,
    pub linked: u32,
    pub skipped: u32,
}

/// Refused with `vault_changed` when `root` (the note folder the page worked in) is not the one
/// open now.
fn same_vault(v: &Vault, root: &str) -> AppResult<()> {
    if v.root().display().to_string() != root {
        return Err(AppError::VaultChanged(root.to_string()));
    }
    Ok(())
}

/// [`link_mentions`] for a panel that listed the mentions in note folder `root` (as the page
/// knows it, `VaultInfo.root`): refused with `vault_changed`, nothing written, if another
/// folder is open now. The caller holds the vault lock, so no switch comes between.
pub fn link_mentions_in(v: &Vault, root: &str, rel: &str, items: &[MentionAt], with_short: bool) -> AppResult<Linked> {
    same_vault(v, root)?;
    link_mentions(v, rel, items, with_short)
}

/// Turns mentions of the note `rel` into links, one note at a time. Each note is written like
/// a link update on rename ([`Vault::write_tracked`]): only the mentions change, the version
/// before stays in the history, and a note another program changed meanwhile is left alone.
pub fn link_mentions(v: &Vault, rel: &str, items: &[MentionAt], with_short: bool) -> AppResult<Linked> {
    let rel = normalize_rel(rel);
    if items.is_empty() {
        return Ok(Linked::default());
    }
    let target = Target::new(v.index(), &rel, with_short)?;
    let mut by_note: HashMap<String, Vec<&MentionAt>> = HashMap::new();
    for it in items {
        by_note.entry(normalize_rel(&it.path)).or_default().push(it);
    }
    let mut notes: Vec<_> = by_note.into_iter().collect();
    notes.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = Linked::default();
    for (path, asked) in notes {
        if path == rel {
            out.skipped += asked.len() as u32;
            continue;
        }
        let before = match v.abs(&path).and_then(|p| Ok(fs::read_to_string(p)?)) {
            Ok(c) => c,
            Err(e) => {
                out.skipped += asked.len() as u32;
                out.failed.push(format!("{path}: {e}"));
                continue;
            }
        };
        let (text, linked, skipped) = link_in(&before, &target, &asked);
        out.skipped += skipped;
        if linked == 0 {
            continue;
        }
        match v.write_tracked(&path, &text, &before) {
            Ok(()) => {
                out.linked += linked;
                out.notes.push(path);
                out.texts.push(text);
            }
            Err(e) => {
                out.skipped += linked;
                out.failed.push(format!("{path}: {e}"));
            }
        }
    }
    Ok(out)
}

pub mod cmd {
    use tauri::State;

    use super::{Linked, MentionAt, Mentions, Planned};
    use crate::commands::{AppState, Scope, TURNS, in_turn, with_vault};
    use crate::error::AppResult;

    /// Off the main thread: it reads every note that mentions the name.
    #[tauri::command(async)]
    pub fn unlinked_mentions(state: State<AppState>, path: String, with_short: Option<bool>) -> AppResult<Mentions> {
        with_vault(&state, |v| super::unlinked_mentions(v, &path, with_short.unwrap_or(false)))
    }

    /// For a note open in an editor: the linked text, nothing written (see [`super::link_text`]).
    #[tauri::command(async)]
    pub fn link_mentions_text(
        state: State<AppState>,
        root: String,
        path: String,
        text: String,
        items: Vec<MentionAt>,
        with_short: Option<bool>,
    ) -> AppResult<Planned> {
        with_vault(&state, |v| {
            super::same_vault(v, &root)?;
            super::link_text(v, &path, &text, &items, with_short.unwrap_or(false))
        })
    }

    /// Writes other notes, so it waits its turn like a rename. `root` is the note folder the
    /// panel listed the mentions in; checked once the turn comes (see [`super::link_mentions_in`]).
    #[tauri::command(async)]
    pub fn link_mentions(
        state: State<AppState>,
        root: String,
        path: String,
        items: Vec<MentionAt>,
        with_short: Option<bool>,
    ) -> AppResult<Linked> {
        in_turn(&TURNS, &state.vault, Scope::All, |v| {
            super::link_mentions_in(v, &root, &path, &items, with_short.unwrap_or(false))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        (dir, v)
    }

    fn note(v: &Vault, dir: &str, name: &str, content: &str) {
        v.create_note(dir, Some(name), content).unwrap();
    }

    fn texts(m: &Mentions) -> Vec<(String, u32, String)> {
        m.items.iter().map(|i| (i.path.clone(), i.line, i.text.clone())).collect()
    }

    fn names(list: &[(&str, bool)]) -> Vec<Name> {
        list.iter()
            .map(|(s, alias)| Name {
                chars: s.chars().map(fold).collect(),
                alias: *alias,
                bare_ok: true,
                open_end: s.chars().last().is_some_and(no_space_script),
            })
            .collect()
    }

    fn found(content: &str, list: &[(&str, bool)]) -> Vec<String> {
        find_in(content, &names(list)).iter().map(|f| content[f.start..f.end].to_string()).collect()
    }

    #[test]
    fn korean_takes_particles_but_needs_a_left_boundary() {
        let n = [("LX홀딩스", false)];
        assert_eq!(found("LX홀딩스와 계약. (LX홀딩스) lx홀딩스는", &n), ["LX홀딩스", "LX홀딩스", "lx홀딩스"]);
        assert!(found("삼성LX홀딩스와", &n).is_empty());
        assert!(found("ALX홀딩스", &n).is_empty());
    }

    #[test]
    fn latin_names_need_word_boundaries_but_allow_korean_particles() {
        let n = [("KYWA", true)];
        assert_eq!(found("KYWA와 kywa, (Kywa) KYWA.", &n), ["KYWA", "kywa", "Kywa", "KYWA"]);
        assert!(found("KYWAS XKYWA kywa_1 KYWA2", &n).is_empty());
        assert!(found("kywa.or.kr a@kywa.kr 자료/KYWA KYWA@mail", &n).is_empty());
        assert_eq!(found("끝은 KYWA. 다음", &n), ["KYWA"]);
    }

    #[test]
    fn skips_front_matter_code_links_addresses_and_tags() {
        let n = [("청소년활동진흥원", false)];
        let text = "---\ntitle: 청소년활동진흥원\n---\n\
            `청소년활동진흥원` [[청소년활동진흥원]] [[다른|청소년활동진흥원]] ![[청소년활동진흥원]]\n\
            [청소년활동진흥원](a.md) https://x.kr/청소년활동진흥원 <a title=\"청소년활동진흥원\"> #청소년활동진흥원\n\
            ```\n청소년활동진흥원\n```\n\
            끝에 청소년활동진흥원이 있다\n";
        let f = find_in(text, &names(&n));
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].line, 9);
        assert_eq!(&text[f[0].start..f[0].end], "청소년활동진흥원");
    }

    /// Review fix: code blocks as Markdown reads them in context, not line by line.
    #[test]
    fn skips_indented_code_quoted_fences_and_multi_line_code_spans() {
        let n = [("KYWA", true)];
        // 4-space indented code after a blank line; list continuation stays text.
        let text = "문단\n\n    KYWA 코드\n\tKYWA 탭 코드\n\n- 항목\n\n  KYWA 목록 계속\n\n본문 KYWA\n";
        let f = find_in(text, &names(&n));
        assert_eq!(f.iter().map(|f| f.line).collect::<Vec<_>>(), [8, 10]);
        // Lazy continuation of a paragraph is not code.
        assert_eq!(found("문단\n    KYWA 이어짐\n", &n), ["KYWA"]);
        // A fence inside a block quote, also nested.
        let quoted = "> ```\n> KYWA\n> ```\n> 인용 KYWA\n> > ~~~\n> > KYWA\n> > ~~~\n";
        let f = find_in(quoted, &names(&n));
        assert_eq!(f.iter().map(|f| f.line).collect::<Vec<_>>(), [4]);
        // A code span that runs over two lines of one paragraph.
        let span = "앞 `코드 시작\nKYWA 코드 끝` 뒤 KYWA\n\n`열린 채\n\nKYWA 다른 문단\n";
        let f = find_in(span, &names(&n));
        assert_eq!(f.iter().map(|f| (f.line, f.at)).collect::<Vec<_>>(), [(2, 21), (6, 0)]);
    }

    /// The review's probe inputs, as given: none of these is a mention any more.
    #[test]
    fn review_probe_inputs_are_not_mentions() {
        let n = [("KYWA", false)];
        for text in [
            "    KYWA\n",
            "> ```\n> KYWA\n> ```\n",
            "`code\nKYWA\ncode`\n",
            "[KYWA][ref]\n\n[ref]: https://example.test\n",
            "[ref]: KYWA.md\n",
        ] {
            assert!(found(text, &n).is_empty(), "{text:?}");
        }
        assert_eq!(found("\u{feff}KYWA와 협의.\r\n다음 KYWA\r\n끝\r\n", &n), ["KYWA", "KYWA"]);
    }

    /// Second review: code inside list items, after a Setext heading; links and definitions
    /// over several lines. Inputs from the review's probe, as given.
    #[test]
    fn second_review_probe_inputs_are_not_mentions() {
        let n = [("KYWA", false)];
        for text in [
            "- ```\n  KYWA\n  ```\n",
            "- ~~~\n  KYWA\n  ~~~\n",
            "-     KYWA\n",
            "heading\n=======\n    KYWA\n",
            "heading\n-------\n    KYWA\n",
            "- item\n\n      KYWA\n",
            "- one\n  - two\n\n        KYWA\n",
            "> paragraph\n\n    KYWA\n",
            "[label\n KYWA text][ref]\n\n[ref]: /target\n",
            "[ref]: /target\n  \"KYWA title\"\n",
            "[ref]:\n  /target\n  'KYWA\n  title'\n",
            "[a\nKYWA](x.md)\n",
            "> - ```\n>   KYWA\n>   ```\n",
            "1. 항목\n\n   ```\n   KYWA\n   ```\n",
        ] {
            assert!(found(text, &n).is_empty(), "{text:?}");
        }
        // Text in the same places is still found.
        assert_eq!(found("> `code\n\nKYWA`\n", &n), ["KYWA"]);
        assert_eq!(found("- KYWA와\n  - 안쪽 KYWA\n", &n), ["KYWA", "KYWA"]);
        assert_eq!(found("KYWA 제목\n=====\n\n## KYWA 소제목\n", &n), ["KYWA", "KYWA"]);
        assert_eq!(found("> 인용 문단\nKYWA 이어짐\n", &n), ["KYWA"]); // lazy continuation
        assert_eq!(found("[ref]: /target\nKYWA 본문\n", &n), ["KYWA"]); // after a definition
        assert_eq!(found("- 목록\n\n본문 KYWA\n    KYWA 이어짐\n", &n), ["KYWA", "KYWA"]);
        // Where a match is, in the note's own lines, inside quote and list marks.
        let text = "> - 앞 KYWA\n";
        let f = find_in(text, &names(&n));
        assert_eq!((f[0].line, f[0].at, &text[f[0].start..f[0].end]), (1, 8, "KYWA"));
    }

    /// Third review (P1): an alias with a line break (`aliases: ["AA\n한글"]`) matched across
    /// two lines of a paragraph and the listing sliced backwards: a panic with the vault lock
    /// held. Such an alias is not used, and a name never matches over a line break.
    #[test]
    fn a_line_break_in_an_alias_is_no_name_and_no_panic() {
        assert!(!usable_alias("AA\n한글") && !usable_alias("AA\r\n한글") && !usable_alias("A\tB\u{7}"));
        let (dir, v) = vault();
        note(&v, "", "기관", "---\naliases: [\"AA\\n한글\", \"BB\\r\\n회의\", KYWA]\n---\n");
        let bodies =
            ["AA\n한글 회의 KYWA\n", "AA\r\n한글 회의\r\nBB\r\n회의\r\n", "- AA\n  한글\n> AA\n> 한글\n> BB\n회의\n"];
        for (i, body) in bodies.iter().enumerate() {
            note(&v, "", &format!("n{i}"), body);
        }
        assert!(v.index().alias_rows(Some("기관.md")).unwrap().iter().all(|(_, a)| a == "KYWA"));
        assert_eq!(v.index().resolve("AA\n한글").unwrap(), None);
        let m = unlinked_mentions(&v, "기관.md", true).unwrap();
        assert_eq!(texts(&m), [("n0.md".to_string(), 2, "KYWA".to_string())]);
        // The same texts through the editor's way and the disk way: nothing to link, no panic.
        let target = Target::new(v.index(), "기관.md", true).unwrap();
        let asked = MentionAt { path: "n1.md".into(), line: 1, at: 0, text: "AA".into() };
        for body in bodies {
            let r = link_text(&v, "기관.md", body, std::slice::from_ref(&asked), true).unwrap();
            assert_eq!(r.linked, 0, "{body:?}");
            assert!(find_in(body, &target.names).iter().all(|f| body[f.start..f.end].eq_ignore_ascii_case("kywa")));
        }
        let r = link_mentions(&v, "기관.md", &[asked], true).unwrap();
        assert_eq!((r.linked, r.skipped), (0, 1));
        assert_eq!(fs::read_to_string(dir.path().join("n1.md")).unwrap(), bodies[1]);
        // Even a name with a line break given straight to the scanner matches nothing.
        for body in bodies {
            assert!(find_in(body, &names(&[("AA\n한글", true), ("BB\r\n회의", true)])).is_empty(), "{body:?}");
        }
    }

    fn link_table(rows: usize) -> String {
        "| [[회의 기록]] | [문서](a/b.md) `KYWA` | KYWA 담당 |\n".repeat(rows)
    }

    /// The scan as it was before it went over the ranges once: every range at every byte.
    fn skipped_ranges_slow(text: &str, code: Vec<(usize, usize)>, defs: &HashSet<String>) -> Vec<(usize, usize)> {
        let b = text.as_bytes();
        let mut out = code;
        let mut i = 0;
        while i < b.len() {
            if out.iter().any(|&(s, e)| s <= i && i < e) {
                i += 1;
                continue;
            }
            // One step of the real scan from here, with no code in its way.
            let one = link_at(text, i, defs);
            match one {
                Some(e) if e > i => {
                    out.push((i, e));
                    i = e;
                }
                _ => i += text[i..].chars().next().map_or(1, char::len_utf8),
            }
        }
        out
    }

    /// Fourth review (P3): one pass over ordered ranges marks the same bytes as before.
    #[test]
    fn skipped_ranges_are_ordered_and_the_same_as_before() {
        let parts = [
            "KYWA", " ", "한글", "`", "``", "[", "]", "[[", "]]", "![", "(", ")", "[ref]", "[a](b)", "<a ", ">",
            "#태그", "www.x.kr", "\n", "|", "\\", "😀",
        ];
        let defs = HashSet::from(["ref".to_string()]);
        let mut seed: u64 = 11;
        let mut next = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (seed >> 33) as usize
        };
        for _ in 0..20_000 {
            let text: String = (0..next() % 24).map(|_| parts[next() % parts.len()]).collect();
            let p = if next() % 4 == 0 { text.find('\n').map_or(0, |i| i + 1) } else { 0 };
            let mut code = vec![(0, p)];
            code.extend(code_spans(&text[p..]).into_iter().map(|(a, b)| (p + a, p + b)));
            let slow = skipped_ranges_slow(&text, code.clone(), &defs);
            let fast = skipped_ranges(&text, code, &defs);
            assert!(fast.windows(2).all(|w| w[0].1 <= w[1].0) && fast.iter().all(|r| r.0 < r.1), "{text:?} {fast:?}");
            let marks = |r: &[(usize, usize)]| {
                (0..text.len()).map(|i| r.iter().any(|&(s, e)| s <= i && i < e)).collect::<Vec<_>>()
            };
            assert_eq!(marks(&fast), marks(&slow), "{text:?}");
        }
    }

    /// Fourth review (P3): a long table full of links took time by the square of its rows
    /// (8,000 rows: 12 s in a release build, with the vault locked; now 15 ms). The limit leaves room
    /// for a debug build on a busy machine.
    #[test]
    fn a_long_table_of_links_is_scanned_in_one_pass() {
        let text = link_table(8_000);
        let t = Instant::now();
        assert_eq!(find_in(&text, &names(&[("KYWA", false)])).len(), 8_000);
        assert!(t.elapsed().as_secs() < 5, "{:?}", t.elapsed());
    }

    /// Review fix: `[KYWA][ref]` used to become `[[[KYWA]]][ref]`.
    #[test]
    fn skips_reference_links_and_their_definitions() {
        let n = [("KYWA", true)];
        let text = "[KYWA][ref] [KYWA][] [KYWA] [Kywa 소개] [KYWA 없음]\n\
            ![KYWA][ref] 본문 KYWA\n\n[ref]: https://x.kr\n[kywa]: https://y.kr \"KYWA\"\n[Kywa  소개]: z.md\n";
        let f = find_in(text, &names(&n));
        assert_eq!(f.iter().map(|f| (f.line, &text[f.start..f.end])).collect::<Vec<_>>(), [(2, "KYWA")]);
        // A footnote definition is text.
        assert_eq!(found("[^1]: KYWA 각주\n", &n), ["KYWA"]);
    }

    #[test]
    fn longest_name_wins_and_matches_do_not_overlap() {
        let mut n = names(&[("진흥원", true), ("청소년활동진흥원", false)]);
        n.sort_by_key(|n| std::cmp::Reverse(n.chars.len()));
        let text = "청소년활동진흥원과 진흥원";
        let f = find_in(text, &n);
        let got: Vec<&str> = f.iter().map(|f| &text[f.start..f.end]).collect();
        assert_eq!(got, ["청소년활동진흥원", "진흥원"]);
    }

    #[test]
    fn finds_mentions_of_name_and_aliases_and_links_them() {
        let (dir, v) = vault();
        v.create_folder("", "기관").unwrap();
        note(&v, "기관", "한국청소년활동진흥원", "---\naliases: [KYWA, 청소년활동진흥원]\n---\n본문\n");
        note(&v, "", "회의", "KYWA와 회의.\r\n한국청소년활동진흥원 담당자\r\n이미 [[KYWA]] 연결\r\n");
        note(&v, "", "메모", "청소년활동진흥원은 `KYWA` 아님\n| 표 | KYWA |\n");
        let m = unlinked_mentions(&v, "기관/한국청소년활동진흥원.md", false).unwrap();
        assert_eq!(
            texts(&m),
            [
                ("메모.md".into(), 1, "청소년활동진흥원".into()),
                ("메모.md".into(), 2, "KYWA".into()),
                ("회의.md".into(), 1, "KYWA".into()),
                ("회의.md".into(), 2, "한국청소년활동진흥원".into()),
            ]
        );
        assert_eq!(m.items[0].link, "[[한국청소년활동진흥원|청소년활동진흥원]]");
        assert_eq!(m.items[1].link, "[[KYWA]]"); // a table cell can't hold `|`
        assert_eq!(m.items[3].link, "[[한국청소년활동진흥원]]");
        assert_eq!((m.items[2].before.as_str(), m.items[2].after.as_str()), ("", "와 회의."));

        let asked: Vec<MentionAt> = m
            .items
            .iter()
            .filter(|i| i.path == "회의.md")
            .map(|i| MentionAt { path: i.path.clone(), line: i.line, at: i.at, text: i.text.clone() })
            .collect();
        let r = link_mentions(&v, "기관/한국청소년활동진흥원.md", &asked, false).unwrap();
        assert_eq!((r.linked, r.skipped, r.notes.clone()), (2, 0, vec!["회의.md".to_string()]));
        // Only the mentions changed; CRLF and the rest stay byte for byte.
        assert_eq!(
            fs::read_to_string(dir.path().join("회의.md")).unwrap(),
            "[[한국청소년활동진흥원|KYWA]]와 회의.\r\n[[한국청소년활동진흥원]] 담당자\r\n이미 [[KYWA]] 연결\r\n"
        );
        // The links now count as backlinks, and the mentions are gone.
        assert_eq!(v.backlinks("기관/한국청소년활동진흥원.md").unwrap().len(), 3);
        let after = unlinked_mentions(&v, "기관/한국청소년활동진흥원.md", false).unwrap();
        assert!(after.items.iter().all(|i| i.path != "회의.md"));
        // The version before is in the history.
        let versions = v.history().list("회의.md").unwrap();
        let texts: Vec<String> = versions.iter().map(|m| v.history().content(m.id).unwrap()).collect();
        assert!(texts.iter().any(|t| t.starts_with("KYWA와 회의.")), "{texts:?}");
    }

    #[test]
    fn a_changed_note_is_skipped_not_overwritten() {
        let (dir, v) = vault();
        note(&v, "", "LX홀딩스", "");
        note(&v, "", "a", "LX홀딩스와 계약\n");
        let m = unlinked_mentions(&v, "LX홀딩스.md", false).unwrap();
        assert_eq!(m.items.len(), 1);
        let asked = MentionAt { path: "a.md".into(), line: 1, at: 0, text: "LX홀딩스".into() };
        fs::write(dir.path().join("a.md"), "새 줄\nLX홀딩스와 계약\n").unwrap();
        let r = link_mentions(&v, "LX홀딩스.md", &[asked], false).unwrap();
        assert_eq!((r.linked, r.skipped), (0, 1));
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "새 줄\nLX홀딩스와 계약\n");
    }

    /// Review fix: a request from the panel of the folder open before is refused, not run in
    /// the folder open now (which may hold a note at the same path).
    #[test]
    fn a_request_for_another_folder_writes_nothing() {
        let (_old, old) = vault();
        let (dir, v) = vault();
        note(&v, "", "LX홀딩스", "");
        note(&v, "", "a", "LX홀딩스와 계약\n");
        let asked = MentionAt { path: "a.md".into(), line: 1, at: 0, text: "LX홀딩스".into() };
        let old_root = old.root().display().to_string();
        let err = link_mentions_in(&v, &old_root, "LX홀딩스.md", std::slice::from_ref(&asked), false).unwrap_err();
        assert_eq!(err.code(), "vault_changed");
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "LX홀딩스와 계약\n");
        assert!(v.history().list("a.md").unwrap().len() <= 1, "no history entry either");
        let root = v.root().display().to_string();
        let r = link_mentions_in(&v, &root, "LX홀딩스.md", &[asked], false).unwrap();
        assert_eq!(r.linked, 1);
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "[[LX홀딩스]]와 계약\n");
    }

    /// Review fix: `[[Node.js]]` opens as an attachment, so names that look like files are
    /// linked with the note name and `.md` in front.
    #[test]
    fn names_that_look_like_files_link_to_the_note() {
        let (dir, v) = vault();
        note(&v, "", "Node.js", "");
        note(&v, "", "웹", "---\naliases: [ASP.NET]\n---\n");
        note(&v, "", "a", "Node.js와 ASP.NET\n| Node.js | ASP.NET |\n");
        let n = unlinked_mentions(&v, "Node.js.md", false).unwrap();
        assert_eq!(n.items.iter().map(|i| i.link.as_str()).collect::<Vec<_>>(), ["[[Node.js.md|Node.js]]"]);
        let at = |m: &Mentions| {
            m.items
                .iter()
                .map(|i| MentionAt { path: i.path.clone(), line: i.line, at: i.at, text: i.text.clone() })
                .collect::<Vec<_>>()
        };
        link_mentions(&v, "Node.js.md", &at(&n), false).unwrap();
        let w = unlinked_mentions(&v, "웹.md", false).unwrap();
        assert_eq!(w.items.iter().map(|i| i.link.as_str()).collect::<Vec<_>>(), ["[[웹|ASP.NET]]"]);
        link_mentions(&v, "웹.md", &at(&w), false).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("a.md")).unwrap(),
            "[[Node.js.md|Node.js]]와 [[웹|ASP.NET]]\n| Node.js | ASP.NET |\n"
        );
        assert_eq!(v.index().resolve("Node.js.md").unwrap().as_deref(), Some("Node.js.md"));
        assert!(!looks_like_file("메모") && !looks_like_file("a.md") && looks_like_file("견적서.xlsx"));
    }

    /// An open note's text (with typing not yet saved) is linked in memory; the file is not touched.
    #[test]
    fn link_text_links_the_given_text_only() {
        let (dir, v) = vault();
        note(&v, "", "LX홀딩스", "");
        note(&v, "", "a", "LX홀딩스와 계약\n");
        let asked = MentionAt { path: "a.md".into(), line: 1, at: 0, text: "LX홀딩스".into() };
        let typed = "LX홀딩스와 계약\n새로 친 글\n";
        let r = link_text(&v, "LX홀딩스.md", typed, std::slice::from_ref(&asked), false).unwrap();
        assert_eq!((r.text.as_str(), r.linked, r.skipped), ("[[LX홀딩스]]와 계약\n새로 친 글\n", 1, 0));
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "LX홀딩스와 계약\n");
        // Typed over in the editor: not found as listed, so left alone.
        let r = link_text(&v, "LX홀딩스.md", "앞에 LX홀딩스와\n", &[asked], false).unwrap();
        assert_eq!((r.text.as_str(), r.linked, r.skipped), ("앞에 LX홀딩스와\n", 0, 1));
    }

    #[test]
    fn short_names_only_when_asked() {
        let (_d, v) = vault();
        note(&v, "", "AI", "");
        note(&v, "", "a", "AI 도입 검토\n");
        assert_eq!(unlinked_mentions(&v, "AI.md", false).unwrap().total, 0);
        let m = unlinked_mentions(&v, "AI.md", true).unwrap();
        assert_eq!(texts(&m), [("a.md".into(), 1, "AI".into())]);
    }

    #[test]
    fn a_title_another_note_wins_links_by_path() {
        let (_d, v) = vault();
        note(&v, "", "회의록", "");
        v.create_folder("", "깊은").unwrap();
        note(&v, "깊은", "회의록", "");
        note(&v, "", "a", "회의록 정리\n");
        let m = unlinked_mentions(&v, "깊은/회의록.md", false).unwrap();
        assert_eq!(m.items[0].link, "[[깊은/회의록|회의록]]");
    }

    #[test]
    fn renaming_a_note_keeps_its_alias_links() {
        let (dir, v) = vault();
        note(&v, "", "한국청소년활동진흥원", "---\naliases: [KYWA]\n---\n");
        note(&v, "", "a", "[[KYWA]] [[한국청소년활동진흥원]]\n");
        let preview = v.preview_relocate("한국청소년활동진흥원.md", "진흥원.md").unwrap();
        assert_eq!(preview[0].count, 1); // only the file-name link needs rewriting
        v.rename("한국청소년활동진흥원.md", "진흥원", true).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "[[KYWA]] [[진흥원]]\n");
        assert_eq!(v.index().resolve("kywa").unwrap().as_deref(), Some("진흥원.md"));
        assert_eq!(v.backlinks("진흥원.md").unwrap().len(), 2);
    }

    /// `cargo test --release -- --ignored --nocapture perf_link_table`
    #[test]
    #[ignore]
    fn perf_link_table() {
        for rows in [1_000, 2_000, 4_000, 8_000, 16_000] {
            let text = link_table(rows);
            let t = Instant::now();
            let n = find_in(&text, &names(&[("KYWA", false)])).len();
            println!("{rows} rows: {:?}, {n} found", t.elapsed());
        }
    }

    /// `cargo test --release -- --ignored --nocapture perf_5k`
    #[test]
    #[ignore]
    fn perf_5k_notes() {
        let (dir, v) = vault();
        let words = ["업무개선", "회의록", "프로젝트", "일정", "검토", "보고서", "자동화", "노트", "고객", "요구사항"];
        let mut seed: u64 = 7;
        let mut next = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (seed >> 33) as usize
        };
        for i in 0..5_000 {
            let mut body = String::from("---\ntags: [업무]\n---\n");
            let target = 1000 + next() % 2000;
            while body.len() < target {
                body.push_str(words[next() % words.len()]);
                body.push(if next() % 8 == 0 { '\n' } else { ' ' });
                if next() % 400 == 0 {
                    body.push_str("KYWA와 ");
                }
                if next() % 900 == 0 {
                    body.push_str("청소년활동진흥원은 ");
                }
            }
            if i % 200 == 7 {
                body.push_str("\n정보화사업단과 협의\n");
            }
            let p = dir.path().join(format!("폴더{}", i % 50));
            fs::create_dir_all(&p).unwrap();
            fs::write(p.join(format!("노트{i}.md")), &body).unwrap();
        }
        fs::write(dir.path().join("한국청소년활동진흥원.md"), "---\naliases: [KYWA, 청소년활동진흥원]\n---\n").unwrap();
        let t = Instant::now();
        v.index().scan(dir.path()).unwrap();
        println!("scan 5k: {} ms", t.elapsed().as_millis());
        for _ in 0..3 {
            let t = Instant::now();
            let m = unlinked_mentions(&v, "한국청소년활동진흥원.md", false).unwrap();
            let ms = t.elapsed().as_millis();
            let notes: HashSet<&str> = m.items.iter().map(|i| i.path.as_str()).collect();
            println!("mentions: {ms} ms, total {}, shown {}, notes {}", m.total, m.items.len(), notes.len());
        }
        // A usual case: a name some 25 notes mention, and one nobody does.
        fs::write(dir.path().join("정보화사업단.md"), "").unwrap();
        fs::write(dir.path().join("아무도안쓰는이름.md"), "").unwrap();
        v.index().scan(dir.path()).unwrap();
        for name in ["정보화사업단.md", "아무도안쓰는이름.md"] {
            let t = Instant::now();
            let m = unlinked_mentions(&v, name, false).unwrap();
            println!("mentions {name}: {} ms, total {}", t.elapsed().as_millis(), m.total);
        }
        let t = Instant::now();
        let r = v.index().resolve("kywa").unwrap();
        println!("resolve alias: {} us -> {r:?}", t.elapsed().as_micros());
        let t = Instant::now();
        let b = v.backlinks("한국청소년활동진흥원.md").unwrap();
        println!("backlinks: {} ms ({})", t.elapsed().as_millis(), b.len());
        let t = Instant::now();
        let n = v.index().notes().unwrap();
        println!("notes(): {} ms ({})", t.elapsed().as_millis(), n.len());
    }
}

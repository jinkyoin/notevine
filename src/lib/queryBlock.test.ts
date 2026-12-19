import { describe, expect, it } from "vitest";
import { MODIFIED, TITLE } from "./folderTable";
import { cellText, emptySpec, FOLDER, listText, parseList, parseQueryBlock, parseWhere, resolveDate, serializeQueryBlock, toRequest, writesBack, type Cond, type QuerySpec } from "./queryBlock";

const today = new Date(2026, 11, 18, 15, 30);

describe("parseQueryBlock", () => {
  it("reads the example of the request", () => {
    const { spec, warnings } = parseQueryBlock("where: type = 회의록 그리고 #LX홀딩스\nshow: 제목, date, status\nsort: date desc");
    expect(warnings).toEqual([]);
    expect(spec).toEqual<QuerySpec>({
      from: [],
      where: [
        { kind: "prop", key: "type", op: "eq", value: "회의록" },
        { kind: "tag", tag: "LX홀딩스" },
      ],
      show: ["제목", "date", "status"],
      sort: [{ key: "date", desc: true }],
      limit: null,
    });
  });

  it("takes Korean line names, several where lines, folders and a limit", () => {
    const { spec, warnings } = parseQueryBlock(
      "폴더: /업무/회의/, 프로젝트\n조건: status != 완료\n\n// 메모\n조건: date >= today-30\n정렬: date 내림차순, 제목\n최대: 9999\nWhere: #a",
    );
    expect(warnings).toEqual([]);
    expect(spec.from).toEqual(["업무/회의", "프로젝트"]);
    expect(spec.where).toEqual([
      { kind: "prop", key: "status", op: "ne", value: "완료" },
      { kind: "prop", key: "date", op: "ge", value: "today-30" },
      { kind: "tag", tag: "a" },
    ]);
    expect(spec.sort).toEqual([
      { key: "date", desc: true },
      { key: "제목", desc: false },
    ]);
    expect(spec.limit).toBe(500);
  });

  it("reports what it doesn't understand and keeps the rest", () => {
    const { spec, warnings } = parseQueryBlock("이상한 줄\nwhere: type = 회의록 or type = 보고\nlimit: 많이\nshow: title");
    expect(warnings).toEqual(["이상한 줄", "where: type = 회의록 or type = 보고", "limit: 많이"]);
    expect(spec.where).toHaveLength(2);
    expect(spec.show).toEqual(["title"]);
  });
});

describe("parseWhere", () => {
  it("reads operators with or without spaces, quotes, empties and text", () => {
    expect(parseWhere('status="진행 중" title~주간 deadline = and owner != "" 단어 "정확한 구" type:회의록 n>3 n<=5')).toEqual([
      { kind: "prop", key: "status", op: "eq", value: "진행 중" },
      { kind: "prop", key: "title", op: "contains", value: "주간" },
      { kind: "prop", key: "deadline", op: "empty", value: "" },
      { kind: "prop", key: "owner", op: "filled", value: "" },
      { kind: "text", text: "단어" },
      { kind: "text", text: "정확한 구" },
      { kind: "prop", key: "type", op: "eq", value: "회의록" },
      { kind: "prop", key: "n", op: "gt", value: "3" },
      { kind: "prop", key: "n", op: "le", value: "5" },
    ]);
  });

  it("keeps web addresses and nested tags whole", () => {
    expect(parseWhere("https://a.com/x?y=1 #회사/LX")).toEqual([
      { kind: "text", text: "https://a.com/x?y=1" },
      { kind: "tag", tag: "회사/LX" },
    ]);
  });

  it("quoted keys and escaped quotes", () => {
    expect(parseWhere('"담당 부서" = "기획 \\"팀\\""')).toEqual([{ kind: "prop", key: "담당 부서", op: "eq", value: '기획 "팀"' }]);
  });
});

describe("serializeQueryBlock", () => {
  it("writes English names and reads back the same", () => {
    const spec: QuerySpec = {
      from: ["업무/회의"],
      where: [
        { kind: "prop", key: "type", op: "eq", value: "회의록" },
        { kind: "tag", tag: "LX홀딩스" },
        { kind: "prop", key: "status", op: "ne", value: "진행 중" },
        { kind: "prop", key: "담당 부서", op: "filled", value: "" },
        { kind: "prop", key: "x", op: "eq", value: "and" },
        { kind: "text", text: "예산 회의" },
        { kind: "text", text: "보고" },
      ],
      show: ["title", "date", "status"],
      sort: [{ key: "date", desc: true }],
      limit: 50,
    };
    const text = serializeQueryBlock(spec);
    expect(text).toBe(
      'from: 업무/회의\nwhere: type = 회의록 and #LX홀딩스 and status != "진행 중" and "담당 부서" != "" and x = "and" and "예산 회의" and 보고\nshow: title, date, status\nsort: date desc\nlimit: 50',
    );
    expect(parseQueryBlock(text)).toEqual({ spec, warnings: [] });
  });

  it("leaves defaults out", () => {
    expect(serializeQueryBlock({ from: [], where: [], show: [], sort: [], limit: null })).toBe("");
  });
});

describe("text words that are also connectors (review P2-5)", () => {
  it("and, or, 그리고, 또는 as text conditions survive a write and a read", () => {
    const where: Cond[] = ["and", "or", "그리고", "또는", "AND", "Or", "#아님", "a=b", 'say "hi"', "back\\slash", "보통"].map((text) => ({ kind: "text", text }));
    const spec: QuerySpec = { from: [], where, show: [], sort: [], limit: null };
    const text = serializeQueryBlock(spec);
    expect(text).toBe('where: "and" and "or" and "그리고" and "또는" and "AND" and "Or" and "#아님" and "a=b" and "say \\"hi\\"" and back\\slash and 보통');
    expect(parseQueryBlock(text)).toEqual({ spec, warnings: [] });
  });
});

describe("comma lists with quotes (review P2-6)", () => {
  it("keeps quoted commas, quotes and backslashes in folders, columns and sort names", () => {
    const spec: QuerySpec = {
      from: ["업무, 2026", "프로젝트", 'a "b"', "c\\d"],
      where: [],
      show: ["title", "담당, 부서", " 앞뒤 공백 "],
      sort: [
        { key: "담당, 부서", desc: true },
        { key: "x desc", desc: false },
        { key: "date", desc: true },
      ],
      limit: null,
    };
    const text = serializeQueryBlock(spec);
    expect(text).toBe(
      'from: "업무, 2026", 프로젝트, "a \\"b\\"", "c\\\\d"\nshow: title, "담당, 부서", " 앞뒤 공백 "\nsort: "담당, 부서" desc, "x desc" asc, date desc',
    );
    expect(parseQueryBlock(text)).toEqual({ spec, warnings: [] });
  });

  it("reads hand-written lists the same way", () => {
    expect(parseList('"업무, 2026" , 프로젝트,, "열린 따옴표, 끝')).toEqual(["업무, 2026", "프로젝트", "열린 따옴표, 끝"]);
    expect(parseQueryBlock('sort: "담당, 부서" 내림차순, 제목').spec.sort).toEqual([
      { key: "담당, 부서", desc: true },
      { key: "제목", desc: false },
    ]);
    for (const xs of [["a"], ["a, b", "c"], ['"', "\\", ","], ["공백 있음"]]) expect(parseList(listText(xs))).toEqual(xs);
  });
});

describe("toRequest", () => {
  it("resolves today, built-in columns and the template folder", () => {
    const { spec } = parseQueryBlock("where: date >= 오늘-7 and 제목 ~ 회의\nsort: 폴더, modified desc");
    const { query, warnings } = toRequest(spec, { today, templateFolder: "90.템플릿" });
    expect(warnings).toEqual([]);
    expect(query).toEqual({
      text: [],
      tags: [],
      folders: [],
      exclude: ["90.템플릿"],
      conds: [
        { key: "date", op: "ge", value: "2026-12-11" },
        { key: TITLE, op: "contains", value: "회의" },
      ],
      sort: [
        { key: FOLDER, desc: false },
        { key: MODIFIED, desc: true },
      ],
      limit: 100,
    });
  });

  it("turns modified dates into local day bounds", () => {
    const d0 = new Date(2026, 11, 1).getTime();
    const d1 = new Date(2026, 11, 2).getTime();
    const conds = (w: string) => toRequest(parseQueryBlock(`where: ${w}`).spec, { today }).query.conds;
    expect(conds("modified = 2026-12-01")).toEqual([
      { key: MODIFIED, op: "ge", value: String(d0) },
      { key: MODIFIED, op: "lt", value: String(d1) },
    ]);
    expect(conds("수정일 > 2026-12-01")).toEqual([{ key: MODIFIED, op: "ge", value: String(d1) }]);
    expect(conds("modified <= 2026-12-01")).toEqual([{ key: MODIFIED, op: "lt", value: String(d1) }]);
    const bad = toRequest(parseQueryBlock("where: modified != 2026-12-01 and modified > 어제").spec, { today });
    expect(bad.query.conds).toEqual([]);
    expect(bad.warnings).toHaveLength(2);
  });

  it("sorts by modified date, newest first, by default", () => {
    expect(toRequest(parseQueryBlock("").spec, { today }).query.sort).toEqual([{ key: MODIFIED, desc: true }]);
  });
});

describe("resolveDate and cellText", () => {
  it("today ± days, crossing months", () => {
    expect(resolveDate("today", today)).toBe("2026-12-18");
    expect(resolveDate("TODAY+14", today)).toBe("2027-01-01");
    expect(resolveDate("오늘 - 18", today)).toBe("2026-11-30");
    expect(resolveDate("2026-01-01", today)).toBe("2026-01-01");
  });

  it("reads built-in columns and property keys ignoring case", () => {
    const row = { path: "업무/회의/a.md", title: "a", mtime: new Date(2026, 11, 3, 9).getTime(), props: { Status: "진행" } };
    expect(cellText(row, "제목")).toBe("a");
    expect(cellText(row, "modified")).toBe("2026-12-03");
    expect(cellText(row, "folder")).toBe("업무/회의");
    expect(cellText(row, "status")).toBe("진행");
    expect(cellText(row, "없음")).toBe("");
    expect(cellText({ ...row, path: "a.md" }, "폴더")).toBe("");
  });
});

describe("tags with quotes, spaces or backslashes (review fix1 P2-3)", () => {
  it("writes them as #\"…\" and reads the same tag back", () => {
    const tags = ['a"b', "회의 록", "a\\b", 'x\\"', "LX홀딩스/예산", "a=b", "and", "#"];
    for (const tag of tags) {
      const spec: QuerySpec = { ...emptySpec(), where: [{ kind: "tag", tag }, { kind: "text", text: "b" }] };
      expect(parseQueryBlock(serializeQueryBlock(spec))).toEqual({ spec, warnings: [] });
      expect(writesBack(spec)).toBe(true);
    }
    expect(serializeQueryBlock({ ...emptySpec(), where: [{ kind: "tag", tag: 'a"b' }] })).toBe('where: #"a\\"b"');
    expect(serializeQueryBlock({ ...emptySpec(), where: [{ kind: "tag", tag: "LX홀딩스" }] })).toBe("where: #LX홀딩스");
    // Hand-written: #"…" next to other conditions; an empty one is told, not taken as every note.
    expect(parseWhere('#"회의 록" and type = a')).toEqual<Cond[]>([
      { kind: "tag", tag: "회의 록" },
      { kind: "prop", key: "type", op: "eq", value: "a" },
    ]);
    const warnings: string[] = [];
    expect(parseWhere('#"" 예산', warnings)).toEqual<Cond[]>([{ kind: "text", text: "예산" }]);
    expect(warnings).toEqual(['#""']);
  });

  it("refuses a spec the block text can't hold, instead of writing other conditions", () => {
    for (const where of [[{ kind: "tag", tag: "a\nb" }], [{ kind: "text", text: "a\nb" }], [{ kind: "prop", key: "k", op: "eq", value: "a\rb" }]] as Cond[][])
      expect(writesBack({ ...emptySpec(), where })).toBe(false);
    expect(writesBack({ ...emptySpec(), from: ["a\nb"] })).toBe(false);
    expect(writesBack({ ...emptySpec(), show: ["title", "status"], sort: [{ key: "date", desc: true }], limit: 20 })).toBe(true);
  });
});

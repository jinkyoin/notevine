import { describe, expect, it } from "vitest";
import { breaksToLines, escapedBreaks, linesToBreaks } from "./cellBreak";

describe("cell line breaks (FR-EDT-12, FR-EDT-13)", () => {
  it("reads every spelling of <br> as a line break", () => {
    expect(breaksToLines("가<br>나<br/>다<br />라<BR>마<Br/>")).toBe("가\n나\n다\n라\n마\n");
  });

  it("leaves other tags and look-alikes alone", () => {
    expect(breaksToLines("<b>x</b> <bra> &lt;br&gt; <br x>")).toBe("<b>x</b> <bra> &lt;br&gt; <br x>");
  });

  it("writes each line break as <br>, Windows ones too", () => {
    expect(linesToBreaks("가\n나\r\n다\r라")).toBe("가<br>나<br>다<br>라");
    expect(linesToBreaks("한 줄")).toBe("한 줄");
  });

  it("turns only escaped <br> back into a tag", () => {
    expect(escapedBreaks("가&lt;br&gt;나&lt;BR /&gt;다 &lt;b&gt;")).toBe("가<br>나<br>다 &lt;b&gt;");
  });
});

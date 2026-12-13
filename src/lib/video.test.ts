import { describe, expect, it } from "vitest";
import { VIDEO_FILE, youtubeEmbedUrl, youtubeId, youtubeStart } from "./video";

describe("youtube addresses", () => {
  it("finds the video id in the usual forms", () => {
    expect(youtubeId("https://youtube.com/watch?v=muJUP35k04c&si=D8NpyBJPbYEW0FOi")).toBe("muJUP35k04c");
    expect(youtubeId("https://www.youtube.com/watch?feature=share&v=muJUP35k04c")).toBe("muJUP35k04c");
    expect(youtubeId("https://m.youtube.com/watch?v=muJUP35k04c")).toBe("muJUP35k04c");
    expect(youtubeId("https://youtu.be/muJUP35k04c?si=x")).toBe("muJUP35k04c");
    expect(youtubeId("https://www.youtube.com/shorts/muJUP35k04c")).toBe("muJUP35k04c");
    expect(youtubeId("https://www.youtube.com/live/muJUP35k04c?si=a")).toBe("muJUP35k04c");
    expect(youtubeId("https://www.youtube-nocookie.com/embed/muJUP35k04c")).toBe("muJUP35k04c");
  });

  it("is null for other pages and broken ids", () => {
    expect(youtubeId("https://www.youtube.com/@channel")).toBeNull();
    expect(youtubeId("https://youtube.com/watch?v=short")).toBeNull();
    expect(youtubeId("https://evil.com/watch?v=muJUP35k04c")).toBeNull();
    expect(youtubeId("https://notyoutube.com/watch?v=muJUP35k04c")).toBeNull();
    expect(youtubeId("첨부/a.mp4")).toBeNull();
  });

  it("keeps the start time", () => {
    expect(youtubeStart("https://youtu.be/muJUP35k04c?t=90")).toBe(90);
    expect(youtubeStart("https://youtube.com/watch?v=muJUP35k04c&t=1m5s")).toBe(65);
    expect(youtubeStart("https://youtube.com/watch?v=muJUP35k04c")).toBe(0);
  });

  it("plays from the no-cookie host", () => {
    expect(youtubeEmbedUrl("muJUP35k04c", 0)).toBe("https://www.youtube-nocookie.com/embed/muJUP35k04c?rel=0");
    expect(youtubeEmbedUrl("muJUP35k04c", 65)).toBe("https://www.youtube-nocookie.com/embed/muJUP35k04c?rel=0&start=65");
  });

  it("knows video files", () => {
    expect(VIDEO_FILE.test("첨부/a.MP4")).toBe(true);
    expect(VIDEO_FILE.test("a.webm")).toBe(true);
    expect(VIDEO_FILE.test("a.mov")).toBe(true);
    expect(VIDEO_FILE.test("a.png")).toBe(false);
  });
});

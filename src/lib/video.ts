// 노트에 넣은 동영상: 유튜브 주소(![제목](유튜브 주소))와 첨부 동영상 파일.
// 유튜브는 노트를 열면 그 자리에 플레이어를 띄운다(사용자 요청, 2026-12-13). 자동 재생은 하지 않는다.
import { tx } from "../i18n";

/** Attached video files the webview can play. */
export const VIDEO_FILE = /\.(mp4|m4v|webm|mov|ogv)$/i;

const YT_HOSTS = /^(?:(?:www|m|music)\.)?(?:youtube\.com|youtube-nocookie\.com)$/i;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

/** The video id of a YouTube address (watch, youtu.be, shorts, live, embed), or null. */
export function youtubeId(address: string): string | null {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  let id: string | null = null;
  if (/^(?:www\.)?youtu\.be$/i.test(u.hostname)) id = u.pathname.split("/")[1] ?? null;
  else if (YT_HOSTS.test(u.hostname)) {
    const [first, second] = u.pathname.split("/").slice(1);
    id = first === "watch" ? u.searchParams.get("v") : ["shorts", "live", "embed", "v"].includes(first) ? (second ?? null) : null;
  }
  return id && YT_ID.test(id) ? id : null;
}

/** Where a YouTube address starts playing, in seconds (`t=90`, `t=1m5s`, `start=90`). */
export function youtubeStart(address: string): number {
  let t: string | null = null;
  try {
    const u = new URL(address);
    t = u.searchParams.get("t") ?? u.searchParams.get("start");
  } catch {
    return 0;
  }
  if (!t) return 0;
  if (/^\d+s?$/.test(t)) return parseInt(t, 10);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);
  return m ? (+(m[1] ?? 0)) * 3600 + (+(m[2] ?? 0)) * 60 + +(m[3] ?? 0) : 0;
}

/** The player address: the no-cookie host. It does not play until the player is pressed. */
export function youtubeEmbedUrl(id: string, start: number): string {
  return `https://www.youtube-nocookie.com/embed/${id}?rel=0${start > 0 ? `&start=${start}` : ""}`;
}

/** The YouTube player itself, shown in place. Read view and editor share it. */
export function youtubeBox(id: string, start: number, title: string): HTMLElement {
  const box = document.createElement("span");
  box.className = "nv-video nv-video-yt playing";
  const frame = document.createElement("iframe");
  frame.className = "nv-video-frame";
  frame.src = youtubeEmbedUrl(id, start);
  frame.title = title || tx("YouTube 영상");
  frame.allow = "encrypted-media; picture-in-picture; fullscreen";
  frame.allowFullscreen = true;
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  frame.loading = "lazy";
  box.append(frame);
  return box;
}

// 선 아이콘 한 벌: 16px, 선 굵기 1.5, 색은 글자 색(currentColor)을 따른다. 상단바와 단추의 글자 기호를 대신한다.
import type { SVGProps } from "react";

const PATHS = {
  back: "M15 5l-7 7 7 7",
  forward: "M9 5l7 7-7 7",
  down: "M6 9l6 6 6-6",
  command: "M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3",
  settings: "M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4",
  plus: "M12 5v14M5 12h14",
  lock: "M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z",
  table: "M3 5h18v14H3zM3 10h18M9 10v9",
  board: "M3 4h5v16H3zM10 4h5v10h-5zM17 4h4v13h-4z",
  calendar: "M3 6h18v15H3zM3 11h18M8 3v5M16 3v5",
  graph: "M4 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0M16 8a2 2 0 1 0 4 0a2 2 0 1 0-4 0M9 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M8 6.4l8 1.2M7 8l3 8M17 10l-5 6.3",
  web: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  search: "M3 11a8 8 0 1 0 16 0a8 8 0 1 0-16 0M21 21l-4.3-4.3",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, ...rest }: { name: IconName } & Omit<SVGProps<SVGSVGElement>, "name">) {
  return (
    <svg className="ui-icon" viewBox="0 0 24 24" aria-hidden="true" {...rest}>
      <path d={PATHS[name]} />
    </svg>
  );
}

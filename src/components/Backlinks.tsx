// SCR-07 백링크 패널: 현재 노트를 가리키는 노트와 링크가 있는 줄.
import { useEffect, useState } from "react";
import { api, type Backlink } from "../api";
import { useApp } from "../store";
import { openProps } from "./TabBar";
import { PanelFold } from "./PanelFold";
import { UnlinkedMentions } from "./UnlinkedMentions";

import { tx } from "../i18n";
export function useBacklinks(openPath: string | null): Backlink[] {
  const savedSeq = useApp((s) => s.savedSeq);
  const externalSeq = useApp((s) => s.externalSeq);
  const notes = useApp((s) => s.notes);
  const [links, setLinks] = useState<Backlink[]>([]);

  useEffect(() => {
    if (!openPath) return setLinks([]);
    let stale = false;
    api
      .backlinks(openPath)
      .then((l) => !stale && setLinks(l))
      .catch(() => !stale && setLinks([]));
    return () => {
      stale = true;
    };
  }, [openPath, savedSeq, externalSeq, notes]);
  return links;
}

export function Backlinks({ links }: { links: Backlink[] }) {
  const openPath = useApp((s) => s.openPath);
  const openNote = useApp((s) => s.openNote);
  const groups = new Map<string, Backlink[]>();
  for (const l of links) groups.set(l.path, [...(groups.get(l.path) ?? []), l]);

  return (
    <>
      <PanelFold id="backlinks" title={tx("백링크")} count={links.length}>
        {groups.size === 0 ? (
          <p className="muted small pad">{tx("이 노트를 가리키는 링크가 없습니다.")}</p>
        ) : (
          <ul className="backlinks">
            {[...groups].map(([path, items]) => (
              <li key={path}>
                <div className="bl-title" title={path}>
                  {items[0].title}
                </div>
                {items.map((b) => (
                  <button key={b.line} className="bl-line" {...openProps((o) => openNote(b.path, b.line, undefined, o))}>
                    {b.context || tx("{0}번째 줄", b.line)}
                  </button>
                ))}
              </li>
            ))}
          </ul>
        )}
      </PanelFold>
      {openPath?.toLowerCase().endsWith(".md") && <UnlinkedMentions path={openPath} />}
    </>
  );
}

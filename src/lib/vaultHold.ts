// 노트 폴더를 바꾸면 안 되는 작업(PDF 내보내기·인쇄 준비, FR-EXP-01·02) 동안 노트 폴더 전환과 닫기를 막는다.
// 앱 쪽 읽기 명령(read_note·resolve_link 등)은 그 순간 앱이 연 노트 폴더를 읽으므로, 작업 도중 폴더가 바뀌면
// 다른 노트 폴더의 노트가 섞일 수 있다. AI 제안 적용 중 전환을 거절하는 것(store.switchVault)과 같은 방식이다.

const holds = new Map<symbol, string>();

/** Holds the open note folder; `reason` is told to whoever tries to switch. Returns the release (safe to call twice). */
export function holdVault(reason: string): () => void {
  const key = Symbol("vault-hold");
  holds.set(key, reason);
  return () => void holds.delete(key);
}

/** Why the note folder can't be switched or closed now, or null when it can. */
export function vaultHoldReason(): string | null {
  for (const reason of holds.values()) return reason;
  return null;
}

// 보이는 노트 폴더를 닫는 동안(저장 확인을 기다리는 때 포함)에는 PDF 내보내기·인쇄를 시작하지 않는다.
// 닫기와 PDF 준비가 서로를 막아, 둘이 함께 진행되는 때가 없다.
let closing = 0;

/** Marks the shown note folder as being closed; returns the release (safe to call twice). */
export function markVaultClosing(): () => void {
  closing++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    closing--;
  };
}

/** True while the shown note folder is being closed. */
export function vaultClosing(): boolean {
  return closing > 0;
}

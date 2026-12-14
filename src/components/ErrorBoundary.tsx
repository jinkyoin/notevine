// 화면 영역별 오류 경계 (P6, NFR-REL-01). 한 영역(사이드바, 편집기, 오른쪽 패널 등)이 렌더 예외를 내면
// 앱 전체가 흰 화면이 되지 않고 그 영역만 짧은 오류 안내로 바뀐다. 그 영역에 열려 있던 편집기의
// 저장 안 된 글은 보관본으로 남겨, 노트를 다시 열 때 되살릴지 묻는다(lib/emergency, lib/drafts).
import { Component, type ErrorInfo, type ReactNode } from "react";
import { keepDetached, snapshotOpenEditors, type Unsaved } from "../lib/emergency";
import { tx } from "../i18n";

interface Props {
  children: ReactNode;
  /** When it changes (another note opened, …), a failed area tries again by itself. */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
  /** Open editors' unsaved text when the error came; kept once the area is replaced. */
  snapshot: Unsaved[];
  kept: number;
}

export class AreaBoundary extends Component<Props, State> {
  state: State = { error: null, snapshot: [], kept: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    // Read now, while the failed area's editors still hold their text.
    return { error: error instanceof Error ? error : new Error(String(error)), snapshot: snapshotOpenEditors() };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(error, info.componentStack);
    // The failed area is off the page now: keep what its editors had not written.
    const kept = keepDetached(this.state.snapshot);
    this.setState({ snapshot: [], kept });
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.retry();
  }

  retry = () => this.setState({ error: null, snapshot: [], kept: 0 });

  render() {
    const { error, kept } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="area-error" role="alert">
        <p>{tx("이 부분을 표시하지 못했습니다.")}</p>
        {kept > 0 && <p>{tx("편집 중이던 글은 따로 보관했습니다. 노트를 다시 열면 되살릴 수 있습니다.")}</p>}
        <p className="muted small">{error.message}</p>
        <button className="btn small" onClick={this.retry}>
          {tx("다시 시도")}
        </button>
      </div>
    );
  }
}

// 화면 영역별 오류 경계 (P6, NFR-REL-01). 한 영역(사이드바, 편집기, 오른쪽 패널 등)이 렌더 예외를 내면
// 앱 전체가 흰 화면이 되지 않고 그 영역만 짧은 오류 안내로 바뀐다. 그 영역에 열려 있던 편집기의
// 저장 안 된 글은 보관본으로 남겨, 노트를 다시 열 때 되살릴지 묻는다(lib/emergency, lib/drafts).
// 앱 데이터가 보관을 거부하면(저장 공간 부족 등) 글은 메모리에 남고, 이 화면이 그 사실을 알리며 복사·다시 보관을
// 제공한다. 그 글이 남아 있는 동안 [다시 시도]와 앱 종료는 먼저 묻고, 다른 화면을 열어도 이 안내는 남는다.
// 이 화면이 사라져도(노트 폴더 바꾸기 등) 글은 앱 수준 알림(UnkeptNotice)에서 다시 꺼낼 수 있다.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { forgetUnkept, isUnkept, keepDetached, onUnkeptChange, snapshotOpenEditors, type Unkept, type Unsaved } from "../lib/emergency";
import { copyUnkept, keepUnkeptAgain } from "./UnkeptNotice";
import { useApp } from "../store";
import { tx } from "../i18n";

interface Props {
  children: ReactNode;
  /** When it changes (another note opened, …), a failed area tries again by itself (not while it holds unkept text). */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
  /** Open editors' unsaved text when the error came; kept once the area is replaced. */
  snapshot: Unsaved[];
  kept: number;
  /** Texts app data refused: only in memory, until kept again, or given up when asked. */
  unkept: Unkept[];
}

export class AreaBoundary extends Component<Props, State> {
  state: State = { error: null, snapshot: [], kept: 0, unkept: [] };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    // Read now, while the failed area's editors still hold their text.
    return { error: error instanceof Error ? error : new Error(String(error)), snapshot: snapshotOpenEditors() };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(error, info.componentStack);
    // The failed area is off the page now: keep what its editors had not written.
    const { kept, unkept } = keepDetached(this.state.snapshot);
    this.setState((s) => ({ snapshot: [], kept: s.kept + kept, unkept: [...s.unkept, ...unkept] }));
  }

  /** Texts kept again, copied away or given up from the app's notice leave this screen too. */
  private unsubscribe = () => {};
  componentDidMount() {
    this.unsubscribe = onUnkeptChange(() => {
      if (this.state.unkept.some((u) => !isUnkept(u))) this.setState((s) => ({ unkept: s.unkept.filter(isUnkept) }));
    });
  }
  componentWillUnmount() {
    // The texts stay in memory: the app's notice (UnkeptNotice) shows them from now on.
    this.unsubscribe();
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && !this.state.unkept.length && prev.resetKey !== this.props.resetKey) this.reset();
  }

  reset = () => this.setState({ error: null, snapshot: [], kept: 0, unkept: [] });

  /** [다시 시도]: the area is drawn again; text held only here is lost then, so that is asked first. */
  retry = async () => {
    const { unkept } = this.state;
    if (unkept.length) {
      const go = await useApp
        .getState()
        .ask(
          tx("보관하지 못한 글"),
          tx("편집 중이던 글을 보관하지 못해 이 화면에만 남아 있습니다. 다시 시도하면 그 글은 사라집니다. [내용 복사]로 먼저 옮겨 두세요.\n\n그래도 다시 시도할까요?"),
          tx("버리고 다시 시도"),
          { focusCancel: true },
        );
      if (!go) return;
      unkept.forEach(forgetUnkept);
    }
    this.reset();
  };

  copy = () => copyUnkept(this.state.unkept);

  keepAgain = () => {
    const kept = keepUnkeptAgain(this.state.unkept);
    this.setState((s) => ({ unkept: s.unkept.filter(isUnkept), kept: s.kept + kept }));
  };

  render() {
    const { error, kept, unkept } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="area-error" role="alert">
        <p>{tx("이 부분을 표시하지 못했습니다.")}</p>
        {kept > 0 && <p>{tx("편집 중이던 글은 따로 보관했습니다. 노트를 다시 열면 되살릴 수 있습니다.")}</p>}
        {unkept.length > 0 && (
          <>
            <p className="area-error-unkept">
              {tx("편집 중이던 글을 보관하지 못했습니다(저장 공간 부족 등). 이 화면에만 남아 있으니 [내용 복사]로 옮기거나 [다시 보관]을 누르세요.")}
            </p>
            <p>
              <button className="btn small" onClick={this.copy}>
                {tx("내용 복사")}
              </button>{" "}
              <button className="btn small" onClick={this.keepAgain}>
                {tx("다시 보관")}
              </button>
            </p>
          </>
        )}
        <p className="muted small">{error.message}</p>
        <button className="btn small" onClick={() => void this.retry()}>
          {tx("다시 시도")}
        </button>
      </div>
    );
  }
}

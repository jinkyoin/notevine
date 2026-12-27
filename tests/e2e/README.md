# 화면 자동 테스트 (Windows 11)

실제 앱 창을 Playwright로 조작해 확인한다. 앱의 WebView2에 원격 디버깅 포트를 열고 붙는다.

개발용(디버그) 빌드는 설치한 앱과 설정을 나눠 쓴다: 설정 폴더 `%APPDATA%\net.notevine.app.dev`(최근 노트 폴더·트레이 등), WebView2 저장소 `%LOCALAPPDATA%\net.notevine.app.dev\EBWebView`, API 키 이름 "Notevine AI (dev)". Windows 시작 프로그램 등록도 하지 않는다. 그래서 테스트가 임시 노트 폴더를 열어도 설치한 앱의 최근 목록은 바뀌지 않는다. `perf.cjs`만은 릴리스 exe를 띄우므로 설치한 앱의 최근 목록에 측정용 노트 폴더가 남는다.

```bash
node tests/e2e/plugins-canvas.cjs [스크린샷 폴더]  # 플러그인 샌드박스·권한, 캔버스
node tests/e2e/link-candidates.cjs [스크린샷 폴더] # 연결 후보 모아 보기, 공통 플러그인, 폴더 목차
node tests/e2e/graph-focus.cjs [스크린샷 폴더] # 그래프에서 고른 폴더 강조
node tests/e2e/right-panel.cjs [스크린샷 폴더] # 오른쪽 패널의 탭과 접기
node tests/e2e/bundled-plugins.cjs [스크린샷 폴더] # 노트 점검, 회의록 후속 작업, 선택 영역 서식 정리
node tests/e2e/app-colors.cjs [스크린샷 폴더] # 디자인 색상 플러그인
node tests/e2e/collect-plugins.cjs [스크린샷 폴더] # 강조 상자 모아 보기, LLMWiki 출처 점검
node tests/e2e/callout-types.cjs [스크린샷 폴더] # 강조 상자 종류 더하기·고치기·지우기
node tests/e2e/pdf-search.cjs [스크린샷 폴더] [더 넣어 볼 PDF 폴더] # PDF 본문 검색 (시험용 PDF는 스스로 만든다)
node tests/e2e/ai-edits.cjs [폴더] [모델]          # AI 노트 작업 (이 PC의 Ollama로 실제 제안, 노트는 PC 밖으로 안 나감)
node tests/e2e/english-backup.cjs [폴더]            # 영어 화면, Git 백업
node tests/e2e/vault-trust.cjs                      # 받은 노트 폴더가 스스로 실행하는 것이 없는지 (Git·플러그인·CSS·실행 파일·CSP·창 이동)
```

## 기능 시나리오 (day4~6)

```bash
# 1) 개발 모드로 앱 실행 (디버깅 포트 9222)
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222" npm run tauri dev
# 2) 다른 터미널에서
node tests/e2e/day4.cjs   # 링크 자동완성·이동·백링크·이름 변경 시 링크 갱신
node tests/e2e/day5.cjs   # 검색·필터, 빠른 열기, 속성 패널
node tests/e2e/day6.cjs   # 프리셋·업무일지·빠른 메모·아이디어 보드·첨부·히스토리·설정
node tests/e2e/ai.cjs     # AI 도우미 (Claude Code·Codex CLI로 실제 질의, 구독 사용량을 조금 씀)
node tests/e2e/move-menu.cjs   # 우클릭 '다른 폴더로 이동…' (AI 호출 없음)
node tests/e2e/ai-private.cjs  # #비공개 노트가 AI로 나가지 않는지 (AI 호출 없음)
node tests/e2e/ai-web-request.cjs claude # 입력 칸 하나로: 노트 질문은 확인, 웹 요청은 바로 검색, 작성은 열린 노트 제안, 템플릿 형식 (실제 AI·웹 검색)
node tests/e2e/ai-research.cjs claude  # 질문 하나로 노트+웹 조사 → 새 노트 저장 (실제 AI·웹 검색, codex도 가능)
node tests/e2e/format.cjs      # 서식 막대·읽기 모드 (웹 요청 없음 확인 포함)
node tests/e2e/ai-login.cjs    # 로그아웃·미설치일 때 로그인 버튼·설치 안내 (백엔드 응답을 흉내 냄, 실제 로그인 없음)
```

- 개발 모드에서만 열리는 `window.__notevine`(앱 상태)으로 폴더 선택 대화상자 같은 OS 창을 건너뛴다.
- 테스트 노트 폴더와 스크린샷은 `%TEMP%\notevine-e2e`에 만들어진다.

그 밖의 시나리오도 같은 방법으로 실행한다. 파일 이름이 다루는 기능이다.

| 영역 | 파일 |
| --- | --- |
| 편집기 | `callout`, `editor-drop`, `editor-top`, `embed`, `format-tip`, `ime-template`, `rich`, `tag-complete` |
| 탭·창 | `tabs`, `split`, `split-views`, `sidebar-resize`, `menu-edge`, `tray`, `global-memo` |
| 파일 트리·폴더 | `tree-drop`, `tree-link-drop`, `open-external`, `folder-colors`, `folder-table`, `folder-views` |
| 기록 관리 | `preset-para`, `para-actions`, `para-guides`, `search-review-blocks` |
| 첨부·설정 | `pdf-clip`, `pdf-nav`, `settings-extras`, `manual`, `web-clip-images` (페이지 주소를 주면 실제로 접속해 그림이 첨부로 받아지고 화면에 그려지는지 본다) |
| AI | `ai-api` |
| 노트 폴더 막대 | `vault-rail` (폴더 바꾸기·되돌아오기·닫기·순서. 개발 앱의 막대 목록은 잠시 비웠다가 끝나면 되돌린다) |
| 막대 이름·보기 단추, 웹에서 가져오기 | `rail-views-web` (노트 3,000개 전체 표·보드 시간 포함, 네트워크 접속 없음) |
| 탐색기에서 열기 | `open-file` (릴리스 exe를 띄움. 실행 중인 Notevine을 먼저 닫는다. 막대 밖 폴더는 잠깐 연 폴더로 열리는지도 본다) |

## 성능 측정 (NFR-PRF-01~05)

```bash
node scripts/gen-test-vault.mjs "%TEMP%\notevine-e2e\vault10k" 10000   # 1만 노트 + 1MB 노트
npm run tauri build                                                    # 릴리스 빌드
npm run test:e2e:perf                                                  # 릴리스 exe를 직접 띄워 측정
```

측정 항목: 최초 인덱싱(≤60초), 인덱스가 있을 때 시작(≤3초), 검색 20개 평균(≤200ms),
1MB 노트 입력 지연(≤50ms), 유휴 메모리(≤500MB, WebView2 포함), 설치 파일 크기(≤30MB).

알려진 한계: 줄바꿈 없이 1MB가 한 문단인 노트는 입력 지연이 78~100ms다(기준 밖, `knownLimits`로 따로 표시). 마크다운 파서가 편집할 때마다 문단 하나를 통째로 다시 읽기 때문이다. 제목·문단이 있는 일반 1MB 노트는 약 15ms, 한 문단이 약 240KB 이하면 측정되지 않는다.

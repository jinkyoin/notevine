# 노트 폴더 이름·보기 모드·웹에서 가져오기 구현 계획

**목표:** 왼쪽 막대에 폴더 이름 앞 두 글자와 보기 단추를, 상단바에 웹에서 가져오기 메뉴를 둔다.

**설계서:** [2026-12-22-rail-names-views-web-design.md](../specs/2026-12-22-rail-names-views-web-design.md)

**실행 방식:** 한 세션에서 직접 구현한다. 커밋은 사용자가 요청할 때만 한다.

## 공통 조건

- 화면 글은 `tx("…")`로 감싸고 `src/i18n/en.json`에 영어를 넣는다.
- 커밋하지 않은 다른 작업(캔버스 저장, 백업, `editNote`)은 건드리지 않는다.
- 저장 형식을 바꾸지 않고, 메뉴를 여는 것만으로 네트워크에 접속하지 않는다.

## 작업

### 1. 폴더 이름 앞 두 글자

파일: `src/lib/rail.ts`, `src/lib/rail.test.ts`, `src/components/VaultRail.tsx`, `src/App.css`

- [x] 테스트: `railLabel(name: string): string` — 회사 노트 → 회사, A 프로젝트 → A프, notes → No, 📘 공부 → 📘공, 여러 코드로 된 이모지도 한 글자, 가 → 가, 빈 이름 → ?
- [x] `railLetter`를 `railLabel`로 바꾸고 단추 글자를 12px로 줄인다.

### 2. 보기 단추

파일: `src/components/VaultRail.tsx`, `src/components/VaultRail.test.tsx`(새 파일), `src/components/Icon.tsx`, `src/App.css`

- [x] 테스트: 누르면 전체 보기가 열린다. 전체 보기에서 다른 방식을 누르면 탭이 늘지 않는다. 하위 폴더 보기 탭은 남는다. 보이는 방식만 `aria-pressed`. 폴더를 바꾸는 중에는 꺼진다.
- [x] 폴더 목록 위에 고정한다. 목록만 스크롤한다.

### 3. 웹에서 가져오기 메뉴

파일: `src/components/WebMenu.tsx`, `src/components/WebMenu.test.tsx`(새 파일), `src/components/MainLayout.tsx`, `src/appCommands.ts`, `src/webImageFetch.ts`, `src/App.css`

- [x] 테스트: 항목이 등록된 명령을 실행한다. 노트가 화면에 없으면 그림 받기가 꺼지고 이유가 보인다. Esc와 바깥 클릭으로 닫힌다.
- [x] `note.fetchWebImages`의 조건을 `noteOnScreen()`으로 바꾼다.

### 4. 노트가 많을 때

파일: `src-tauri/src/commands.rs`, 필요하면 `FolderTable.tsx`, `FolderBoard.tsx`

- [x] `folder_table`을 `#[tauri::command(async)]`로 바꾼다.
- [x] 노트 3,000개로 표와 보드를 그리는 시간을 잰다. 1초를 넘으면 표 300행, 보드 열마다 100장으로 나눠 그리고 [더 보기]를 붙인다.

### 5. 문서와 확인

- [x] 화면설계서, 요구사항정의서, 사용자매뉴얼을 고치고 노트 폴더 쪽 사본과 맞춘다.
- [x] 타입 검사, 전체 테스트, `cargo fmt`·`clippy`·`test`, 릴리스 빌드.
- [x] 화면에서 막대, 다크 테마, 영어, 창 폭 960px을 확인한다.

## 특히 볼 것

- 이모지와 영문 두 글자가 34px 단추를 넘치지 않는가
- 폴더가 많을 때 보기 단추가 밀려나지 않는가
- PDF나 캔버스가 화면에 있을 때 보기 단추가 잘못 강조되지 않는가
- 폴더 보기나 PDF 뒤에 있는 노트를 그림 받기가 고치지 않는가

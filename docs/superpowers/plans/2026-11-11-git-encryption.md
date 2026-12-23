# Git 백업 내용 암호화 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Git 백업을 켠 노트 폴더에서, 원격에 올라가는 모든 파일 내용을 암호화하고 받을 때 복호화해, 노트 폴더에는 늘 평문이 있게 한다.

**Architecture:** 암호화 형식은 `src-tauri/src/crypt.rs`에 Git과 무관하게 두고 공통 시험 자료로 고정한다(모바일 앱이 나중에 같은 형식을 구현). `notevine.exe`가 Git의 long-running process 필터(clean/smudge), textconv, merge 드라이버를 맡는다. 노트 폴더 단위로 켜며, 켜면 `.gitattributes`와 `.notevine-crypt`가 저장소에 들어가고 `.git/config`에 필터가 등록된다.

**Tech Stack:** Rust (Tauri 2), crates `aes-siv`·`hkdf`·`sha2`(신규), `keyring`(기존), PC에 설치된 Git, React + TypeScript 설정 화면, vitest, cargo test.

**Spec:** `docs/Git-암호화-검토.md` (특히 6~8장)

## Global Constraints

- 내용만 암호화한다. 폴더·노트 이름, 크기, 시각, 커밋 메시지는 드러난다.
- 알고리즘 AES-256-SIV(RFC 5297, 결정적 AEAD). 주 열쇠 32바이트, HKDF-SHA256으로 파생.
- 주 열쇠는 **하나**를 모든 노트 폴더가 함께 쓰고, Windows 자격 증명 관리자(`keyring` crate, 서비스 `Notevine`)에만 둔다. 노트 폴더·`.git`·원격·앱 설정 파일에 두지 않는다.
- 새 기기로는 **복구 코드**로 열쇠를 옮긴다. 비밀번호로 감싼 열쇠 파일은 만들지 않는다. QR 코드는 모바일 앱 작업 때 한다(모바일은 보류 중).
- 노트 폴더 단위로만 켠다. 하위 폴더별 선택은 없다. 켜면 `.gitattributes`·`.gitignore`·`.notevine-crypt` 빼고 전부 암호화한다.
- 암호화를 켤 때 **새 저장소로 시작**한다. 기존 `.git`은 지우지 않고 `.git-before-encryption-YYYYMMDD-HHMMSS`로 옮겨 둔다. 옛 원격 저장소 삭제는 사용자가 한다.
- **평문이 커밋되거나 올라가는 일은 없어야 한다(fail closed).** 열쇠가 없거나 틀리면 clean 필터가 실패하고 백업이 멈춘다.
- Git은 지금처럼 `backup.rs`의 `git()`(`core.fsmonitor=false`, 훅 끔, `protocol.ext.allow=never`)으로만 실행한다. 필터 설정은 Notevine이 직접 쓴 것만 쓴다.
- 화면 문구는 한국어, `src/i18n/en.json`에 영어를 함께 넣는다(i18n 테스트가 검사).
- 새 기능이므로 릴리스 버전은 0.4.0.
- 커밋 메시지 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **이 PC에 열쇠가 없는데 암호화된 노트 폴더를 백업** → 아무것도 커밋되지 않고 "열쇠가 없습니다" 오류(Task 4 테스트 `backup_without_key_commits_nothing`).
2. **원격에 옛 평문 이력이나 다른 열쇠의 저장소가 있음** → merge 전에 멈추고 "새 빈 저장소 주소를 넣으세요"(Task 4 `refuses_a_remote_that_is_not_this_encrypted_repo`).
3. **큰 첨부(수십 MB PDF)** → pkt-line 최대 길이(65516바이트)로 나눠 오가고 바이트 그대로 돌아옴(Task 3 `process_filter_roundtrips_a_large_binary`).
4. **CRLF·BOM·빈 파일** → 바이트 그대로 왕복(Task 1 `roundtrip_keeps_bytes_exactly`).
5. **두 PC가 같은 노트를 고침 / 이진 파일 충돌** → 겹치지 않으면 자동으로 합쳐지고, 겹치면 지금처럼 "합치지 못했습니다"로 멈춤. 이진 파일은 깨진 내용을 쓰지 않음(Task 3 `merge_driver_*`, Task 4 `two_pcs_merge_encrypted_notes`).

---

## File Structure

| 파일 | 책임 |
| --- | --- |
| `src-tauri/src/crypt.rs` (신규) | 형식: 주 열쇠, 파생, 열쇠 식별값, 암·복호화, 복구 코드. Git·OS 의존 없음 |
| `src-tauri/src/crypt_key.rs` (신규) | 이 PC의 열쇠 보관(`KeyStore` trait, keyring 구현, 메모리 구현) |
| `src-tauri/src/git_filter.rs` (신규) | pkt-line, process 필터(clean/smudge), textconv, merge 드라이버, CLI 진입점 |
| `src-tauri/src/backup.rs` | 저장소 암호화 켜기·설정 등록·원격 검사·받기(clone) |
| `src-tauri/src/main.rs`, `lib.rs` | `--git-filter`·`--git-textconv`·`--git-merge`를 Tauri보다 먼저 분기, 명령 등록 |
| `src-tauri/testdata/crypt-vectors.json` (신규) | 공통 시험 자료 |
| `docs/암호화-형식.md` (신규) | 모바일 등 다른 구현을 위한 형식 명세 |
| `src/api.ts`, `src/components/Settings.tsx`, `src/components/CryptKeyDialog.tsx`(신규), `src/components/StartScreen.tsx`, `src/appCommands.ts`, `src/i18n/en.json` | 화면 |

---

### Task 1: 암호화 형식 (`crypt.rs`)과 공통 시험 자료

**Files:**
- Create: `src-tauri/src/crypt.rs`, `src-tauri/testdata/crypt-vectors.json`, `docs/암호화-형식.md`
- Modify: `src-tauri/Cargo.toml` (`aes-siv = "0.7"`, `hkdf = "0.12"`, `sha2 = "0.10"`), `src-tauri/src/lib.rs` (`mod crypt;`)

**Interfaces:**
- Produces:
  - `pub struct MasterKey([u8; 32])`, `MasterKey::generate() -> MasterKey`, `MasterKey::from_bytes([u8;32])`
  - `pub fn key_id(k: &MasterKey) -> String` — 16자리 소문자 hex
  - `pub fn encrypt(k: &MasterKey, plain: &[u8]) -> Vec<u8>`
  - `pub fn decrypt(k: &MasterKey, data: &[u8]) -> AppResult<Vec<u8>>` — 다른 열쇠·변조·형식 오류는 `AppError::System`(한국어 문구)
  - `pub fn is_encrypted(data: &[u8]) -> bool`
  - `pub fn header_key_id(data: &[u8]) -> Option<String>`
  - `pub fn recovery_code(k: &MasterKey) -> String`, `pub fn parse_recovery_code(s: &str) -> AppResult<MasterKey>`
  - `pub const CRYPT_FILE: &str = ".notevine-crypt"`, `pub fn crypt_file_text(k: &MasterKey) -> String`, `pub fn crypt_file_key_id(text: &str) -> Option<String>`

형식 (명세에 그대로 옮긴다):

| 항목 | 값 |
| --- | --- |
| SIV 열쇠 64바이트 | HKDF-SHA256(ikm=주 열쇠, salt=`"notevine-crypt-v1"`, info=`"aes-siv-256"`) |
| 열쇠 식별값 | HKDF-SHA256(같은 ikm·salt, info=`"key-id"`) 8바이트 → hex |
| 파일 | `b"NVENC"` + 버전 `0x01` + 열쇠 식별값 8바이트(원시) + SIV 출력(16바이트 태그 + 암호문) |
| SIV 연관 데이터 | 앞의 14바이트 머리(`NVENC`·버전·식별값) |
| 복구 코드 | 주 열쇠 32바이트 + SHA-256(주 열쇠) 첫 2바이트를 Crockford Base32(대문자)로, 6자마다 `-`. 읽을 때 대소문자·공백·`-` 무시, `O→0`, `I`·`L→1` |
| `.notevine-crypt` | JSON `{"format":1,"key_id":"<hex>"}` + `\n` |

- [ ] **Step 1: 실패하는 테스트 작성** (`crypt.rs` 안 `#[cfg(test)]`)
  - `same_key_same_plain_same_cipher`: `encrypt(k,b"a")==encrypt(k,b"a")`, `!=encrypt(k,b"b")`
  - `roundtrip_keeps_bytes_exactly`: `b""`, `b"\xEF\xBB\xBF# a\r\nb\r\n"`, 200 KB 무작위 바이트가 `decrypt(encrypt(x))==x`
  - `wrong_key_or_tampered_fails`: 다른 열쇠 → Err, 암호문 한 바이트 바꿈 → Err, `b"plain"` → Err
  - `header_carries_key_id`: `is_encrypted`, `header_key_id(&c)==Some(key_id(&k))`
  - `recovery_code_roundtrips_and_forgives_typing`: `parse(code)==k`; 소문자·공백·`O`/`I` 섞인 입력도 같은 열쇠; 한 글자 틀리면 Err("복구 코드가 맞지 않습니다")
  - `matches_shared_vectors`: `testdata/crypt-vectors.json`의 각 `{master_hex, plain_hex, cipher_hex, key_id, recovery_code}`에 대해 encrypt·key_id·recovery_code가 정확히 같음 (`include_str!("../testdata/crypt-vectors.json")`)
- [ ] **Step 2: 실패 확인** — `cd src-tauri && cargo test --lib crypt::` → 컴파일 오류(모듈 없음)
- [ ] **Step 3: 구현.** 시험 자료는 구현 후 고정 열쇠(`00..1f`)와 평문 3개(`""`, `"# 회의\n"`, CRLF 한 줄)로 만들어 파일에 적는다. `docs/암호화-형식.md`에 위 표와 "모바일 구현은 이 시험 자료를 통과해야 한다"를 적는다.
- [ ] **Step 4: 통과 확인** — `cargo test --lib crypt::` PASS, `cargo clippy --all-targets -- -D warnings` 경고 없음
- [ ] **Step 5: 커밋** — `git commit -m "Git 암호화 형식을 정함 (AES-256-SIV, 복구 코드)"`

### Task 2: 이 PC의 열쇠 보관 (`crypt_key.rs`)

**Files:**
- Create: `src-tauri/src/crypt_key.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: Task 1 `MasterKey`, `recovery_code`, `parse_recovery_code`
- Produces:
  - `pub trait KeyStore { fn load(&self) -> AppResult<Option<MasterKey>>; fn save(&self, k: &MasterKey) -> AppResult<()>; }`
  - `pub struct OsKeyStore;` — `keyring::Entry::new("Notevine", "git-encryption-key")`에 복구 코드 문자열로 저장. `NoEntry`는 `Ok(None)`
  - `pub struct MemoryKeyStore(Mutex<Option<MasterKey>>)` — 테스트용
  - `pub fn key_store() -> Box<dyn KeyStore>` — 환경 변수 `NOTEVINE_TEST_KEY`(복구 코드)가 있으면 그 값으로 채운 메모리 저장소, 없으면 `OsKeyStore` (git 하위 프로세스 통합 테스트용)

- [ ] **Step 1: 테스트** — `memory_store_saves_and_loads`, `env_override_supplies_the_key`(환경 변수에 복구 코드를 넣고 `key_store().load()`가 그 열쇠), `os_store_roundtrip`은 `#[ignore]`(실제 자격 증명 관리자, 수동 실행)
- [ ] **Step 2: 실패 확인** — `cargo test --lib crypt_key::` 컴파일 오류
- [ ] **Step 3: 구현** (`ai_api.rs`의 keyring 사용과 같은 오류 문구 형식: "자격 증명 저장소를 열지 못했습니다: …")
- [ ] **Step 4: 통과 확인** — `cargo test --lib crypt_key::` PASS
- [ ] **Step 5: 커밋** — `"암호화 열쇠를 Windows 자격 증명 관리자에 보관함"`

### Task 3: Git 필터·textconv·merge 드라이버 (`git_filter.rs`)

**Files:**
- Create: `src-tauri/src/git_filter.rs`
- Modify: `src-tauri/src/main.rs`, `src-tauri/src/lib.rs` (`pub fn git_tool_requested(args) -> bool`, `pub fn run_git_tool(args) -> i32`; `--mcp`처럼 Tauri·single-instance보다 먼저 분기)

**Interfaces:**
- Consumes: Task 1 `encrypt`·`decrypt`·`is_encrypted`, Task 2 `key_store()`
- Produces:
  - `pub fn run_process_filter(input: impl Read, output: impl Write, key: Option<&MasterKey>) -> AppResult<()>`
  - `pub fn textconv(path: &Path, key: Option<&MasterKey>, out: impl Write) -> AppResult<()>`
  - `pub fn merge_driver(base: &Path, ours: &Path, theirs: &Path, key: &MasterKey) -> AppResult<bool>` — `true`=깨끗이 합쳐짐, 결과는 `ours`에 암호문으로 씀
  - CLI: `notevine --git-filter` / `notevine --git-textconv <file>` / `notevine --git-merge <O> <A> <B> <P>` (종료 코드: 0 성공, 1 충돌, 2 오류)

process 필터 규약(Git 문서 gitattributes "Long Running Filter Process"):
- pkt-line: 4자리 hex 길이(자기 포함) + 내용, `0000`은 flush. 내용 최대 65516바이트.
- 시작: `git-filter-client`·`version=2`·flush를 받고 `git-filter-server`·`version=2`·flush, 이어 `capability=clean`·`capability=smudge`·flush를 받고 같은 둘·flush를 보낸다.
- 파일마다: `command=clean|smudge`, `pathname=…`, flush, 내용 pkt들, flush를 받고 → `status=success`·flush, 결과 pkt들·flush, 빈 목록 flush(최종 상태 유지). 실패면 `status=error`·flush (Git이 그 파일에서 멈춤).
- clean: 이미 `is_encrypted`면 그대로, 아니면 열쇠로 암호화. **열쇠가 없으면 error**(평문 금지).
- smudge: 암호문이면 복호화(실패면 error), 아니면 그대로.
- merge: 셋을 복호화 → 하나라도 UTF-8이 아니면 `false`(충돌, `ours` 그대로) → `git merge-file --stdout -L "이 PC" -L "공통" -L "다른 PC"`(임시 파일)로 합침 → 결과를 암호화해 `ours`에 씀. 종료 코드 >0이면 충돌.

- [ ] **Step 1: 테스트** (메모리 스트림으로 Git 쪽을 흉내)
  - `handshake_and_clean_smudge_roundtrip`: clean 결과가 `is_encrypted`, 그것을 smudge하면 원문
  - `clean_without_key_reports_error`: 열쇠 없음 → 응답에 `status=error`, 출력에 평문이 없음
  - `process_filter_roundtrips_a_large_binary`: 3 MB 무작위 바이트가 여러 pkt로 오가고 그대로 돌아옴
  - `smudge_of_plain_passes_through`, `smudge_with_wrong_key_is_error`
  - `merge_driver_merges_separate_edits`: 공통 `"a\nb\nc\n"`, 이 PC `"A\nb\nc\n"`, 다른 PC `"a\nb\nC\n"` → `true`, `ours` 복호화 = `"A\nb\nC\n"`
  - `merge_driver_reports_overlapping_edits`: 같은 줄을 다르게 → `false`
  - `merge_driver_leaves_binary_as_conflict`: 비UTF-8 → `false`, `ours` 바이트 그대로
- [ ] **Step 2: 실패 확인** — `cargo test --lib git_filter::`
- [ ] **Step 3: 구현** — pkt-line 읽기·쓰기는 작은 함수 둘(`read_pkt`, `write_pkt`). CLI는 `crypt_key::key_store().load()`로 열쇠를 얻는다. stdout은 프로토콜 전용, 메시지는 stderr.
- [ ] **Step 4: 통과 확인** — `cargo test --lib git_filter::` PASS
- [ ] **Step 5: 커밋** — `"notevine이 Git 암호화 필터와 합치기 도우미를 맡음"`

### Task 4: 저장소 암호화 켜기와 안전한 백업 (`backup.rs`)

**Files:**
- Modify: `src-tauri/src/backup.rs`, `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: Task 1 `CRYPT_FILE`·`crypt_file_text`·`crypt_file_key_id`·`key_id`, Task 2 `KeyStore`
- Produces:
  - `BackupStatus`에 `encrypted: bool`, `key_ok: bool` 추가 (`key_ok`: 이 PC 열쇠의 식별값이 `.notevine-crypt`와 같음)
  - `pub fn enable_encryption_in(dir: &Path, key: &MasterKey, exe: &Path, now: DateTime<Local>) -> AppResult<Option<String>>` — 기존 `.git`이 있으면 `.git-before-encryption-YYYYMMDD-HHMMSS`로 옮기고(그 이름을 돌려줌) 새로 `init_in`, `.gitattributes`·`.notevine-crypt` 작성, 필터 등록. 원격 주소는 옮기지 않는다.
  - `fn configure_filter(dir: &Path, exe: &Path) -> AppResult<()>` — `.git/config`에 `filter.notevine.process`, `filter.notevine.required=true`, `diff.notevine.textconv`, `merge.notevine.driver = "<exe>" --git-merge %O %A %B %P`, `merge.notevine.name`. `exe`는 `/` 구분, 큰따옴표로 감쌈. `backup_in`이 암호화 저장소면 매번 다시 쓴다(앱 경로가 바뀌어도 맞게).
  - `.gitattributes` 내용(정확히):
    ```
    # Notevine: 이 노트 폴더는 원격에 암호화되어 올라갑니다
    * filter=notevine diff=notevine merge=notevine -text
    .gitattributes !filter !diff !merge
    .gitignore !filter !diff !merge
    .notevine-crypt !filter !diff !merge
    ```
  - `backup_in`: 암호화 저장소인데 열쇠가 없거나 `key_ok`가 아니면 add 전에 `AppError::System("이 PC에 이 노트 폴더의 암호화 열쇠가 없습니다. 설정 > 백업에서 복구 코드를 넣어 주세요")`. fetch 후 원격 브랜치가 있으면 `git show <remote>:.notevine-crypt`의 식별값이 같아야 merge한다. 다르거나 없으면 `"원격 저장소가 이 암호화 저장소가 아닙니다(평문 이력이거나 다른 열쇠). 새 빈 저장소를 만들어 주소를 넣어 주세요"`.
  - Tauri 명령: `backup_enable_encryption() -> AppResult<Option<String>>`

Git이 필터로 실제 `notevine` 실행 파일을 띄워야 하므로, 이 테스트들은 lib 안이 아니라 통합 테스트 `src-tauri/tests/git_crypt.rs`에 둔다. 거기서만 `env!("CARGO_BIN_EXE_notevine")`(빌드된 실행 파일 경로)를 쓸 수 있다. 통합 테스트는 `notevine_lib`의 공개 항목만 쓰므로 `lib.rs`에서 `pub mod crypt; pub mod crypt_key; pub mod backup;`으로 공개하고, 위 함수들과 `backup_in`·`status_in`·`set_remote_in`을 `pub`으로 둔다. 열쇠는 `NOTEVINE_TEST_KEY` 환경 변수(복구 코드)로 하위 프로세스에 넘긴다. 테스트마다 Git 사용자 이름·메일은 저장소 로컬 설정으로 넣는다(`init_in`이 이미 함).

- [ ] **Step 1: 테스트** (`src-tauri/tests/git_crypt.rs`, `backs_up_and_syncs_two_pcs_through_a_remote`와 같은 bare 원격 방식)
  - `remote_holds_only_ciphertext`: 암호화 켜고 `회의.md`("예산 확정") 백업 → bare 원격의 `git show HEAD:회의.md`가 `NVENC`로 시작하고 "예산"이 없음. `.gitattributes`·`.notevine-crypt`는 평문.
  - `enabling_moves_the_old_repository_aside`: 커밋 있던 `.git` → `.git-before-encryption-…`로 옮겨지고 새 저장소 커밋 수 0에서 시작
  - `backup_without_key_commits_nothing`: 열쇠 없는 환경에서 백업 → Err(위 문구), `git rev-list --all` 비어 있음
  - `two_pcs_merge_encrypted_notes`: 두 클론이 같은 노트의 다른 줄을 고쳐 백업 → 둘째 PC 노트가 두 변경 모두 가짐. 같은 줄을 고치면 지금 문구("다른 PC에서 같은 노트를 고쳐 합치지 못했습니다")
  - `refuses_a_remote_that_is_not_this_encrypted_repo`: 원격에 평문 커밋이 있으면 Err(위 문구), 로컬 노트 그대로
- [ ] **Step 2: 실패 확인** — `cargo test --test git_crypt`
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** — `cargo test` 전체 PASS (기존 `backup::tests` 포함)
- [ ] **Step 5: 커밋** — `"노트 폴더 단위로 Git 백업 암호화를 켬"`

### Task 5: Git 저장소에서 노트 폴더 받기

**Files:**
- Modify: `src-tauri/src/backup.rs`, `src-tauri/src/lib.rs`, `src-tauri/tests/git_crypt.rs`

**Interfaces:**
- Consumes: Task 4 `configure_filter`, `remember_trust`
- Produces:
  - `pub fn clone_in(url: &str, dest: &Path, key: Option<&MasterKey>, exe: &Path) -> AppResult<()>` — `dest`는 없거나 빈 폴더여야 함. `git clone --no-checkout` → `git show HEAD:.notevine-crypt`가 있으면 열쇠 식별값 확인(없거나 다르면 `dest` 지우고 Err "이 저장소의 암호화 열쇠가 이 PC에 없습니다. 복구 코드를 먼저 넣어 주세요") → `keep_line_endings`·`configure_filter` → `git reset -q --hard HEAD`(smudge로 평문이 풀림). 평문 저장소면 필터 없이 checkout.
  - Tauri 명령: `backup_clone(url: String, dest: String) -> AppResult<String>` (받은 폴더를 신뢰 목록에 넣고 경로를 돌려줌. 프런트가 `openVault`로 연다)

- [ ] **Step 1: 테스트** — `clone_brings_plain_notes`(암호화 원격 → 받은 폴더의 `회의.md`가 평문 "예산 확정"), `clone_without_key_leaves_nothing`(Err, `dest` 없음), `clone_refuses_a_non_empty_folder`, `clone_of_a_plain_repository_works`
- [ ] **Step 2: 실패 확인** — `cargo test --test git_crypt clone_`
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** — `cargo test --test git_crypt` PASS
- [ ] **Step 5: 커밋** — `"Git 저장소에서 노트 폴더를 받게 함 (암호화 저장소는 풀어서)"`

### Task 6: 화면 (설정 > 백업 암호화, 받기)

**Files:**
- Create: `src/components/CryptKeyDialog.tsx`, `src/lib/recoveryCode.ts`, `src/lib/recoveryCode.test.ts`
- Modify: `src-tauri/src/crypt_key.rs` (명령), `src-tauri/src/lib.rs`, `src/api.ts`, `src/components/Settings.tsx` (`BackupSettings`), `src/components/StartScreen.tsx`, `src/appCommands.ts`, `src/i18n/en.json`

**Interfaces:**
- Consumes: Task 4·5 명령, Task 1·2
- Produces (Tauri 명령 → `api.ts`):
  - `crypt_key_status() -> { has_key: bool, key_id: string | null }` → `api.cryptKeyStatus()`
  - `crypt_create_key() -> string`(복구 코드; 이미 있으면 Err) → `api.cryptCreateKey()`
  - `crypt_show_recovery_code() -> string` → `api.cryptShowRecoveryCode()`
  - `crypt_import_key(code: String) -> string`(key_id; 다른 열쇠가 이미 있으면 Err) → `api.cryptImportKey(code)`
  - `api.backupEnableEncryption()`, `api.backupClone(url, dest)`
  - `src/lib/recoveryCode.ts`: `formatRecoveryInput(s: string): string` — 입력 중 자동 대문자·6자마다 `-`

화면:
- 설정 > 백업에 **암호화** 묶음:
  - 열쇠 없음: [열쇠 만들기] → `CryptKeyDialog`가 복구 코드를 보여 주고 [복사], "비밀번호 관리자나 종이에 보관했습니다" 체크해야 [닫기] 활성. [복구 코드 입력]
  - 열쇠 있음 + 이 노트 폴더 평문: [이 노트 폴더 암호화 켜기] → 확인 창: "새 저장소로 시작합니다. 지금 저장소는 .git-before-encryption-…로 옮겨 둡니다. 원격 저장소는 새 빈 저장소를 만들어 주소를 넣어 주세요. 옛 원격 저장소는 직접 지워 주세요."
  - 암호화됨: "암호화됨 · 열쇠 확인됨"(또는 "이 PC에 열쇠가 없습니다"), [복구 코드 보기]
- 시작 화면과 명령 팔레트에 **Git 저장소에서 받기**: 주소 입력 + 받을 폴더 선택(`@tauri-apps/plugin-dialog` `open({directory:true})`로 부모 폴더, 이름은 주소 끝에서 제안) → `backupClone` → `openVault`

- [ ] **Step 1: 테스트** — `recoveryCode.test.ts`: `formatRecoveryInput("abcdefghij")=="ABCDEF-GHIJ"`, 공백·`-` 무시. i18n 테스트가 새 문구를 검사.
- [ ] **Step 2: 실패 확인** — `npx vitest run src/lib/recoveryCode.test.ts`
- [ ] **Step 3: 구현**
- [ ] **Step 4: 확인** — `npx tsc --noEmit -p .`, `npx vitest run` 전부 PASS, `cargo test` PASS
- [ ] **Step 5: 커밋** — `"설정에 백업 암호화와 Git에서 받기를 넣음"`

### Task 7: 문서와 실제 확인

**Files:**
- Modify: `docs/사용자매뉴얼.md`(백업 절에 "원격 암호화"·"새 PC에서 받기"·"복구 코드" 추가), `docs/요구사항정의서.md`(FR-VLT-11 추가, 집계표 갱신), `docs/Git-암호화-검토.md`(상태: 구현됨)

- [ ] **Step 1:** 문서 수정
- [ ] **Step 2:** 릴리스 빌드(`npm run tauri build`, 설치된 Notevine은 닫지 않음) 후 시험용 노트 폴더로 실제 확인: 열쇠 만들기 → 암호화 켜기 → 새 빈 GitHub 저장소 주소 → 백업 → GitHub 웹에서 노트가 알아볼 수 없는 내용인지 → 다른 폴더로 받기 → 평문으로 열리는지
- [ ] **Step 3: 커밋** — `"백업 암호화 문서를 고침"`

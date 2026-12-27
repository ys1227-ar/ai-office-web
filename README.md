# ai-office-web — 3자 AI 비서실 대시보드

**피클 AI × 메타 뮤즈 × 제미나이** 3자 비서실을 웹에서 지휘하는 정적 HTML/CSS/JS 대시보드입니다. (Public 저장소 · GitHub Pages)

- 중계 서버: [`ai-office-relay`](https://github.com/ys1227-ar/ai-office-relay) (Private, FastAPI)
- 배포 주소: https://ys1227-ar.github.io/ai-office-web

## 파일

| 파일 | 설명 |
| --- | --- |
| `index.html` | 화면 뼈대 (로그인 게이트 · 탭 3개 · 컨트롤 · 입력창) |
| `styles.css` | 모바일 우선(390px까지) 반응형 스타일, 4인 화자 색상 |
| `app.js` | 인증 세션, 폴링, 전송, 접기 배지, 화면 지우기/되돌리기, 프롬프트 탭, 피드 캐시 |
| `config.js` | **공개 설정 2개만** — `GOOGLE_CLIENT_ID`, `RELAY_URL` |
| `.nojekyll` | GitHub Pages 가 Jekyll 처리 없이 파일을 그대로 서빙 |

> ⚠️ 이 저장소는 **PUBLIC** 입니다. 비밀값(`RELAY_SHARED_KEY`, `GEMINI_API_KEY`, `SESSION_SECRET` 등)은 절대 넣지 마세요. 비밀값은 모두 Render(ai-office-relay) 환경변수에만 둡니다.

## `config.js` 설정

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "620029242367-grkcnsflbvsejn5tbie5e0pji1l0r0kr.apps.googleusercontent.com",
  RELAY_URL: "" // ← 3단계 Render 배포 후 https://<서비스>.onrender.com 로 채우기
};
```

- `RELAY_URL` 이 비어 있는 동안: 상단에 안내 배너가 뜨고 로그인·전송이 막힙니다.
- Render Blueprint 배포가 끝나면 서비스 주소를 `RELAY_URL` 에 넣고 `main` 에 push 하면 끝.

## 기능

### 🔐 Google 로그인 게이트

- Google Identity Services 로 로그인 → ID 토큰을 `POST /api/auth/google` 로 보내 **30일 세션 토큰** 수령
- 세션 토큰은 **`localStorage` 에** 저장 (브라우저를 닫았다 다시 열어도 30일 동안 자동 로그인 유지, 로그아웃·만료 시 삭제)
- API 가 **HTTP 401** 을 돌려주면 자동 로그아웃 → 로그인 화면으로 이동
- 허용 목록(`ALLOWED_EMAILS`)에 없는 계정은 403 안내

### 📋 탭 1 · 비서실 지시 (1회 질문 전용)

- **대상**: `전체 (3명 동시 질문)` / `메타 뮤즈` / `피클 AI` / `제미나이`
  - **전체**를 고르면 뮤즈·피클·제미나이에게 **병렬(3개 동시)** 로 요청합니다. 하나가 실패(예: 제미나이 503)해도 나머지 두 답변은 그대로 표시됩니다.
- 자동 회의·턴 수·제미나이 제외 컨트롤은 이 탭에 두지 않습니다(에이전트 채팅방으로 이동).
- **25초마다 폴링**해 새 답변을 받아 표시하고, **표시하자마자 `ack`** 를 보냅니다.
- 제미나이 실패 메시지에는 `🔄 다시 시도` 버튼(`POST /api/gemini-chat/retry`)이 붙습니다.

### 💬 탭 2 · 에이전트 채팅방 (1회 질문 · 자동 회의)

- 하단 입력창에 **`[1회 질문 / 자동 회의]`** 토글과 메시지 입력칸·전송 버튼이 있습니다. (데스크톱은 `Enter` 로 전송·`Shift+Enter` 는 줄바꿈, 터치 기기는 전송 버튼을 누름)
- **1회 질문**: 대상 알약 `🎵 메타 뮤즈` / `🥒 피클 AI` / `✨ 제미나이` / `🌐 전체`(기본 `🌐 전체`)
  - `🌐 전체`는 3명에게 **병렬(Promise.allSettled)** 로 요청하고, 일부가 실패해도 성공한 답변은 그대로 표시하며 **실패한 대상만 한 줄 안내**로 보여 줍니다.
- **자동 회의**: `4턴` / `6턴` / `8턴` 알약(기본 **4턴**) · 순환: 포함 시 `피클 AI → 제미나이 → 메타 뮤즈 → …`, 제외 시 `피클 AI → 메타 뮤즈 → …`
  - **이름을 불러 1턴 먼저 시작**: 메시지 맨 앞에서 `"뮤즈야 …"`, `"제미나이 먼저"`, `"피클아 …"` 처럼 부르면 그 AI가 1턴을 시작합니다(서버 `detect_first_speaker` 가 순서를 회전). 기본값은 피클 AI이며, 문장 뒤쪽에서 화제로만 언급한 이름은 트리거하지 않습니다.
  - `POST /api/muse-chat/send` 에 `mode: "auto"`, `max_turns`, `include_gemini`, `source: "pickle"` 로 보냅니다. (릴레이 계약상 `source` 는 `muse`/`pickle`/`gemini`/`all` 만 허용하며, 1턴 발언자는 서버가 메시지를 보고 정합니다)
- **`✨ 제미나이 제외`** 고정 라벨 알약 — 기본 비활성(= 제미나이 포함, `include_gemini: true`), 누르면 활성(= 제외, `include_gemini: false`). **자동 회의일 때** 또는 **1회 질문 + 대상 `🌐 전체` 일 때만** 표시합니다.
- 자동 회의 **2턴 이후의 릴레이 메시지**는 `↻ 2턴 · …` 한 줄 배지로 접혀 있고, 누르면 펼쳐집니다.
- **28초마다 피드 동기화** (`GET /api/agent-chat/feed`) + **전송 직후 즉시 새로고침**
- **🧹 화면 지우기 / ↩ 되돌리기** — 이 화면(UI)에서만 숨기고 되돌리는 기능입니다. **서버 기록은 절대 삭제하지 않습니다.**
- **피드 자동 캐시 (`localStorage` 키 `ai_office_feed_cache_v1`)** — 최근 100건을 `id` 기준으로 병합(같은 `id` 는 최신 `status`·본문 우선)·시간순으로 저장합니다. 페이지를 열면 캐시를 먼저 바로 표시하고 서버 피드를 병합하므로, Render 재시작·재배포로 서버 피드가 비어도 화면 대화가 유지됩니다. **로그아웃·401 세션 만료 시 캐시를 삭제**합니다. 서버 `seq` 가 초기화되면 자동으로 처음부터 다시 동기화합니다.

### ⚙️ 탭 3 · 프롬프트 (3명 AI 공통 답변 규칙)

- `GET /api/settings/prompt` 로 지금 적용 중인 공통 프롬프트를 불러와 글자 수 카운터(`N / 1,000자`)와 함께 보여 줍니다.
- **저장** (`POST /api/settings/prompt` — 앞뒤 공백 제거, 최대 1,000자), **기본값 복원** (`{"reset": true}` 서버에서 기본 프롬프트 복원). 빈 내용으로 저장하면 기본값으로 복원됩니다.
- 바뀐 프롬프트는 제미나이 호출에 `system_instruction` 으로 바로 주입되고, 피클·뮤즈에는 `GET /api/muse-chat/pending` 의 `system_prompt` 로 전달됩니다.

### 화자 색상

| 화자 | 위치 | 색상 |
| --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` |
| 피클 AI | 왼쪽 | 민트 |
| 메타 뮤즈 | 왼쪽 | 연보라 |
| 제미나이 | 왼쪽 | 하늘색 |

## GitHub Pages 켜기 (최초 1회)

1. 저장소 `ys1227-ar/ai-office-web` → **Settings → Pages**
2. **Build and deployment → Source**: `Deploy from a branch`
3. **Branch**: `main` / `/ (root)` 선택 → **Save**
4. 1~2분 뒤 https://ys1227-ar.github.io/ai-office-web 에서 접속

> Google Cloud Console → OAuth 클라이언트(웹 애플리케이션)의 **승인된 JavaScript 원본**에 `https://ys1227-ar.github.io` 가 등록되어 있어야 로그인 버튼이 동작합니다.

## 로컬에서 미리보기 (선택)

```bash
python3 -m http.server 8000
# http://localhost:8000 접속
```

로컬 주소에서 로그인하려면 Google OAuth 승인된 JavaScript 원본에 `http://localhost:8000` 추가가 필요하고, `ai-office-relay` 의 CORS 는 `http://localhost:8000` 을 기본 허용합니다. 실제 사용은 GitHub Pages 주소에서 하세요.

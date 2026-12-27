/*
 * ai-office-web 공개 설정 파일
 * ─────────────────────────────────────────────────────────────
 * ⚠️ 이 저장소는 PUBLIC 입니다. 여기에는 누구나 봐도 되는 값만 둡니다.
 *    비밀값(RELAY_SHARED_KEY, GEMINI_API_KEY, SESSION_SECRET 등)은 절대 넣지 마세요!
 *
 * 비밀값은 모두 Render(ai-office-relay) 환경변수에만 저장합니다.
 */
window.AI_OFFICE_CONFIG = {
  // Google OAuth 클라이언트 ID (웹 애플리케이션) — 공개 값
  GOOGLE_CLIENT_ID: "620029242367-grkcnsflbvsejn5tbie5e0pji1l0r0kr.apps.googleusercontent.com",

  // 중계 서버(ai-office-relay) 주소.
  // 3단계 Render Blueprint 배포 전까지는 비워 둡니다 (빈 문자열).
  // 배포가 끝나면 Render 서비스 주소를 아래 따옴표 안에 넣고 push 하세요.
  //   예) "https://ai-office-relay-xxxx.onrender.com"
  // 비어 있는 동안에는 화면 상단에 안내 배너가 표시되고 로그인·전송이 막힙니다.
  RELAY_URL: ""
};

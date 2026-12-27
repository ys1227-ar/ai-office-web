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

  // 중계 서버(ai-office-relay) 주소 — Render 배포 완료 (2026-12-27)
  RELAY_URL: "https://ai-office-relay-661k.onrender.com"
};

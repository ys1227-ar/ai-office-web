/*
 * AI 비서실 대시보드 (ai-office-web) — 의존성 없는 순수 자바스크립트
 *
 * - Google Sign-In 게이트: 세션 토큰은 localStorage 에 저장(30일 자동 로그인 유지), HTTP 401 이면 자동 로그아웃
 * - 탭 1 '비서실 지시': 1회 질문 전용 — 대상(전체/뮤즈/피클/제미나이)만 고르고 지시
 *     전체 = 3명 병렬(Promise.allSettled) · 25초 폴링으로 답변 수신, 화면에 표시하자마자 ack
 * - 탭 2 '에이전트 채팅방': 입력창 + [1회 질문 / 자동 회의]
 *     1회 질문: 대상 알약(🎵 메타 뮤즈 / 🥒 피클 AI / ✨ 제미나이 / 🌐 전체, 기본 전체)
 *     자동 회의: 4·6·8턴(기본 4턴) · 피클 → 제미나이 → 뮤즈 순환 (제외 시 피클 ↔ 뮤즈)
 *     '✨ 제미나이 제외' 고정 라벨 알약: 자동 회의이거나 1회 질문+전체일 때만 표시
 *     28초 피드 동기화 + 전송 직후 즉시 새로고침, 화면 지우기/되돌리기(서버 기록은 건드리지 않음)
 * - 탭 3 '⚙️ 프롬프트': 3명 AI 공통 답변 규칙 보기·수정(최대 1,000자)·저장·기본값 복원
 *     (GET/POST /api/settings/prompt — 제미나이에는 바로 주입, 피클·뮤즈는 pending.system_prompt 로 전달)
 * - 에이전트 채팅방 피드 캐시: localStorage(ai_office_feed_cache_v1)에 최근 100건을 id 기준 병합·시간순으로 저장,
 *     재배포·재시작으로 서버 피드가 비어도 화면 대화를 유지. 로그아웃·401 세션 만료 시 삭제.
 * - 4인 화자 색상: 나(오른쪽 노랑 #FEE500) · 피클(민트) · 뮤즈(연보라) · 제미나이(하늘)
 * - 자동 회의 2턴 이후 '릴레이 메시지'는 한 줄 배지로 접고, 누르면 펼쳐진다
 */
(function () {
  "use strict";

  // ================================================================ 설정
  const CFG = window.AI_OFFICE_CONFIG || {};
  const GOOGLE_CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || "").trim();
  const RELAY_URL = String(CFG.RELAY_URL || "").trim().replace(/\/+$/, "");
  const SESSION_KEY = "ai_office_session_v1";
  // 에이전트 채팅방 피드 캐시 (localStorage — 최근 100건, id 기준 병합·시간순·최신 status 우선)
  const FEED_CACHE_KEY = "ai_office_feed_cache_v1";
  const FEED_CACHE_LIMIT = 100;
  // ⚙️ 공통 프롬프트 최대 길이 (서버 검증과 동일)
  const PROMPT_MAX = 1000;

  const POLL_DIRECTIVES_MS = 25000; // 비서실 지시 탭: 25초 폴링
  const POLL_ROOM_MS = 28000; // 에이전트 채팅방 탭: 28초 동기화

  const SPEAKERS = {
    user: { label: "나", avatar: "나" },
    pickle: { label: "피클 AI", avatar: "피" },
    muse: { label: "메타 뮤즈", avatar: "뮤" },
    gemini: { label: "제미나이", avatar: "제" },
    system: { label: "시스템", avatar: "!" }
  };

  const TARGET_LABELS = {
    all: "전체 (3명 동시 질문)",
    muse: "메타 뮤즈",
    pickle: "피클 AI",
    gemini: "제미나이"
  };

  const ROOM_TARGET_LABELS = {
    all: "🌐 전체",
    muse: "🎵 메타 뮤즈",
    pickle: "🥒 피클 AI",
    gemini: "✨ 제미나이"
  };

  // ================================================================ 상태
  const state = {
    session: null, // { token, email, expiresAt }
    tab: "directives",
    target: "all", // 탭 1 비서실 지시 대상: all | muse | pickle | gemini
    sending: false, // 탭 1 전송 중
    lastSeq: 0,
    directiveSeen: Object.create(null),
    directiveById: Object.create(null),
    directiveNodesById: Object.create(null),
    pendingMap: new Map(), // pendingId -> { source, turn, kind, meeting_id }
    room: {
      items: [], // 화면 지우기/되돌리기를 위해 추적하는 채팅방 DOM 노드
      seen: Object.create(null),
      byId: Object.create(null), // id -> 마지막으로 본 메시지 스냅샷 (캐시 병합·업데이트용)
      nodesById: Object.create(null), // id -> 채팅방 DOM 노드
      lastSeq: 0,
      loaded: false,
      cleared: false,
      clearedAtSeq: 0,
      mode: "single", // single | auto
      target: "all", // 1회 질문 대상: all | muse | pickle | gemini
      maxTurns: 4,
      excludeGemini: false, // false = 제미나이 포함(기본), true = 제외
      sending: false
    },
    prompt: { loaded: false, isDefault: true, saving: false },
    timers: { directives: null, room: null },
    toastTimer: null,
    googleInitialized: false
  };

  const dom = {};

  const $ = (selector) => document.querySelector(selector);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function newId(prefix) {
    let rand;
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      rand = window.crypto.randomUUID().replace(/-/g, "");
    } else {
      rand = Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
    return prefix + "_" + rand.slice(0, 20);
  }

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return hh + ":" + mm;
  }

  class ApiError extends Error {
    constructor(message, status, payload) {
      super(message);
      this.name = "ApiError";
      this.status = status || 0;
      this.payload = payload || null;
    }
  }

  // ================================================================ API 공통
  async function api(path, options) {
    const opts = options || {};
    const method = opts.method || "GET";
    const body = opts.body;
    const auth = opts.auth || "session";
    const timeoutMs = opts.timeoutMs || 20000;

    if (!RELAY_URL) {
      throw new ApiError(
        "중계 서버 주소(RELAY_URL)가 아직 설정되지 않았습니다. config.js 에 Render 서비스 주소를 넣어 주세요.",
        0,
        { code: "relay_unset" }
      );
    }

    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth === "session" && state.session && state.session.token) {
      headers.Authorization = "Bearer " + state.session.token;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(RELAY_URL + path, {
        method: method,
        headers: headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted) {
        throw new ApiError("요청 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.", 0, null);
      }
      throw new ApiError("중계 서버에 연결하지 못했습니다. 네트워크와 Render 서버 상태를 확인해 주세요.", 0, null);
    }
    clearTimeout(timer);

    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = { detail: text.slice(0, 300) };
      }
    }

    if (!res.ok) {
      const detail = data && data.detail !== undefined ? data.detail : null;
      let message = "요청에 실패했습니다 (HTTP " + res.status + ")";
      if (typeof detail === "string") message = detail;
      else if (detail && typeof detail === "object") message = detail.message || detail.error || JSON.stringify(detail);
      else if (data && typeof data.message === "string") message = data.message;

      // HTTP 401 → 자동 로그아웃 (로그인 요청 자체는 제외)
      if (res.status === 401 && auth === "session" && path !== "/api/auth/google") {
        handleSessionExpired();
      }
      throw new ApiError(message, res.status, data);
    }
    return data || {};
  }

  // ================================================================ 세션 (localStorage — 30일 자동 로그인 유지)
  function saveSession(session) {
    state.session = session;
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      // 이전 버전(sessionStorage)에 남아 있던 세션은 정리
      sessionStorage.removeItem(SESSION_KEY);
    } catch (_) {
      /* 저장소를 막은 브라우저면 메모리 세션만 사용 */
    }
  }

  function loadSession() {
    try {
      // 이전 버전(sessionStorage 저장) 세션이 있으면 localStorage 로 옮겨 30일 유지
      let raw = localStorage.getItem(SESSION_KEY);
      const legacy = sessionStorage.getItem(SESSION_KEY);
      if (legacy && !raw) raw = legacy;
      if (legacy) sessionStorage.removeItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expiresAt && Date.now() > Number(parsed.expiresAt)) {
        localStorage.removeItem(SESSION_KEY);
        return null;
      }
      localStorage.setItem(SESSION_KEY, raw);
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function clearSession() {
    state.session = null;
    try {
      localStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(SESSION_KEY);
    } catch (_) {
      /* ignore */
    }
    // 로그아웃·세션 만료(401) 시에는 피드 캐시도 함께 지운다 (보안)
    clearFeedCache();
    if (dom.sessionEmail) dom.sessionEmail.textContent = "";
  }

  // ================================================================ 피드 캐시 (localStorage)
  function compareFeedMessages(a, b) {
    const ak = [String((a && a.created_at) || ""), Number((a && a.seq) || 0), String((a && a.id) || "")];
    const bk = [String((b && b.created_at) || ""), Number((b && b.seq) || 0), String((b && b.id) || "")];
    for (let i = 0; i < ak.length; i++) {
      if (ak[i] < bk[i]) return -1;
      if (ak[i] > bk[i]) return 1;
    }
    return 0;
  }

  function loadFeedCache() {
    try {
      const raw = localStorage.getItem(FEED_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && Array.isArray(parsed.messages)
          ? parsed.messages
          : [];
      return list.filter((m) => m && typeof m.id === "string" && m.id);
    } catch (_) {
      return [];
    }
  }

  function writeFeedCache(list) {
    try {
      localStorage.setItem(FEED_CACHE_KEY, JSON.stringify(list));
    } catch (_) {
      /* 저장소를 막은 브라우저는 캐시 없이 동작 */
    }
  }

  function clearFeedCache() {
    try {
      localStorage.removeItem(FEED_CACHE_KEY);
    } catch (_) {
      /* ignore */
    }
  }

  // 서버 피드 메시지를 id 기준으로 병합(같은 id 는 최신 스냅샷 우선) → 시간순 정렬 → 최근 100건
  function mergeFeedCache(incoming) {
    const merged = new Map();
    loadFeedCache().forEach((m) => merged.set(m.id, m));
    (incoming || []).forEach((m) => {
      if (m && typeof m.id === "string" && m.id) merged.set(m.id, m);
    });
    const sorted = Array.from(merged.values()).sort(compareFeedMessages);
    const capped = sorted.slice(-FEED_CACHE_LIMIT);
    writeFeedCache(capped);
    return capped;
  }

  // ================================================================ 토스트 / 배너
  function showToast(message, ms) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, ms || 3200);
  }

  function showSetupBanner(message) {
    if (!dom.setupBanner) return;
    dom.setupBanner.textContent = message;
    dom.setupBanner.hidden = false;
  }

  // ================================================================ 메시지 DOM 생성
  function createMessageEl(msg) {
    const speaker = SPEAKERS[msg.speaker] ? msg.speaker : "system";

    if (speaker === "user") {
      const row = el("div", "msg me");
      const bubble = el("div", "bubble");
      bubble.appendChild(el("div", "bubble-text", msg.text || ""));
      row.appendChild(bubble);
      return row;
    }

    const row = el("div", "msg from-" + speaker);
    const avatar = el("div", "avatar", SPEAKERS[speaker].avatar);
    avatar.setAttribute("aria-hidden", "true");
    const wrap = el("div", "bubble-wrap");
    const name = el("div", "speaker-name", SPEAKERS[speaker].label);
    if (msg.mode === "auto" && msg.turn) {
      name.appendChild(el("span", "turn-tag", msg.turn + "턴"));
    }
    const bubble = el("div", "bubble");
    const textEl = el("div", "bubble-text", msg.text || "");
    bubble.appendChild(textEl);

    if (msg.status === "failed" || msg.status === "skipped") {
      bubble.classList.add("is-error");
      if (speaker === "gemini" && msg.status === "failed" && msg.id) {
        const retryBtn = el("button", "retry-btn", "🔄 다시 시도");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", () => retryGemini(msg.id, retryBtn, textEl, bubble));
        bubble.appendChild(retryBtn);
      }
    }

    wrap.appendChild(name);
    wrap.appendChild(bubble);
    wrap.appendChild(el("div", "msg-time", fmtTime(msg.created_at)));
    row.appendChild(avatar);
    row.appendChild(wrap);
    return row;
  }

  // 자동 회의 2턴 이후 '릴레이 메시지': 한 줄 배지로 접고, 누르면 펼침
  function createFoldEl(msg) {
    const speaker = SPEAKERS[msg.speaker] ? msg.speaker : "system";
    const wrapEl = el("div", "relay-fold-wrap");
    const btn = el("button", "relay-fold");
    btn.type = "button";
    btn.setAttribute("aria-expanded", "false");
    const preview = String(msg.text || "").replace(/\s+/g, " ").trim();
    btn.textContent = "↻ " + msg.turn + "턴 · " + SPEAKERS[speaker].label + " · " + preview;
    btn.title = "눌러서 펼치기";
    const full = createMessageEl(msg);
    full.classList.add("fold-full");
    btn.addEventListener("click", () => {
      const expanded = wrapEl.classList.toggle("expanded");
      btn.setAttribute("aria-expanded", String(expanded));
    });
    wrapEl.appendChild(btn);
    wrapEl.appendChild(full);
    return wrapEl;
  }

  // 자동 회의 2턴 이후 메시지는 접힌 배지로, 나머지는 일반 말풍선으로
  function createChatNode(msg) {
    if (msg && msg.mode === "auto" && msg.kind === "meeting_turn" && Number(msg.turn) >= 2) {
      return createFoldEl(msg);
    }
    return createMessageEl(msg);
  }

  // ================================================================ 탭 1: 비서실 지시 (1회 질문 전용)
  function ensurePendingArea() {
    if (!dom.pendingArea) {
      dom.pendingArea = el("div", "pending-area");
      dom.pendingArea.id = "pending-area";
    }
    const container = dom.directiveStream;
    if (container.lastElementChild !== dom.pendingArea) container.appendChild(dom.pendingArea);
    return dom.pendingArea;
  }

  function scrollToBottom(container) {
    if (container) container.scrollTop = container.scrollHeight;
  }

  function nearBottom(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 160;
  }

  function appendDirectiveNode(node) {
    const container = dom.directiveStream;
    const stick = nearBottom(container);
    container.insertBefore(node, ensurePendingArea());
    if (stick) scrollToBottom(container);
    updateDirectiveEmpty();
  }

  function updateDirectiveEmpty() {
    if (!dom.directiveEmpty) return;
    const hasContent = dom.directiveStream.querySelector(".msg, .pending-row, .room-fail-line") !== null;
    dom.directiveEmpty.hidden = hasContent;
  }

  function renderPendingPlaceholders() {
    const area = ensurePendingArea();
    area.textContent = "";
    for (const [id, p] of state.pendingMap.entries()) {
      const row = el("div", "pending-row");
      row.dataset.pendingId = id;
      const meta = SPEAKERS[p.source] || SPEAKERS.system;
      const dots = el("span", "typing-dots");
      dots.appendChild(el("i"));
      dots.appendChild(el("i"));
      dots.appendChild(el("i"));
      row.appendChild(dots);
      let label = meta.label + " 답변 대기 중";
      if (p.kind === "meeting_turn" && p.turn) label += " · 자동 회의 " + p.turn + "턴";
      row.appendChild(el("span", "pending-label", label));
      area.appendChild(row);
    }
    updateDirectiveEmpty();
  }

  function clearPending(pendingId) {
    if (state.pendingMap.delete(pendingId)) renderPendingPlaceholders();
  }

  function adoptPendingResults(results) {
    (results || []).forEach((r) => {
      if (r && r.status === "pending" && r.pending_id) {
        state.pendingMap.set(r.pending_id, {
          source: r.source,
          turn: r.turn || null,
          kind: r.turn ? "meeting_turn" : "directive",
          meeting_id: null
        });
      }
    });
    renderPendingPlaceholders();
  }

  function addDirectiveMessage(msg) {
    if (!msg || !msg.id) return false;
    if (state.directiveSeen[msg.id]) {
      // 같은 id 의 최신 스냅샷(예: failed → ok)이면 내용이 바뀐 경우에만 화면도 교체
      const prev = state.directiveById ? state.directiveById[msg.id] : null;
      if (prev && (prev.text !== msg.text || prev.status !== msg.status)) {
        const oldNode = state.directiveNodesById[msg.id];
        if (oldNode && oldNode.parentNode) {
          const container = dom.directiveStream;
          const stick = nearBottom(container);
          const nextNode = createChatNode(msg);
          nextNode.dataset.msgId = msg.id;
          oldNode.parentNode.replaceChild(nextNode, oldNode);
          state.directiveNodesById[msg.id] = nextNode;
          if (stick) scrollToBottom(container);
        }
      }
      if (state.directiveById) state.directiveById[msg.id] = msg;
      return false;
    }
    state.directiveSeen[msg.id] = true;
    if (state.directiveById) state.directiveById[msg.id] = msg;
    if (msg.pending_id) clearPending(msg.pending_id);

    const node = createChatNode(msg);
    node.dataset.msgId = msg.id;
    state.directiveNodesById[msg.id] = node;
    appendDirectiveNode(node);
    return true;
  }

  function appendLocalUserEcho(text) {
    const container = dom.directiveStream;
    const stick = nearBottom(container);
    const row = el("div", "msg me local-echo");
    const bubble = el("div", "bubble");
    bubble.appendChild(el("div", "bubble-text", text));
    row.appendChild(bubble);
    container.insertBefore(row, ensurePendingArea());
    if (stick) scrollToBottom(container);
    updateDirectiveEmpty();
    return row;
  }

  function registerDirectiveUserMessage(echoEl, userMsg) {
    if (!userMsg || !userMsg.id) return;
    if (state.directiveSeen[userMsg.id]) {
      echoEl.remove(); // 이미 서버 기록으로 표시된 경우 (중복 방지)
      updateDirectiveEmpty();
      return;
    }
    state.directiveSeen[userMsg.id] = true;
    echoEl.dataset.msgId = userMsg.id;
    echoEl.classList.remove("local-echo");
  }

  function appendInlineError(target, err) {
    const label = TARGET_LABELS[target] || target || "오류";
    const text = err && err.message ? err.message : "알 수 없는 오류";
    const row = el("div", "msg inline-error");
    const msgText = el("div", "inline-error-text", "⚠️ " + label + ": " + text);
    row.appendChild(msgText);
    const messageId = err && err.payload && err.payload.message_id;
    if (messageId) {
      // 실패한 제미나이 메시지가 저장돼 있으면 바로 다시 시도할 수 있다
      const btn = el("button", "retry-btn", "🔄 다시 시도");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "재시도 중…";
        try {
          const res = await api("/api/gemini-chat/retry", {
            method: "POST",
            body: { message_id: messageId },
            timeoutMs: 45000
          });
          if (res.message) {
            msgText.textContent = "제미나이: " + (res.message.text || "");
            row.classList.add("is-resolved");
            btn.remove();
          }
        } catch (err2) {
          btn.disabled = false;
          btn.textContent = "🔄 다시 시도";
          showToast(err2.message);
        }
      });
      row.appendChild(btn);
    }
    appendDirectiveNode(row);
  }

  function handleGeminiReply(msg) {
    if (!msg) return;
    if (msg.seq) state.lastSeq = Math.max(state.lastSeq, Number(msg.seq) - 1);
    const added = addDirectiveMessage(msg);
    if (added && msg.id) ackMessages([msg.id]); // 화면에 표시하자마자 ack
  }

  async function retryGemini(messageId, button, textEl, bubble) {
    button.disabled = true;
    button.textContent = "재시도 중…";
    try {
      const res = await api("/api/gemini-chat/retry", {
        method: "POST",
        body: { message_id: messageId },
        timeoutMs: 45000
      });
      if (res.message) {
        textEl.textContent = res.message.text || "";
        bubble.classList.remove("is-error");
        button.remove();
      }
    } catch (err) {
      button.disabled = false;
      button.textContent = "🔄 다시 시도";
      showToast(err.message);
    }
  }

  function ackMessages(ids) {
    if (!ids || !ids.length) return;
    api("/api/muse-chat/ack", { method: "POST", body: { message_ids: ids } }).catch(() => {
      /* ack 실패는 무해 — 다음 폴링에 다시 표시되진 않지만 서버 기록은 그대로 */
    });
  }

  // 25초 폴링: 새 답변 수신 → 표시 → 즉시 ack
  async function pollDirectiveReplies(opts) {
    if (!state.session || !RELAY_URL) return;
    try {
      let data = await api("/api/muse-chat/replies?after_seq=" + state.lastSeq + "&limit=50");
      if (state.lastSeq > 0 && (Number(data.latest_seq) || 0) < state.lastSeq) {
        // 서버가 재시작되어 seq 가 초기화됨 → 처음부터 다시 조회
        state.lastSeq = 0;
        data = await api("/api/muse-chat/replies?after_seq=0&limit=50");
      }
      const replies = data.replies || [];
      if (replies.length) mergeFeedCache(replies);
      const toAck = [];
      replies.forEach((msg) => {
        if (addDirectiveMessage(msg)) toAck.push(msg.id);
      });
      if (replies.length >= 50) {
        state.lastSeq = Math.max(state.lastSeq, Number(replies[replies.length - 1].seq) || 0);
      } else {
        state.lastSeq = Math.max(state.lastSeq, Number(data.latest_seq) || 0);
      }
      if (Array.isArray(data.pending_summary)) {
        state.pendingMap = new Map(
          data.pending_summary.map((p) => [
            p.id,
            { source: p.source, turn: p.turn, kind: p.kind, meeting_id: p.meeting_id }
          ])
        );
        renderPendingPlaceholders();
      }
      if (toAck.length) ackMessages(toAck);
    } catch (err) {
      if (!(opts && opts.silent) && err.status !== 401) console.warn("답변 폴링 실패:", err.message);
    }
  }

  async function loadInitialFeed() {
    try {
      const feed = await api("/api/agent-chat/feed?limit=80");
      const messages = feed.messages || [];
      if (messages.length) mergeFeedCache(messages);
      messages.forEach((msg) => addDirectiveMessage(msg));
      let maxSeq = Number(feed.latest_seq) || 0;
      messages.forEach((m) => {
        maxSeq = Math.max(maxSeq, Number(m.seq) || 0);
      });
      state.lastSeq = Math.max(state.lastSeq, maxSeq);
      const unacked = messages.filter((m) => m.role !== "user" && !m.acked).map((m) => m.id);
      if (unacked.length) ackMessages(unacked);
      scrollToBottom(dom.directiveStream);
      await pollDirectiveReplies({ silent: true });
    } catch (err) {
      if (err.status !== 401) showToast(err.message);
    }
  }

  // ================================================================ 탭 1 전송 (1회 질문 전용)
  async function handleSend(event) {
    if (event) event.preventDefault();
    if (state.sending) return;
    const input = dom.directiveInput;
    const text = input.value.trim();
    if (!text) return;
    if (!RELAY_URL) {
      showToast("RELAY_URL 이 설정되지 않아 보낼 수 없어요.");
      return;
    }
    if (!state.session) return;

    state.sending = true;
    setSendingUI(true);
    input.value = "";
    autoGrow(input);

    const clientMsgId = newId("c");
    const echoEl = appendLocalUserEcho(text);

    try {
      if (state.target === "all") {
        await sendToAll(text, clientMsgId, echoEl);
      } else if (state.target === "gemini") {
        const res = await api("/api/gemini-chat", {
          method: "POST",
          body: { message: text, client_msg_id: clientMsgId },
          timeoutMs: 45000
        });
        registerDirectiveUserMessage(echoEl, res.user_message);
        handleGeminiReply(res.message);
        setTimeout(() => pollDirectiveReplies({ silent: true }), 1200);
      } else {
        const res = await api("/api/muse-chat/send", {
          method: "POST",
          body: { message: text, source: state.target, mode: "single", client_msg_id: clientMsgId }
        });
        registerDirectiveUserMessage(echoEl, res.user_message);
        adoptPendingResults(res.results);
        setTimeout(() => pollDirectiveReplies({ silent: true }), 1200);
      }
    } catch (err) {
      if (err.status !== 401) {
        const label = TARGET_LABELS[state.target] || state.target;
        appendInlineError(label, err);
        showToast(err.message);
      }
    } finally {
      state.sending = false;
      setSendingUI(false);
    }
  }

  // '전체 (3명 동시 질문)': 셋에게 병렬로 요청 → 하나가 실패(예: 제미나이 503)해도 나머지 둘은 정상 표시
  async function sendToAll(text, clientMsgId, echoEl) {
    const base = { message: text, mode: "single", client_msg_id: clientMsgId };
    const settled = await Promise.allSettled([
      api("/api/muse-chat/send", { method: "POST", body: Object.assign({}, base, { source: "muse" }) }),
      api("/api/muse-chat/send", { method: "POST", body: Object.assign({}, base, { source: "pickle" }) }),
      api("/api/muse-chat/send", {
        method: "POST",
        body: Object.assign({}, base, { source: "gemini" }),
        timeoutMs: 45000
      })
    ]);
    const targets = ["muse", "pickle", "gemini"];
    let echoRegistered = false;
    settled.forEach((result, index) => {
      const target = targets[index];
      if (result.status === "fulfilled") {
        const res = result.value || {};
        if (!echoRegistered && res.user_message) {
          registerDirectiveUserMessage(echoEl, res.user_message);
          echoRegistered = true;
        }
        if (target === "gemini") {
          if (res.gemini_message) handleGeminiReply(res.gemini_message);
          else if (res.gemini_error) appendInlineError("gemini", { message: res.gemini_error });
        } else {
          adoptPendingResults(res.results);
        }
      } else {
        const err = result.reason || new Error("요청에 실패했습니다");
        if (err.status === 401) return;
        appendInlineError(target, err);
      }
    });
    setTimeout(() => pollDirectiveReplies({ silent: true }), 1200);
  }

  // ================================================================ 탭 2: 에이전트 채팅방
  function visibleRoomCount() {
    let count = state.room.items.filter((n) => !n.classList.contains("hidden")).length;
    if (dom.roomStream) {
      count += dom.roomStream.querySelectorAll(".local-echo, .room-fail-line").length;
    }
    return count;
  }

  function updateRoomButtons() {
    if (!dom.roomUndoBtn) return;
    const visibleCount = visibleRoomCount();
    dom.roomUndoBtn.disabled = !state.room.cleared;
    dom.roomClearBtn.disabled = state.room.items.length === 0;
    dom.roomEmpty.hidden = visibleCount > 0;
    if (visibleCount === 0) {
      dom.roomEmpty.textContent =
        state.room.cleared && state.room.items.length > 0
          ? "화면을 비웠어요. ‘되돌리기’를 누르면 다시 볼 수 있어요. (서버 기록은 그대로)"
          : "에이전트들의 대화가 여기에 모입니다.";
    }
  }

  function appendRoomMessage(msg) {
    if (!msg || !msg.id) return false;
    const prev = state.room.byId[msg.id];
    if (prev) {
      // 같은 id 의 최신 스냅샷(예: pending → ok)이면 기록을 갱신하고, 내용이 바뀌었으면 화면도 교체
      state.room.byId[msg.id] = msg;
      if (prev.text !== msg.text || prev.status !== msg.status) {
        const oldNode = state.room.nodesById[msg.id];
        if (oldNode && oldNode.parentNode) {
          const container = dom.roomStream;
          const stick = nearBottom(container);
          const nextNode = createChatNode(msg);
          nextNode.dataset.msgId = msg.id;
          nextNode.dataset.seq = String(msg.seq || 0);
          if (state.room.cleared && Number(msg.seq || 0) <= state.room.clearedAtSeq) {
            nextNode.classList.add("hidden");
          }
          oldNode.parentNode.replaceChild(nextNode, oldNode);
          const idx = state.room.items.indexOf(oldNode);
          if (idx >= 0) state.room.items[idx] = nextNode;
          state.room.nodesById[msg.id] = nextNode;
          if (stick) scrollToBottom(container);
          updateRoomButtons();
        }
      }
      return false;
    }
    state.room.seen[msg.id] = true;
    state.room.byId[msg.id] = msg;

    const container = dom.roomStream;
    const stick = nearBottom(container);
    const node = createChatNode(msg);
    node.dataset.msgId = msg.id;
    node.dataset.seq = String(msg.seq || 0);
    if (state.room.cleared && Number(msg.seq || 0) <= state.room.clearedAtSeq) node.classList.add("hidden");
    // 아직 서버 id 를 받지 못한 내 메시지(로컬 에코)가 있으면 그 앞에 넣어 시간 순서를 지킨다
    const pendingEcho = container.querySelector(".local-echo");
    if (pendingEcho) container.insertBefore(node, pendingEcho);
    else container.appendChild(node);
    state.room.items.push(node);
    state.room.nodesById[msg.id] = node;
    if (stick) scrollToBottom(container);
    updateRoomButtons();
    return true;
  }

  // 방금 보낸 내 메시지 — 서버 응답의 user_message id 를 받기 전까지 임시로 보여 준다
  function appendLocalRoomEcho(text) {
    const container = dom.roomStream;
    const stick = nearBottom(container);
    const row = el("div", "msg me local-echo");
    const bubble = el("div", "bubble");
    bubble.appendChild(el("div", "bubble-text", text));
    row.appendChild(bubble);
    container.appendChild(row);
    if (stick) scrollToBottom(container);
    updateRoomButtons();
    return row;
  }

  function registerRoomUserMessage(echoEl, userMsg) {
    if (!echoEl) return;
    if (!userMsg || !userMsg.id || state.room.seen[userMsg.id]) {
      echoEl.remove(); // 이미 피드 동기화로 표시된 경우 (중복 방지)
      updateRoomButtons();
      return;
    }
    state.room.seen[userMsg.id] = true;
    state.room.byId[userMsg.id] = userMsg;
    echoEl.classList.remove("local-echo");
    echoEl.dataset.msgId = userMsg.id;
    echoEl.dataset.seq = String(userMsg.seq || 0);
    if (state.room.cleared && Number(userMsg.seq || 0) <= state.room.clearedAtSeq) echoEl.classList.add("hidden");
    state.room.items.push(echoEl);
    state.room.nodesById[userMsg.id] = echoEl;
    updateRoomButtons();
  }

  // 실패한 대상만 한 줄로 간단히 안내한다 (성공한 대상의 답변은 그대로 표시)
  function appendRoomFailLine(label, failure) {
    const reason = failure && failure.message ? failure.message : "요청에 실패했어요";
    const text = "⚠️ " + label + ": " + reason;
    const line = el("div", "room-fail-line", text);
    line.title = text;
    line.setAttribute("role", "status");
    const container = dom.roomStream;
    const stick = nearBottom(container);
    container.appendChild(line);
    if (stick) scrollToBottom(container);
    updateRoomButtons();
  }

  async function pollRoomFeed(opts) {
    if (!state.session || !RELAY_URL) return;
    try {
      let data = await api("/api/agent-chat/feed?after_seq=" + state.room.lastSeq + "&limit=200");
      if (state.room.lastSeq > 0 && (Number(data.latest_seq) || 0) < state.room.lastSeq) {
        // 서버가 재시작되어 seq 가 초기화됨 → 처음부터 다시 동기화 (캐시는 그대로 유지·병합)
        state.room.lastSeq = 0;
        data = await api("/api/agent-chat/feed?after_seq=0&limit=200");
      }
      const messages = data.messages || [];
      // 서버 피드가 비어 있어도 캐시는 지우지 않는다: 병합만 한다
      if (messages.length) mergeFeedCache(messages);
      messages.forEach(appendRoomMessage);
      if (messages.length >= 200 && data.has_more) {
        state.room.lastSeq = Math.max(state.room.lastSeq, Number(messages[messages.length - 1].seq) || 0);
      } else {
        state.room.lastSeq = Math.max(state.room.lastSeq, Number(data.latest_seq) || 0);
      }
      state.room.loaded = true;
      updateRoomButtons();
    } catch (err) {
      if (!(opts && opts.silent) && err.status !== 401) console.warn("피드 동기화 실패:", err.message);
    }
  }

  function applyRoomVisibility() {
    state.room.items.forEach((node) => {
      const seq = Number(node.dataset.seq || 0);
      const hide = state.room.cleared && seq <= state.room.clearedAtSeq;
      node.classList.toggle("hidden", hide);
    });
    updateRoomButtons();
  }

  // 화면 지우기 / 되돌리기 — 오직 UI 에서만. 서버에는 어떤 삭제 요청도 보내지 않는다.
  function clearRoomView() {
    if (!state.room.items.length) return;
    state.room.cleared = true;
    state.room.clearedAtSeq = state.room.lastSeq;
    applyRoomVisibility();
    showToast("이 화면에서만 지웠어요. 서버 기록은 그대로입니다.", 2600);
  }

  function undoRoomClear() {
    if (!state.room.cleared) return;
    state.room.cleared = false;
    applyRoomVisibility();
  }

  // 1회 질문 전송: 대상에게 병렬(Promise.allSettled)로 보내고, 실패한 대상만 한 줄로 안내
  async function sendRoomSingle(text, clientMsgId, echoEl) {
    const target = state.room.target || "all";
    const exclude = state.room.excludeGemini;
    let targets;
    if (target === "all") {
      targets = exclude ? ["muse", "pickle"] : ["muse", "pickle", "gemini"];
    } else {
      targets = [target];
    }

    const base = { message: text, mode: "single", client_msg_id: clientMsgId };
    const settled = await Promise.allSettled(
      targets.map((t) =>
        api("/api/muse-chat/send", {
          method: "POST",
          body: Object.assign({}, base, { source: t }),
          timeoutMs: t === "gemini" ? 45000 : 20000
        })
      )
    );

    let echoRegistered = false;
    let sawUnauthorized = false;
    const failures = [];
    settled.forEach((result, index) => {
      const t = targets[index];
      if (result.status === "fulfilled") {
        const res = result.value || {};
        if (!echoRegistered && res.user_message) {
          registerRoomUserMessage(echoEl, res.user_message);
          echoRegistered = true;
        }
        if (t === "gemini" && res.gemini_error) {
          failures.push({ target: t, message: res.gemini_error });
        }
      } else {
        const err = result.reason || new Error("요청에 실패했습니다");
        if (err.status === 401) {
          sawUnauthorized = true; // api() 가 자동 로그아웃 처리
          return;
        }
        failures.push({ target: t, message: err.message || "요청에 실패했습니다" });
      }
    });

    if (!echoRegistered) {
      echoEl.remove();
      updateRoomButtons();
    }
    // 성공한 대상의 답변은 그대로 두고, 실패한 대상만 한 줄씩 안내한다
    failures.forEach((f) => appendRoomFailLine(ROOM_TARGET_LABELS[f.target] || f.target, f));
    if (failures.length) {
      showToast(failures.map((f) => (ROOM_TARGET_LABELS[f.target] || f.target) + " 실패").join(" · "));
    }

    // 전송 직후 즉시 피드 새로고침 (제미나이 동기 답변·내 메시지 반영)
    if (!sawUnauthorized) await pollRoomFeed({ silent: true });
    return echoRegistered;
  }

  async function handleRoomSend(event) {
    if (event) event.preventDefault();
    if (state.room.sending) return;
    const input = dom.roomInput;
    const text = input.value.trim();
    if (!text) return;
    if (!RELAY_URL) {
      showToast("RELAY_URL 이 설정되지 않아 보낼 수 없어요.");
      return;
    }
    if (!state.session) return;

    state.room.sending = true;
    setRoomSendingUI(true);
    input.value = "";
    autoGrow(input);

    const clientMsgId = newId("c");
    const echoEl = appendLocalRoomEcho(text);
    const mode = state.room.mode;

    try {
      if (mode === "auto") {
        // 자동 회의: 릴레이 계약상 source 는 muse/pickle/gemini/all 만 허용.
        // 1턴 발언자는 서버가 메시지의 이름 호칭으로 정한다 (기본 피클 AI: 피클 → 제미나이 → 뮤즈).
        const res = await api("/api/muse-chat/send", {
          method: "POST",
          body: {
            message: text,
            source: "pickle",
            mode: "auto",
            max_turns: state.room.maxTurns,
            include_gemini: !state.room.excludeGemini,
            client_msg_id: clientMsgId
          }
        });
        registerRoomUserMessage(echoEl, res.user_message);
        await pollRoomFeed({ silent: true });
      } else {
        const ok = await sendRoomSingle(text, clientMsgId, echoEl);
        if (!ok && !input.value) {
          input.value = text; // 모두 실패하면 입력 내용을 되돌려 둔다
          autoGrow(input);
        }
      }
    } catch (err) {
      echoEl.remove();
      if (!input.value) {
        input.value = text;
        autoGrow(input);
      }
      if (err.status !== 401) {
        const label = mode === "auto" ? "자동 회의" : ROOM_TARGET_LABELS[state.room.target] || "메시지";
        appendRoomFailLine(label, err);
        showToast(err.message);
      }
    } finally {
      state.room.sending = false;
      setRoomSendingUI(false);
    }
  }

  // ================================================================ 탭 2 컨트롤 상태
  function setRoomMode(mode) {
    state.room.mode = mode === "auto" ? "auto" : "single";
    const isAuto = state.room.mode === "auto";
    dom.roomModeSingle.classList.toggle("active", !isAuto);
    dom.roomModeAuto.classList.toggle("active", isAuto);
    dom.roomModeSingle.setAttribute("aria-pressed", String(!isAuto));
    dom.roomModeAuto.setAttribute("aria-pressed", String(isAuto));
    dom.roomTargetRow.hidden = isAuto;
    dom.roomAutoControls.hidden = !isAuto;
    updateRoomControlVisibility();
    updateRoomAutoHint();
    updateRoomComposerState();
  }

  // '✨ 제미나이 제외' 알약은 자동 회의이거나, 1회 질문 + 대상 '🌐 전체' 일 때만 보여 준다
  function updateRoomControlVisibility() {
    if (!dom.roomExcludeBtn) return;
    const showExclude =
      state.room.mode === "auto" || (state.room.mode === "single" && state.room.target === "all");
    dom.roomExcludeBtn.hidden = !showExclude;
  }

  function updateRoomAutoHint() {
    if (!dom.roomAutoHint) return;
    dom.roomAutoHint.textContent = state.room.excludeGemini
      ? "기본: 피클 → 뮤즈 · '뮤즈야', '피클 먼저'라고 부르면 그 AI가 1턴 시작 (제미나이 제외 켜짐)"
      : "기본: 피클 → 제미나이 → 뮤즈 · '뮤즈야', '제미나이 먼저'로 시작 순서 변경 가능";
  }

  function updateRoomComposerState() {
    if (!dom.roomInput) return;
    const ready = Boolean(RELAY_URL && state.session);
    dom.roomSendBtn.disabled = !ready || state.room.sending;
    dom.roomInput.disabled = !ready || state.room.sending;
    if (!RELAY_URL) {
      dom.roomInput.placeholder = "RELAY_URL 설정 후 사용할 수 있어요";
    } else if (state.room.mode === "auto") {
      dom.roomInput.placeholder = "자동 회의 안건을 입력하세요… (예: 주말 나들이 계획 세우기)";
    } else {
      dom.roomInput.placeholder = "에이전트 채팅방에 메시지를 입력하세요…";
    }
  }

  function setRoomSendingUI(sending) {
    if (!dom.roomInput) return;
    dom.roomSendBtn.disabled = sending || !(RELAY_URL && state.session);
    dom.roomSendBtn.textContent = sending ? "전송 중…" : "전송";
    dom.roomInput.disabled = sending || !(RELAY_URL && state.session);
  }

  // ================================================================ 탭 3: ⚙️ 프롬프트 (3명 공통 답변 규칙)
  function updatePromptCounter() {
    const len = dom.promptInput ? String(dom.promptInput.value || "").length : 0;
    if (!dom.promptCounter) return;
    dom.promptCounter.textContent = len.toLocaleString("ko-KR") + " / " + PROMPT_MAX.toLocaleString("ko-KR") + "자";
    dom.promptCounter.classList.toggle("over", len > PROMPT_MAX);
  }

  function setPromptStatus(message, kind) {
    if (!dom.promptStatus) return;
    dom.promptStatus.textContent = message || "";
    dom.promptStatus.className = "prompt-status" + (kind ? " " + kind : "");
    dom.promptStatus.hidden = !message;
  }

  function updatePromptButtons() {
    if (!dom.promptSaveBtn) return;
    const ready = Boolean(RELAY_URL && state.session) && !state.prompt.saving;
    dom.promptSaveBtn.disabled = !ready;
    dom.promptResetBtn.disabled = !ready || state.prompt.isDefault;
    dom.promptInput.disabled = !(RELAY_URL && state.session) || state.prompt.saving;
    dom.promptSaveBtn.textContent = state.prompt.saving ? "저장 중…" : "저장";
  }

  function applyPromptData(data) {
    const payload = data || {};
    state.prompt.loaded = true;
    state.prompt.isDefault = payload.is_default !== false;
    if (dom.promptInput) {
      dom.promptInput.maxLength = PROMPT_MAX;
      dom.promptInput.value = String(payload.prompt || "");
    }
    if (dom.promptState) {
      dom.promptState.textContent = state.prompt.isDefault ? "기본값 사용 중" : "사용자 설정 사용 중";
    }
    updatePromptCounter();
    updatePromptButtons();
  }

  async function loadPrompt(opts) {
    if (!state.session || !RELAY_URL) {
      updatePromptButtons();
      return;
    }
    try {
      const data = await api("/api/settings/prompt");
      applyPromptData(data);
      if (!(opts && opts.silent)) setPromptStatus("", "");
    } catch (err) {
      if (err.status !== 401) {
        setPromptStatus("프롬프트를 불러오지 못했어요: " + err.message, "error");
      }
    }
  }

  async function savePrompt(shouldReset) {
    if (state.prompt.saving || !state.session) return;
    const text = shouldReset ? "" : String(dom.promptInput.value || "").trim();
    if (!shouldReset && text.length > PROMPT_MAX) {
      setPromptStatus("프롬프트는 최대 " + PROMPT_MAX.toLocaleString("ko-KR") + "자까지 입력할 수 있어요.", "error");
      return;
    }
    state.prompt.saving = true;
    updatePromptButtons();
    try {
      const body = shouldReset ? { reset: true } : { prompt: text };
      const data = await api("/api/settings/prompt", { method: "POST", body: body });
      applyPromptData(data);
      let message; // 제미나이에는 바로 주입, 피클·뮤즈는 대기 항목의 system_prompt 로 전달
      if (data.is_default) {
        message = shouldReset || !text ? "기본값으로 복원했어요." : "빈 내용이라 기본값으로 복원했어요.";
      } else {
        message = "저장했어요. 이제 3명 AI가 새 프롬프트를 따라요.";
      }
      setPromptStatus(message, "ok");
      showToast(message);
    } catch (err) {
      if (err.status !== 401) {
        setPromptStatus("저장하지 못했어요: " + err.message, "error");
        showToast(err.message);
      }
    } finally {
      state.prompt.saving = false;
      updatePromptButtons();
    }
  }

  // ================================================================ 탭 전환
  function setTabVisual(tab) {
    state.tab = tab === "room" ? "room" : tab === "prompt" ? "prompt" : "directives";
    const isDir = state.tab === "directives";
    const isRoom = state.tab === "room";
    const isPrompt = state.tab === "prompt";
    dom.tabBtnDirectives.classList.toggle("active", isDir);
    dom.tabBtnRoom.classList.toggle("active", isRoom);
    dom.tabBtnPrompt.classList.toggle("active", isPrompt);
    dom.tabBtnDirectives.setAttribute("aria-selected", String(isDir));
    dom.tabBtnRoom.setAttribute("aria-selected", String(isRoom));
    dom.tabBtnPrompt.setAttribute("aria-selected", String(isPrompt));
    dom.tabDirectives.hidden = !isDir;
    dom.tabRoom.hidden = !isRoom;
    dom.tabPrompt.hidden = !isPrompt;
  }

  function switchTab(tab) {
    setTabVisual(tab);
    if (state.tab === "room") {
      pollRoomFeed({ silent: true });
      scrollToBottom(dom.roomStream);
    } else if (state.tab === "prompt") {
      loadPrompt({ silent: true });
    } else {
      pollDirectiveReplies({ silent: true });
    }
  }

  // ================================================================ 폴링
  function startPolling() {
    stopPolling();
    state.timers.directives = setInterval(() => {
      if (!document.hidden && state.session) pollDirectiveReplies({ silent: true });
    }, POLL_DIRECTIVES_MS);
    state.timers.room = setInterval(() => {
      if (!document.hidden && state.session) pollRoomFeed({ silent: true });
    }, POLL_ROOM_MS);
  }

  function stopPolling() {
    clearInterval(state.timers.directives);
    clearInterval(state.timers.room);
    state.timers.directives = null;
    state.timers.room = null;
  }

  // ================================================================ 탭 1 컨트롤 상태
  function updateComposerState() {
    const ready = Boolean(RELAY_URL && state.session);
    dom.sendBtn.disabled = !ready || state.sending;
    dom.directiveInput.disabled = !ready || state.sending;
    dom.directiveInput.placeholder = !RELAY_URL
      ? "RELAY_URL 설정 후 사용할 수 있어요"
      : "비서실에 지시할 내용을 입력하세요…";
    updateRoomComposerState();
  }

  function setSendingUI(sending) {
    dom.sendBtn.disabled = sending || !(RELAY_URL && state.session);
    dom.sendBtn.textContent = sending ? "전송 중…" : "전송";
    dom.directiveInput.disabled = sending || !(RELAY_URL && state.session);
  }

  function autoGrow(textarea) {
    textarea.style.height = "auto";
    const max = 140;
    const next = Math.min(textarea.scrollHeight, max);
    textarea.style.height = next + "px";
    textarea.style.overflowY = textarea.scrollHeight > max ? "auto" : "hidden";
  }

  // ================================================================ 로그인 / 로그아웃
  function showLoginGate(message) {
    dom.mainApp.hidden = true;
    dom.sessionBox.hidden = true;
    dom.loginGate.hidden = false;
    showLoginMessage(message || "");
  }

  function showLoginMessage(message) {
    if (!dom.loginMessage) return;
    dom.loginMessage.textContent = message || "";
    dom.loginMessage.hidden = !message;
  }

  function handleLogout(message) {
    clearSession();
    stopPolling();
    try {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch (_) {
      /* ignore */
    }
    showLoginGate(message || "");
    updateComposerState();
  }

  function handleSessionExpired() {
    if (!state.session) return;
    handleLogout("세션이 만료되었어요. 다시 로그인해 주세요.");
  }

  function onGoogleCredential(response) {
    const credential = response && response.credential;
    if (!credential) {
      showLoginMessage("Google 로그인 응답을 받지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    showLoginMessage("");
    api("/api/auth/google", { method: "POST", body: { id_token: credential }, auth: "none" })
      .then((data) => {
        const expiresAt = data.expires_at
          ? Date.parse(data.expires_at)
          : Date.now() + Number(data.expires_in || 720 * 3600) * 1000;
        saveSession({ token: data.session_token, email: data.email, expiresAt: expiresAt });
        enterApp();
      })
      .catch((err) => {
        showLoginMessage(err.message || "로그인에 실패했습니다.");
      });
  }

  function initGoogleSignIn() {
    if (!GOOGLE_CLIENT_ID) {
      showLoginMessage("config.js 에 GOOGLE_CLIENT_ID 가 비어 있어 Google 로그인을 표시할 수 없습니다.");
      return;
    }
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const g = window.google;
      if (g && g.accounts && g.accounts.id) {
        clearInterval(timer);
        try {
          g.accounts.id.initialize({
            client_id: GOOGLE_CLIENT_ID,
            callback: onGoogleCredential,
            ux_mode: "popup",
            auto_select: false,
            cancel_on_tap_outside: true
          });
          g.accounts.id.renderButton(dom.googleSignin, {
            theme: "outline",
            size: "large",
            shape: "pill",
            text: "signin_with",
            logo_alignment: "left",
            width: 280
          });
          state.googleInitialized = true;
        } catch (err) {
          showLoginMessage("Google 로그인을 초기화하지 못했습니다: " + (err && err.message ? err.message : err));
        }
      } else if (tries > 60) {
        clearInterval(timer);
        showLoginMessage("Google 로그인 스크립트를 불러오지 못했습니다. 인터넷 연결을 확인한 뒤 새로고침해 주세요.");
      }
    }, 250);
  }

  async function verifySession() {
    try {
      const me = await api("/api/auth/me");
      if (me && me.email && state.session) {
        state.session.email = me.email;
        dom.sessionEmail.textContent = me.email;
        saveSession(state.session);
      }
    } catch (_) {
      /* 401 은 api() 가 처리 (자동 로그아웃) */
    }
  }

  async function enterApp() {
    dom.loginGate.hidden = true;
    dom.mainApp.hidden = false;
    dom.sessionBox.hidden = false;
    dom.sessionEmail.textContent = (state.session && state.session.email) || "";

    // 스트림 초기화
    dom.directiveStream.textContent = "";
    if (dom.directiveEmpty) {
      dom.directiveStream.appendChild(dom.directiveEmpty);
      dom.directiveEmpty.hidden = false;
    }
    dom.pendingArea = null;
    dom.roomStream.textContent = "";
    if (dom.roomEmpty) dom.roomStream.appendChild(dom.roomEmpty);
    state.directiveSeen = Object.create(null);
    state.directiveById = Object.create(null);
    state.directiveNodesById = Object.create(null);
    state.pendingMap = new Map();
    state.lastSeq = 0;
    const roomPrefs = {
      mode: state.room.mode,
      target: state.room.target,
      maxTurns: state.room.maxTurns,
      excludeGemini: state.room.excludeGemini
    };
    state.room = {
      items: [],
      seen: Object.create(null),
      byId: Object.create(null),
      nodesById: Object.create(null),
      lastSeq: 0,
      loaded: false,
      cleared: false,
      clearedAtSeq: 0,
      sending: false,
      mode: roomPrefs.mode,
      target: roomPrefs.target,
      maxTurns: roomPrefs.maxTurns,
      excludeGemini: roomPrefs.excludeGemini
    };

    setRoomMode(state.room.mode);
    setTabVisual("directives");
    renderPendingPlaceholders();
    updateRoomButtons();
    updateComposerState();

    // ⚙️ 프롬프트 탭 초기화 (탭을 열 때 GET /api/settings/prompt 로 불러온다)
    state.prompt = { loaded: false, isDefault: true, saving: false };
    setPromptStatus("", "");
    if (dom.promptInput) dom.promptInput.value = "";
    if (dom.promptState) dom.promptState.textContent = "";
    updatePromptCounter();
    updatePromptButtons();

    // 에이전트 채팅방 피드 캐시(localStorage) — 서버 응답을 기다리지 않고 바로 표시
    const cachedFeed = loadFeedCache();
    if (cachedFeed.length) {
      cachedFeed.forEach((msg) => {
        appendRoomMessage(msg);
        addDirectiveMessage(msg);
      });
      scrollToBottom(dom.roomStream);
      scrollToBottom(dom.directiveStream);
      updateDirectiveEmpty();
    }

    await loadInitialFeed();
    startPolling();
    verifySession();
  }

  // ================================================================ 이벤트 바인딩
  function bindControls() {
    dom.tabBtnDirectives.addEventListener("click", () => switchTab("directives"));
    dom.tabBtnRoom.addEventListener("click", () => switchTab("room"));
    dom.tabBtnPrompt.addEventListener("click", () => switchTab("prompt"));

    // ⚙️ 프롬프트 탭: 글자 수 카운터 · 저장 · 기본값 복원
    dom.promptInput.addEventListener("input", updatePromptCounter);
    dom.promptSaveBtn.addEventListener("click", () => savePrompt(false));
    dom.promptResetBtn.addEventListener("click", () => savePrompt(true));

    // 탭 1 대상 선택
    Array.prototype.forEach.call(dom.targetPills.querySelectorAll("[data-target]"), (btn) => {
      btn.addEventListener("click", () => {
        state.target = btn.dataset.target;
        Array.prototype.forEach.call(dom.targetPills.querySelectorAll("[data-target]"), (b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-pressed", String(on));
        });
      });
    });

    // 탭 2: [1회 질문 / 자동 회의] 토글
    dom.roomModeSingle.addEventListener("click", () => setRoomMode("single"));
    dom.roomModeAuto.addEventListener("click", () => setRoomMode("auto"));

    // 탭 2 대상 선택 (1회 질문: 🎵 메타 뮤즈 / 🥒 피클 AI / ✨ 제미나이 / 🌐 전체)
    Array.prototype.forEach.call(dom.roomTargetPills.querySelectorAll("[data-target]"), (btn) => {
      btn.addEventListener("click", () => {
        state.room.target = btn.dataset.target;
        Array.prototype.forEach.call(dom.roomTargetPills.querySelectorAll("[data-target]"), (b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-pressed", String(on));
        });
        updateRoomControlVisibility();
        updateRoomComposerState();
      });
    });

    // 탭 2 턴 수 (4 / 6 / 8, 기본 4턴)
    Array.prototype.forEach.call(dom.roomTurnPills.querySelectorAll("[data-turns]"), (btn) => {
      btn.addEventListener("click", () => {
        state.room.maxTurns = Number(btn.dataset.turns) || 4;
        Array.prototype.forEach.call(dom.roomTurnPills.querySelectorAll("[data-turns]"), (b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-pressed", String(on));
        });
      });
    });

    // 탭 2 '✨ 제미나이 제외' 고정 라벨 알약 (기본 비활성 = 제미나이 포함)
    dom.roomExcludeBtn.addEventListener("click", () => {
      state.room.excludeGemini = !state.room.excludeGemini;
      dom.roomExcludeBtn.classList.toggle("active", state.room.excludeGemini);
      dom.roomExcludeBtn.setAttribute("aria-pressed", String(state.room.excludeGemini));
      updateRoomAutoHint();
    });

    // 탭 1 입력 / 전송
    dom.directiveForm.addEventListener("submit", handleSend);
    dom.directiveInput.addEventListener("input", () => autoGrow(dom.directiveInput));
    dom.directiveInput.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        dom.directiveForm.requestSubmit();
      }
    });

    // 탭 2 입력 / 전송 — 데스크톱은 Enter(또는 Ctrl/Cmd+Enter)로 전송, Shift+Enter 는 줄바꿈.
    // 터치 기기에서는 Enter 가 줄바꿈이 되고 전송 버튼을 눌러 보낸다.
    const coarsePointer =
      typeof window.matchMedia === "function" && window.matchMedia("(hover: none), (pointer: coarse)").matches;
    dom.roomForm.addEventListener("submit", handleRoomSend);
    dom.roomInput.addEventListener("input", () => autoGrow(dom.roomInput));
    dom.roomInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      if (e.ctrlKey || e.metaKey || (!e.shiftKey && !coarsePointer)) {
        e.preventDefault();
        dom.roomForm.requestSubmit();
      }
    });

    // 채팅방: 화면 지우기 / 되돌리기 (UI 전용)
    dom.roomClearBtn.addEventListener("click", clearRoomView);
    dom.roomUndoBtn.addEventListener("click", undoRoomClear);

    dom.logoutBtn.addEventListener("click", () => handleLogout("로그아웃되었어요."));
  }

  function cacheDom() {
    dom.setupBanner = $("#setup-banner");
    dom.toast = $("#toast");
    dom.loginGate = $("#login-gate");
    dom.googleSignin = $("#google-signin");
    dom.loginMessage = $("#login-message");
    dom.mainApp = $("#main-app");
    dom.tabBtnDirectives = $("#tabbtn-directives");
    dom.tabBtnRoom = $("#tabbtn-room");
    dom.tabBtnPrompt = $("#tabbtn-prompt");
    dom.tabDirectives = $("#tab-directives");
    dom.tabRoom = $("#tab-room");
    dom.tabPrompt = $("#tab-prompt");
    dom.promptInput = $("#prompt-input");
    dom.promptCounter = $("#prompt-counter");
    dom.promptState = $("#prompt-state");
    dom.promptSaveBtn = $("#prompt-save-btn");
    dom.promptResetBtn = $("#prompt-reset-btn");
    dom.promptStatus = $("#prompt-status");
    dom.targetRow = $("#target-row");
    dom.targetPills = $("#target-pills");
    dom.directiveStream = $("#directive-stream");
    dom.directiveEmpty = $("#directive-empty");
    dom.directiveForm = $("#directive-form");
    dom.directiveInput = $("#directive-input");
    dom.sendBtn = $("#send-btn");
    dom.roomStream = $("#room-stream");
    dom.roomEmpty = $("#room-empty");
    dom.roomUndoBtn = $("#room-undo-btn");
    dom.roomClearBtn = $("#room-clear-btn");
    dom.roomSyncNote = $("#room-sync-note");
    dom.roomModeSingle = $("#room-mode-single");
    dom.roomModeAuto = $("#room-mode-auto");
    dom.roomExcludeBtn = $("#room-exclude-gemini-btn");
    dom.roomTargetRow = $("#room-target-row");
    dom.roomTargetPills = $("#room-target-pills");
    dom.roomAutoControls = $("#room-auto-controls");
    dom.roomTurnPills = $("#room-turn-pills");
    dom.roomAutoHint = $("#room-auto-hint");
    dom.roomForm = $("#room-form");
    dom.roomInput = $("#room-input");
    dom.roomSendBtn = $("#room-send-btn");
    dom.sessionBox = $("#session-box");
    dom.sessionEmail = $("#session-email");
    dom.logoutBtn = $("#logout-btn");
  }

  function init() {
    cacheDom();
    bindControls();

    if (!RELAY_URL) {
      showSetupBanner(
        "⚠️ 중계 서버 주소(RELAY_URL)가 아직 비어 있어요. 3단계에서 Render Blueprint 배포를 마친 뒤, " +
          "config.js 의 RELAY_URL 에 https://<서비스>.onrender.com 주소를 넣고 다시 올리면 대시보드가 켜집니다."
      );
    } else if (!GOOGLE_CLIENT_ID) {
      showSetupBanner("⚠️ config.js 에 GOOGLE_CLIENT_ID 가 비어 있어 Google 로그인을 표시할 수 없습니다.");
    }

    state.session = loadSession();
    if (state.session && !RELAY_URL) {
      state.session = null; // 서버 주소가 없으면 세션은 의미가 없다
    }

    if (state.session && RELAY_URL) {
      enterApp();
    } else {
      showLoginGate("");
      updateComposerState();
    }

    initGoogleSignIn();

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.session) {
        pollDirectiveReplies({ silent: true });
        if (state.tab === "room") pollRoomFeed({ silent: true });
      }
    });

    window.addEventListener("beforeunload", stopPolling);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

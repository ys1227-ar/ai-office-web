/*
 * AI 비서실 대시보드 (ai-office-web) — 의존성 없는 순수 자바스크립트
 *
 * - Google Sign-In 게이트: 세션 토큰은 sessionStorage 에만 저장, HTTP 401 이면 자동 로그아웃
 * - 탭 1 '비서실 지시': 대상(전체/뮤즈/피클/제미나이) · [1회 질문 / 자동 회의] · 4·6·8턴 · 제미나이 제외
 *     25초 폴링으로 답변 수신, 화면에 표시하자마자 ack
 * - 탭 2 '에이전트 채팅방': 28초 피드 동기화, 화면 지우기/되돌리기(서버 기록은 건드리지 않음)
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
    gemini: "제미나이",
    auto: "자동 회의"
  };

  // ================================================================ 상태
  const state = {
    session: null, // { token, email, expiresAt }
    tab: "directives",
    target: "all", // all | muse | pickle | gemini
    mode: "single", // single | auto
    maxTurns: 4,
    excludeGemini: false, // false = 제미나이 포함(기본), true = 제외
    sending: false,
    lastSeq: 0,
    directiveSeen: Object.create(null),
    pendingMap: new Map(), // pendingId -> { source, turn, kind, meeting_id }
    room: { items: [], seen: Object.create(null), lastSeq: 0, loaded: false, cleared: false, clearedAtSeq: 0 },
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

  // ================================================================ 세션 (sessionStorage 전용)
  function saveSession(session) {
    state.session = session;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (_) {
      /* 저장소를 막은 브라우저면 메모리 세션만 사용 */
    }
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expiresAt && Date.now() > Number(parsed.expiresAt)) {
        sessionStorage.removeItem(SESSION_KEY);
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function clearSession() {
    state.session = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch (_) {
      /* ignore */
    }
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

  // ================================================================ 탭 1: 비서실 지시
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
    const hasContent = dom.directiveStream.querySelector(".msg, .pending-row") !== null;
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
    if (state.directiveSeen[msg.id]) return false;
    state.directiveSeen[msg.id] = true;
    if (msg.pending_id) clearPending(msg.pending_id);

    let node;
    if (msg.mode === "auto" && msg.kind === "meeting_turn" && Number(msg.turn) >= 2) {
      node = createFoldEl(msg);
    } else {
      node = createMessageEl(msg);
    }
    node.dataset.msgId = msg.id;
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
      const data = await api("/api/muse-chat/replies?after_seq=" + state.lastSeq + "&limit=50");
      const replies = data.replies || [];
      const toAck = [];
      replies.forEach((msg) => {
        if (addDirectiveMessage(msg)) toAck.push(msg.id);
      });
      if (replies.length >= 50) {
        state.lastSeq = Number(replies[replies.length - 1].seq) || state.lastSeq;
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

  // ================================================================ 전송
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
      if (state.mode === "auto") {
        const res = await api("/api/muse-chat/send", {
          method: "POST",
          body: {
            message: text,
            source: "all",
            mode: "auto",
            max_turns: state.maxTurns,
            include_gemini: !state.excludeGemini,
            client_msg_id: clientMsgId
          }
        });
        registerDirectiveUserMessage(echoEl, res.user_message);
        adoptPendingResults(res.results);
        if (res.gemini_message) handleGeminiReply(res.gemini_message);
        setTimeout(() => pollDirectiveReplies({ silent: true }), 1200);
      } else if (state.target === "all") {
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
        const label = state.mode === "auto" ? TARGET_LABELS.auto : TARGET_LABELS[state.target] || state.target;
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
  function appendRoomMessage(msg) {
    if (!msg || !msg.id) return false;
    if (state.room.seen[msg.id]) return false;
    state.room.seen[msg.id] = true;

    const container = dom.roomStream;
    const stick = nearBottom(container);
    const node = createMessageEl(msg);
    node.dataset.msgId = msg.id;
    node.dataset.seq = String(msg.seq || 0);
    if (state.room.cleared && Number(msg.seq || 0) <= state.room.clearedAtSeq) node.classList.add("hidden");
    container.appendChild(node);
    state.room.items.push(node);
    if (stick) scrollToBottom(container);
    updateRoomButtons();
    return true;
  }

  async function pollRoomFeed(opts) {
    if (!state.session || !RELAY_URL) return;
    try {
      const data = await api("/api/agent-chat/feed?after_seq=" + state.room.lastSeq + "&limit=200");
      const messages = data.messages || [];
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

  function updateRoomButtons() {
    if (!dom.roomUndoBtn) return;
    const visibleCount = state.room.items.filter((n) => !n.classList.contains("hidden")).length;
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

  // ================================================================ 탭 전환
  function setTabVisual(tab) {
    state.tab = tab === "room" ? "room" : "directives";
    const isDir = state.tab === "directives";
    dom.tabBtnDirectives.classList.toggle("active", isDir);
    dom.tabBtnRoom.classList.toggle("active", !isDir);
    dom.tabBtnDirectives.setAttribute("aria-selected", String(isDir));
    dom.tabBtnRoom.setAttribute("aria-selected", String(!isDir));
    dom.tabDirectives.hidden = !isDir;
    dom.tabRoom.hidden = isDir;
  }

  function switchTab(tab) {
    setTabVisual(tab);
    if (state.tab === "room") {
      pollRoomFeed({ silent: true });
      scrollToBottom(dom.roomStream);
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

  // ================================================================ 컨트롤 상태
  function setMode(mode) {
    state.mode = mode === "auto" ? "auto" : "single";
    const isAuto = state.mode === "auto";
    dom.modeSingle.classList.toggle("active", !isAuto);
    dom.modeAuto.classList.toggle("active", isAuto);
    dom.modeSingle.setAttribute("aria-pressed", String(!isAuto));
    dom.modeAuto.setAttribute("aria-pressed", String(isAuto));
    dom.targetRow.hidden = isAuto;
    dom.autoControls.hidden = !isAuto;
    updateAutoHint();
    updateComposerState();
  }

  function updateAutoHint() {
    dom.autoHint.textContent = state.excludeGemini
      ? "지금: 뮤즈 → 피클 2자 순환 (제미나이 제외 켜짐)"
      : "지금: 뮤즈 → 피클 → 제미나이 3자 순환 (기본값)";
  }

  function updateComposerState() {
    const ready = Boolean(RELAY_URL && state.session);
    dom.sendBtn.disabled = !ready || state.sending;
    dom.directiveInput.disabled = !ready || state.sending;
    if (!RELAY_URL) {
      dom.directiveInput.placeholder = "RELAY_URL 설정 후 사용할 수 있어요";
    } else if (state.mode === "auto") {
      dom.directiveInput.placeholder = "자동 회의 안건을 입력하세요… (예: 주말 나들이 계획 세우기)";
    } else {
      dom.directiveInput.placeholder = "비서실에 지시할 내용을 입력하세요…";
    }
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
          : Date.now() + Number(data.expires_in || 86400) * 1000;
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
    state.pendingMap = new Map();
    state.lastSeq = 0;
    state.room = { items: [], seen: Object.create(null), lastSeq: 0, loaded: false, cleared: false, clearedAtSeq: 0 };

    setMode(state.mode);
    setTabVisual("directives");
    renderPendingPlaceholders();
    updateRoomButtons();
    updateComposerState();

    await loadInitialFeed();
    startPolling();
    verifySession();
  }

  // ================================================================ 이벤트 바인딩
  function bindControls() {
    dom.tabBtnDirectives.addEventListener("click", () => switchTab("directives"));
    dom.tabBtnRoom.addEventListener("click", () => switchTab("room"));

    // 대상 선택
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

    // [1회 질문 / 자동 회의] 토글
    dom.modeSingle.addEventListener("click", () => setMode("single"));
    dom.modeAuto.addEventListener("click", () => setMode("auto"));

    // 턴 수 (4 / 6 / 8, 기본 4턴)
    Array.prototype.forEach.call(dom.turnPills.querySelectorAll("[data-turns]"), (btn) => {
      btn.addEventListener("click", () => {
        state.maxTurns = Number(btn.dataset.turns) || 4;
        Array.prototype.forEach.call(dom.turnPills.querySelectorAll("[data-turns]"), (b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-pressed", String(on));
        });
      });
    });

    // '제미나이 제외' 고정 라벨 알약 (기본 비활성 = 제미나이 포함)
    dom.excludeBtn.addEventListener("click", () => {
      state.excludeGemini = !state.excludeGemini;
      dom.excludeBtn.classList.toggle("active", state.excludeGemini);
      dom.excludeBtn.setAttribute("aria-pressed", String(state.excludeGemini));
      updateAutoHint();
    });

    // 입력 / 전송
    dom.directiveForm.addEventListener("submit", handleSend);
    dom.directiveInput.addEventListener("input", () => autoGrow(dom.directiveInput));
    dom.directiveInput.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        dom.directiveForm.requestSubmit();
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
    dom.tabDirectives = $("#tab-directives");
    dom.tabRoom = $("#tab-room");
    dom.targetRow = $("#target-row");
    dom.targetPills = $("#target-pills");
    dom.modeSingle = $("#mode-single");
    dom.modeAuto = $("#mode-auto");
    dom.autoControls = $("#auto-controls");
    dom.turnPills = $("#turn-pills");
    dom.excludeBtn = $("#exclude-gemini-btn");
    dom.autoHint = $("#auto-hint");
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

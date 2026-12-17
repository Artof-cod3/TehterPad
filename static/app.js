/* TetherPad phone client: touch gestures -> compact WebSocket messages. */
(() => {
  "use strict";

  const WS_PORT = 8765;

  // Cursor feel. Gain = BASE_GAIN + (speed / SPEED_FOR_MAX) * ACCEL_GAIN.
  const BASE_GAIN = 1.5;      // slow, precise movement
  const ACCEL_GAIN = 3.2;     // extra gain when the finger moves fast
  const SPEED_FOR_MAX = 2.5;  // finger speed in px/ms where acceleration tops out

  const TAP_MAX_MS = 280;
  const TAP_MAX_PX = 12;
  const SCROLL_DIVISOR = 25;  // pixels per wheel step (same value as server.py)
  const KB_MAX_LEN = 120;

  // ---------------- WebSocket with auto-reconnect ----------------

  const dot = document.getElementById("dot");
  const statusText = document.getElementById("statusText");
  let ws = null;
  let reconnectTimer = null;

  function setStatus(ok, text) {
    dot.classList.toggle("on", ok);
    statusText.textContent = text;
  }

  function wsURL() {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    return `${scheme}://${location.hostname}:${WS_PORT}`;
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 800);
  }

  function connect() {
    clearTimeout(reconnectTimer);
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    setStatus(false, "Connecting");
    try {
      ws = new WebSocket(wsURL());
    } catch (err) {
      setStatus(false, "Offline");
      scheduleReconnect();
      return;
    }
    ws.onopen = () => setStatus(true, "Connected");
    ws.onclose = () => {
      setStatus(false, "Reconnecting");
      scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch (_) {
        /* ignore */
      }
    };
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        connect();
      }
    }
  });

  // ---------------- Trackpad touch engine ----------------

  const pad = document.getElementById("pad");
  const touches = new Map(); // identifier -> last known {x, y}
  let gesture = null;

  function newGesture() {
    return {
      startTime: performance.now(),
      moved: 0,       // total finger travel in pixels
      maxFingers: 0,  // max fingers down at the same time
      mode: "idle",   // "idle" | "move" | "scroll"
      lastTime: 0,
      lastAvgX: 0,
      lastAvgY: 0,
    };
  }

  pad.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      if (!gesture) gesture = newGesture();
      for (const t of e.changedTouches) {
        touches.set(t.identifier, { x: t.clientX, y: t.clientY });
      }
      const n = touches.size;
      gesture.maxFingers = Math.max(gesture.maxFingers, n);

      if (n === 1 && gesture.mode === "idle") {
        const t = touches.values().next().value;
        gesture.mode = "move";
        gesture.lastTime = performance.now();
        gesture.lastAvgX = t.x;
        gesture.lastAvgY = t.y;
      } else if (n >= 2) {
        // Second finger: switch from cursor move to scroll.
        gesture.mode = "scroll";
        const pts = [...touches.values()];
        gesture.lastAvgX = (pts[0].x + pts[1].x) / 2;
        gesture.lastAvgY = (pts[0].y + pts[1].y) / 2;
      }
    },
    { passive: false }
  );

  pad.addEventListener(
    "touchmove",
    (e) => {
      e.preventDefault();
      if (!gesture) return;
      const now = performance.now();

      const changed = [];
      for (const t of e.changedTouches) {
        const p = touches.get(t.identifier);
        if (!p) continue;
        changed.push({ dx: t.clientX - p.x, dy: t.clientY - p.y });
        p.x = t.clientX;
        p.y = t.clientY;
      }
      if (!changed.length) return;

      if (gesture.mode === "move" && touches.size === 1) {
        const { dx, dy } = changed[0];
        const dist = Math.hypot(dx, dy);
        gesture.moved += dist;
        if (dist > 0) {
          const dt = Math.max(now - gesture.lastTime, 4); // ms, guard against tiny dt
          const speed = dist / dt; // px per ms
          const gain = BASE_GAIN + Math.min(speed / SPEED_FOR_MAX, 1) * ACCEL_GAIN;
          send({
            t: "m",
            x: Math.round(dx * gain * 10) / 10,
            y: Math.round(dy * gain * 10) / 10,
          });
        }
        gesture.lastTime = now;
      } else if (gesture.mode === "scroll" && touches.size >= 2) {
        const pts = [...touches.values()];
        const ax = (pts[0].x + pts[1].x) / 2;
        const ay = (pts[0].y + pts[1].y) / 2;
        const dx = ax - gesture.lastAvgX;
        const dy = ay - gesture.lastAvgY;
        gesture.lastAvgX = ax;
        gesture.lastAvgY = ay;
        const dist = Math.hypot(dx, dy);
        if (dist > 0) {
          gesture.moved += dist;
          // Natural scrolling: fingers down -> wheel up, fingers right -> wheel left.
          send({ t: "s", x: -dx / SCROLL_DIVISOR, y: dy / SCROLL_DIVISOR });
        }
      }
    },
    { passive: false }
  );

  function onTouchEnd(e) {
    e.preventDefault();
    for (const t of e.changedTouches) touches.delete(t.identifier);
    if (!gesture || touches.size > 0) return;

    const g = gesture;
    gesture = null;
    const elapsed = performance.now() - g.startTime;
    if (g.moved <= TAP_MAX_PX && elapsed <= TAP_MAX_MS) {
      if (g.maxFingers === 1) send({ t: "c", b: "l" });
      else if (g.maxFingers === 2) send({ t: "c", b: "r" });
    }
  }

  pad.addEventListener("touchend", onTouchEnd, { passive: false });
  pad.addEventListener("touchcancel", onTouchEnd, { passive: false });
  pad.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener("gesturestart", (e) => e.preventDefault());
  document.addEventListener("dblclick", (e) => e.preventDefault());

  // ---------------- Action bar buttons ----------------

  function bindButton(id, fn, useClick) {
    const el = document.getElementById(id);
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    if (useClick) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        fn();
      });
      return;
    }
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      el.classList.add("pressed");
      fn();
    });
    const release = () => el.classList.remove("pressed");
    el.addEventListener("pointerup", release);
    el.addEventListener("pointercancel", release);
    el.addEventListener("pointerleave", release);
  }

  bindButton("btn-left", () => send({ t: "c", b: "l" }));
  bindButton("btn-right", () => send({ t: "c", b: "r" }));
  bindButton("btn-back", () => send({ t: "hk", v: "back" }));
  bindButton("btn-fwd", () => send({ t: "hk", v: "forward" }));
  bindButton("btn-kb", toggleKeyboard, true);

  // ---------------- Virtual keyboard ----------------

  const kbRow = document.getElementById("kbRow");
  const kbInput = document.getElementById("kbInput");
  const btnKb = document.getElementById("btn-kb");
  let kbOpen = false;
  let prevValue = "";

  function resetInput() {
    kbInput.value = "";
    prevValue = "";
  }

  function closeKeyboard() {
    kbOpen = false;
    kbRow.classList.remove("open");
    btnKb.classList.remove("active");
    btnKb.setAttribute("aria-pressed", "false");
    kbInput.blur();
    resetInput();
  }

  function toggleKeyboard() {
    if (kbOpen) {
      closeKeyboard();
      return;
    }
    kbOpen = true;
    kbRow.classList.add("open");
    btnKb.classList.add("active");
    btnKb.setAttribute("aria-pressed", "true");
    kbInput.focus();
  }

  // Soft keyboards often send "Unidentified" keys, so diff the input value instead.
  kbInput.addEventListener("input", () => {
    const cur = kbInput.value;
    let i = 0;
    while (i < cur.length && i < prevValue.length && cur[i] === prevValue[i]) i++;
    const removed = prevValue.length - i;
    for (let k = 0; k < removed; k++) send({ t: "key", k: "backspace" });
    const added = cur.slice(i);
    if (added) send({ t: "txt", v: added });
    prevValue = cur;
    if (cur.length > KB_MAX_LEN) resetInput();
  });

  kbInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      send({ t: "key", k: "enter" });
      resetInput();
    } else if (e.key === "Escape") {
      closeKeyboard();
    }
  });

  kbInput.addEventListener("blur", () => {
    if (kbOpen) closeKeyboard();
  });

  // ---------------- Start ----------------

  connect();
})();

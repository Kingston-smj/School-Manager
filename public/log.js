/* Client diagnostics log.
 * Keeps a bounded buffer in localStorage on the device and forwards batches
 * to POST /api/client-log, where the server appends them to data/logs/client.log.
 * Never records passwords, access codes, tokens, form bodies, names or marks.
 */
(function () {
  if (window.__SM_LOG__ || window.SMLog) return;
  window.__SM_LOG__ = true;

  var LOG_KEY = "sm_client_log";
  var PENDING_KEY = "sm_client_pending";
  var DEVICE_KEY = "sm_device_id";
  var MAX_BUFFER = 300;
  var MAX_PENDING = 80;
  var APP_VERSION = "2026.12.23";
  var nativeFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  var sentKeys = {};

  function str(value, max) {
    if (value == null) return "";
    var s = String(value);
    return s.length > max ? s.slice(0, max) : s;
  }

  function readStore(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  function deviceId() {
    try {
      var id = localStorage.getItem(DEVICE_KEY);
      if (!id) {
        id = window.crypto && crypto.randomUUID
          ? crypto.randomUUID()
          : "d-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
        localStorage.setItem(DEVICE_KEY, id);
      }
      return id;
    } catch (e) {
      return "anon";
    }
  }

  function safeUrl(u) {
    try {
      var url = new URL(String(u || ""), location.href);
      return url.pathname + url.search;
    } catch (e) {
      return str(u, 160);
    }
  }

  var buffer = readStore(LOG_KEY, []);
  if (!Array.isArray(buffer)) buffer = [];
  var pending = readStore(PENDING_KEY, []);
  if (!Array.isArray(pending)) pending = [];

  function trim() {
    if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
    if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
  }

  function persist() {
    trim();
    if (!writeStore(LOG_KEY, buffer)) {
      buffer = buffer.slice(-50);
      if (!writeStore(LOG_KEY, buffer)) {
        // Last resort: drop oldest half and retry once.
        buffer = buffer.slice(Math.floor(buffer.length / 2));
        writeStore(LOG_KEY, buffer);
      }
    }
    if (!writeStore(PENDING_KEY, pending)) {
      pending = pending.slice(-20);
      writeStore(PENDING_KEY, pending);
    }
  }

  var TEXT_KEYS = {
    page: 160, action: 80, method: 16, url: 240, request_id: 80,
    message: 1000, stack: 4000, source: 240, error: 500, app_version: 40,
    event: 80
  };

  function add(level, event, fields) {
    var lvl = ["debug", "info", "warn", "error"].indexOf(String(level)) > -1 ? String(level) : "info";
    var entry = {
      id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
      ts: new Date().toISOString(),
      level: lvl,
      event: str(event || "log", 80),
      page: str((location.pathname || "") + (location.hash || ""), 160),
      online: !!navigator.onLine,
      app_version: APP_VERSION
    };
    if (!entry.page) delete entry.page;
    if (fields && typeof fields === "object") {
      Object.keys(fields).forEach(function (key) {
        var value = fields[key];
        if (value === undefined || value === null || value === "") return;
        if (key === "status" || key === "line" || key === "col") {
          var n = Number(value);
          if (Number.isFinite(n)) entry[key] = n;
        } else if (key === "duration_ms") {
          var d = Number(value);
          if (Number.isFinite(d)) entry.duration_ms = Math.max(0, Math.min(3600000, d));
        } else if (key === "online") {
          entry.online = value === true || value === "true" || value === 1;
        } else if (TEXT_KEYS[key]) {
          entry[key] = str(value, TEXT_KEYS[key]);
        }
      });
    }
    buffer.push(entry);
    pending.push(entry);
    persist();
    return entry;
  }

  function flush(useBeacon) {
    if (!pending.length) return;
    if (useBeacon && navigator.sendBeacon) {
      var batch = pending.slice(0, 25);
      var ids = {};
      for (var i = 0; i < batch.length; i++) ids[batch[i].id] = 1;
      try {
        var payload = JSON.stringify({ device_id: deviceId(), app_version: APP_VERSION, entries: batch });
        var blob = new Blob([payload], { type: "application/json" });
        if (navigator.sendBeacon("/api/client-log", blob)) {
          pending = pending.filter(function (e) { return !ids[e.id]; });
          persist();
        }
      } catch (e) {}
      return;
    }
    if (!nativeFetch) return;
    var batch = pending.slice(0, 25);
    var ids = {};
    for (var i = 0; i < batch.length; i++) ids[batch[i].id] = 1;
    var body = JSON.stringify({ device_id: deviceId(), app_version: APP_VERSION, entries: batch });
    nativeFetch("/api/client-log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body,
      keepalive: true
    }).then(function (res) {
      if (res && res.ok) {
        pending = pending.filter(function (e) { return !ids[e.id]; });
        persist();
      }
    }).catch(function () {});
  }

  function actionOf(init) {
    try {
      if (init && typeof init.body === "string") {
        var parsed = JSON.parse(init.body);
        return parsed && parsed.a ? String(parsed.a).slice(0, 80) : "";
      }
    } catch (e) {}
    return "";
  }

  if (nativeFetch) {
    window.fetch = function (input, init) {
      var rawUrl = typeof input === "string" ? input : (input && input.url) || "";
      if (safeUrl(rawUrl).indexOf("/api/client-log") === 0) return nativeFetch(input, init);
      var method = (init && init.method) || (input && input.method) || "GET";
      var action = actionOf(init);
      var started = Date.now();
      var request = nativeFetch(input, init);
      return request.then(function (res) {
        var ms = Date.now() - started;
        if (!res.ok) {
          var rid = "";
          try { rid = res.headers.get("x-request-id") || ""; } catch (e) {}
          add(res.status >= 500 ? "error" : "warn", "api_error", {
            action: action,
            method: method,
            url: safeUrl(rawUrl),
            status: res.status,
            duration_ms: ms,
            request_id: rid
          });
        } else if (ms >= 2000) {
          add("warn", "api_slow", {
            action: action,
            method: method,
            url: safeUrl(rawUrl),
            status: res.status,
            duration_ms: ms
          });
        }
        return res;
      }, function (err) {
        add("error", "fetch_error", {
          action: action,
          method: method,
          url: safeUrl(rawUrl),
          duration_ms: Date.now() - started,
          message: err && err.message ? err.message : String(err)
        });
        throw err;
      });
    };
  }

  window.addEventListener("error", function (ev) {
    if (ev && ev.target && ev.target !== window && ev.target.tagName) {
      add("warn", "resource_error", {
        source: String(ev.target.tagName),
        url: safeUrl(ev.target.src || ev.target.href || ""),
        message: "Resource failed to load"
      });
      return;
    }
    add("error", "js_error", {
      message: ev && ev.message ? ev.message : "Unknown error",
      source: ev && ev.filename ? ev.filename : "",
      line: ev && ev.lineno,
      col: ev && ev.colno,
      stack: ev && ev.error && ev.error.stack ? ev.error.stack : ""
    });
  }, true);

  window.addEventListener("unhandledrejection", function (ev) {
    var reason = ev ? ev.reason : null;
    add("error", "unhandled_rejection", {
      message: reason && reason.message ? reason.message : String(reason),
      stack: reason && reason.stack ? reason.stack : ""
    });
  });

  window.addEventListener("online", function () { add("info", "online"); flush(); });
  window.addEventListener("offline", function () { add("warn", "offline"); });
  window.addEventListener("hashchange", function () { add("info", "navigation"); });

  try {
    ["pushState", "replaceState"].forEach(function (name) {
      var original = history[name];
      if (typeof original !== "function") return;
      history[name] = function () {
        var result = original.apply(this, arguments);
        add("debug", "navigation");
        return result;
      };
    });
  } catch (e) {}

  function flushOnLeave() { flush(true); }
  window.addEventListener("pagehide", flushOnLeave);
  window.addEventListener("beforeunload", flushOnLeave);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") flush(true);
  });

  add("info", "page_view", { url: safeUrl(location.href) });
  setInterval(function () { if (!document.hidden) flush(false); }, 10000);
  setTimeout(function () { flush(false); }, 2500);

  window.SMLog = {
    log: add,
    debug: function (event, fields) { return add("debug", event, fields); },
    info: function (event, fields) { return add("info", event, fields); },
    warn: function (event, fields) { return add("warn", event, fields); },
    error: function (event, fields) { return add("error", event, fields); },
    flush: flush,
    getBuffer: function () { return buffer.slice(); },
    clear: function () { buffer = []; pending = []; persist(); },
    download: function () {
      try {
        var text = buffer.map(function (e) { return JSON.stringify(e); }).join("\n") + "\n";
        var blob = new Blob([text], { type: "application/x-ndjson" });
        var a = document.createElement("a");
        var stamp = new Date().toISOString().replace(/[:.]/g, "-");
        a.href = URL.createObjectURL(blob);
        a.download = "school-manager-client-log-" + stamp + ".ndjson";
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
          try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) {}
        }, 1000);
        return true;
      } catch (e) {
        return false;
      }
    }
  };
})();

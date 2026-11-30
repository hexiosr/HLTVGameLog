# HLTV Game Log desktop shell — a single always-on-top window.
# Serves the widget UI + match-list cache locally (no node, no browser needed),
# then opens it inside the OS-bundled Edge WebView2 engine.
#
# The page talks to this server over plain HTTP (same origin) for everything:
#   /api/matches           match-list cache (GET), collector/bookmarklet push (POST)
#   /api/sync              one-shot match-list sync from a hidden Edge window
#   /api/toggle-topmost    flip the always-on-top window flag
#   /api/toggle-fullscreen flip fullscreen on the window
#   /api/shell             {"shell": true} marker so the page knows it's the exe
#   /api/debug             diagnostic beacon sink
# pywebview's own js_api bridge is NOT used (it crashes off the UI thread here).
#
# Package with PyInstaller: pyinstaller --onefile --noconsole --name HLTVGameLog --add-data "public;public" desktop.py
import ctypes
import ctypes.wintypes
import urllib.parse
import urllib.request
import json
import os
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import webview

user32 = ctypes.windll.user32
# HWND params are 64-bit pointers: without argtypes ctypes zero-extends the
# 32-bit c_int -1, turning HWND_TOPMOST (-1) into an invalid handle
user32.SetWindowPos.argtypes = [
    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
    ctypes.c_int, ctypes.c_int, ctypes.c_uint,
]
user32.SetWindowPos.restype = ctypes.c_int

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
SWP_NOSIZE = 0x1
SWP_NOMOVE = 0x2
LOCK_PORT = 57001  # single-instance guard
SYNC_URL = "https://www.hltv.org/matches"


def resource_dir() -> str:
    if getattr(sys, "frozen", False):
        return sys._MEIPASS
    return os.path.dirname(os.path.abspath(__file__))


def data_dir() -> str:
    if getattr(sys, "frozen", False):
        d = os.path.join(os.path.dirname(sys.executable), "data")
    else:
        d = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
    os.makedirs(d, exist_ok=True)
    return d


PUB = os.path.join(resource_dir(), "public")
LIST_FILE = os.path.join(data_dir(), "matchlist.json")
STATE_FILE = os.path.join(data_dir(), "windowstate.json")
SYNC_LOG = os.path.join(data_dir(), "synclog.txt")
HTTP_LOG = os.path.join(data_dir(), "httplog.txt")
TOKEN_FILE = os.path.join(data_dir(), "tokens.json")
STATE_LOCK = threading.Lock()

TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

list_cache = {"updatedAt": 0, "source": "", "matches": []}
try:
    with open(LIST_FILE, encoding="utf-8") as f:
        loaded = json.load(f)
    if isinstance(loaded.get("matches"), list):
        list_cache = loaded
except Exception:
    pass

# scorebot tokens scraped from match pages gate the live positions stream;
# HLTV issues them per page load, valid for ~10h (expiry is embedded in the
# token itself: "facts.<unix-expiry>.<hmac>")
TOKEN_TTL = 5 * 3600
token_cache = {}
try:
    with open(TOKEN_FILE, encoding="utf-8") as f:
        loaded = json.load(f)
    if isinstance(loaded, dict):
        token_cache = loaded
except Exception:
    pass

CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
}

app_window = None  # pywebview Window, set after startup
_topmost = False
_current_theme = "dark"  # updated by the page via /api/theme
_sync_win = None
_sync_loaded = None
_idle_timer = None
_sync_lock = threading.Lock()
_sync_busy = False
_probe_busy = False
_probe_result = None


def read_body(req):
    """Read exactly Content-Length bytes — browsers keep the connection
    alive, so reading to EOF would hang forever."""
    length = int(req.headers.get("content-length") or 0)
    if length <= 0:
        return ""
    if length > 2 * 1024 * 1024:
        raise ValueError("body too large")
    return req.rfile.read(length).decode("utf-8")


def normalize_list(body):
    out = {}
    for m in body.get("matches", []) if isinstance(body, dict) else []:
        mid = str(m.get("id", ""))
        if not mid.isdigit() or not (4 <= len(mid) <= 9):
            continue
        item = {
            "id": mid,
            "team1": str(m.get("team1", ""))[:40],
            "team2": str(m.get("team2", ""))[:40],
            "logo1": m.get("logo1", "") if str(m.get("logo1", "")).startswith("https://") else "",
            "logo2": m.get("logo2", "") if str(m.get("logo2", "")).startswith("https://") else "",
            "eventLogo": m.get("eventLogo", "") if str(m.get("eventLogo", "")).startswith("https://") else "",
            "time": str(m.get("time", ""))[:16],
            "unix": int(m.get("unix") or 0),
            "meta": str(m.get("meta", ""))[:8],
            "event": str(m.get("event", ""))[:80],
            "live": bool(m.get("live")),
        }
        prev = out.get(mid)
        if prev:
            better = (item["live"] and not prev["live"]) or (item["event"] and not prev["event"])
            if better:
                for k in ("logo1", "logo2", "eventLogo"):
                    if not item[k] and prev.get(k):
                        item[k] = prev.get(k)
                out[mid] = item
            else:
                for k in ("logo1", "logo2", "eventLogo", "score1", "score2"):
                    if not prev.get(k) and item.get(k):
                        prev[k] = item[k]
        else:
            out[mid] = item
    return list(out.values())


def save_cache(matches, source):
    """Store the collected list (replaces whatever the previous sync had)."""
    global list_cache
    with STATE_LOCK:
        now_ms = int(time.time() * 1000)
        list_cache = {"updatedAt": now_ms, "source": source[:40], "matches": matches}
        with open(LIST_FILE, "w", encoding="utf-8") as f:
            json.dump(list_cache, f)


def save_state(patch):
    with STATE_LOCK:
        try:
            st = {}
            with open(STATE_FILE, encoding="utf-8") as f:
                st = json.load(f)
        except Exception:
            st = {}
        st.update(patch)
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(st, f)


def sync_log(msg):
    try:
        with open(SYNC_LOG, "a", encoding="utf-8") as f:
            f.write(time.strftime("%H:%M:%S ") + msg + "\n")
    except Exception:
        pass


# ---------- hidden-window one-shot sync ----------

SCROLL_JS = r"""
(async () => {
  const h = document.body.scrollHeight;
  window.__evLogos = {};
  const grab = () => document.querySelectorAll(".matches-event-wrapper").forEach((w) => {
    const key = (w.querySelector(".event-headline-wrapper")?.getAttribute("data-event-id") || "").trim();
    const img = w.querySelector(".event-headline-wrapper img.match-event-logo");
    const src = img ? (img.getAttribute("src") || "") : "";
    if (key && /^https:\/\/img-cdn/.test(src)) window.__evLogos[key] = src;
  });
  grab();
  for (let y = 0; y < h; y += 900) {
    window.scrollTo(0, y);
    await new Promise(r => setTimeout(r, 120));
    grab();
  }
  window.scrollTo(0, 0);
  await new Promise(r => setTimeout(r, 350));
  grab();
  return "scrolled";
})()
"""

COLLECT_JS = r"""
(() => {
  const out = [];
  // event-name -> event-logo index (built once, from the group headers)
  const nlIdx = {};
  document.querySelectorAll(".matches-event-wrapper").forEach((w) => {
    const head = w.querySelector(".event-headline-wrapper a");
    const img = w.querySelector(".event-headline-wrapper img.match-event-logo");
    const src = img ? (img.getAttribute("src") || "") : "";
    if (!head || !/^https:\/\/img-cdn/.test(src)) return;
    const nameEl = head.querySelector(".event-headline-text");
    const name = nameEl
      ? ([...nameEl.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())?.textContent || "").replace(/\s+/g, " ").trim()
      : "";
    if (name) nlIdx[name] = src;
  });
  // build the event-logo lookup at collect time (srcs are valid by now)
  const grab = () => document.querySelectorAll(".matches-event-wrapper").forEach((w) => {
    const key = (w.querySelector(".event-headline-wrapper")?.getAttribute("data-event-id") || "").trim();
    const img = w.querySelector(".event-headline-wrapper img.match-event-logo");
    const src = img ? (img.getAttribute("src") || "") : "";
    if (key && /^https:\/\/img-cdn/.test(src)) window.__evLogos[key] = src;
  });
  grab();
  document.querySelectorAll(".match").forEach((m) => {
    const a = m.querySelector('a[href*="/matches/"]');
    const id = a && (a.getAttribute("href").match(/\/matches\/(\d+)/) || [])[1];
    if (!id) return;
    const t = (s) => { const e = m.querySelector(s); return e ? e.textContent.replace(/\s+/g, " ").trim() : ""; };
    const lg = (sel) => { const src = m.querySelector(sel)?.getAttribute("src") || ""; return /^https:\/\/img-cdn/.test(src) ? src : ""; };
    const wrap = m.closest(".matches-event-wrapper");
    const evA = wrap?.querySelector(".event-headline-wrapper a");
    const evName = evA ? ([...evA.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())?.textContent || "").replace(/\s+/g, " ").trim() : "";
    const live = !!m.querySelector(".match-meta-live");
    const scores = [...m.querySelectorAll(".match-team-score")].map((e) => e.textContent.trim());
    const nums = scores.map((e) => parseInt(e, 10));
    const allNum = scores.length >= 2 && nums.every((n) => !Number.isNaN(n));
    const sortedTime = allNum ? (nums[0] >= nums[1] ? nums[0] + " - " + nums[1] : nums[1] + " - " + nums[0]) : scores.join(" - ");
    // live cards drop the .match-team wrappers — extract by element type
    const names = [...m.querySelectorAll(".match-teamname")].map((e) => e.textContent.trim());
    // Each team has TWO logo imgs (day-only + night-only). Flat document
    // order gives [team1-day, team1-night, team2-day, team2-night], so taking
    // logos[0..1] used to give team1's night logo to team2. Match by the
    // img's alt (team name) instead, preferring the day variant.
    const logoByName = {};
    m.querySelectorAll("img.match-team-logo").forEach((i) => {
      const alt = (i.getAttribute("alt") || "").trim();
      const src = i.getAttribute("src") || "";
      if (!alt || !/^https:\/\/img-cdn/.test(src)) return;
      if (!logoByName[alt] || /day-only/.test(i.className)) logoByName[alt] = src;
    });
    let logos = [names[0], names[1]].map((n) => logoByName[n] || "");
    if (!logos[0] && !logos[1]) {
      // fallback for cards without alt text: one logo per .match-team box
      const boxes = [...m.querySelectorAll(".match-team")];
      if (boxes.length >= 2) {
        logos = boxes.slice(0, 2).map((b) => {
          const img = b.querySelector("img.match-team-logo");
          const src = img ? (img.getAttribute("src") || "") : "";
          return /^https:\/\/img-cdn/.test(src) ? src : "";
        });
      } else {
        logos = [...m.querySelectorAll("img.match-team-logo")]
          .map((i) => i.getAttribute("src") || "")
          .filter((src) => /^https:\/\/img-cdn/.test(src));
      }
    }
    const eventLogo = nlIdx[evName] || (() => {
      const evImg = wrap?.querySelector(".event-headline-wrapper img.match-event-logo");
      const evSrc = evImg ? (evImg.getAttribute("src") || "") : "";
      return /^https:\/\/img-cdn/.test(evSrc) ? evSrc : "";
    })();
    out.push({
      id,
      team1: names[0] || t(".match-team.team1 .match-teamname"),
      team2: names[1] || t(".match-team.team2 .match-teamname"),
      logo1: logos[0] || "",
      logo2: logos[1] || "",
      eventLogo,
      score1: scores[0] || "",
      score2: scores[1] || "",
      time: live && scores.length >= 2 ? sortedTime : t(".match-time"),
      unix: +(m.querySelector(".match-time")?.getAttribute("data-unix")) || 0,
      meta: t(".match-meta"),
      event: evName || t(".match-top"),
      live,
    });
  });
  const diag = {
    iw: innerWidth,
    ih: innerHeight,
    wrappers: document.querySelectorAll(".matches-event-wrapper").length,
    headlineImgs: document.querySelectorAll(".event-headline-wrapper img").length,
    teamLogos: document.querySelectorAll("img.match-team-logo").length,
    stash: Object.keys(window.__evLogos || {}).length,
    nameLogoSize: Object.keys(nlIdx).length,
    nameLogoSample: Object.entries(nlIdx).slice(0, 2).map(([k, v]) => k.slice(0, 40) + " => " + v.slice(0, 50)),
    title: document.title.slice(0, 60),
    firstHeadImg: (() => {
      const i = document.querySelector(".event-headline-wrapper img");
      return i ? JSON.stringify({ cls: i.className.slice(0, 40), src: (i.getAttribute("src") || "").slice(0, 90) }) : null;
    })(),
    wrappersWithId: [...document.querySelectorAll(".matches-event-wrapper")].filter((w) => w.getAttribute("data-event-id")).length,
    firstWrapperId: document.querySelector(".matches-event-wrapper")?.getAttribute("data-event-id") || null,
    firstCardImg: (() => {
      const i = document.querySelector("img.match-team-logo");
      return i ? (i.getAttribute("src") || "").slice(0, 90) : null;
    })(),
    stashKeys: Object.keys(window.__evLogos || {}).slice(0, 5),
    matchEvKeys: (() => {
      const out = [];
      document.querySelectorAll(".match").forEach((m) => {
        if (out.length >= 4) return;
        const wrap = m.closest(".matches-event-wrapper");
        const key = wrap?.querySelector(".event-headline-wrapper")?.getAttribute("data-event-id") || "";
        out.push({ id: (m.querySelector('a[href*="/matches/"]')?.getAttribute("href") || "").match(/\d+/)?.[0] || "", key });
      });
      return out;
    })(),
    wrapperProbe: (() => {
      const w = document.querySelector(".matches-event-wrapper");
      const head = w?.querySelector(".event-headline-wrapper");
      return JSON.stringify({
        wrapFound: !!w,
        wrapCls: String(w?.className || "").slice(0, 60),
        headInWrap: !!head,
        headId: head?.getAttribute("data-event-id") || null,
        imgInHead: head ? !!head.querySelector("img.match-event-logo") : null,
        imgSrc: head ? (head.querySelector("img.match-event-logo")?.getAttribute("src") || "").slice(0, 80) : null,
        headsOutsideWrappers: [...document.querySelectorAll(".event-headline-wrapper")].filter((h) => !h.closest(".matches-event-wrapper")).length,
      });
    })(),
  };
  return JSON.stringify({ source: "desktop-autosync", matches: out, diag });
})()
"""


def _close_sync():
    global _sync_win, _sync_loaded
    try:
        if _sync_win is not None:
            _sync_win.destroy()
    except Exception:
        pass
    _sync_win = None
    _sync_loaded = None


def _ensure_sync_win():
    """The hidden sync window occasionally dies (WebView2 hiccup) and
    evaluate_js then raises 'Main window failed to start'; detect that and
    recreate the window so the next syncs keep working."""
    global _sync_win, _sync_loaded
    try:
        if _sync_win is not None and _sync_win.evaluate_js("1+1") == 2:
            return
    except Exception:
        pass
    sync_log("sync window unresponsive — recreating")
    _close_sync()
    _sync_win = webview.create_window(
        "HLTV data sync", SYNC_URL,
        x=-32000, y=-32000, width=1280, height=900, hidden=True,
    )
    _sync_loaded = threading.Event()
    _sync_win.events.loaded += lambda: _sync_loaded.set()
    time.sleep(1.0)


def _arm_idle_close():
    global _idle_timer
    if _idle_timer:
        _idle_timer.cancel()
    _idle_timer = threading.Timer(120, _close_sync)
    _idle_timer.daemon = True
    _idle_timer.start()


def sync_matches():
    """One-shot: parse hltv.org/matches in a hidden Edge window and cache the list."""
    global _sync_loaded
    with _sync_lock:
        sync_log("sync start")
        try:
            _ensure_sync_win()
            # navigate + poll readiness directly (pywebview's loaded event is
            # unreliable for repeated load_url calls)
            _sync_win.evaluate_js('location.href = "' + SYNC_URL + '?t=" + Date.now()')
            ready = False
            deadline = time.time() + 45
            while time.time() < deadline:
                time.sleep(2)
                try:
                    st = json.loads(_sync_win.evaluate_js(
                        'JSON.stringify({r: document.readyState, n: document.querySelectorAll(".match").length})'
                    ) or "{}")
                    if st.get("r") == "complete" and (st.get("n") or 0) > 0:
                        ready = True
                        break
                except Exception:
                    pass
            if not ready:
                sync_log("page not ready within 45s (window kept for retry)")
                return {"ok": False, "count": 0, "error": "页面加载超时"}
            time.sleep(1.5)
            _sync_win.evaluate_js(SCROLL_JS)
            time.sleep(2.5)
            raw = _sync_win.evaluate_js(COLLECT_JS)
            try:
                with open(os.path.join(data_dir(), "rawcollect.txt"), "w", encoding="utf-8") as f:
                    f.write(raw or "(null)")
            except Exception:
                pass
            body = json.loads(raw) if raw else None
            matches = normalize_list(body) if isinstance(body, dict) else []
            try:
                with open(os.path.join(data_dir(), "collectdiag.json"), "w", encoding="utf-8") as f:
                    json.dump({"at": time.strftime("%H:%M:%S"), "diag": body.get("diag") if isinstance(body, dict) else None,
                               "count": len(matches)}, f)
            except Exception:
                pass
            if not matches:
                sync_log("0 matches parsed (challenge or empty page)")
                return {"ok": False, "count": 0, "error": "未解析到比赛（可能被 Cloudflare 拦截）"}
            save_cache(matches, "desktop-autosync")
            sync_log(f"ok: {len(matches)} matches")
            return {"ok": True, "count": len(matches)}
        except Exception as e:
            sync_log("error: " + str(e)[:150])
            return {"ok": False, "count": 0, "error": str(e)[:120]}


def auto_sync_loop():
    """Sync immediately on launch (so a fresh start never shows stale cache),
    then every 60s. The hidden window is reused between runs."""
    # Give the webview a moment to come up before the first hidden-window scrape
    time.sleep(2)
    while True:
        try:
            sync_matches_async()
        except Exception:
            pass
        time.sleep(60)


def sync_matches_async():
    global _sync_busy
    if _sync_busy:
        return
    _sync_busy = True

    def run():
        global _sync_busy
        try:
            sync_matches()
        finally:
            _sync_busy = False

    threading.Thread(target=run, daemon=True).start()


# ---------- scorebot token scraping ----------
# The live positions stream (player dots) only ships to sessions that sent a
# valid per-page token; HLTV embeds it server-side in every match page:
#   <div id="scoreboardElement" data-scorebot-token="facts.<expiry>.<hmac>">
# Any slug after the id works (hltv.org 301s to the canonical page), so a
# bare "/matches/<id>/x" is enough to get the page. The same hidden sync
# window is reused; list syncs and token fetches serialize on _sync_lock.

def _save_tokens():
    try:
        with open(TOKEN_FILE, "w", encoding="utf-8") as f:
            json.dump(token_cache, f)
    except Exception:
        pass


def get_scorebot_token(match_id):
    mid = str(match_id).strip()
    if not mid.isdigit() or not (4 <= len(mid) <= 9):
        return {"ok": False, "token": "", "error": "bad match id"}
    with _sync_lock:
        ent = token_cache.get(mid)
        if ent and time.time() - ent.get("at", 0) < TOKEN_TTL:
            return {"ok": True, "token": ent.get("token", ""), "cached": True,
                    "pictures": ent.get("pics") or {},
                    "team1": ent.get("t1") or "", "team2": ent.get("t2") or "",
                    "logo1": ent.get("l1") or "", "logo2": ent.get("l2") or ""}
        try:
            _ensure_sync_win()
            _sync_win.evaluate_js(
                'location.href = "https://www.hltv.org/matches/' + mid + '/x"'
            )
            token = ""
            extra = {}
            complete_misses = 0
            deadline = time.time() + 45
            while time.time() < deadline:
                time.sleep(2)
                st = {}
                try:
                    st = json.loads(_sync_win.evaluate_js(
                        '(function(){var e=document.querySelector("#scoreboardElement");'
                        'if(!e)return JSON.stringify({r:document.readyState,t:""});'
                        'var p={};try{p=JSON.parse(e.getAttribute("data-player-pictures")||"{}")}catch(x){}'
                        'return JSON.stringify({r:document.readyState,'
                        't:e.getAttribute("data-scorebot-token")||"",'
                        'pics:p,'
                        't1:e.getAttribute("data-team1-name")||"",'
                        't2:e.getAttribute("data-team2-name")||"",'
                        'l1:e.getAttribute("data-team1-logo")||"",'
                        'l2:e.getAttribute("data-team2-logo")||""})})()'
                    ) or "{}")
                except Exception:
                    pass
                token = st.get("t") or ""
                # keep team names/logos/pictures even when there is no scorebot
                # token yet (upcoming matches have no token but do have logos)
                if st.get("t1") or st.get("l1") or st.get("pics"):
                    extra = st
                if token:
                    extra = st
                    break
                if st.get("r") == "complete":
                    complete_misses += 1
                    if complete_misses >= 3:
                        break  # page fully loaded, still no token (challenge/404)
            if token:
                token_cache[mid] = {"token": token, "at": int(time.time()),
                                    "pics": extra.get("pics") or {},
                                    "t1": extra.get("t1") or "", "t2": extra.get("t2") or "",
                                    "l1": extra.get("l1") or "", "l2": extra.get("l2") or ""}
                _save_tokens()
                sync_log(f"token ok for {mid}")
                ent = token_cache[mid]
                return {"ok": True, "token": token, "pictures": ent["pics"],
                        "team1": ent["t1"], "team2": ent["t2"],
                        "logo1": ent["l1"], "logo2": ent["l2"]}
            # No scorebot token (upcoming match / challenge), but we may still
            # have scraped the team names + logos from the page — hand those
            # back so the scoreboard shows the right emblems.
            if extra and (extra.get("t1") or extra.get("l1")):
                return {"ok": True, "token": "", "pictures": extra.get("pics") or {},
                        "team1": extra.get("t1") or "", "team2": extra.get("t2") or "",
                        "logo1": extra.get("l1") or "", "logo2": extra.get("l2") or ""}
            sync_log(f"token NOT found for {mid}")
            return {"ok": False, "token": "", "error": "页面未返回 token（可能被拦截）"}
        except Exception as e:
            sync_log("token error: " + str(e)[:150])
            return {"ok": False, "token": "", "error": str(e)[:120]}


# ---------- window controls (pure ctypes / pywebview window methods) ----------

def find_hwnd():
    result = []
    proto = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)

    def cb(h, l):
        pid = ctypes.c_uint()
        user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
        if pid.value == os.getpid() and user32.IsWindowVisible(h):
            buf = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, buf, 64)
            if buf.value in ("HLTV Game Log", "HLTV"):
                r = ctypes.wintypes.RECT()
                user32.GetWindowRect(h, ctypes.byref(r))
                result.append((h, (r.right - r.left) * (r.bottom - r.top)))
        return True

    user32.EnumWindows(proto(cb), 0)
    if not result:
        return None
    result.sort(key=lambda t: -t[1])
    return result[0][0]


def window_info():
    hwnd = find_hwnd()
    if not hwnd:
        return {"hwnd": None}
    style = user32.GetWindowLongW(hwnd, -20)  # GWL_EXSTYLE
    rect = ctypes.wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    return {
        "hwnd": int(hwnd),
        "topmost": bool(style & 0x8),  # WS_EX_TOPMOST
        "rect": [rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top],
    }


_compact = False
_fs = False
_recreating = False  # True while toggle_* rebuilds the window (its destroy() must not exit)


def _exit_on_user_close(win):
    """Closing the main window with X must end the whole app: the hidden sync
    window would otherwise keep the process alive in the background."""
    def _quit():
        try:
            kill_stale_webviews()
        except Exception:
            pass
        os._exit(0)

    def _on_closed():
        if _recreating:
            return
        threading.Timer(0.4, _quit).start()

    win.events.closed += _on_closed


# ---------- borderless window chrome ----------
# The native title bar is removed (user wants no title text) but the window
# stays resizable; the page toolbar provides drag + min/max/close controls.
GWL_STYLE = -16
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_MINIMIZEBOX = 0x00020000
WS_MAXIMIZEBOX = 0x00010000
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_FRAMECHANGED = 0x0020


def _window_pos(win):
    """Current on-screen position of the main window, so toggles can recreate
    it in place instead of letting it re-center."""
    try:
        hwnd = find_hwnd()
        if hwnd:
            rect = ctypes.wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(rect))
            return rect.left, rect.top
    except Exception:
        pass
    try:
        return int(win.x or 0), int(win.y or 0)
    except Exception:
        return 0, 0


class MONITORINFO(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint),
                ("rcMonitor", ctypes.wintypes.RECT),
                ("rcWork", ctypes.wintypes.RECT),
                ("dwFlags", ctypes.c_uint)]
user32.MonitorFromPoint.restype = ctypes.c_void_p
user32.MonitorFromPoint.argtypes = [ctypes.wintypes.POINT, ctypes.c_uint]
user32.GetMonitorInfoW.restype = ctypes.c_int
user32.GetMonitorInfoW.argtypes = [ctypes.c_void_p, ctypes.c_void_p]


def _win_drag():
    """Window drag by polling the cursor (works on the borderless window) plus
    Aero-style edge snap on release: left/right edge → screen half,
    top edge → maximize."""
    hwnd = find_hwnd()
    if not hwnd:
        return
    if not (user32.GetAsyncKeyState(0x01) & 0x8000):
        return  # button already released (fast click) — nothing to drag
    rect = ctypes.wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    pt = ctypes.wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    off_x, off_y = pt.x - rect.left, pt.y - rect.top
    sync_log("drag: poll start")
    user32.ReleaseCapture()
    while user32.GetAsyncKeyState(0x01) & 0x8000:
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetWindowPos(hwnd, 0, pt.x - off_x, pt.y - off_y, 0, 0,
                            SWP_NOSIZE | SWP_NOZORDER)
        time.sleep(0.016)
    # Aero-style snap on release, relative to the monitor under the cursor
    try:
        hmon = user32.MonitorFromPoint(pt, 1)  # MONITOR_DEFAULTTONEAREST
        mi = MONITORINFO()
        mi.cbSize = ctypes.sizeof(MONITORINFO)
        user32.GetMonitorInfoW(hmon, ctypes.byref(mi))
        wa = mi.rcWork
        if pt.y - wa.top <= 2:
            user32.ShowWindow(hwnd, 3)  # SW_MAXIMIZE
            sync_log("drag: snap top → maximize")
        elif pt.x - wa.left <= 2:
            half = (wa.right - wa.left) // 2
            user32.SetWindowPos(hwnd, 0, wa.left, wa.top, half, wa.bottom - wa.top,
                                SWP_NOZORDER | SWP_NOACTIVATE)
            sync_log("drag: snap left half")
        elif wa.right - pt.x <= 3:
            half = (wa.right - wa.left) // 2
            user32.SetWindowPos(hwnd, 0, wa.right - half, wa.top, half, wa.bottom - wa.top,
                                SWP_NOZORDER | SWP_NOACTIVATE)
            sync_log("drag: snap right half")
    except Exception:
        pass
    sync_log("drag: move done")


def _win_resize(edge):
    """Borderless edge/corner resize: poll the cursor while the button is held
    and SetWindowPos each frame. Deltas are measured from the grabbed EDGE
    (not the window corner — measuring from the far corner made right/bottom
    edges explode by the full window size on any click)."""
    hwnd = find_hwnd()
    if not hwnd:
        return
    if not (user32.GetAsyncKeyState(0x01) & 0x8000):
        return
    rect = ctypes.wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    r0 = (rect.left, rect.top, rect.right, rect.bottom)
    ax = r0[0] if "w" in edge else (r0[2] if "e" in edge else None)
    ay = r0[1] if "n" in edge else (r0[3] if "s" in edge else None)
    MIN_W, MIN_H = 320, 280
    sync_log(f"resize {edge}: poll start")
    pt = ctypes.wintypes.POINT()
    while user32.GetAsyncKeyState(0x01) & 0x8000:
        user32.GetCursorPos(ctypes.byref(pt))
        l, t, r, b = r0
        if ax is not None:
            if "w" in edge: l = min(r0[0] + pt.x - ax, r0[2] - MIN_W)
            else: r = max(r0[2] + pt.x - ax, r0[0] + MIN_W)
        if ay is not None:
            if "n" in edge: t = min(r0[1] + pt.y - ay, r0[3] - MIN_H)
            else: b = max(r0[3] + pt.y - ay, r0[1] + MIN_H)
        user32.SetWindowPos(hwnd, 0, l, t, r - l, b - t, SWP_NOZORDER)
        time.sleep(0.016)
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    save_state(patch={"width": rect.right - rect.left, "height": rect.bottom - rect.top})
    sync_log(f"resize {edge}: poll done")


SWP_NOACTIVATE = 0x0010
HWND_TOPMOST = -1
HWND_NOTOPMOST = -2


def _apply_topmost(hwnd):
    """Runtime topmost via the native z-order API — no window recreation."""
    user32.SetWindowPos(hwnd, HWND_TOPMOST if _topmost else HWND_NOTOPMOST,
                        0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)


def toggle_compact():
    """小窗 mode: resize in place + native topmost — the page never reloads."""
    global _compact, _topmost
    _compact = not _compact
    hwnd = find_hwnd()
    if _compact:
        try:
            width = int(app_window.width or 660)
            height = int(app_window.height or 780)
        except Exception:
            width, height = 660, 780
        save_state(patch={"pre_w": width, "pre_h": height, "pre_top": _topmost})
        new_w, new_h = 430, 560
        _topmost = True
    else:
        try:
            with open(STATE_FILE, encoding="utf-8") as f:
                st = json.load(f)
        except Exception:
            st = {}
        new_w = int(st.get("pre_w") or 660)
        new_h = int(st.get("pre_h") or 780)
        _topmost = bool(st.get("pre_top", False))
    if hwnd:
        _apply_topmost(hwnd)
    try:
        app_window.resize(new_w, new_h)
    except Exception:
        pass
    save_state(patch={"topmost": _topmost, "compact": _compact})
    sync_log(f"compact -> {_compact} ({new_w}x{new_h} topmost={_topmost})")
    return {"ok": True, "compact": _compact, "reloaded": False}


def toggle_topmost():
    """Flip always-on-top natively — instant, the page and its tabs survive."""
    global _topmost
    hwnd = find_hwnd()
    if not hwnd:
        return {"ok": False, "error": "window not ready"}
    _topmost = not _topmost
    _apply_topmost(hwnd)
    save_state(patch={"topmost": _topmost})
    sync_log(f"topmost -> {_topmost}")
    return {"ok": True, "topmost": _topmost, "reloaded": False}


def toggle_fullscreen():
    global _fs
    if app_window is None:
        return {"ok": False, "error": "window not ready"}
    try:
        app_window.toggle_fullscreen()
        _fs = not _fs
        return {"ok": True, "fullscreen": _fs}
    except Exception as e:
        return {"ok": False, "error": str(e)[:120]}


# ---------- HTTP server ----------

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # quiet
        pass

    def log_req(self):
        try:
            with open(HTTP_LOG, "a", encoding="utf-8") as f:
                f.write(time.strftime("%H:%M:%S ") + self.command + " " + (self.path or "")[:80] + "\n")
        except Exception:
            pass

    def _send(self, code, body=b"", ctype="application/json", extra=None):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store, must-revalidate")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, b"", extra=CORS)

    def do_GET(self):
        self.log_req()
        path = (self.path or "/").split("?")[0]
        if path == "/api/matches":
            self._send(200, json.dumps(list_cache).encode("utf-8"), extra=CORS)
            return
        if path == "/api/windowinfo":
            self._send(200, json.dumps(window_info()).encode(), extra=CORS)
            return
        if path == "/api/probe":
            # POST {js}: evaluate inside the hidden sync window (diagnostics)
            global _probe_busy
            if _sync_busy or _probe_busy:
                self._send(202, json.dumps({"ok": True, "busy": True}).encode(), extra=CORS)
                return
            try:
                js = json.loads(read_body(self) or "{}").get("js", "")
            except Exception:
                self._send(400, b'{"ok":false}', extra=CORS)
                return
            _probe_busy = True

            def run_probe():
                global _probe_result
                try:
                    if _sync_win is None:
                        sync_matches_async()
                        for _ in range(30):
                            time.sleep(1)
                            if _sync_win is not None and _sync_loaded is not None and _sync_loaded.is_set():
                                time.sleep(2)
                                break
                    if _sync_win is None:
                        _probe_result = json.dumps({"error": "no sync window"})
                        return
                    _probe_result = json.dumps(_sync_win.evaluate_js(js) or "null")
                except Exception as e:
                    _probe_result = json.dumps({"error": str(e)[:200]})

            threading.Thread(target=run_probe, daemon=True).start()
            self._send(202, json.dumps({"ok": True, "started": True}).encode(), extra=CORS)
            return
        if path == "/api/shell":
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            is_shell = qs.get("shell", [""])[0] == SHELL_TOKEN and SHELL_TOKEN
            self._send(200, json.dumps({"shell": bool(is_shell), "topmost": _topmost,
                                        "compact": _compact, "fullscreen": _fs}).encode(), extra=CORS)
            return
        if path == "/api/debug":
            try:
                body = open(os.path.join(data_dir(), "debug.txt"), encoding="utf-8").read()[-3000:]
            except OSError:
                body = "(no debug data)"
            self._send(200, body.encode("utf-8"), "text/plain; charset=utf-8", extra=CORS)
            return
        if path == "/api/sync":
            if _sync_busy:
                self._send(202, json.dumps({"ok": True, "busy": True}).encode(), extra=CORS)
                return
            sync_matches_async()
            self._send(202, json.dumps({"ok": True, "started": True}).encode(), extra=CORS)
            return
        if path == "/api/token":
            # GET /api/token?id=<matchId> — scorebot token for live positions;
            # blocks while the hidden window scrapes it (cached ~5h afterwards)
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            self._send(200, json.dumps(get_scorebot_token((qs.get("id") or [""])[0])).encode(), extra=CORS)
            return
        if path == "/api/hltvimg":
            # GET /api/hltvimg?name=de_mirage.png — server-side proxy for HLTV
            # static images (scoreboard map art). Cloudflare intermittently
            # blocks the WebView2's direct requests; fetch here with a browser
            # UA and cache on disk under data/imgcache/.
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            name = (qs.get("name") or [""])[0]
            stem = name[:-4] if name.lower().endswith(".png") else ""
            if not stem or not stem.replace("_", "").isalnum():
                self._send(400, b"bad name", "text/plain", extra=CORS)
                return
            cache = os.path.join(data_dir(), "imgcache")
            os.makedirs(cache, exist_ok=True)
            fp = os.path.join(cache, stem + ".png")
            body = None
            if os.path.exists(fp):
                try:
                    body = open(fp, "rb").read()
                except OSError:
                    body = None
            if not body:
                try:
                    req = urllib.request.Request(
                        "https://www.hltv.org/img/static/scoreboardmaps/" + name,
                        headers={
                            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                                          "AppleWebKit/537.36 (KHTML, like Gecko) "
                                          "Chrome/126.0 Safari/537.36",
                            "Referer": "https://www.hltv.org/",
                        })
                    body = urllib.request.urlopen(req, timeout=15).read()
                    with open(fp, "wb") as f:
                        f.write(body)
                except Exception:
                    body = None
            if body:
                self._send(200, body, "image/png", extra=CORS)
            else:
                self._send(404, b"img fetch failed", "text/plain", extra=CORS)
            return
        if path == "/":
            path = "/index.html"
        file = os.path.normpath(os.path.join(PUB, path.lstrip("/")))
        if not file.startswith(PUB):
            self._send(403, b"forbidden", "text/plain")
            return
        try:
            body = open(file, "rb").read()
        except OSError:
            self._send(404, b"not found", "text/plain")
            return
        ext = file[file.rfind("."):] if "." in file else ""
        self._send(200, body, TYPES.get(ext, "application/octet-stream"))

    def do_POST(self):
        self.log_req()
        path = (self.path or "/").split("?")[0]
        if path == "/api/debug":
            try:
                line = json.loads(read_body(self) or "{}")
                with open(os.path.join(data_dir(), "debug.txt"), "a", encoding="utf-8") as f:
                    f.write(json.dumps(line) + "\n")
                self._send(200, b'{"ok":true}', extra=CORS)
            except Exception:
                self._send(400, b'{"ok":false}', extra=CORS)
            return
        if path == "/api/compact":
            try:
                self._send(200, json.dumps(toggle_compact()).encode(), extra=CORS)
            except Exception as e:
                self._send(500, json.dumps({"ok": False, "error": str(e)[:120]}).encode(), extra=CORS)
            return
        if path == "/api/toggle-topmost":
            try:
                self._send(200, json.dumps(toggle_topmost()).encode(), extra=CORS)
            except Exception as e:
                self._send(500, json.dumps({"ok": False, "error": str(e)[:120]}).encode(), extra=CORS)
            return
        if path == "/api/toggle-fullscreen":
            self._send(200, json.dumps(toggle_fullscreen()).encode(), extra=CORS)
            return
        if path == "/api/theme":
            global _current_theme
            theme = urllib.parse.parse_qs((self.path or "").split("?", 1)[-1]).get("theme", [""])[0]
            if theme not in ("light", "dark"):
                try:
                    theme = json.loads(read_body(self) or "{}").get("theme", "")
                except Exception:
                    theme = ""
            if theme in ("light", "dark") and theme != _current_theme:
                _current_theme = theme
                threading.Thread(target=apply_titlebar_color, args=(theme,), daemon=True).start()
                sync_log("theme -> " + theme)
            self._send(200, b'{"ok":true}', extra=CORS)
            return
        if path == "/api/win-resize":
            self._send(200, b'{"ok":true}', extra=CORS)
            try:
                edge = json.loads(read_body(self) or "{}").get("edge", "")
            except Exception:
                edge = ""
            if edge:
                threading.Thread(target=_win_resize, args=(edge,), daemon=True).start()
            return
        if path == "/api/win-min":
            hwnd = find_hwnd()
            if hwnd:
                user32.ShowWindow(hwnd, 6)  # SW_MINIMIZE
            self._send(200, b'{"ok":true}', extra=CORS)
            return
        if path == "/api/win-max":
            hwnd = find_hwnd()
            if hwnd:
                user32.ShowWindow(hwnd, 9 if user32.IsZoomed(hwnd) else 3)  # restore / maximize
            self._send(200, b'{"ok":true}', extra=CORS)
            return
        if path == "/api/win-drag":
            threading.Thread(target=_win_drag, daemon=True).start()
            self._send(200, b'{"ok":true}', extra=CORS)
            return
        if path == "/api/ready":
            self._send(200, b'{"ok":true}', extra=CORS)
            return
        if path == "/api/win-close":
            self._send(200, b'{"ok":true}', extra=CORS)
            try:
                app_window.destroy()  # fires closed -> _exit_on_user_close quits
            except Exception:
                os._exit(0)
            return
        if path == "/api/matches":
            try:
                body = json.loads(read_body(self) or "{}")
            except Exception:
                self._send(400, b'{"ok":false}', extra=CORS)
                return
            matches = normalize_list(body)
            save_cache(matches, str(body.get("source", ""))[:40])
            self._send(200, json.dumps({"ok": True, "count": len(matches)}).encode(), extra=CORS)


def start_server():
    """Prefer a fixed port so the page origin (and its localStorage) is
    stable across restarts; fall back to any free port if occupied."""
    httpd = None
    for port in (8900, 8901, 8902, 8903):
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            continue
    if httpd is None:
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    httpd.daemon_threads = True
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return port


def kill_stale_webviews():
    """Zombie msedgewebview2 processes from a killed instance hold the
    user-data-folder lock and break the next launch."""
    try:
        import subprocess
        r = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | "
             "Where-Object { $_.CommandLine -like '*HLTVGameLog.exe*' -or $_.CommandLine -like '*data/webview*' } | "
             "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
            capture_output=True, text=True, timeout=30,
            # no console popup when running from the packaged noconsole exe
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:
        pass


# ---------- native snap for the borderless window ----------
# A FormBorderStyle.None window opts out of Aero Snap entirely. Adding back
# WS_THICKFRAME/MAXIMIZEBOX/MINIMIZEBOX re-enables Win+arrow keys, drag-to-edge
# snapping and the native edge-resize; a WM_NCCALCSIZE subclass swallows the
# frame so the window still looks borderless.
GWL_STYLE_W = -16
WS_THICKFRAME = 0x00040000
WS_MAXIMIZEBOX = 0x00010000
WS_MINIMIZEBOX = 0x00020000
WM_NCCALCSIZE = 0x0083
SWP_NOACTIVATE = 0x0010

_SUBCLASSPROC = ctypes.WINFUNCTYPE(
    ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint,
    ctypes.c_size_t, ctypes.c_ssize_t, ctypes.c_size_t, ctypes.c_size_t,
)
_WNDPROC = ctypes.WINFUNCTYPE(
    ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint,
    ctypes.c_size_t, ctypes.c_ssize_t,
)
user32.GetWindowLongPtrW.restype = ctypes.c_ssize_t
user32.GetWindowLongPtrW.argtypes = [ctypes.c_void_p, ctypes.c_int]
user32.SetWindowLongPtrW.restype = ctypes.c_ssize_t
user32.SetWindowLongPtrW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_ssize_t]
user32.CallWindowProcW.restype = ctypes.c_ssize_t
user32.CallWindowProcW.argtypes = [ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]

GWL_PROC = -4
_nccalc_cb = None     # keep the callback alive for the window's lifetime
_old_proc = None


def _nccalc_wndproc(hwnd, msg, wparam, lparam):
    if msg == WM_NCCALCSIZE and wparam:
        return 0  # swallow the frame: borderless look, snap still works
    return user32.CallWindowProcW(_old_proc, hwnd, msg, wparam, lparam)


def enable_native_snap():
    global _nccalc_cb, _old_proc
    hwnd = None
    for _ in range(40):
        hwnd = find_hwnd()
        if hwnd:
            break
        time.sleep(0.25)
    if not hwnd:
        sync_log("snap: window handle not found")
        return
    style = user32.GetWindowLongPtrW(hwnd, GWL_STYLE_W)
    user32.SetWindowLongPtrW(hwnd, GWL_STYLE_W,
                             style | WS_THICKFRAME | WS_MAXIMIZEBOX | WS_MINIMIZEBOX)
    try:
        _nccalc_cb = _WNDPROC(_nccalc_wndproc)
        _old_proc = user32.GetWindowLongPtrW(hwnd, GWL_PROC)
        user32.SetWindowLongPtrW(hwnd, GWL_PROC, ctypes.cast(_nccalc_cb, ctypes.c_void_p).value)
        sync_log("snap: wndproc override ok")
    except Exception as e:
        sync_log("snap: wndproc override failed, frame stays visible: " + str(e)[:80])
    user32.SetWindowPos(hwnd, 0, 0, 0, 0, 0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_NOACTIVATE)
    sync_log("snap: native snap enabled")


def _monitor_work_area():
    mi = MONITORINFO()
    mi.cbSize = ctypes.sizeof(MONITORINFO)
    hmon = user32.MonitorFromPoint(ctypes.wintypes.POINT(0, 0), 1)  # primary
    user32.GetMonitorInfoW(hmon, ctypes.byref(mi))
    return mi.rcWork


def sensible_window_size(state):
    """A saved size from a maximized session on a big monitor can be absurd —
    fall back to defaults when it no longer fits the current work area."""
    w = int(state.get("width") or 0)
    h = int(state.get("height") or 0)
    wa = _monitor_work_area()
    max_w = wa.right - wa.left
    max_h = wa.bottom - wa.top
    if w < 420 or h < 460 or w > max_w or h > max_h:
        return 1320, 880
    return w, h


def saved_window_pos(state, w, h):
    """Only restore a position that still lands on a visible screen."""
    x, y = state.get("x"), state.get("y")
    if x is None or y is None:
        return None
    x, y = int(x), int(y)
    vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    vw = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
    vh = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
    if (x + min(w, 200) <= vx or x >= vx + vw - 50
            or y + min(h, 100) <= vy or y >= vy + vh - 50):
        return None
    return x, y


def window_state_watcher():
    """Persist size + position. Polling also covers native dragging, Win+arrow
    snap and maximize/restore, so the window reopens where it was left.
    While maximized only the flag is written — the last *normal* geometry is
    kept, so a later un-maximize restores the real size instead of falling
    back to the default (the old bug: close maximized → reopen tiny)."""
    last = None
    while True:
        time.sleep(1)
        hwnd = find_hwnd()
        if not hwnd or user32.IsIconic(hwnd):
            continue
        if user32.IsZoomed(hwnd):
            if last == "max":
                continue
            last = "max"
            save_state({"maximized": True})
            continue
        rect = ctypes.wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        cur = (rect.left, rect.top, rect.right - rect.left,
               rect.bottom - rect.top)
        if cur == last:
            continue
        last = cur
        save_state({"x": cur[0], "y": cur[1], "width": cur[2],
                    "height": cur[3], "maximized": False})


def _restore_maximized():
    for _ in range(40):
        hwnd = find_hwnd()
        if hwnd:
            user32.ShowWindow(hwnd, 3)  # SW_MAXIMIZE
            return
        time.sleep(0.25)


def apply_titlebar_color(theme=None):
    """Force a solid caption colour matching the toolbar (no Mica gradient).
    theme='light' -> #ffffff caption + dark text; otherwise #171d26 + light text."""
    theme = theme or _current_theme
    hwnd = None
    for _ in range(40):
        hwnd = find_hwnd()
        if hwnd:
            break
        time.sleep(0.25)
    if not hwnd:
        return
    try:
        dwmapi = ctypes.windll.dwmapi
        dwmapi.DwmSetWindowAttribute.argtypes = [
            ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint,
        ]
        dwmapi.DwmSetWindowAttribute.restype = ctypes.c_long
        if theme == "light":
            dark = ctypes.c_uint(0)
            caption = ctypes.c_uint(0xFFFFFF)  # #ffffff (COLORREF 0x00BBGGRR)
            text = ctypes.c_uint(0x27331B)     # #1b2733
        else:
            dark = ctypes.c_uint(1)
            caption = ctypes.c_uint(0x261D17)  # #171d26
            text = ctypes.c_uint(0xEAE1D8)     # #d8e1ea
        none = ctypes.c_uint(1)                # DWMWA_SYSTEMBACKDROP_TYPE = NONE
        dwmapi.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(dark), 4)
        dwmapi.DwmSetWindowAttribute(hwnd, 35, ctypes.byref(caption), 4)  # caption
        dwmapi.DwmSetWindowAttribute(hwnd, 36, ctypes.byref(text), 4)     # caption text
        dwmapi.DwmSetWindowAttribute(hwnd, 38, ctypes.byref(none), 4)     # no Mica
        sync_log("titlebar color applied: " + theme)
    except Exception as e:
        sync_log("titlebar color failed: " + str(e)[:100])


def main():
    global lock_socket, _topmost, PAGE_URL, SHELL_TOKEN
    SHELL_TOKEN = ""
    try:
        lock_socket = socket.socket()
        lock_socket.bind(("127.0.0.1", LOCK_PORT))
    except OSError:
        ctypes.windll.user32.MessageBoxW(0, "HLTV Game Log 已在运行。", "提示", 0x40)
        return

    state = {}
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        pass
    width, height = sensible_window_size(state)
    pos = saved_window_pos(state, width, height)
    _topmost = bool(state.get("topmost", False))

    port = start_server()
    SHELL_TOKEN = os.urandom(8).hex()
    PAGE_URL = f"http://127.0.0.1:{port}/?shell={SHELL_TOKEN}"
    with open(os.path.join(data_dir(), "port.txt"), "w") as f:
        f.write(str(port))

    kwargs = {
        "width": width,
        "height": height,
        "on_top": _topmost,
        "min_size": (420, 460),
    }
    if pos:
        kwargs["x"], kwargs["y"] = pos

    kill_stale_webviews()
    time.sleep(0.5)

    global app_window, _sync_win, _sync_loaded
    # persistent hidden sync window — created once, reused forever
    _sync_win = webview.create_window(
        "HLTV data sync", SYNC_URL,
        x=-32000, y=-32000, width=1280, height=900, hidden=True,
    )
    _sync_loaded = threading.Event()
    _sync_win.events.loaded += lambda: _sync_loaded.set()

    # normal native title bar / borders: no frameless shell, no WM_NCCALCSIZE
    # subclass, no custom drag or double-click-to-maximize in the page
    app_window = webview.create_window("HLTV Game Log", PAGE_URL, background_color="#10151c", **kwargs)
    _exit_on_user_close(app_window)
    threading.Thread(target=auto_sync_loop, daemon=True).start()
    threading.Thread(target=window_state_watcher, daemon=True).start()
    threading.Thread(target=apply_titlebar_color, daemon=True).start()
    if state.get("maximized"):
        threading.Thread(target=_restore_maximized, daemon=True).start()
    webview.start(private_mode=False, storage_path=os.path.join(data_dir(), "webview"))


if __name__ == "__main__":
    main()

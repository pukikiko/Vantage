/* Vantage IPTV Proxy — dashboard client (vanilla JS, no build step). */
(function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // State + tiny helpers
  // ---------------------------------------------------------------------------

  const PAGE_LIMIT = 120;
  const state = {
    config: null,
    regions: [],
    regionMap: new Map(),
    presets: [],
    plugins: [],
    playlists: [],
    allFeed: null,
    selectedId: null,
    playlist: null,
    groups: [],
    channels: [],
    channelsTotal: 0,
    channelsLimit: PAGE_LIMIT,
    channelsOffset: 0,
    channelsLoading: false,
    search: "",
    group: "",
    selectionSeq: 0,
    channelReqSeq: 0,
    outputRegion: "",
    refreshBusy: false,
    bulkBusy: false,
    epg: null,
    epgBusy: false,
    allEpgBusy: false,
    presetBusy: null,
    modal: null,
    lastFocused: null,
    player: null,
    probing: new Map(),
    probingAll: false,
    labStarted: false,
  };

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function $$(selector, root) {
    return Array.from((root || document).querySelectorAll(selector));
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtCount(value) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toLocaleString() : "0";
  }

  function hostOf(raw) {
    try {
      return new URL(raw).hostname.replace(/^www\./i, "");
    } catch (_) {
      return raw || "M3U source";
    }
  }

  function safeHttpUrl(raw) {
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
    } catch (_) {
      /* ignore */
    }
    return null;
  }

  function regionOf(id) {
    return (
      state.regionMap.get(id) || {
        id: id || "auto",
        code: String(id || "auto").toUpperCase(),
        name: String(id || "Auto"),
        description: "",
        hint: null,
        bestEffort: false,
      }
    );
  }

  function isKnownRegion(id) {
    return state.regionMap.has(id);
  }

  function pluginById(id) {
    return state.plugins.find((plugin) => plugin.id === id) || null;
  }

  function pluginNameOf(id) {
    const plugin = pluginById(id);
    return plugin ? plugin.name : id || "Plugin";
  }

  function pluginOptionsSummary(playlist) {
    const plugin = playlist && playlist.pluginId ? pluginById(playlist.pluginId) : null;
    if (!plugin) return "";
    const values = playlist.pluginOptions || {};
    const parts = [];
    for (const field of plugin.options || []) {
      const value = values[field.key] || field.default || "";
      if (value) {
        const choice = (field.choices || []).find((item) => item.value === value);
        parts.push(`${field.label}: ${choice ? choice.label : value}`);
      }
    }
    return parts.join(" · ");
  }

  function regionChip(id, extraClass) {
    const r = regionOf(id);
    const cls = ["rchip", r.targetCountry ? "rchip-target" : "", r.id === "auto" ? "rchip-auto" : "", extraClass || ""]
      .filter(Boolean)
      .join(" ");
    return `<span class="${cls}">${esc(r.code)}</span>`;
  }

  const ICONS = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.6-3.2M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.6 3.2M20 20v-4h-4"/>',
    sliders: '<path d="M4 6h9M17 6h3M4 12h2M10 12h10M4 18h7M15 18h5"/><rect x="13" y="4" width="4" height="4"/><rect x="6" y="10" width="4" height="4"/><rect x="11" y="16" width="4" height="4"/>',
    trash: '<path d="M4 7h16M9 7V4.8h6V7M6.5 7l.9 12.2h9.2L17.5 7M10 11v4.5M14 11v4.5"/>',
    play: '<path d="M7.5 4.8v14.4L19.5 12 7.5 4.8Z" fill="currentColor" stroke="none"/>',
    copy: '<rect x="8" y="8" width="12" height="12"/><path d="M16 8V4H4v12h4"/>',
    download: '<path d="M12 3v12M6 10l6 6 6-6M4 20h16"/>',
    search: '<rect x="4" y="4" width="11" height="11"/><path d="m15 15 5 5"/>',
    x: '<path d="M5 5l14 14M19 5 5 19"/>',
    external: '<path d="M13 4h7v7M20 4l-9 9M10 4H4v16h16v-6"/>',
    check: '<path d="M4 12l5 5L20 6"/>',
    alert: '<path d="M12 3.5 2.5 20h19L12 3.5Z"/><path d="M12 9.5v5M12 17v.5"/>',
    info: '<rect x="4" y="4" width="16" height="16"/><path d="M12 11v5M12 7.5v.5"/>',
    chevronDown: '<path d="m5 8 7 8 7-8"/>',
    route: '<rect x="3" y="16" width="5" height="5"/><rect x="16" y="3" width="5" height="5"/><path d="M8 18.5h6a4 4 0 0 0 4-4V8M15 11l3-3 3 3"/>',
    tv: '<rect x="3" y="4" width="18" height="13"/><path d="M8 21h8M12 17v4"/>',
    layers: '<path d="m12 3.5 9 4.7-9 4.7-9-4.7 9-4.7Z"/><path d="m3.8 12.3 8.2 4.3 8.2-4.3M3.8 16.2 12 20.5l8.2-4.3"/>',
    clock: '<rect x="4" y="4" width="16" height="16"/><path d="M12 8v4.5l3 1.8"/>',
    link: '<path d="M10.2 13.8a4.2 4.2 0 0 0 5.9 0l3-3a4.2 4.2 0 0 0-5.9-5.9l-1.4 1.4"/><path d="M13.8 10.2a4.2 4.2 0 0 0-5.9 0l-3 3a4.2 4.2 0 0 0 5.9 5.9l1.4-1.4"/>',
    file: '<path d="M7 3.5h7l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20V5a1.5 1.5 0 0 1 1-1.5Z"/><path d="M14 3.8V8h4"/>',
    broadcast: '<rect x="10.5" y="10.5" width="3" height="3" fill="currentColor" stroke="none"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/>',
    radar: '<rect x="3.5" y="3.5" width="17" height="17"/><rect x="7.5" y="7.5" width="9" height="9"/><rect x="11" y="11" width="2" height="2" fill="currentColor" stroke="none"/><path d="M12 3.5V1.5M20.5 12h2"/>',
    key: '<rect x="4" y="11" width="6" height="6"/><path d="m10 11 8.5-7M16 6l2.5 2.5M14 8.5l2 2"/>',
    shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.1 7.8 7.5 9.5 4.4-1.7 7.5-5 7.5-9.5V6L12 3Z"/><path d="m8.8 12 2.2 2.2 4.3-4.4"/>',
    cursor: '<path d="M5 3.8 19 11l-6.2 1.8L10 19 5 3.8Z"/>',
  };

  function icon(name, size) {
    const s = size || 18;
    return `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">${ICONS[name] || ""}</svg>`;
  }

  function currentTheme() {
    return document.documentElement.getAttribute("data-theme") === "paper" ? "paper" : "ink";
  }

  function syncThemeUI() {
    const theme = currentTheme();
    const label = $("#themeLabel");
    const btn = $("#themeToggle");
    if (label) label.textContent = theme === "paper" ? "Paper" : "Ink";
    if (btn) btn.setAttribute("aria-label", `Switch to ${theme === "paper" ? "Ink" : "Paper"} theme`);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "paper" ? "#F4EDE9" : "#0C0A09");
  }

  function toggleTheme() {
    const next = currentTheme() === "paper" ? "ink" : "paper";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("mfc-theme", next);
    } catch (_) {
      /* ignore */
    }
    syncThemeUI();
  }

  function timeAgo(iso) {
    if (!iso) return "never";
    const date = new Date(iso);
    const ms = Date.now() - date.getTime();
    if (!Number.isFinite(ms)) return "recently";
    if (ms < 0) return "just now";
    const sec = Math.floor(ms / 1000);
    if (sec < 45) return "just now";
    const min = Math.floor(sec / 60);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} hr${hr === 1 ? "" : "s"} ago`;
    const day = Math.floor(hr / 24);
    if (day < 14) return `${day} day${day === 1 ? "" : "s"} ago`;
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function fullTime(iso) {
    if (!iso) return "Never";
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  }

  function initials(name) {
    const cleaned = String(name || "")
      .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .trim();
    if (!cleaned) return "TV";
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase();
    }
    return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
  }

  function hueFor(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return hash % 360;
  }

  function logoHtml(channel) {
    const hue = hueFor(channel.name || "tv");
    const fallback = `<span class="ch-fallback" style="--h:${hue}">${esc(initials(channel.name))}</span>`;
    const src = safeHttpUrl(channel.tvgLogo);
    const img = src
      ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">`
      : "";
    return `<span class="ch-logo">${fallback}${img}</span>`;
  }

  // ---------------------------------------------------------------------------
  // API + toasts + clipboard
  // ---------------------------------------------------------------------------

  async function api(path, options) {
    const opts = options || {};
    const init = {
      method: opts.method || "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: opts.signal,
    };
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch (error) {
      if (error && error.name === "AbortError") throw error;
      const err = new Error("Network error — check your connection and try again.");
      err.status = 0;
      throw err;
    }
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && !opts.noRedirect) {
      window.location.href = "/login";
      const err = new Error("Your session expired. Redirecting to sign in…");
      err.status = 401;
      throw err;
    }
    if (!response.ok) {
      const err = new Error(data.error || `Request failed (HTTP ${response.status})`);
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function toast(message, type) {
    const root = $("#toasts");
    if (!root) return;
    const kind = type || "success";
    const el = document.createElement("div");
    el.className = `toast toast-${kind}`;
    const iconName = kind === "error" ? "alert" : kind === "info" ? "info" : "check";
    el.innerHTML = `<span class="toast-icon">${icon(iconName, 16)}</span><span class="toast-msg"></span>`;
    $(".toast-msg", el).textContent = message;
    root.appendChild(el);
    while (root.children.length > 4) root.removeChild(root.firstElementChild);
    window.setTimeout(() => {
      el.classList.add("toast-out");
      window.setTimeout(() => el.remove(), 260);
    }, kind === "error" ? 5200 : 3400);
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      /* fall through to legacy path */
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  async function copyWithToast(text, successMessage) {
    const ok = await copyText(text);
    if (ok) toast(successMessage || "Copied to clipboard", "success");
    else toast("Couldn't access the clipboard — copy the URL manually.", "error");
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  async function init() {
    syncThemeUI();
    bindGlobalEvents();
    try {
      const [config, list, allFeed, plugins] = await Promise.all([
        api("/api/config"),
        api("/api/playlists"),
        api("/api/all-feed"),
        api("/api/plugins").catch(() => ({ plugins: [] })),
      ]);
      state.config = config;
      state.regions = config.regions || [];
      state.regionMap = new Map(state.regions.map((r) => [r.id, r]));
      state.presets = config.presets || [];
      state.plugins = plugins.plugins || [];
      state.playlists = list.playlists || [];
      state.allFeed = allFeed || null;
      const saved = localStorage.getItem("vantage.selectedPlaylist");
      const initial = state.playlists.find((p) => p.id === saved) || state.playlists[0] || null;
      renderSidebar();
      if (initial) await selectPlaylist(initial.id);
      else {
        state.selectedId = null;
        state.playlist = null;
        renderMain();
      }
    } catch (error) {
      if (error && error.status === 401) return;
      renderBootError(error && error.message ? error.message : "Failed to load dashboard");
    }
  }

  function renderBootError(message) {
    const main = $("#main");
    if (!main) return;
    main.innerHTML = `<div class="boot boot-error">
      <div class="boot-error-card">
        <div class="error-icon">${icon("alert", 24)}</div>
        <h2>Couldn't load the relay console</h2>
        <p>${esc(message)}</p>
        <button type="button" class="btn btn-primary btn-sm" data-action="reload-app">${icon("refresh", 15)} Try again</button>
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // Sidebar + feed URLs
  // ---------------------------------------------------------------------------

  function feedUrlFor(playlist, regionOverride) {
    const base = `${window.location.origin}/f/${encodeURIComponent(playlist.feedKey)}/playlist.m3u`;
    return regionOverride ? `${base}?region=${encodeURIComponent(regionOverride)}` : base;
  }

  function outputUrl() {
    if (!state.playlist) return "";
    return feedUrlFor(state.playlist, state.outputRegion);
  }

  function allFeedUrl() {
    return state.allFeed ? `${window.location.origin}${state.allFeed.path}` : "";
  }

  function epgUrlFor(playlist) {
    if (!playlist) return "";
    return `${window.location.origin}/f/${encodeURIComponent(playlist.feedKey)}/epg.xml`;
  }

  function allEpgUrl() {
    if (!state.allFeed) return "";
    const path = state.allFeed.epgPath || `/all/${encodeURIComponent(state.allFeed.feedKey)}.xml`;
    return `${window.location.origin}${path}`;
  }

  function allFeedSummaryText() {
    const af = state.allFeed;
    if (!af) return "";
    const disabled = Math.max(0, Number(af.totalChannels || 0) - Number(af.enabledChannels || 0));
    const bits = [`${fmtCount(af.enabledChannels)} channel${af.enabledChannels === 1 ? "" : "s"} enabled`];
    if (disabled > 0) bits.push(`${fmtCount(disabled)} disabled`);
    bits.push(`${fmtCount(af.playlists)} playlist${af.playlists === 1 ? "" : "s"}`);
    return bits.join(" · ");
  }

  function updateAllFeedUI() {
    const urlEl = $("#allFeedUrl");
    const summary = $("#allFeedSummary");
    const epgEl = $("#allEpgUrl");
    const epgHint = $("#allEpgHint");
    if (urlEl) urlEl.textContent = allFeedUrl();
    if (summary) summary.textContent = allFeedSummaryText();
    if (epgEl) epgEl.textContent = allEpgUrl();
    if (epgHint) epgHint.textContent = allEpgHintHtml();
  }

  async function refreshAllFeedSummary() {
    try {
      state.allFeed = await api("/api/all-feed");
      updateAllFeedUI();
    } catch (error) {
      if (error && error.status === 401) return;
      // Keep the previous summary if the refresh fails; the next load will correct it.
    }
  }

  function streamUrlFor(playlist, channel, region) {
    return `${window.location.origin}/f/${encodeURIComponent(playlist.feedKey)}/s/${encodeURIComponent(channel.id)}?region=${encodeURIComponent(region)}`;
  }

  function renderSidebar() {
    const countEl = $("#playlistCount");
    if (countEl) countEl.textContent = String(state.playlists.length);
    const list = $("#playlistList");
    if (!list) return;
    if (!state.playlists.length) {
      list.innerHTML = `<p class="side-empty">No playlists.</p>`;
      return;
    }
    list.innerHTML = state.playlists
      .map((p) => {
        const active = p.id === state.selectedId;
        return `<button type="button" class="pl-item${active ? " active" : ""}" data-action="select-playlist" data-id="${esc(p.id)}" aria-current="${active ? "page" : "false"}">
          <span class="pl-top">
            <span class="pl-name">${esc(p.name)}</span>
            ${p.lastError ? `<span class="pl-flag" title="${esc(p.lastError)}">!</span>` : ""}
          </span>
          <span class="pl-sub">${esc(regionOf(p.region).code)} · ${fmtCount(p.channelCount)} channel${p.channelCount === 1 ? "" : "s"}</span>
        </button>`;
      })
      .join("");
  }

  async function reloadPlaylists() {
    const [data, af] = await Promise.all([api("/api/playlists"), api("/api/all-feed").catch(() => null)]);
    state.playlists = data.playlists || [];
    if (af) state.allFeed = af;
    renderSidebar();
    return state.playlists;
  }

  function applyPlaylistUpdate(updated) {
    if (!updated) return;
    const idx = state.playlists.findIndex((p) => p.id === updated.id);
    if (idx >= 0) state.playlists[idx] = updated;
    else state.playlists.unshift(updated);
    if (state.playlist && state.playlist.id === updated.id) {
      state.playlist = Object.assign({}, state.playlist, updated);
    }
    renderSidebar();
  }

  async function selectPlaylist(id) {
    if (!id) return;
    state.selectionSeq++;
    const seq = state.selectionSeq;
    state.selectedId = id;
    try {
      localStorage.setItem("vantage.selectedPlaylist", id);
    } catch (_) {
      /* ignore */
    }
    const summary = state.playlists.find((p) => p.id === id) || null;
    state.playlist = summary;
    state.groups = [];
    state.channels = [];
    state.channelsTotal = summary ? summary.channelCount : 0;
    state.channelsOffset = 0;
    state.channelsLimit = PAGE_LIMIT;
    state.search = "";
    state.group = "";
    state.outputRegion = "";
    state.channelsLoading = true;
    state.refreshBusy = false;
    state.bulkBusy = false;
    state.epg = null;
    state.epgBusy = false;
    renderSidebar();
    renderMain();
    try {
      const query = new URLSearchParams({ limit: String(PAGE_LIMIT), offset: "0" });
      const [detail, page, epg] = await Promise.all([
        api(`/api/playlists/${encodeURIComponent(id)}`),
        api(`/api/playlists/${encodeURIComponent(id)}/channels?${query.toString()}`),
        api(`/api/playlists/${encodeURIComponent(id)}/epg`).catch(() => null),
      ]);
      if (seq !== state.selectionSeq) return;
      state.playlist = detail.playlist;
      state.groups = detail.groups || [];
      state.epg = epg;
      applyChannelPage(page, true);
      state.channelsLoading = false;
      renderSidebar();
      renderMain();
    } catch (error) {
      if (seq !== state.selectionSeq) return;
      if (error && error.status === 401) return;
      state.channelsLoading = false;
      if (error && error.status === 404) {
        toast("That playlist no longer exists.", "error");
        await reloadPlaylists().catch(() => {});
        const next = state.playlists[0] || null;
        if (next) await selectPlaylist(next.id);
        else {
          state.selectedId = null;
          state.playlist = null;
          renderSidebar();
          renderMain();
        }
        return;
      }
      renderMain();
      toast(error && error.message ? error.message : "Failed to load playlist", "error");
    }
  }

  // ---------------------------------------------------------------------------
  // Channel list data flow
  // ---------------------------------------------------------------------------

  function applyChannelPage(page, replace) {
    const items = Array.isArray(page.items) ? page.items : [];
    state.channels = replace ? items : state.channels.concat(items);
    state.channelsTotal = Number(page.total || 0);
    state.channelsLimit = Number(page.limit || PAGE_LIMIT);
    state.channelsOffset = state.channels.length;
    if (state.playlist) {
      state.playlist.channelCount = Math.max(state.playlist.channelCount || 0, state.channelsTotal);
    }
  }

  async function reloadChannels() {
    if (!state.playlist) return;
    const seq = ++state.channelReqSeq;
    const pid = state.playlist.id;
    state.channelsLoading = true;
    renderChannelArea();
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT), offset: "0" });
    if (state.search.trim()) query.set("search", state.search.trim());
    if (state.group) query.set("group", state.group);
    try {
      const page = await api(`/api/playlists/${encodeURIComponent(pid)}/channels?${query.toString()}`);
      if (seq !== state.channelReqSeq || !state.playlist || state.playlist.id !== pid) return;
      applyChannelPage(page, true);
      state.channelsLoading = false;
      renderChannelArea();
    } catch (error) {
      if (seq !== state.channelReqSeq) return;
      if (error && error.status === 401) return;
      state.channelsLoading = false;
      renderChannelArea();
      toast(error && error.message ? error.message : "Couldn't load channels", "error");
    }
  }

  async function loadMoreChannels() {
    if (!state.playlist || state.channelsLoading) return;
    if (state.channels.length >= state.channelsTotal) return;
    const seq = state.channelReqSeq;
    const pid = state.playlist.id;
    state.channelsLoading = true;
    renderChannelFooterOnly();
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT), offset: String(state.channels.length) });
    if (state.search.trim()) query.set("search", state.search.trim());
    if (state.group) query.set("group", state.group);
    try {
      const page = await api(`/api/playlists/${encodeURIComponent(pid)}/channels?${query.toString()}`);
      if (seq !== state.channelReqSeq || !state.playlist || state.playlist.id !== pid) return;
      applyChannelPage(page, false);
      state.channelsLoading = false;
      renderChannelArea();
    } catch (error) {
      if (seq !== state.channelReqSeq) return;
      if (error && error.status === 401) return;
      state.channelsLoading = false;
      renderChannelArea();
      toast(error && error.message ? error.message : "Couldn't load more channels", "error");
    }
  }

  function scheduleSearchReload() {
    window.clearTimeout(scheduleSearchReload.timer);
    scheduleSearchReload.timer = window.setTimeout(() => reloadChannels(), 260);
  }

  // ---------------------------------------------------------------------------
  // Main render
  // ---------------------------------------------------------------------------

  function renderMain() {
    const main = $("#main");
    if (!main) return;
    if (!state.playlist) {
      main.innerHTML = renderLanding();
      return;
    }
    const p = state.playlist;
    const source =
      p.sourceType === "plugin"
        ? `<span class="meta-link" title="${esc(pluginNameOf(p.pluginId))}">${esc(pluginNameOf(p.pluginId))} plugin</span>`
        : p.sourceType === "url" && p.sourceUrl
          ? `<a class="meta-link" href="${esc(safeHttpUrl(p.sourceUrl) || "#")}" target="_blank" rel="noopener noreferrer" title="${esc(p.sourceUrl)}">${esc(hostOf(p.sourceUrl))}</a>`
          : "Pasted M3U";
    main.innerHTML = `<section class="workspace">
      <header class="page-head">
        <div class="page-head-copy">
          <div class="title-row">
            <h1>${esc(p.name)}</h1>
            <span class="tag">${esc(regionOf(p.region).code)}</span>
          </div>
          <p class="meta">${fmtCount(p.channelCount)} channel${p.channelCount === 1 ? "" : "s"} · ${fmtCount(state.groups.length)} group${state.groups.length === 1 ? "" : "s"} · Updated <span title="${esc(fullTime(p.lastRefreshedAt))}">${esc(timeAgo(p.lastRefreshedAt))}</span> · ${source}</p>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-action="refresh" ${state.refreshBusy ? "disabled" : ""}>${state.refreshBusy ? '<span class="spinner spinner-sm"></span> Refreshing' : "Refresh"}</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="open-edit">Settings</button>
          <button type="button" class="btn btn-danger-ghost btn-sm" data-action="request-delete">Delete</button>
        </div>
      </header>
      ${p.lastError ? `<div class="alert" role="alert"><strong>Refresh failed.</strong> ${esc(p.lastError)}</div>` : ""}
      ${renderAllFeedPanel()}
      ${renderFeedCard(p)}
      <section class="panel channels-panel">
        <div class="panel-head channels-head">
          <h2>Channels <span id="channelTotal" class="count">${channelCountLabel()}</span></h2>
          <div class="channels-tools">
            <input id="channelSearch" class="input search-input" type="search" placeholder="Search channels" value="${esc(state.search)}" autocomplete="off" spellcheck="false" maxlength="32" aria-label="Search channels">
            <div class="select-wrap"><select id="groupFilter" class="select" aria-label="Filter by group">${renderGroupOptions()}</select></div>
          </div>
        </div>
        <div id="channelsBulk" class="channels-bulk">${renderChannelsBulk()}</div>
        <div id="channelList" class="channel-list">${renderChannelRows()}</div>
        <div id="channelFooter" class="channel-footer">${renderChannelFooter()}</div>
      </section>
    </section>`;
  }

  function channelCountLabel() {
    const total = state.channelsTotal;
    const all = state.playlist ? state.playlist.channelCount : total;
    if (state.search.trim() || state.group) return `${fmtCount(total)} of ${fmtCount(all)}`;
    return fmtCount(total || all);
  }

  function bulkFilterDescription() {
    const search = state.search.trim();
    const parts = [];
    if (search) parts.push(`search “${search}”`);
    if (state.group) parts.push(`group “${state.group}”`);
    return parts.join(" in ");
  }

  function renderChannelsBulk() {
    if (!state.playlist) return "";
    const total = state.channelsTotal;
    const filtered = !(state.search.trim() === "" && !state.group);
    const busy = !!state.bulkBusy;
    const unavailable = busy || state.channelsLoading || total === 0;
    const noun = total === 1 ? "channel" : "channels";
    const scope = filtered
      ? `${fmtCount(total)} matching ${noun}`
      : `${fmtCount(total)} ${noun} in this playlist`;
    const target = filtered ? "matching" : "all";
    return `<span class="hint" id="bulkHint">Bulk actions apply to ${esc(scope)}.</span>
      <div class="bulk-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-action="bulk-enable" ${unavailable ? "disabled" : ""}>${busy ? '<span class="spinner spinner-sm"></span>' : icon("check", 14)} Enable ${target}</button>
        <button type="button" class="btn btn-danger-ghost btn-sm" data-action="bulk-disable" ${unavailable ? "disabled" : ""}>${icon("x", 14)} Disable ${target}</button>
      </div>`;
  }

  function renderGroupOptions() {
    const selected = state.group;
    const groups = state.groups || [];
    const options = [`<option value="">All groups</option>`];
    for (const g of groups) {
      if (!g.name) continue;
      options.push(`<option value="${esc(g.name)}" ${g.name === selected ? "selected" : ""}>${esc(g.name)} (${fmtCount(g.count)})</option>`);
    }
    return options.join("");
  }

  function allEpgHintHtml() {
    const af = state.allFeed;
    if (!af) return "";
    const status = af.epg;
    if (status) {
      const failed = (status.sources || []).filter((source) => !source.ok).length;
      return `Guide: ${fmtCount(status.matchedChannels)} of ${fmtCount(status.totalChannels)} channels with listings · ${fmtCount(status.programmes)} programmes · updated ${timeAgo(status.generatedAt)}${failed ? ` · ${failed} source${failed === 1 ? "" : "s"} failed` : ""}`;
    }
    return "XMLTV guide covering every enabled channel in the combined feed.";
  }

  function renderAllFeedPanel() {
    if (!state.allFeed) return "";
    return `<section class="panel feed-panel all-feed-panel">
      <div class="panel-head">
        <h2>All playlists</h2>
        <span class="hint" id="allFeedSummary">${esc(allFeedSummaryText())}</span>
      </div>
      <div class="url-row">
        <code id="allFeedUrl">${esc(allFeedUrl())}</code>
        <button type="button" class="btn btn-secondary btn-sm" data-action="copy-all-feed">Copy</button>
        <button type="button" class="btn btn-secondary btn-sm" data-action="download-all-feed" title="Download combined M3U" aria-label="Download combined M3U">Download</button>
      </div>
      <div class="url-row epg-row">
        <code id="allEpgUrl">${esc(allEpgUrl())}</code>
        <button type="button" class="btn btn-secondary btn-sm" data-action="copy-all-epg">Copy guide</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-all-epg" ${state.allEpgBusy ? "disabled" : ""}>${state.allEpgBusy ? '<span class="spinner spinner-sm"></span> Building' : "Refresh guide"}</button>
      </div>
      <div class="panel-foot">
        <span class="hint" id="allEpgHint">${esc(allEpgHintHtml())}</span>
      </div>
      <div class="panel-foot">
        <span class="hint">One combined M3U with every enabled channel from all playlists.</span>
        <button type="button" class="link-btn" data-action="rotate-all-feed">Rotate key</button>
      </div>
    </section>`;
  }

  function epgHintHtml() {
    const p = state.playlist;
    if (!p) return "";
    const epg = state.epg;
    if (!epg) return "";
    const sources = epg.sources || [];
    if (!sources.length) {
      return "No EPG source configured — add XMLTV URLs in Settings, or use a Japan/Korea/DaddyLive playlist for automatic sources.";
    }
    const status = epg.status;
    if (status) {
      const failed = (status.sources || []).filter((source) => !source.ok).length;
      return `Guide: ${fmtCount(status.matchedChannels)} of ${fmtCount(status.totalChannels)} channels with listings · ${fmtCount(status.programmes)} programmes · updated ${timeAgo(status.generatedAt)}${failed ? ` · ${failed} source${failed === 1 ? "" : "s"} failed` : ""}`;
    }
    const noun = sources.length === 1 ? "source" : "sources";
    return `Guide: ${sources.length} EPG ${noun} · not built yet. Refresh guide to check coverage.`;
  }

  function renderFeedCard(p) {
    const options = [`<option value="">Playlist default · ${esc(regionOf(p.region).name)}</option>`]
      .concat(
        state.regions.map(
          (r) => `<option value="${esc(r.id)}" ${state.outputRegion === r.id ? "selected" : ""}>${esc(r.name)} (${esc(r.code)})</option>`,
        ),
      )
      .join("");
    return `<section class="panel feed-panel">
      <div class="panel-head">
        <h2>Player M3U URL</h2>
        <label class="inline-field">
          <span>Region</span>
          <select id="outputRegion" class="select" aria-label="Egress region for the player M3U">${options}</select>
        </label>
      </div>
      <div class="url-row">
        <code id="feedUrl">${esc(outputUrl())}</code>
        <button type="button" class="btn btn-primary btn-sm" data-action="copy-output">Copy</button>
        <button type="button" class="btn btn-secondary btn-sm" data-action="download-output" title="Download M3U" aria-label="Download M3U">Download</button>
      </div>
      <div class="url-row epg-row">
        <code id="epgUrl">${esc(epgUrlFor(p))}</code>
        <button type="button" class="btn btn-secondary btn-sm" data-action="copy-epg">Copy guide</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-epg" ${state.epgBusy ? "disabled" : ""}>${state.epgBusy ? '<span class="spinner spinner-sm"></span> Building' : "Refresh guide"}</button>
      </div>
      <div class="panel-foot">
        <span id="epgHint" class="hint">${esc(epgHintHtml())}</span>
      </div>
      <div class="panel-foot">
        <span id="feedHint" class="hint">${feedHintHtml()}</span>
        <button type="button" class="link-btn" data-action="rotate-feed">Rotate key</button>
      </div>
    </section>`;
  }

  function feedHintHtml() {
    const p = state.playlist;
    if (!p) return "";
    const activeRegion = state.outputRegion || p.region;
    const r = regionOf(activeRegion);
    const label = state.outputRegion
      ? `All channels forced through ${esc(r.name)}.`
      : `Relays through ${esc(r.name)}.`;
    const fallback =
      !state.outputRegion && p.fallbackRegions && p.fallbackRegions.length
        ? ` Fallback: ${p.fallbackRegions.map((id) => esc(regionOf(id).code)).join(", ")}.`
        : "";
    return `Paste into any M3U player. ${label}${fallback}`;
  }

  function updateOutputUrlUI() {
    const urlEl = $("#feedUrl");
    const hint = $("#feedHint");
    if (urlEl) urlEl.textContent = outputUrl();
    if (hint) hint.textContent = feedHintHtml();
  }

  function renderLanding() {
    const presetButtons = state.presets
      .map((preset) => {
        const busy = state.presetBusy === preset.id;
        return `<button type="button" class="btn btn-secondary btn-sm" data-action="add-preset" data-preset="${esc(preset.id)}" ${busy || state.presetBusy ? "disabled" : ""}>${busy ? '<span class="spinner spinner-sm"></span> Adding…' : esc(preset.name)}</button>`;
      })
      .join("");
    const pluginButtons = state.plugins
      .filter((plugin) => plugin.providesChannels)
      .map(
        (plugin) =>
          `<button type="button" class="btn btn-secondary btn-sm" data-action="open-add-plugin" data-plugin="${esc(plugin.id)}">${esc(plugin.name)} plugin</button>`,
      )
      .join("");
    return `<section class="empty-page">
      <h1>No playlists</h1>
      <p class="empty-lede">Add an M3U playlist or a plugin source to get started.</p>
      <div class="empty-actions">
        <button type="button" class="btn btn-primary" data-action="open-add">Add playlist</button>
      </div>
      ${
        state.presets.length || pluginButtons
          ? `<div class="quick-add">
              <span class="quick-add-label">Quick add</span>
              <div class="quick-add-buttons">${presetButtons}${pluginButtons}</div>
              <p class="hint">Presets assign the country-targeted region for each list. Plugins resolve their own channels and streams.</p>
            </div>`
          : ""
      }
    </section>`;
  }

  function renderChannelRows() {
    if (state.channelsLoading && state.channels.length === 0) return renderSkeletonRows();
    if (!state.channels.length) {
      const filtering = !!state.search.trim() || !!state.group;
      return `<div class="empty-state">
        <h3>${filtering ? "No matching channels" : "No channels"}</h3>
        <p>${filtering ? "Try a different search or group." : "Refresh the playlist to try again."}</p>
        ${filtering ? `<button type="button" class="btn btn-secondary btn-sm" data-action="clear-filters">Clear filters</button>` : ""}
      </div>`;
    }
    return state.channels
      .map((channel) => {
        const pinned = !!channel.regionOverride && channel.regionOverride !== state.playlist.region;
        const enabled = channel.enabled !== false;
        const off = enabled ? "" : " disabled";
        return `<div class="ch-row${enabled ? "" : " ch-disabled"}" data-channel-id="${esc(channel.id)}">
          ${logoHtml(channel)}
          <div class="ch-info">
            <button type="button" class="ch-name" data-action="play-channel" data-channel="${esc(channel.id)}" title="${esc(channel.name)}"${off}>${esc(channel.name)}</button>
            <div class="ch-sub">
              ${channel.groupTitle ? `<span>${esc(channel.groupTitle)}</span>` : `<span class="faint">Ungrouped</span>`}
              ${channel.tvgId ? `<span class="mono">· ${esc(channel.tvgId)}</span>` : ""}
            </div>
          </div>
          <span class="tag" title="${pinned ? "Channel-specific region" : "Playlist region"}">${esc(regionOf(channel.effectiveRegion).code)}${pinned ? " *" : ""}</span>
          <div class="ch-actions">
            <label class="switch" title="${enabled ? "Enabled" : "Disabled"}">
              <input type="checkbox" class="ch-toggle" data-channel="${esc(channel.id)}" ${enabled ? "checked" : ""} aria-label="${enabled ? "Disable" : "Enable"} ${esc(channel.name)}">
              <span class="switch-track" aria-hidden="true"></span>
            </label>
            <button type="button" class="btn btn-ghost btn-sm ch-copy" data-action="copy-channel" data-channel="${esc(channel.id)}"${off}>Copy</button>
            <button type="button" class="btn btn-primary btn-sm btn-play" data-action="play-channel" data-channel="${esc(channel.id)}"${off}>Play</button>
          </div>
        </div>`;
      })
      .join("");
  }

  /** Update one channel row in place after an enable/disable toggle. */
  function syncChannelRow(channel, busy) {
    const row = document.querySelector(`.ch-row[data-channel-id="${channel.id}"]`);
    if (!row) return;
    const enabled = channel.enabled !== false;
    row.classList.toggle("ch-disabled", !enabled);
    const toggle = row.querySelector(".ch-toggle");
    if (toggle) {
      toggle.checked = enabled;
      toggle.disabled = !!busy;
      toggle.setAttribute("aria-label", `${enabled ? "Disable" : "Enable"} ${channel.name}`);
    }
    const label = row.querySelector(".switch");
    if (label) label.title = enabled ? "Enabled" : "Disabled";
    const nameBtn = row.querySelector(".ch-name");
    if (nameBtn) nameBtn.disabled = !enabled;
    const copyBtn = row.querySelector(".ch-copy");
    if (copyBtn) copyBtn.disabled = !enabled;
    const playBtn = row.querySelector(".btn-play");
    if (playBtn) playBtn.disabled = !enabled;
  }

  async function setChannelEnabled(channelId, enabled) {
    const channel = state.channels.find((c) => c.id === channelId);
    if (!channel) return;
    const previous = channel.enabled !== false;
    if (previous === enabled) return;
    channel.enabled = enabled;
    syncChannelRow(channel, true);
    try {
      const result = await api(`/api/channels/${encodeURIComponent(channelId)}`, {
        method: "PATCH",
        body: { enabled },
      });
      Object.assign(channel, result.channel);
      syncChannelRow(channel, false);
      await refreshAllFeedSummary();
    } catch (error) {
      if (error && error.status === 401) return;
      channel.enabled = previous;
      syncChannelRow(channel, false);
      toast(error && error.message ? error.message : "Couldn't update channel.", "error");
    }
  }

  /** Enable or disable every channel matching the current search/group filter. */
  async function bulkSetChannels(enabled, filter) {
    const playlist = state.playlist;
    if (!playlist || state.bulkBusy) return;
    const pid = playlist.id;
    state.bulkBusy = true;
    renderChannelArea();
    try {
      const body = { enabled };
      if (filter.search) body.search = filter.search;
      if (filter.group) body.group = filter.group;
      const result = await api(`/api/playlists/${encodeURIComponent(pid)}/channels/bulk`, {
        method: "POST",
        body,
      });
      if (!state.playlist || state.playlist.id !== pid) return;
      state.bulkBusy = false;
      const count = Number(result.updated || 0);
      toast(`${enabled ? "Enabled" : "Disabled"} ${fmtCount(count)} channel${count === 1 ? "" : "s"}.`, "success");
      await refreshAllFeedSummary();
      await reloadChannels();
    } catch (error) {
      if (state.playlist && state.playlist.id === pid) {
        state.bulkBusy = false;
        renderChannelArea();
      }
      throw error;
    }
  }

  function currentChannelFilter() {
    return { search: state.search.trim(), group: state.group };
  }

  function requestBulkSetChannels(enabled) {
    const playlist = state.playlist;
    if (!playlist || state.bulkBusy) return;
    const total = state.channelsTotal;
    if (!total) return;
    const filter = currentChannelFilter();
    if (enabled) {
      bulkSetChannels(true, filter).catch((error) => {
        if (error && error.status === 401) return;
        toast(error && error.message ? error.message : "Couldn't update channels.", "error");
      });
      return;
    }
    const description = bulkFilterDescription();
    const scope = description ? `matching ${esc(description)}` : "in this playlist";
    const noun = total === 1 ? "channel" : "channels";
    openConfirmDialog({
      title: `Disable ${fmtCount(total)} ${noun}?`,
      messageHtml: `Disables every ${noun} ${scope}. They disappear from player M3Us and their stream links return 404 until re-enabled.`,
      confirmLabel: "Disable",
      danger: true,
      onConfirm: () => bulkSetChannels(false, filter),
    });
  }

  function renderSkeletonRows() {
    return Array.from({ length: 6 })
      .map(
        () => `<div class="ch-row ch-skeleton">
          <span class="sk sk-logo"></span>
          <div class="ch-info"><span class="sk sk-title"></span><span class="sk sk-sub"></span></div>
          <span class="sk sk-chip"></span><span class="sk sk-btn"></span>
        </div>`,
      )
      .join("");
  }

  function renderChannelFooter() {
    if (!state.channels.length) return "";
    const shown = state.channels.length;
    const total = state.channelsTotal;
    if (shown >= total) return "";
    return `<div class="channel-footer-inner">
      <span class="hint">Showing ${fmtCount(shown)} of ${fmtCount(total)}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-action="load-more" ${state.channelsLoading ? "disabled" : ""}>${state.channelsLoading ? '<span class="spinner spinner-sm"></span> Loading' : "Load more"}</button>
    </div>`;
  }

  function renderChannelFooterOnly() {
    const root = $("#channelFooter");
    if (root) root.innerHTML = renderChannelFooter();
  }

  function renderChannelArea() {
    const list = $("#channelList");
    const footer = $("#channelFooter");
    const total = $("#channelTotal");
    const bulk = $("#channelsBulk");
    if (total) total.innerHTML = channelCountLabel();
    if (bulk) bulk.innerHTML = renderChannelsBulk();
    if (list) list.innerHTML = renderChannelRows();
    if (footer) footer.innerHTML = renderChannelFooter();
    updateSearchBusy();
  }

  function updateSearchBusy() {
    const box = $(".search-box");
    if (box) box.classList.toggle("is-busy", !!state.channelsLoading);
  }

  async function refreshCurrentPlaylist() {
    const p = state.playlist;
    if (!p || state.refreshBusy) return;
    state.refreshBusy = true;
    renderMain();
    try {
      const result = await api(`/api/playlists/${encodeURIComponent(p.id)}/refresh`, { method: "POST" });
      applyPlaylistUpdate(result.playlist);
      const egress = result.egress ? ` via ${regionOf(result.egress.region).code}` : "";
      toast(`Refreshed ${result.playlist.name} — ${fmtCount(result.imported)} channels${egress}`, "success");
      state.refreshBusy = false;
      await refreshAllFeedSummary();
      await selectPlaylist(result.playlist.id);
    } catch (error) {
      if (error && error.status === 401) return;
      state.refreshBusy = false;
      if (error && error.data && error.data.playlist) applyPlaylistUpdate(error.data.playlist);
      toast(error && error.message ? error.message : "Refresh failed", "error");
      if (state.playlist) {
        // Keep the current channel list; just refresh the header/error banner.
        try {
          const detail = await api(`/api/playlists/${encodeURIComponent(p.id)}`);
          state.playlist = detail.playlist;
          state.groups = detail.groups || [];
        } catch (_) {
          /* ignore */
        }
        const scrolled = window.scrollY;
        renderMain();
        window.scrollTo(0, scrolled);
      }
    }
  }

  async function refreshCurrentEpg() {
    const p = state.playlist;
    if (!p || state.epgBusy) return;
    state.epgBusy = true;
    const scrolled = window.scrollY;
    renderMain();
    window.scrollTo(0, scrolled);
    try {
      const result = await api(`/api/playlists/${encodeURIComponent(p.id)}/epg/refresh`, { method: "POST" });
      if (!state.playlist || state.playlist.id !== p.id) return;
      state.epgBusy = false;
      state.epg = result;
      const nextScroll = window.scrollY;
      renderMain();
      window.scrollTo(0, nextScroll);
      const status = result.status;
      toast(
        `Guide built: ${fmtCount(status.matchedChannels)} of ${fmtCount(status.totalChannels)} channels with listings (${fmtCount(status.programmes)} programmes).`,
        "success",
      );
      const failed = (status.sources || []).filter((source) => !source.ok);
      if (failed.length) {
        toast(`EPG source failed: ${failed[0].error || "upstream error"}`, "error");
      }
    } catch (error) {
      if (error && error.status === 401) return;
      if (state.playlist && state.playlist.id === p.id) {
        state.epgBusy = false;
        const nextScroll = window.scrollY;
        renderMain();
        window.scrollTo(0, nextScroll);
      }
      toast(error && error.message ? error.message : "Couldn't build the guide.", "error");
    }
  }

  async function refreshAllEpg() {
    if (!state.allFeed || state.allEpgBusy) return;
    state.allEpgBusy = true;
    const scrolled = window.scrollY;
    renderMain();
    window.scrollTo(0, scrolled);
    try {
      const result = await api("/api/all-feed/epg/refresh", { method: "POST" });
      state.allEpgBusy = false;
      state.allFeed = Object.assign({}, state.allFeed, {
        epgPath: result.path,
        epgGzipPath: result.gzipPath,
        epg: result.status,
      });
      const nextScroll = window.scrollY;
      renderMain();
      window.scrollTo(0, nextScroll);
      const status = result.status;
      toast(
        `Combined guide built: ${fmtCount(status.matchedChannels)} of ${fmtCount(status.totalChannels)} channels with listings (${fmtCount(status.programmes)} programmes).`,
        "success",
      );
      const failed = (status.sources || []).filter((source) => !source.ok);
      if (failed.length) {
        toast(`EPG source failed: ${failed[0].error || "upstream error"}`, "error");
      }
    } catch (error) {
      if (error && error.status === 401) return;
      state.allEpgBusy = false;
      const nextScroll = window.scrollY;
      renderMain();
      window.scrollTo(0, nextScroll);
      toast(error && error.message ? error.message : "Couldn't build the combined guide.", "error");
    }
  }

  // ---------------------------------------------------------------------------
  // Modals: shell, focus handling
  // ---------------------------------------------------------------------------

  function openModalShell(html, className, label) {
    const root = $("#modalRoot");
    if (!root) return;
    root.innerHTML = `<div class="modal-backdrop" data-backdrop><div class="modal ${className || ""}" role="dialog" aria-modal="true" aria-label="${esc(label || "Dialog")}">${html}</div></div>`;
    document.body.classList.add("modal-open");
    if (!(state.lastFocused instanceof HTMLElement)) {
      state.lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    window.requestAnimationFrame(() => {
      const modal = $(".modal", root);
      if (!modal) return;
      const target = modal.querySelector("[data-autofocus]") || modal.querySelector("input:not([type=radio]):not([type=checkbox]), select, textarea") || modal.querySelector("button");
      if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
    });
  }

  function closeModal() {
    if (!state.modal) {
      $("#modalRoot").innerHTML = "";
      document.body.classList.remove("modal-open");
      return;
    }
    if (state.modal.type === "player") cleanupPlayer();
    state.modal = null;
    const root = $("#modalRoot");
    if (root) root.innerHTML = "";
    document.body.classList.remove("modal-open");
    const previous = state.lastFocused;
    state.lastFocused = null;
    if (previous && document.contains(previous) && typeof previous.focus === "function") {
      try {
        previous.focus({ preventScroll: true });
      } catch (_) {
        /* ignore */
      }
    }
  }

  function openConfirmDialog(options) {
    if (state.modal) closeModal();
    state.modal = {
      type: "confirm",
      onConfirm: options.onConfirm,
      confirmLabel: options.confirmLabel || "Confirm",
      busy: false,
    };
    openModalShell(
      `<div class="confirm-shell">
        <h2>${esc(options.title)}</h2>
        <p>${options.messageHtml || esc(options.message || "")}</p>
        <div id="confirmError" class="form-error hidden" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-action="close-modal">Cancel</button>
          <button type="button" class="btn ${options.danger ? "btn-danger" : "btn-primary"}" id="confirmBtn" data-action="confirm-action">${esc(options.confirmLabel || "Confirm")}</button>
        </div>
        <button type="button" class="modal-x" data-action="close-modal" aria-label="Close">${icon("x", 18)}</button>
      </div>`,
      "modal-confirm",
      options.title,
    );
    const cancel = $(".modal-confirm .modal-actions .btn");
    if (cancel) window.requestAnimationFrame(() => cancel.focus({ preventScroll: true }));
  }

  async function runConfirmAction() {
    const modal = state.modal;
    if (!modal || modal.type !== "confirm" || modal.busy) return;
    const btn = $("#confirmBtn");
    const errEl = $("#confirmError");
    modal.busy = true;
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<span class="spinner spinner-sm"></span> Working…`;
    }
    if (errEl) errEl.classList.add("hidden");
    try {
      await modal.onConfirm();
      if (state.modal === modal) closeModal();
    } catch (error) {
      if (error && error.status === 401) return;
      modal.busy = false;
      if (state.modal === modal) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = modal.confirmLabel;
        }
        if (errEl) {
          errEl.textContent = error && error.message ? error.message : "Something went wrong. Try again.";
          errEl.classList.remove("hidden");
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Add / edit playlist modal
  // ---------------------------------------------------------------------------

  function regionOptions(selected, includeDefault, playlistRegion) {
    const parts = [];
    if (includeDefault) {
      parts.push(`<option value="" ${selected === "" ? "selected" : ""}>Playlist default · ${esc(regionOf(playlistRegion).name)}</option>`);
    }
    for (const r of state.regions) {
      parts.push(`<option value="${esc(r.id)}" ${selected === r.id ? "selected" : ""}>${esc(r.name)} (${esc(r.code)})</option>`);
    }
    return parts.join("");
  }

  function openPlaylistModal(mode, options) {
    if (mode === "edit" && !state.playlist) return;
    if (state.modal) closeModal();
    const opts = options || {};
    const editing = mode === "edit";
    const p = editing ? state.playlist : null;
    const isPluginPlaylist = !!(p && p.sourceType === "plugin");
    const channelPlugins = state.plugins.filter((plugin) => plugin.providesChannels);
    const lastRegion = (() => {
      try {
        return localStorage.getItem("vantage.lastRegion") || state.config.defaults.region || "auto";
      } catch (_) {
        return state.config.defaults.region || "auto";
      }
    })();
    const initialRegion = p ? p.region : lastRegion;
    const selectedFallbacks = new Set(p ? p.fallbackRegions || [] : []);
    selectedFallbacks.delete(initialRegion);
    let sourceType = editing ? "url" : opts.pluginId ? "plugin" : "url";
    let selectedPluginId = opts.pluginId || (channelPlugins[0] ? channelPlugins[0].id : "");

    const regionOptionsHtml = state.regions
      .map((r) => `<option value="${esc(r.id)}" ${r.id === initialRegion ? "selected" : ""}>${esc(r.name)} (${esc(r.code)})</option>`)
      .join("");

    const html = `<div class="modal-head">
      <h2>${editing ? "Playlist settings" : "Add playlist"}</h2>
      <button type="button" class="modal-x" data-action="close-modal" aria-label="Close">${icon("x", 18)}</button>
    </div>
    <form id="playlistForm" class="form" novalidate>
      ${
        editing
          ? `<p class="source-line">${
              isPluginPlaylist
                ? `${esc(pluginNameOf(p.pluginId))} plugin${pluginOptionsSummary(p) ? ` · ${esc(pluginOptionsSummary(p))}` : ""} · options fixed at creation`
                : p.sourceType === "url"
                  ? esc(p.sourceUrl)
                  : "Pasted M3U"
            }</p>`
          : `<div class="field">
              <div class="seg-control${channelPlugins.length ? " seg-3" : ""}" role="tablist" aria-label="Source type">
                <button type="button" class="seg${sourceType === "url" ? " active" : ""}" data-source="url" role="tab" aria-selected="${sourceType === "url" ? "true" : "false"}">M3U URL</button>
                <button type="button" class="seg${sourceType === "text" ? " active" : ""}" data-source="text" role="tab" aria-selected="${sourceType === "text" ? "true" : "false"}">Paste M3U</button>
                ${
                  channelPlugins.length
                    ? `<button type="button" class="seg${sourceType === "plugin" ? " active" : ""}" data-source="plugin" role="tab" aria-selected="${sourceType === "plugin" ? "true" : "false"}">Plugin</button>`
                    : ""
                }
              </div>
              <div id="sourceUrlWrap"${sourceType === "url" ? "" : ' class="hidden"'}>
                <input id="fUrl" class="input" type="url" placeholder="https://example.com/playlist.m3u" autocomplete="off" spellcheck="false">
              </div>
              <div id="sourceTextWrap"${sourceType === "text" ? "" : ' class="hidden"'}>
                <textarea id="fContent" class="input textarea" rows="6" placeholder="#EXTM3U&#10;#EXTINF:-1 group-title=&quot;News&quot;,Channel name&#10;https://example.com/stream.m3u8" spellcheck="false"></textarea>
              </div>
              <div id="pluginWrap"${sourceType === "plugin" ? "" : ' class="hidden"'}>
                ${
                  channelPlugins.length > 1
                    ? `<div class="field">
                        <label for="fPlugin">Plugin</label>
                        <select id="fPlugin" class="input select">${channelPlugins.map((plugin) => `<option value="${esc(plugin.id)}" ${plugin.id === selectedPluginId ? "selected" : ""}>${esc(plugin.name)}</option>`).join("")}</select>
                      </div>`
                    : `<input id="fPlugin" type="hidden" value="${esc(selectedPluginId)}">`
                }
                <p class="hint" id="pluginDescription"></p>
                <div id="pluginOptions" class="plugin-options"></div>
              </div>
            </div>`
      }
      <div class="field">
        <label for="fName">Name ${editing ? "" : '<span class="opt">optional</span>'}</label>
        <input id="fName" class="input" type="text" maxlength="100" placeholder="Playlist name" value="${esc(p ? p.name : "")}">
      </div>
      <div class="field">
        <label for="fRegion">Egress region</label>
        <select id="fRegion" class="input select">${regionOptionsHtml}</select>
        <p class="hint" id="regionHint">${esc(regionOf(initialRegion).description || "")}</p>
      </div>
      <div class="field">
        <label for="fEpgUrls">EPG sources <span class="opt">optional</span></label>
        <textarea id="fEpgUrls" class="input textarea" rows="2" placeholder="Leave blank to auto-select for Japan, South Korea and DaddyLive, or read url-tvg from the M3U header" spellcheck="false">${esc(p && p.epgUrls ? p.epgUrls.join("\n") : "")}</textarea>
        <p class="hint">One XMLTV URL per line. Leave blank for automatic sources; custom URLs override the automatic selection.</p>
      </div>
      <details class="advanced" ${selectedFallbacks.size || (p && !isPluginPlaylist && (p.userAgent || p.referer)) ? "open" : ""}>
        <summary>Failover and headers</summary>
        <div class="advanced-body">
          <div class="field">
            <label>Failover regions</label>
            <div class="fallback-grid" id="fallbackGrid"></div>
            <p class="hint">Tried in order if the primary region fails.</p>
          </div>
          ${
            !isPluginPlaylist
              ? `<div id="headerFieldsWrap"${sourceType === "plugin" ? ' class="hidden"' : ""}>
                  <div class="two-col">
                    <div class="field">
                      <label for="fUa">User-Agent</label>
                      <input id="fUa" class="input" type="text" maxlength="500" placeholder="${esc(state.config.defaults.userAgent)}" value="${esc(p && p.userAgent ? p.userAgent : "")}">
                    </div>
                    <div class="field">
                      <label for="fRef">Referer</label>
                      <input id="fRef" class="input" type="url" maxlength="1500" placeholder="https://example.com/" value="${esc(p && p.referer ? p.referer : "")}">
                    </div>
                  </div>
                </div>`
              : ""
          }
        </div>
      </details>
      <div id="formError" class="form-error hidden" role="alert"></div>
      <div class="modal-actions">
        <button type="button" class="btn btn-secondary" data-action="close-modal">Cancel</button>
        <button type="submit" class="btn btn-primary" id="formSubmit">${editing ? "Save" : "Add playlist"}</button>
      </div>
    </form>`;

    state.modal = { type: "playlist-form" };
    openModalShell(html, "modal-form", editing ? "Playlist settings" : "Add playlist");
    const form = $("#playlistForm");
    const errorEl = $("#formError");
    const submitBtn = $("#formSubmit");
    const regionSelect = $("#fRegion");
    const regionHint = $("#regionHint");
    const fallbackGrid = $("#fallbackGrid");

    const defaultSubmitLabel = () => (editing ? "Save" : "Add playlist");
    const renderFallbacks = (primary) => {
      selectedFallbacks.delete(primary);
      fallbackGrid.innerHTML = state.regions
        .filter((r) => r.id !== primary)
        .map(
          (r) =>
            `<label class="fb-chip"><input type="checkbox" value="${esc(r.id)}" ${selectedFallbacks.has(r.id) ? "checked" : ""}><span>${esc(r.code)}</span></label>`,
        )
        .join("");
    };
    renderFallbacks(initialRegion);

    const showError = (message) => {
      errorEl.textContent = message;
      errorEl.classList.remove("hidden");
    };
    const setBusy = (busy) => {
      submitBtn.disabled = busy;
      submitBtn.innerHTML = busy ? '<span class="spinner spinner-sm"></span> Working…' : defaultSubmitLabel();
    };

    const pluginSelect = $("#fPlugin");
    const pluginOptionsEl = $("#pluginOptions");
    const pluginDescriptionEl = $("#pluginDescription");
    const renderPluginOptions = () => {
      if (!pluginOptionsEl) return;
      const plugin = channelPlugins.find((item) => item.id === selectedPluginId) || null;
      if (pluginDescriptionEl) pluginDescriptionEl.textContent = plugin ? plugin.description : "";
      if (!plugin) {
        pluginOptionsEl.innerHTML = "";
        return;
      }
      pluginOptionsEl.innerHTML = (plugin.options || [])
        .map((field) => {
          const id = `opt_${field.key}`;
          const def = field.default || "";
          if (field.type === "select") {
            const choices = field.choices || [];
            return `<div class="field">
              <label for="${esc(id)}">${esc(field.label)}${field.required ? "" : ' <span class="opt">optional</span>'}</label>
              <select id="${esc(id)}" class="input select" data-plugin-option="${esc(field.key)}">${choices
                .map(
                  (choice) =>
                    `<option value="${esc(choice.value)}" ${choice.value === def ? "selected" : ""}>${esc(choice.label)}</option>`,
                )
                .join("")}</select>
              ${field.description ? `<p class="hint">${esc(field.description)}</p>` : ""}
            </div>`;
          }
          return `<div class="field">
            <label for="${esc(id)}">${esc(field.label)}${field.required ? "" : ' <span class="opt">optional</span>'}</label>
            <input id="${esc(id)}" class="input" type="${field.type === "url" ? "url" : "text"}" data-plugin-option="${esc(field.key)}" value="${esc(def)}" placeholder="${esc(field.placeholder || "")}" maxlength="500" autocomplete="off" spellcheck="false">
            ${field.description ? `<p class="hint">${esc(field.description)}</p>` : ""}
          </div>`;
        })
        .join("");
    };
    if (pluginSelect && pluginSelect.tagName === "SELECT") {
      selectedPluginId = pluginSelect.value || selectedPluginId;
      pluginSelect.addEventListener("change", () => {
        selectedPluginId = pluginSelect.value;
        renderPluginOptions();
      });
    }
    renderPluginOptions();

    if (!editing) {
      const urlWrap = $("#sourceUrlWrap");
      const textWrap = $("#sourceTextWrap");
      const pluginWrap = $("#pluginWrap");
      const headerWrap = $("#headerFieldsWrap");
      $$(".seg", form).forEach((btn) => {
        btn.addEventListener("click", () => {
          const next = btn.dataset.source;
          sourceType = next === "text" ? "text" : next === "plugin" ? "plugin" : "url";
          $$(".seg", form).forEach((other) => {
            const on = other.dataset.source === sourceType;
            other.classList.toggle("active", on);
            other.setAttribute("aria-selected", on ? "true" : "false");
          });
          urlWrap.classList.toggle("hidden", sourceType !== "url");
          textWrap.classList.toggle("hidden", sourceType !== "text");
          if (pluginWrap) pluginWrap.classList.toggle("hidden", sourceType !== "plugin");
          if (headerWrap) headerWrap.classList.toggle("hidden", sourceType === "plugin");
          if (!submitBtn.disabled) setBusy(false);
        });
      });
    }

    regionSelect.addEventListener("change", () => {
      regionHint.textContent = regionOf(regionSelect.value).description || "";
      renderFallbacks(regionSelect.value);
    });
    fallbackGrid.addEventListener("change", (event) => {
      const target = event.target;
      if (!target || target.type !== "checkbox") return;
      if (target.checked) selectedFallbacks.add(target.value);
      else selectedFallbacks.delete(target.value);
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      errorEl.classList.add("hidden");
      const name = ($("#fName").value || "").trim();
      const region = regionSelect.value || "auto";
      const fallbackRegions = $$('input[type="checkbox"]:checked', fallbackGrid).map((cb) => cb.value);
      const pluginMode = editing ? isPluginPlaylist : sourceType === "plugin";
      const payload = { name: name || undefined, region, fallbackRegions };
      const epgLines = ($("#fEpgUrls") ? $("#fEpgUrls").value : "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (epgLines.some((line) => !safeHttpUrl(line))) {
        showError("Each EPG source must be a valid http:// or https:// URL.");
        if ($("#fEpgUrls")) $("#fEpgUrls").focus();
        return;
      }
      if (editing) payload.epgUrls = epgLines;
      else if (epgLines.length) payload.epgUrls = epgLines;

      if (editing) {
        if (!name) {
          showError("Name can't be empty.");
          $("#fName").focus();
          return;
        }
      } else if (sourceType === "plugin") {
        const plugin = channelPlugins.find((item) => item.id === selectedPluginId);
        if (!plugin) {
          showError("Choose a plugin.");
          return;
        }
        const pluginOptions = {};
        $$("[data-plugin-option]", pluginOptionsEl || form).forEach((input) => {
          const key = input.dataset.pluginOption;
          const value = (input.value || "").trim();
          if (value) pluginOptions[key] = value;
        });
        payload.plugin = plugin.id;
        payload.options = pluginOptions;
      } else if (sourceType === "url") {
        const url = ($("#fUrl").value || "").trim();
        if (!url) {
          showError("Enter a playlist URL.");
          $("#fUrl").focus();
          return;
        }
        if (!safeHttpUrl(url)) {
          showError("Enter a valid http:// or https:// URL.");
          $("#fUrl").focus();
          return;
        }
        payload.url = url;
      } else {
        const content = $("#fContent").value || "";
        if (!content.trim()) {
          showError("Paste the playlist contents first.");
          $("#fContent").focus();
          return;
        }
        payload.content = content;
      }
      if (!pluginMode) {
        const userAgent = ($("#fUa") ? $("#fUa").value : "").trim();
        const referer = ($("#fRef") ? $("#fRef").value : "").trim();
        if (referer && !safeHttpUrl(referer)) {
          showError("Referer must be a valid http:// or https:// URL.");
          if ($("#fRef")) $("#fRef").focus();
          return;
        }
        payload.userAgent = userAgent || null;
        payload.referer = referer || null;
      }

      setBusy(true);
      try {
        const result = editing
          ? await api(`/api/playlists/${encodeURIComponent(p.id)}`, { method: "PATCH", body: payload })
          : await api("/api/playlists", { method: "POST", body: payload });
        try {
          localStorage.setItem("vantage.lastRegion", region);
        } catch (_) {
          /* ignore */
        }
        const saved = result.playlist;
        if (state.modal && state.modal.type === "playlist-form") closeModal();
        if (editing) {
          toast("Saved.", "success");
        } else {
          const via = result.egress ? ` via ${regionOf(result.egress.region).code}` : "";
          toast(`Added ${saved.name} — ${fmtCount(result.imported)} channels${via}.`, "success");
        }
        await reloadPlaylists();
        await selectPlaylist(saved.id);
      } catch (error) {
        if (error && error.status === 401) return;
        setBusy(false);
        showError(error && error.message ? error.message : "Couldn't save the playlist.");
      }
    });
  }

  function requestDeletePlaylist() {
    const p = state.playlist;
    if (!p) return;
    openConfirmDialog({
      title: `Delete “${p.name}”?`,
      messageHtml: `Removes the playlist and its <strong>${fmtCount(p.channelCount)} channels</strong>. Its M3U URL and stream links stop working.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: async () => {
        await api(`/api/playlists/${encodeURIComponent(p.id)}`, { method: "DELETE" });
        toast(`Deleted ${p.name}`, "success");
        const removedId = p.id;
        await reloadPlaylists();
        if (state.selectedId === removedId) {
          const next = state.playlists[0] || null;
          if (next) {
            await selectPlaylist(next.id);
          } else {
            state.selectedId = null;
            state.playlist = null;
            state.groups = [];
            state.channels = [];
            state.channelsTotal = 0;
            try {
              localStorage.removeItem("vantage.selectedPlaylist");
            } catch (_) {
              /* ignore */
            }
            renderSidebar();
            renderMain();
          }
        }
      },
    });
  }

  function requestRotateFeedKey() {
    const p = state.playlist;
    if (!p) return;
    openConfirmDialog({
      title: "Rotate feed key?",
      messageHtml: `The current M3U URL and all signed stream links stop working immediately.`,
      confirmLabel: "Rotate",
      onConfirm: async () => {
        const result = await api(`/api/playlists/${encodeURIComponent(p.id)}/rotate-feed`, { method: "POST" });
        applyPlaylistUpdate(result.playlist);
        if (state.playlist && state.playlist.id === p.id) {
          state.playlist = Object.assign({}, state.playlist, result.playlist);
        }
        const scrolled = window.scrollY;
        renderMain();
        window.scrollTo(0, scrolled);
        toast("Feed key rotated.", "success");
      },
    });
  }

  function requestRotateAllFeedKey() {
    if (!state.allFeed) return;
    openConfirmDialog({
      title: "Rotate all-playlists key?",
      messageHtml: `The combined M3U URL stops working immediately. Per-playlist URLs and streams are unaffected.`,
      confirmLabel: "Rotate",
      onConfirm: async () => {
        const result = await api("/api/all-feed/rotate", { method: "POST" });
        state.allFeed = result;
        updateAllFeedUI();
        toast("All-playlists key rotated.", "success");
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Player
  // ---------------------------------------------------------------------------

  function playerModalHtml(channel, playlist, initialRegion) {
    return `<div class="player-shell">
      <div class="player-stage">
        <video id="playerVideo" class="player-video" controls playsinline preload="metadata"></video>
        <div id="playerLoading" class="player-overlay player-loading">
          <span class="spinner"></span>
          <p id="playerLoadingText">Connecting…</p>
          <span id="playerLoadingHint" class="hint"></span>
        </div>
        <div id="playerError" class="player-overlay player-error hidden" role="alert">
          <h3>Playback failed</h3>
          <p id="playerErrorText"></p>
          <button type="button" class="btn btn-primary btn-sm" data-action="player-retry">Retry</button>
        </div>
        <button type="button" class="modal-x player-x" data-action="close-modal" aria-label="Close">${icon("x", 18)}</button>
      </div>
      <div class="player-info">
        <h2>${esc(channel.name)}</h2>
        <p class="player-sub">${channel.groupTitle ? `${esc(channel.groupTitle)} · ` : ""}<span id="playerRoute">Connecting…</span></p>
        <div class="player-controls">
          <label class="inline-field">
            <span>Region</span>
            <select id="playerRegion" class="select" aria-label="Egress region for this session">${regionOptions(initialRegion, false, playlist.region)}</select>
          </label>
          <div class="player-buttons">
            <button type="button" class="btn btn-secondary btn-sm" data-action="copy-player-url">Copy stream URL</button>
            <a id="playerOpenLink" class="btn btn-secondary btn-sm" href="${esc(streamUrlFor(playlist, channel, initialRegion))}" target="_blank" rel="noopener noreferrer">Open raw</a>
            <button type="button" class="btn btn-ghost btn-sm" data-action="open-edit-from-player">Settings</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  function openPlayer(channelId) {
    if (!state.playlist) return;
    const channel = state.channels.find((c) => c.id === channelId);
    if (!channel || channel.enabled === false) return;
    if (state.modal) closeModal();
    const playlist = state.playlist;
    const initialRegion = channel.effectiveRegion || playlist.region;
    state.player = {
      playlist,
      channel,
      region: initialRegion,
      hls: null,
      mpegts: null,
      probeAbort: null,
      attemptSeq: 0,
      playbackActive: false,
      errorVisible: false,
      cleanupFns: [],
      streamUrl: streamUrlFor(playlist, channel, initialRegion),
    };
    state.modal = { type: "player" };
    openModalShell(playerModalHtml(channel, playlist, initialRegion), "modal-player", `${channel.name} player`);
    const video = $("#playerVideo");
    if (!video) return;
    video.addEventListener("waiting", () => {
      const p = state.player;
      if (!p || !p.playbackActive || p.errorVisible) return;
      setPlayerOverlay("loading", "Buffering…", "Waiting for the next segments");
      setPlayerBadge("BUFFERING", false);
    });
    video.addEventListener("canplay", () => {
      const p = state.player;
      if (!p || !p.playbackActive || p.errorVisible) return;
      setPlayerOverlay("none");
      setPlayerBadge("ON AIR", true);
    });
    video.addEventListener("playing", () => {
      const p = state.player;
      if (!p || !p.playbackActive || p.errorVisible) return;
      setPlayerOverlay("none");
      setPlayerBadge("ON AIR", true);
    });
    startPlayback();
  }

  function cleanupPlayer() {
    const p = state.player;
    if (!p) return;
    p.attemptSeq++;
    if (p.probeAbort) {
      try {
        p.probeAbort.abort();
      } catch (_) {
        /* ignore */
      }
      p.probeAbort = null;
    }
    destroyEngines(p);
    state.player = null;
  }

  function destroyEngines(p) {
    p.playbackActive = false;
    for (const fn of p.cleanupFns || []) {
      try {
        fn();
      } catch (_) {
        /* ignore */
      }
    }
    p.cleanupFns = [];
    if (p.hls) {
      try {
        p.hls.destroy();
      } catch (_) {
        /* ignore */
      }
      p.hls = null;
    }
    if (p.mpegts) {
      try {
        p.mpegts.pause();
        p.mpegts.unload();
        p.mpegts.detachMediaElement();
        p.mpegts.destroy();
      } catch (_) {
        /* ignore */
      }
      p.mpegts = null;
    }
    const video = $("#playerVideo");
    if (video) {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch (_) {
        /* ignore */
      }
    }
  }

  function setPlayerBadge(text, live) {
    const badge = $("#playerLive");
    const label = $("#playerLiveText");
    if (label) label.textContent = text;
    if (badge) {
      badge.classList.toggle("is-live", !!live);
      badge.classList.toggle("is-error", text === "OFFLINE");
    }
  }

  function setPlayerOverlay(mode, loadingText, loadingHint) {
    const loading = $("#playerLoading");
    const error = $("#playerError");
    if (!loading || !error) return;
    if (mode === "loading") {
      loading.classList.remove("hidden");
      error.classList.add("hidden");
      if (loadingText) $("#playerLoadingText").textContent = loadingText;
      if (loadingHint !== undefined) $("#playerLoadingHint").textContent = loadingHint;
    } else if (mode === "error") {
      loading.classList.add("hidden");
      error.classList.remove("hidden");
    } else {
      loading.classList.add("hidden");
      error.classList.add("hidden");
    }
  }

  function updatePlayerPill(regionId) {
    const pill = $("#playerPill");
    if (pill) pill.innerHTML = regionChip(regionId);
  }

  function updatePlayerRoute(html) {
    const route = $("#playerRoute");
    if (route) route.innerHTML = html;
  }

  function updatePlayerLinks() {
    const p = state.player;
    if (!p) return;
    const link = $("#playerOpenLink");
    if (link) link.href = p.streamUrl;
  }

  function showPlayerError(message) {
    const p = state.player;
    if (!p) return;
    p.errorVisible = true;
    const text = $("#playerErrorText");
    if (text) text.textContent = message || "The stream could not be loaded.";
    setPlayerOverlay("error");
    setPlayerBadge("OFFLINE", false);
    updatePlayerRoute("Relay did not return a playable stream");
  }

  async function startPlayback() {
    const p = state.player;
    if (!p) return;
    const seq = ++p.attemptSeq;
    if (p.probeAbort) {
      try {
        p.probeAbort.abort();
      } catch (_) {
        /* ignore */
      }
    }
    destroyEngines(p);
    p.errorVisible = false;
    const video = $("#playerVideo");
    if (!video) return;
    const region = regionOf(p.region);
    setPlayerBadge("TUNING", false);
    setPlayerOverlay(
      "loading",
      `Tuning in via ${region.name}…`,
      region.targetCountry ? "Selecting a verified in-country relay" : "Opening relay connection",
    );
    updatePlayerPill(p.region);
    updatePlayerRoute(`Connecting through <strong>${esc(region.name)}</strong>…`);
    const abort = new AbortController();
    p.probeAbort = abort;

    let probe;
    try {
      probe = await api(
        `/api/playlists/${encodeURIComponent(p.playlist.id)}/channels/${encodeURIComponent(p.channel.id)}/probe?region=${encodeURIComponent(p.region)}`,
        { signal: abort.signal },
      );
    } catch (error) {
      if ((error && error.name === "AbortError") || seq !== p.attemptSeq || state.player !== p) return;
      if (error && error.status === 401) return;
      showPlayerError(error && error.message ? error.message : "The stream probe failed.");
      return;
    }
    if (seq !== p.attemptSeq || state.player !== p) return;
    p.probeAbort = null;

    const actualRegion = isKnownRegion(probe.region) ? probe.region : p.region;
    if (actualRegion !== p.region) {
      p.region = actualRegion;
      const select = $("#playerRegion");
      if (select) select.value = actualRegion;
      updatePlayerPill(actualRegion);
    }
    const actual = regionOf(actualRegion);
    updatePlayerRoute(
      `Relaying via <strong>${esc(actual.name)}</strong>${probe.colo ? ` <span class="mono">${esc(probe.colo)}</span>` : ""}`,
    );
    p.streamUrl = streamUrlFor(p.playlist, p.channel, actualRegion);
    updatePlayerLinks();
    attachStream(p, probe.kind || "unknown", seq);
  }

  function attachStream(p, kind, seq) {
    const video = $("#playerVideo");
    if (!video) return;
    const url = p.streamUrl;
    p.playbackActive = true;
    const stillCurrent = () => state.player === p && seq === p.attemptSeq;

    const finishError = (message) => {
      if (!stillCurrent()) return;
      showPlayerError(message);
    };

    const order = kind === "hls" ? ["hls"] : kind === "mpegts" ? ["mpegts"] : kind === "video" || kind === "audio" ? ["native"] : ["mpegts", "native"];
    let step = 0;
    const tryNext = () => {
      if (!stillCurrent()) return;
      const mode = order[step++];
      if (!mode) {
        finishError("This stream format isn't supported here. Copy the stream URL into VLC, or try another region.");
        return;
      }
      if (mode === "hls") {
        if (window.Hls && window.Hls.isSupported()) {
          attachHls(p, video, url, seq);
        } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
          attachNative(p, video, url, seq, kind === "unknown" ? tryNext : null, finishError);
        } else {
          finishError("HLS playback isn't supported in this browser. Copy the stream URL into VLC instead.");
        }
      } else if (mode === "mpegts") {
        if (window.mpegts && window.mpegts.isSupported()) {
          attachMpegts(p, video, url, seq, kind === "unknown" ? tryNext : null, finishError);
        } else if (kind === "unknown") {
          tryNext();
        } else {
          finishError("MPEG-TS playback isn't supported in this browser. Copy the stream URL into VLC instead.");
        }
      } else {
        attachNative(p, video, url, seq, kind === "unknown" ? tryNext : null, finishError);
      }
    };
    tryNext();
  }

  function attachHls(p, video, url, seq) {
    const Hls = window.Hls;
    const current = () => state.player === p && seq === p.attemptSeq;
    let hls = null;
    let watchdog = null;
    let networkRestarts = 0;
    let mediaRecovered = false;
    let stallJumps = 0;
    let lastTime = video.currentTime || 0;
    let stalledSince = Date.now();
    let manifestParsed = false;
    let slowStreak = 0;
    let goodStreak = 0;

    const clearWatchdog = () => {
      if (watchdog !== null) {
        window.clearInterval(watchdog);
        watchdog = null;
      }
    };
    p.cleanupFns.push(clearWatchdog);

    const onVideoPlaying = () => {
      if (!current()) return;
      stalledSince = Date.now();
      lastTime = video.currentTime;
      stallJumps = 0;
    };
    const onVideoWaiting = () => {
      if (!current() || !manifestParsed) return;
      stalledSince = Date.now();
    };
    video.addEventListener("playing", onVideoPlaying);
    video.addEventListener("waiting", onVideoWaiting);
    p.cleanupFns.push(() => {
      video.removeEventListener("playing", onVideoPlaying);
      video.removeEventListener("waiting", onVideoWaiting);
    });

    const hlsLoadPolicy = (ttfbMs, loadMs, timeoutRetries, errorRetries, baseDelayMs, maxDelayMs) => ({
      default: {
        maxTimeToFirstByteMs: ttfbMs,
        maxLoadTimeMs: loadMs,
        timeoutRetry: {
          maxNumRetry: timeoutRetries,
          retryDelayMs: baseDelayMs,
          maxRetryDelayMs: maxDelayMs,
          backoff: "linear",
        },
        errorRetry: {
          maxNumRetry: errorRetries,
          retryDelayMs: baseDelayMs,
          maxRetryDelayMs: maxDelayMs,
          backoff: "linear",
        },
      },
    });

    const hlsConfig = () => ({
      // Main-thread transmuxing avoids worker MediaSource shutdown races when
      // the player modal closes mid-stream.
      enableWorker: false,
      lowLatencyMode: true,
      backBufferLength: 60,
      maxBufferLength: 45,
      maxMaxBufferLength: 240,
      maxBufferSize: 140 * 1000 * 1000,
      maxBufferHole: 0.5,
      maxFragLookUpTolerance: 0.5,
      nudgeMaxRetry: 6,
      // Keep a few extra segments behind the live edge as a cushion. This is
      // adjusted at runtime based on measured throughput vs stream bitrate.
      liveSyncDurationCount: 4,
      liveMaxLatencyDurationCount: 12,
      liveSyncOnStallIncrease: 2,
      manifestLoadPolicy: hlsLoadPolicy(15000, 20000, 3, 5, 700, 6000),
      playlistLoadPolicy: hlsLoadPolicy(15000, 20000, 3, 6, 700, 6000),
      fragLoadPolicy: hlsLoadPolicy(20000, 60000, 5, 10, 800, 6000),
      keyLoadPolicy: hlsLoadPolicy(10000, 20000, 2, 6, 700, 6000),
      certLoadPolicy: hlsLoadPolicy(10000, 20000, 2, 4, 700, 6000),
    });

    const adaptBuffer = (bytes, elapsedMs, fragDuration) => {
      if (!hls || !bytes || !elapsedMs || elapsedMs <= 0) return;
      const level = hls.levels && hls.levels.length ? hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : 0] : null;
      const measured = (bytes * 8) / (elapsedMs / 1000);
      const streamBitrate =
        Number((level && (level.maxBitrate || level.bitrate)) || 0) ||
        (fragDuration ? (bytes * 8) / fragDuration : 0);
      if (!streamBitrate || !Number.isFinite(measured) || measured <= 0) return;
      const ratio = measured / streamBitrate;
      let desiredSync = 3;
      let desiredBuffer = 45;
      if (ratio < 1.4) {
        slowStreak++;
        goodStreak = 0;
        desiredSync = 5;
        desiredBuffer = 120;
      } else {
        goodStreak++;
        slowStreak = 0;
        if (ratio < 2.2) {
          desiredSync = 4;
          desiredBuffer = 75;
        }
      }
      const cfg = hls.config;
      const currentSync = Number(cfg.liveSyncDurationCount) || 3;
      if (
        desiredSync > currentSync ||
        (desiredSync < currentSync && goodStreak >= 4) ||
        (desiredSync === currentSync && desiredBuffer > (Number(cfg.maxBufferLength) || 0) && slowStreak >= 1)
      ) {
        // Poor connections get a larger live cushion / buffer target; healthy
        // connections shrink back down after a few consistently good segments.
        cfg.liveSyncDurationCount = desiredSync;
        cfg.maxBufferLength = desiredBuffer;
        cfg.maxMaxBufferLength = Math.max(240, desiredBuffer * 2);
      }
    };

    const start = () => {
      clearWatchdog();
      if (hls) {
        const old = hls;
        hls = null;
        if (p.hls === old) p.hls = null;
        try {
          old.destroy();
        } catch (_) {
          /* ignore */
        }
      }
      manifestParsed = false;
      stalledSince = Date.now();
      lastTime = video.currentTime || 0;
      const instance = new Hls(hlsConfig());
      hls = instance;
      p.hls = instance;

      instance.on(Hls.Events.MEDIA_ATTACHED, () => {
        if (current() && instance === hls) instance.loadSource(url);
      });
      instance.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!current() || instance !== hls) return;
        manifestParsed = true;
        stalledSince = Date.now();
        lastTime = video.currentTime || 0;
        const played = video.play();
        if (played && typeof played.catch === "function") played.catch(() => {});
      });
      instance.on(Hls.Events.FRAG_LOADED, (_event, data) => {
        if (instance !== hls || !data || !data.frag) return;
        const stats = data.frag.stats;
        const loading = stats && stats.loading;
        const bytes = Number(stats && (stats.loaded || stats.total)) || 0;
        const elapsedMs =
          loading && loading.end && loading.first
            ? loading.end - loading.first
            : loading && loading.end && loading.start
              ? loading.end - loading.start
              : 0;
        adaptBuffer(bytes, elapsedMs, Number(data.frag.duration) || 0);
      });
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (!data || !data.fatal || !current() || instance !== hls) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
          mediaRecovered = true;
          try {
            instance.recoverMediaError();
            return;
          } catch (_) {
            /* fall through to error UI */
          }
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRestarts < 2) {
          networkRestarts++;
          clearWatchdog();
          try {
            instance.destroy();
          } catch (_) {
            /* ignore */
          }
          if (p.hls === instance) p.hls = null;
          hls = null;
          setPlayerOverlay("loading", "Reconnecting…", "Retrying the relay connection");
          window.setTimeout(() => {
            if (current()) start();
          }, 1000 * networkRestarts);
          return;
        }
        const friendly =
          data.type === Hls.ErrorTypes.NETWORK_ERROR
            ? "The relay couldn't load the HLS stream."
            : "The browser couldn't decode this HLS stream.";
        showPlayerError(`${friendly} Try another region or retry. (${data.details || data.type || "fatal error"})`);
      });

      instance.attachMedia(video);

      watchdog = window.setInterval(() => {
        if (!current()) {
          clearWatchdog();
          return;
        }
        if (instance !== hls || !p.playbackActive || p.errorVisible || !manifestParsed) return;
        if (video.paused || video.seeking) {
          lastTime = video.currentTime;
          stalledSince = Date.now();
          return;
        }
        const now = Date.now();
        if (video.currentTime > lastTime + 0.1) {
          lastTime = video.currentTime;
          stalledSince = now;
          return;
        }
        if (now - stalledSince < 7000) return;
        if (stallJumps < 2) {
          const livePos = instance.liveSyncPosition;
          if (typeof livePos === "number" && Number.isFinite(livePos) && livePos > 0) {
            try {
              video.currentTime = livePos;
            } catch (_) {
              /* ignore */
            }
            try {
              instance.startLoad();
            } catch (_) {
              /* ignore */
            }
            const played = video.play();
            if (played && typeof played.catch === "function") played.catch(() => {});
            stallJumps++;
            lastTime = livePos;
            stalledSince = now;
            setPlayerOverlay("loading", "Resuming live stream…", "Skipping ahead after a stall");
            return;
          }
          try {
            instance.startLoad();
          } catch (_) {
            /* ignore */
          }
          stallJumps++;
          stalledSince = now;
          return;
        }
        if (networkRestarts < 2) {
          networkRestarts++;
          clearWatchdog();
          try {
            instance.destroy();
          } catch (_) {
            /* ignore */
          }
          if (p.hls === instance) p.hls = null;
          hls = null;
          setPlayerOverlay("loading", "Reconnecting…", "Restarting the relay connection");
          window.setTimeout(() => {
            if (current()) start();
          }, 1000 * networkRestarts);
        }
      }, 1000);
    };

    start();
  }

  function attachMpegts(p, video, url, seq, onSoftFail, finishError, attempt = 0) {
    const mpegts = window.mpegts;
    const current = () => state.player === p && seq === p.attemptSeq;
    let engine;
    try {
      engine = mpegts.createPlayer(
        {
          type: "mpegts",
          isLive: true,
          url,
          cors: true,
          enableWorker: false,
          // Stash buffering holds a few bytes ahead of the decoder and
          // auto-adjusts its size during slow stretches; disabling it made
          // low-bandwidth live streams stall on every jitter.
          enableStashBuffer: true,
          stashInitialSize: 512 * 1024,
          lazyLoad: false,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 90,
          autoCleanupMinBackwardDuration: 60,
          liveBufferLatencyChasing: false,
        },
        { enableWorkerForMSE: false, lazyLoad: false },
      );
    } catch (_) {
      if (onSoftFail) onSoftFail();
      else finishError("Couldn't initialize the MPEG-TS player in this browser.");
      return;
    }
    p.mpegts = engine;
    let softFailed = false;
    let watchdog = null;
    let retryTimer = null;
    let lastTime = video.currentTime || 0;
    let stalledSince = Date.now();

    const clearTimers = () => {
      if (watchdog !== null) {
        window.clearInterval(watchdog);
        watchdog = null;
      }
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    p.cleanupFns.push(clearTimers);

    const destroyEngine = () => {
      if (p.mpegts === engine) p.mpegts = null;
      try {
        engine.pause();
        engine.unload();
        engine.detachMediaElement();
        engine.destroy();
      } catch (_) {
        /* ignore */
      }
      try {
        video.removeAttribute("src");
        video.load();
      } catch (_) {
        /* ignore */
      }
    };

    const reconnect = () => {
      if (!current()) return;
      clearTimers();
      destroyEngine();
      if (attempt >= 2) {
        finishError(
          `The browser couldn't play this MPEG-TS stream after reconnecting. Try another region, or copy the URL into VLC.`,
        );
        return;
      }
      setPlayerOverlay("loading", "Reconnecting…", "Retrying the live stream");
      const delay = 1200 * (attempt + 1);
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (current()) attachMpegts(p, video, url, seq, onSoftFail, finishError, attempt + 1);
      }, delay);
    };

    engine.on(mpegts.Events.ERROR, (type, detail) => {
      if (!current()) return;
      if (onSoftFail && !softFailed) {
        softFailed = true;
        clearTimers();
        destroyEngine();
        onSoftFail();
        return;
      }
      if (attempt < 2) {
        reconnect();
        return;
      }
      finishError(
        `The browser couldn't play this MPEG-TS stream. Try another region, or copy the URL into VLC. (${type || "error"}${detail ? `: ${detail}` : ""})`,
      );
    });
    engine.attachMediaElement(video);
    engine.load();
    const played = video.play();
    if (played && typeof played.catch === "function") played.catch(() => {});

    watchdog = window.setInterval(() => {
      if (!current()) {
        clearTimers();
        return;
      }
      if (p.mpegts !== engine || p.errorVisible) return;
      if (video.paused || video.seeking) {
        lastTime = video.currentTime;
        stalledSince = Date.now();
        return;
      }
      const now = Date.now();
      if (video.currentTime > lastTime + 0.1) {
        lastTime = video.currentTime;
        stalledSince = now;
        return;
      }
      if (now - stalledSince >= 12000) reconnect();
    }, 1000);
  }

  function attachNative(p, video, url, seq, onSoftFail, finishError) {
    const current = () => state.player === p && seq === p.attemptSeq;
    let softFailTried = false;
    const onError = () => {
      if (!current()) {
        detach();
        return;
      }
      if (onSoftFail && !softFailTried) {
        softFailTried = true;
        detach();
        try {
          video.removeAttribute("src");
          video.load();
        } catch (_) {
          /* ignore */
        }
        onSoftFail();
        return;
      }
      const code = video.error && video.error.code;
      finishError(
        `The browser couldn't play this stream${code ? ` (media error ${code})` : ""}. Try another region, or copy the stream URL into VLC.`,
      );
    };
    const onMeta = () => {
      if (!current()) return;
      const played = video.play();
      if (played && typeof played.catch === "function") played.catch(() => {});
    };
    const detach = () => {
      video.removeEventListener("error", onError);
      video.removeEventListener("loadedmetadata", onMeta);
    };
    p.cleanupFns.push(detach);
    video.addEventListener("error", onError);
    video.addEventListener("loadedmetadata", onMeta);
    video.src = url;
    video.load();
  }

  // ---------------------------------------------------------------------------
  // Egress Lab
  // ---------------------------------------------------------------------------

  function labRowHtml(region) {
    const result = state.probing.get(region.id);
    const status = result ? result.status : "idle";
    const busy = status === "loading" || state.probingAll;
    let resultHtml = `<span class="hint">Not probed</span>`;
    if (status === "loading") {
      resultHtml = `<span class="spinner spinner-sm"></span>`;
    } else if (status === "ok") {
      const d = result.data;
      const extra = [];
      if (d.poolSize) extra.push(`pool: ${d.poolSize}`);
      if (d.node && d.node !== "edge") extra.push(d.node.split(":").pop() ? `node ${d.node.split(":").pop()}` : d.node);
      // The trace `loc` field can reflect the registration country of Cloudflare's
      // egress IP rather than the data center, so only show a country label for
      // the country-targeted profiles (where the colo list has verified it).
      resultHtml = `<span class="tag">${esc(d.colo || "?")}</span>${region.targetCountry && d.country ? `<span class="hint">${esc(d.country)}</span>` : ""}<span class="mono lab-ms">${Number(d.latencyMs || 0)} ms</span>${extra.length ? `<span class="hint lab-extra">${esc(extra.join(" · "))}</span>` : ""}`;
    } else if (status === "error") {
      resultHtml = `<span class="lab-error" title="${esc(result.error || "Probe failed")}">${esc(result.error || "Probe failed")}</span>`;
    }
    return `<div class="lab-row" data-region="${esc(region.id)}">
      <span class="tag">${esc(region.code)}</span>
      <div class="lab-name">
        <strong>${esc(region.name)}</strong>
        <span>${esc(region.description)}</span>
      </div>
      <div class="lab-result-cell">${resultHtml}</div>
      <button type="button" class="btn btn-secondary btn-sm lab-probe-btn" data-action="probe-region" data-region="${esc(region.id)}" ${busy ? "disabled" : ""}>${status === "loading" ? "Probing" : "Probe"}</button>
    </div>`;
  }

  function openLabModal() {
    if (state.modal) closeModal();
    state.modal = { type: "lab" };
    const html = `<div class="modal-head">
        <h2>Regions</h2>
        <p>Where each egress region actually runs. Location hints are best-effort, and relays stay pinned once created.</p>
        <button type="button" class="modal-x" data-action="close-modal" aria-label="Close">${icon("x", 18)}</button>
      </div>
      <div class="lab-toolbar">
        <span class="hint">Japan and South Korea probe a pool of apac-ne relays until one is verified in-country.</span>
        <button type="button" class="btn btn-secondary btn-sm" data-action="probe-all" id="probeAllBtn">Probe all</button>
      </div>
      <div class="lab-list" id="labList">${state.regions.map(labRowHtml).join("")}</div>`;
    openModalShell(html, "modal-lab", "Regions");
    refreshLabUI();
    if (!state.labStarted) {
      state.labStarted = true;
      window.setTimeout(() => {
        if (state.modal && state.modal.type === "lab" && !state.probingAll) probeAll();
      }, 180);
    }
  }

  function refreshLabUI() {
    if (!state.modal || state.modal.type !== "lab") return;
    const list = $("#labList");
    if (list) list.innerHTML = state.regions.map(labRowHtml).join("");
    const btn = $("#probeAllBtn");
    if (btn) {
      btn.disabled = !!state.probingAll;
      btn.innerHTML = state.probingAll ? '<span class="spinner spinner-sm"></span> <span>Probing…</span>' : `${icon("refresh", 15)} <span>Probe all</span>`;
    }
  }

  async function probeOne(regionId) {
    const existing = state.probing.get(regionId);
    if (existing && existing.status === "loading") return;
    state.probing.set(regionId, { status: "loading" });
    refreshLabUI();
    try {
      const data = await api(`/api/regions/probe?region=${encodeURIComponent(regionId)}`);
      state.probing.set(regionId, { status: "ok", data });
    } catch (error) {
      if (error && error.status === 401) return;
      state.probing.set(regionId, { status: "error", error: error && error.message ? error.message : "Probe failed" });
    }
    refreshLabUI();
  }

  async function probeAll() {
    if (state.probingAll) return;
    state.probingAll = true;
    refreshLabUI();
    try {
      // Probe "auto" and the country-targeted pools first, sequentially, so
      // pool nodes for JP/KR are created without racing each other.
      for (const id of ["auto", "jp", "kr"]) {
        if (state.regionMap.has(id)) await probeOne(id);
      }
      const rest = state.regions.map((r) => r.id).filter((id) => id !== "auto" && id !== "jp" && id !== "kr");
      let cursor = 0;
      const workers = Array.from({ length: Math.min(4, rest.length) }, async () => {
        while (cursor < rest.length) {
          const id = rest[cursor++];
          await probeOne(id);
        }
      });
      await Promise.all(workers);
    } finally {
      state.probingAll = false;
      refreshLabUI();
    }
  }

  // ---------------------------------------------------------------------------
  // Instance config export / import
  // ---------------------------------------------------------------------------

  function exportConfig() {
    window.location.assign("/api/config/export");
  }

  function importConfigFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => toast("Couldn't read that file.", "error");
    reader.onload = () => {
      let config;
      try {
        config = JSON.parse(String(reader.result || ""));
      } catch (_) {
        toast("That file isn't valid JSON.", "error");
        return;
      }
      if (
        !config ||
        typeof config !== "object" ||
        config.format !== "vantage-instance-config" ||
        config.version !== 1 ||
        !Array.isArray(config.playlists)
      ) {
        toast("Unsupported config file. Export a config from Vantage first.", "error");
        return;
      }
      const playlists = config.playlists;
      const channels = playlists.reduce((sum, playlist) => {
        const items = playlist && Array.isArray(playlist.channels) ? playlist.channels : [];
        return sum + items.length;
      }, 0);
      openConfirmDialog({
        title: "Import instance config?",
        messageHtml: `Replaces every playlist and channel on this instance with the file's <strong>${fmtCount(playlists.length)} playlist${playlists.length === 1 ? "" : "s"}</strong> and <strong>${fmtCount(channels)} channel${channels === 1 ? "" : "s"}</strong>, including feed keys, enabled state and EPG sources. Deployment secrets are not changed.`,
        confirmLabel: "Import and replace",
        danger: true,
        onConfirm: async () => {
          const result = await api("/api/config/import", { method: "POST", body: config });
          toast(
            `Imported ${fmtCount(result.imported.playlists)} playlists and ${fmtCount(result.imported.channels)} channels.`,
            "success",
          );
          window.setTimeout(() => window.location.reload(), 500);
        },
      });
    };
    reader.readAsText(file);
  }

  // ---------------------------------------------------------------------------
  // Presets + global events
  // ---------------------------------------------------------------------------

  async function addPreset(presetId) {
    if (state.presetBusy) return;
    const preset = state.presets.find((p) => p.id === presetId);
    if (!preset) return;
    state.presetBusy = presetId;
    renderMain();
    try {
      const result = await api("/api/playlists", {
        method: "POST",
        body: { name: preset.name, url: preset.url, region: preset.region },
      });
      state.presetBusy = null;
      try {
        localStorage.setItem("vantage.lastRegion", preset.region);
      } catch (_) {
        /* ignore */
      }
      const egress = result.egress
        ? ` via ${regionOf(result.egress.region).code}${result.egress.colo ? ` (${result.egress.colo})` : ""}`
        : "";
      toast(`Added ${result.playlist.name} — ${fmtCount(result.imported)} channels${egress}`, "success");
      await reloadPlaylists();
      await selectPlaylist(result.playlist.id);
    } catch (error) {
      if (error && error.status === 401) return;
      state.presetBusy = null;
      if (!state.playlist) renderMain();
      toast(error && error.message ? error.message : "Couldn't add preset playlist", "error");
    }
  }

  function bindGlobalEvents() {
    document.addEventListener("click", (event) => {
      const backdrop = event.target.closest("[data-backdrop]");
      if (backdrop && event.target === backdrop) {
        closeModal();
        return;
      }
      const actionEl = event.target.closest("[data-action]");
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      switch (action) {
        case "select-playlist":
          if (actionEl.dataset.id) selectPlaylist(actionEl.dataset.id);
          break;
        case "open-add":
          openPlaylistModal("add");
          break;
        case "toggle-theme":
          toggleTheme();
          break;
        case "export-config":
          exportConfig();
          break;
        case "import-config": {
          const input = $("#importConfigFile");
          if (input) {
            input.value = "";
            input.click();
          }
          break;
        }
        case "open-add-plugin":
          openPlaylistModal("add", { pluginId: actionEl.dataset.plugin });
          break;
        case "open-edit":
          openPlaylistModal("edit");
          break;
        case "open-edit-from-player":
          if (state.player) {
            const id = state.player.playlist.id;
            closeModal();
            if (state.playlist && state.playlist.id === id) openPlaylistModal("edit");
          }
          break;
        case "refresh":
          refreshCurrentPlaylist();
          break;
        case "request-delete":
          requestDeletePlaylist();
          break;
        case "rotate-feed":
          requestRotateFeedKey();
          break;
        case "confirm-action":
          runConfirmAction();
          break;
        case "close-modal":
          closeModal();
          break;
        case "open-lab":
          openLabModal();
          break;
        case "probe-region":
          if (actionEl.dataset.region) probeOne(actionEl.dataset.region);
          break;
        case "probe-all":
          probeAll();
          break;
        case "add-preset":
          if (actionEl.dataset.preset) addPreset(actionEl.dataset.preset);
          break;
        case "copy-output":
          copyWithToast(outputUrl(), "M3U URL copied.");
          break;
        case "download-output": {
          if (!state.playlist) break;
          const link = document.createElement("a");
          link.href = outputUrl();
          link.download = `${String(state.playlist.name || "playlist").replace(/[^\w\-. ]+/g, "").trim().replace(/\s+/g, "-") || "playlist"}.m3u`;
          document.body.appendChild(link);
          link.click();
          link.remove();
          toast("M3U download started.", "info");
          break;
        }
        case "copy-all-feed":
          if (state.allFeed) copyWithToast(allFeedUrl(), "M3U URL copied.");
          break;
        case "copy-epg":
          if (state.playlist) copyWithToast(epgUrlFor(state.playlist), "Guide URL copied.");
          break;
        case "copy-all-epg":
          if (state.allFeed) copyWithToast(allEpgUrl(), "Guide URL copied.");
          break;
        case "refresh-epg":
          refreshCurrentEpg();
          break;
        case "refresh-all-epg":
          refreshAllEpg();
          break;
        case "download-all-feed": {
          if (!state.allFeed) break;
          const link = document.createElement("a");
          link.href = allFeedUrl();
          link.download = "all-playlists.m3u";
          document.body.appendChild(link);
          link.click();
          link.remove();
          toast("M3U download started.", "info");
          break;
        }
        case "rotate-all-feed":
          requestRotateAllFeedKey();
          break;
        case "load-more":
          loadMoreChannels();
          break;
        case "clear-filters":
          state.search = "";
          state.group = "";
          {
            const input = $("#channelSearch");
            if (input) input.value = "";
            const sel = $("#groupFilter");
            if (sel) sel.value = "";
          }
          reloadChannels();
          break;
        case "bulk-enable":
          requestBulkSetChannels(true);
          break;
        case "bulk-disable":
          requestBulkSetChannels(false);
          break;
        case "play-channel":
          if (actionEl.dataset.channel) openPlayer(actionEl.dataset.channel);
          break;
        case "copy-channel": {
          const channel = state.channels.find((c) => c.id === actionEl.dataset.channel);
          if (channel && channel.enabled !== false && state.playlist) {
            copyWithToast(streamUrlFor(state.playlist, channel, channel.effectiveRegion), "Stream URL copied.");
          }
          break;
        }
        case "player-retry":
          startPlayback();
          break;
        case "copy-player-url":
          if (state.player) copyWithToast(state.player.streamUrl, "Stream URL copied.");
          break;
        case "logout":
          logout();
          break;
        case "reload-app":
          window.location.reload();
          break;
        default:
          break;
      }
    });

    document.addEventListener("change", (event) => {
      const target = event.target;
      if (!target) return;
      if (target.classList && target.classList.contains("ch-toggle")) {
        if (target.dataset.channel) setChannelEnabled(target.dataset.channel, !!target.checked);
        return;
      }
      if (!target.id) return;
      if (target.id === "importConfigFile") {
        const file = target.files && target.files[0];
        target.value = "";
        if (file) importConfigFile(file);
        return;
      }
      if (target.id === "outputRegion") {
        state.outputRegion = target.value;
        updateOutputUrlUI();
      } else if (target.id === "groupFilter") {
        state.group = target.value;
        reloadChannels();
      } else if (target.id === "playerRegion") {
        if (state.player) {
          state.player.region = target.value;
          startPlayback();
        }
      }
    });

    document.addEventListener("input", (event) => {
      const target = event.target;
      if (target && target.id === "channelSearch") {
        state.search = target.value;
        scheduleSearchReload();
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (state.modal) {
          event.preventDefault();
          closeModal();
        }
        return;
      }
      if (event.key === "Tab" && state.modal) {
        const modal = $(".modal");
        if (!modal) return;
        const focusables = $$(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          modal,
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      const tag = (event.target && event.target.tagName) || "";
      const editable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (event.target && event.target.isContentEditable);
      if (event.key === "/" && !editable && !state.modal && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const input = $("#channelSearch");
        if (input) {
          event.preventDefault();
          input.focus();
          input.select();
        }
      }
    });
  }

  async function logout() {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch (_) {
      /* ignore */
    }
    window.location.href = "/login";
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

/**
 * Official KMB ETA through the Tampermonkey bridge.
 *
 * data.gov.hk gives the arrival times the table already shows, but not the
 * distance of the bus. Only search.kmb.hk's get_ETA does, and that endpoint is
 * reCAPTCHA v3 gated - so the call has to run inside a real KMB page, which is
 * what _PROXY.observe() opens for us (see eta-worker-1/userscript/proxy.user.js).
 *
 * Flow on route3:
 *   1. the user presses the 🚌 button -> enable()
 *   2. every 60s, for each stop that currently shows a bus icon, ask the bridge
 *      for its ETA and write the official time + distance into the extra cell
 *   3. the page's own ETA refresh calls noteUpdate(), which re-syncs shortly
 *      after so the two views never drift far apart
 *
 * Requires: window.Eta7 (script/eta7-config.js) for route/stop/bound metadata,
 * and window._PROXY (userscript, cloudflare+tm mode).
 */
(function (global) {
"use strict";

var FRAME = "https://search.kmb.hk/KMBWebSite/?action=routesearch&route=";
var REFRESH_MS = 60000;
var SYNC_DELAY = 4000;      // wait this long after the site's own ETA refresh
var GAP_MS = 250;           // spacing between get_ETA calls, to stay polite

var handle = null;
var pending = null;
var timer = null;
var syncTimer = null;
var busy = false;

var state = {
    route: "",
    rows: {},               // dom key -> {stopId, seq}
    lastRun: 0
};

function available() {
    return !!(global._PROXY && global._PROXY.observe);
}

/** Open (once) the hidden KMB page the ETA calls run in. */
function ready(route) {
    if (handle) return Promise.resolve(handle);
    if (pending) return pending;
    if (!available()) return Promise.reject(new Error("未偵測到 Tampermonkey 腳本"));
    pending = global._PROXY.observe(FRAME + encodeURIComponent(route || "")).then(
        function (h) { handle = h; pending = null; return h; },
        function (e) { pending = null; throw e; }
    );
    return pending;
}

/** Distance in metres -> "1.23 km", matching what the KMB page prints. */
function distance(dis) {
    if (dis === null || dis === undefined || dis === "" || isNaN(dis)) return "N/A";
    var m = Number(dis);
    return (Math.floor(m / 1000)) + "." + String(Math.round(m / 10) % 100).padStart(2, "0") + " km";
}

/** One get_ETA response item -> a compact line of text. */
function describe(item) {
    var bits = [];
    if (item.t) bits.push(item.t);
    if (item.rmk_tc) bits.push(item.rmk_tc);
    var meta = [];
    meta.push("ol:" + (item.ol === undefined ? "-" : item.ol));
    if (item.ei && item.ei !== "Y") meta.push("ei:" + item.ei);
    if (item.bus_service_type && String(item.bus_service_type) !== "1") meta.push("svc:" + item.bus_service_type);
    if (item.w === "Y") meta.push("♿");
    if (item.wifi === "Y") meta.push("wifi");
    return { main: bits.join(" "), meta: meta.join(" ") };
}

function cellFor(key) {
    return document.getElementById("off_" + key);
}

function render(key, rows, error) {
    var el = cellFor(key);
    if (!el) return;
    if (error) {
        el.innerHTML = `<div class="kmbeta err">${error}</div>`;
        return;
    }
    if (!rows || !rows.length) {
        el.innerHTML = `<div class="kmbeta dim">--</div>`;
        return;
    }
    el.innerHTML = rows.map(function (item) {
        var d = describe(item);
        return `<div class="kmbeta"><b>${d.main}</b>` +
            `<span class="kmbeta-dis">${distance(item.dis)}</span>` +
            `<small class="kmbeta-meta">${d.meta}</small></div>`;
    }).join("");
}

/** Everything get_ETA needs for one stop, or null when unknown. */
function argsFor(entry) {
    if (!entry || !global.Eta7) return null;
    var rec = global.Eta7.kmbRecord(null, null, entry.stopId);
    if (!rec || !rec.bsi) return null;
    return {
        route: state.route,
        bound: rec.bound,
        service_type: rec.service_type,
        bsi_code: rec.bsi,
        seq: rec.seq
    };
}

function fetchOne(entry) {
    var args = argsFor(entry);
    var key = entry.key;
    if (!args) {
        render(key, null, "no bsi");
        return Promise.resolve();
    }
    return ready(state.route).then(function (h) {
        return h.call("kmb.eta", args);
    }).then(function (res) {
        var rows = (res && res.data && res.data.response) || [];
        render(key, rows, rows.length ? null : "無班次");
    }).catch(function (e) {
        render(key, null, String(e && e.message ? e.message : e).slice(0, 40));
    });
}

/** One full pass: only stops that are showing a bus right now. */
function tick() {
    if (busy || !state.route) return Promise.resolve();
    var keys = Object.keys(state.rows);
    if (!keys.length) return Promise.resolve();
    busy = true;
    state.lastRun = Date.now();
    var chain = Promise.resolve();
    keys.forEach(function (key) {
        chain = chain.then(function () {
            return fetchOne(state.rows[key]).then(function () {
                return new Promise(function (r) { setTimeout(r, GAP_MS); });
            });
        });
    });
    return chain.then(function () { busy = false; }, function () { busy = false; });
}

function start() {
    stop();
    timer = setInterval(tick, REFRESH_MS);
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = null;
}

function setButton(on) {
    var btn = document.getElementById("official_eta_btn");
    if (!btn) return;
    btn.classList.toggle("on", !!on);
    btn.title = on ? "官方 ETA 已開啟（每 60 秒）" : "使用九巴官網 ETA（距離）";
}

/**
 * Turn the feature on/off. Enabling fetches immediately so the user sees
 * something without waiting for the first minute.
 * @return {boolean} new state
 */
function toggle() {
    if (!available()) {
        alert("未偵測到 Tampermonkey 腳本（_PROXY），請先安裝 /script.user.js");
        return false;
    }
    if (timer) {
        stop();
        setButton(false);
        return false;
    }
    setButton(true);
    start();
    tick();
    return true;
}

/**
 * Replace the set of stops to poll. Called from apply_eta() with the rows that
 * currently show a bus icon; stops that lost their bus are cleared.
 */
function setRows(route, rows) {
    if (route) state.route = route;
    var next = {};
    (rows || []).forEach(function (row) {
        if (!row || !row.stopId) return;
        next[row.key] = {key: row.key, stopId: row.stopId, seq: row.seq};
    });
    Object.keys(state.rows).forEach(function (key) {
        if (next[key]) return;
        var el = cellFor(key);
        if (el) el.innerHTML = "";     // the bus icon is gone, drop our line too
    });
    state.rows = next;
}

/** The site refreshed its own ETA list: re-sync official data, debounced. */
function noteUpdate() {
    if (!timer) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
        syncTimer = null;
        tick();
    }, SYNC_DELAY);
}

global.Eta7Tm = {
    available: available,
    ready: ready,
    toggle: toggle,
    setRows: setRows,
    noteUpdate: noteUpdate,
    isOn: function () { return !!timer; },
    refresh: tick,
    lastRun: function () { return state.lastRun; }
};
})(window);

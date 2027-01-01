/**
 * eta7 runtime config: which mode the site is running in, and the KMB metadata
 * the worker can add on top of the eta6 static dataset.
 *
 * Three modes, detected at runtime - no build step, no separate HTML:
 *   standalone      eta6 static (GitHub raw) + data.gov.hk ETA, exactly as before
 *   cloudflare      + worker (https://eta7.cwong16400.workers.dev), needs an api key
 *   cloudflare+tm   + Tampermonkey bridge, which is the only place the KMB and
 *                   Citybus ETA endpoints can be called (both are reCAPTCHA-gated)
 *
 * The worker never replaces eta6 static - it only adds what eta6 does not carry:
 * KMB's official stop names (元朗（西）總站 (YL941)), the KMB stop code and the
 * bsi code (YU03-T-1000-0) that the ETA token is built from.
 */
(function (global) {
"use strict";

var WORKER = "https://eta7.cwong16400.workers.dev";
var KEY_STORE = "eta7.apiKey";
var META_PREFIX = "eta7.kmbmeta.";
var META_TTL = 86400000;          // a day; the worker caches the same data anyway
var PROBE_TIMEOUT = 1500;         // how long to wait for the userscript to show up

var state = {
    key: null,
    mode: "standalone",
    routes: {},                   // route -> worker payload
    pending: {},                  // route -> Promise
    index: {},                    // normalised stop name -> official KMB record
    byId: {}                      // eta6 stop id -> official KMB record (after bindStops)
};

/* ------------------------------------------------------------------ utils */

function store(op, key, value) {
    try {
        if (op === "get") return localStorage.getItem(key);
        if (op === "set") localStorage.setItem(key, value);
        if (op === "del") localStorage.removeItem(key);
    } catch (e) {}
    return null;
}

function cacheGet(route) {
    var raw = store("get", META_PREFIX + route);
    if (!raw) return null;
    try {
        var hit = JSON.parse(raw);
        if (Date.now() - hit.ts > META_TTL) return null;
        return hit.data;
    } catch (e) {
        return null;
    }
}

function cachePut(route, data) {
    store("set", META_PREFIX + route, JSON.stringify({ts: Date.now(), data: data}));
}

/** Full-width brackets/spaces and case all collapse to one lookup key. */
function normKey(name) {
    return String(name || "")
        .replace(/[（）]/g, function (c) { return c === "（" ? "(" : ")"; })
        .replace(/\s+/g, "")
        .toLowerCase();
}

/** "元朗（西）總站 (YL941)" -> {base:"元朗（西）總站", code:"YL941"} */
function splitOfficial(name) {
    var text = String(name || "");
    var m = text.match(/\s*[（(]([A-Za-z0-9]{2,10})[)）]\s*$/);
    if (!m) return {base: text.trim(), code: ""};
    return {base: text.slice(0, m.index).trim(), code: m[1].toUpperCase()};
}

/* ------------------------------------------------------------------- mode */

function apiKey() {
    if (state.key === null) state.key = store("get", KEY_STORE) || "";
    return state.key;
}

function setApiKey(key) {
    state.key = String(key || "").trim();
    store("set", KEY_STORE, state.key);
    return state.key;
}

function hasKey() {
    return !!apiKey();
}

/** GET a worker path with the api key attached; rejects on any non-2xx. */
function api(path) {
    var key = apiKey();
    if (!key) return Promise.reject(new Error("eta7: no api key"));
    return fetch(WORKER + path, {headers: {"X-Api-Key": key}}).then(function (r) {
        if (!r.ok) throw new Error("worker " + path + " -> " + r.status);
        return r.json();
    });
}

function waitForProxy(timeout) {
    return new Promise(function (resolve) {
        var started = Date.now();
        (function tick() {
            if (global._PROXY && global._PROXY.observe) return resolve(true);
            if (Date.now() - started > timeout) return resolve(false);
            setTimeout(tick, 100);
        })();
    });
}

/**
 * Work out what is available right now. A key alone is not enough - the worker
 * may be down - so it is probed. Resolves {mode, cloudflare, tampermonkey}.
 */
function detect() {
    var out = {mode: "standalone", cloudflare: false, cloudflare_error: null, tampermonkey: false};
    var jobs = [waitForProxy(PROBE_TIMEOUT).then(function (ok) { out.tampermonkey = ok; })];
    if (hasKey()) {
        jobs.push(api("/me").then(function () {
            out.cloudflare = true;
        }).catch(function (e) {
            out.cloudflare_error = String(e.message || e);
        }));
    }
    return Promise.all(jobs).then(function () {
        out.mode = out.cloudflare ? (out.tampermonkey ? "cloudflare+tm" : "cloudflare") : "standalone";
        state.mode = out.mode;
        try {
            global.dispatchEvent(new CustomEvent("eta7:mode", {detail: out}));
        } catch (e) {}
        return out;
    });
}

/* -------------------------------------------------------------- KMB names */

/**
 * Register one worker /routes/kmb payload so names can be looked up by name.
 * Worker stops are per bound+service_type, in seq order.
 */
function toRecord(s, bound, serviceType) {
    var split = splitOfficial(s.name_tc);
    return {
        official_tc: s.name_tc || "",
        official_sc: s.name_sc || "",
        official_en: s.name_en || "",
        base_tc: split.base,
        code: split.code,          // YL941
        bsi: s.bsi_code || "",     // YU03-T-1000-0
        seq: s.seq,
        fare: s.fare,
        bound: bound,
        service_type: serviceType
    };
}

function indexRoute(payload) {
    ((payload && payload.bounds) || []).forEach(function (bound) {
        (bound.stops || []).forEach(function (s) {
            var rec = toRecord(s, bound.bound, bound.service_type);
            [rec.base_tc, rec.official_en].forEach(function (name) {
                var key = normKey(name);
                if (key && !state.index[key]) state.index[key] = rec;
            });
        });
    });
}

/**
 * Align an eta6 stop list with the worker's same-direction stop list.
 *
 * Names do not always agree (eta6 keeps TD names, KMB publishes its own:
 * 大欖隧道巴士轉乘站 vs 大欖隧道轉車站 (YL791)), so the authoritative mapping is
 * position: same direction and service type, same number of stops. Once bound,
 * every id resolves by id and the name fallback is no longer needed.
 * @param {string} route - route number
 * @param {string} dir - "O"/"I" or "1"/"2", as eta6 stores it
 * @param {string|number} serviceType - eta6 service type
 * @param {string[]} ids - eta6 stop ids, in running order
 * @return {number} how many ids were bound
 */
function bindStops(route, dir, serviceType, ids) {
    var payload = state.routes[String(route || "").toUpperCase()];
    if (!payload || !ids || !ids.length) return 0;
    var inbound = dir === "I" || dir === "2" || dir === 2;
    var boundId = inbound ? "2" : "1";
    var same = (payload.bounds || []).filter(function (b) { return b.bound === boundId; });
    var pick = function (list) { return list.length === 1 ? list[0].stops : null; };
    // same length is the real discriminator: eta6 variants follow the TD service
    // types, which do not always line up with KMB's own numbering (968 I2 is
    // KMB service type 1, 18 stops, not type 2)
    var list = pick(same.filter(function (b) {
        return String(b.service_type) === String(serviceType) && b.stops.length === ids.length;
    })) || pick(same.filter(function (b) {
        return b.stops.length === ids.length;
    }));
    if (!list) return 0;
    var bound = 0;
    ids.forEach(function (id, i) {
        if (!id || !list[i]) return;
        state.byId[id] = toRecord(list[i], boundId, serviceType);
        bound++;
    });
    return bound;
}

/**
 * Worker metadata for one KMB route (bounds, official names, bsi codes).
 * Never rejects: on failure the route simply keeps the eta6 names.
 * @param {string} route - route number, e.g. "968"
 * @return {Promise<Object>} {route, bounds:[]}
 */
function kmbMeta(route) {
    var key = String(route || "").toUpperCase();
    if (!key) return Promise.resolve({route: "", bounds: []});
    if (state.routes[key]) return Promise.resolve(state.routes[key]);
    if (state.pending[key]) return state.pending[key];

    var cached = cacheGet(key);
    if (cached) {
        state.routes[key] = cached;
        indexRoute(cached);
        return Promise.resolve(cached);
    }
    if (!hasKey()) {
        var empty = {route: key, bounds: []};
        state.routes[key] = empty;
        return Promise.resolve(empty);
    }

    state.pending[key] = api("/routes/kmb/" + encodeURIComponent(key)).then(function (data) {
        state.routes[key] = data;
        cachePut(key, data);
        indexRoute(data);
        return data;
    }).catch(function () {
        var blank = {route: key, bounds: []};
        state.routes[key] = blank;
        return blank;
    }).then(function (out) {
        delete state.pending[key];
        return out;
    });
    return state.pending[key];
}

/**
 * Official KMB record for a stop. An id bound by bindStops() wins; otherwise
 * fall back to matching the Chinese or English name.
 */
function kmbRecord(nameTc, nameEn, id) {
    if (id && state.byId[id]) return state.byId[id];
    return state.index[normKey(nameTc)] || state.index[normKey(nameEn)] || null;
}

/** "官方名稱" on/off; only ever applies when official data has been loaded. */
function useOfficialName() {
    return store("get", "kmbOfficialName") !== "false";
}

/**
 * Stop name for display, following the 九巴站名 setting.
 * @param {Object} rec - anything with name_tc/name_en, or {name:{zh,en}}
 * @param {string} lang - "tc" / "zh" / "en"
 * @return {string}
 */
function displayName(rec, lang, id) {
    if (!rec) return "";
    var zh = rec.name_tc || (rec.name && (rec.name.zh || rec.name.tc)) || "";
    var en = rec.name_en || (rec.name && rec.name.en) || "";
    if (useOfficialName()) {
        var hit = kmbRecord(zh, en, id);
        if (hit) return (lang === "en" ? hit.official_en : hit.official_tc) || hit.official_tc;
    }
    return lang === "en" ? en : zh;
}

/**
 * Stop id text for the 站位編號 setting.
 * @param {Object} rec - as displayName
 * @param {string} mode - "company" | "code" | "kmb"
 * @param {string} fallback - id used when the record carries nothing
 * @return {Object} {text, code, bsi}
 */
function stopIds(rec, mode, fallback, id) {
    var zh = rec ? (rec.name_tc || (rec.name && rec.name.zh) || "") : "";
    var en = rec ? (rec.name_en || (rec.name && rec.name.en) || "") : "";
    var hit = kmbRecord(zh, en, id);
    var out = {code: (hit && hit.code) || "", bsi: (hit && hit.bsi) || "", text: ""};
    if (mode === "kmb") {
        out.text = [out.code, out.bsi].filter(Boolean).join(" / ");
    } else if (mode === "code") {
        out.text = (rec && rec.code) || fallback || "";
    } else {
        out.text = fallback || "";
    }
    return out;
}

/** True when the KMB metadata says this route is a KMB one at all. */
function isKmbRoute(route) {
    var rec = state.routes[String(route || "").toUpperCase()];
    return !!(rec && rec.bounds && rec.bounds.length);
}

/**
 * Re-index every route already cached on this device, so pages without a route
 * in context (home bookmarks, stop pages) can still show official names for
 * routes visited before. No network.
 */
function warmIndex() {
    try {
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k && k.indexOf(META_PREFIX) === 0) keys.push(k.slice(META_PREFIX.length));
        }
        keys.forEach(function (route) {
            var data = cacheGet(route);
            if (data) indexRoute(data);
        });
    } catch (e) {}
}

warmIndex();

global.Eta7 = {
    WORKER: WORKER,
    apiKey: apiKey,
    setApiKey: setApiKey,
    hasKey: hasKey,
    api: api,
    detect: detect,
    mode: function () { return state.mode; },
    kmbMeta: kmbMeta,
    kmbRecord: kmbRecord,
    bindStops: bindStops,
    isKmbRoute: isKmbRoute,
    displayName: displayName,
    stopIds: stopIds,
    useOfficialName: useOfficialName
};
})(window);

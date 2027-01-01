/**
 * bus-position.js - relative position of a bus along its route.
 *
 * Hong Kong ETA feeds publish *times*, not positions: a row tells us how long
 * until a bus reaches a stop, and there is no bus id. The position therefore
 * has to be derived, and this module supports the two derivations the page can
 * use:
 *
 *   Mode A ("eta") - estimate from the ETA timestamps. For the leg the bus is
 *                    currently driving, `remaining` is the published time to
 *                    the next stop and `legDuration` is the modelled travel
 *                    time of that leg:
 *                        progress = 1 - remaining / legDuration
 *                    Leg durations are learned from locally stored
 *                    observations (company estimate vs. arrival observed while
 *                    the page was open) and fall back to a distance/speed
 *                    model, so the estimate improves with use.
 *
 *   Mode B ("api") - the distance to a stop comes from an external provider
 *                    through a pluggable adapter (BusPosition.registerAdapter).
 *                    The module only asks for the two stops around the bus: the
 *                    stop it is driving to and the stop it has just left, which
 *                    is enough to resolve both the leg and the side of it the
 *                    bus is on.
 *
 * Every bus seen in an ETA snapshot is also persisted in localStorage, one
 * record ("trip") per bus and one row per stop, holding the last company
 * estimate and the arrival that was actually observed. bus-position.md
 * documents the schema and the adapter contract.
 */
(function (global) {
"use strict";

var VERSION = "1.0.0";
var STORE_PREFIX = "buspos.v1|";
var WAYPOINT_BASE = "https://hkbus.github.io/route-waypoints/";

var DEFAULTS = {
	prefix: STORE_PREFIX,
	maxTripsPerRoute: 80,                        // stored bus records per route variant
	tripTtlMs: 6 * 60 * 60 * 1000,
	tripMergeWindowMs: 15 * 60 * 1000,           // a bus last seen longer ago is a different trip
	etaMatchToleranceMs: 90 * 1000,              // same bus when an ETA moved less than this
	maxLegSamples: 40,
	assumedSpeedMps: 5.0,                        // 18 km/h: HK urban bus average, stops included
	minLegSeconds: 20,
	maxLegSeconds: 15 * 60,
	arrivalGraceMs: 20 * 1000,
	adapterTimeoutMs: 4000
};

/* ---------------------------------------------------------------- helpers */

function clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }
function clamp01(v){ return clamp(v, 0, 1); }
function round(v, digits){
	var f = Math.pow(10, digits || 0);
	return Math.round(v * f) / f;
}
function median(values){
	if(!values || !values.length) return null;
	var a = values.slice().sort(function (x, y){ return x - y; });
	var mid = a.length >> 1;
	return (a.length % 2) ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}
function dayOf(ts){
	var d = new Date(ts);
	var p = function (n){ return (n < 10 ? "0" : "") + n; };
	return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}
function isPoint(p){
	if(!p || p.lat == null || p.lng == null || p.lat === "" || p.lng === "") return false;
	if(!isFinite(p.lat) || !isFinite(p.lng)) return false;
	// `isFinite(null)` is true, so a missing coordinate would otherwise pass as
	// a vertex at (0, 0) and drag the poly-line across the globe
	return !(+p.lat === 0 && +p.lng === 0);
}

/**
 * Replace unknown stop coordinates by a known neighbour, so a route with a few
 * unresolvable stop ids still yields a usable poly-line and stop projection.
 */
function fillStopCoords(coords){
	var out = (coords || []).slice();
	var lastKnown = null;

	for(var i = 0; i < out.length; i++){
		if(isPoint(out[i])) lastKnown = {lat: +out[i].lat, lng: +out[i].lng};
		else if(lastKnown) out[i] = {lat: lastKnown.lat, lng: lastKnown.lng};
	}
	lastKnown = null;
	for(var j = out.length - 1; j >= 0; j--){
		if(isPoint(out[j])) lastKnown = out[j];
		else if(lastKnown) out[j] = {lat: +lastKnown.lat, lng: +lastKnown.lng};
	}
	return out;
}

var EARTH_R = 6371008.8;
/** Great-circle distance in metres between two {lat,lng} points. */
function haversine(a, b){
	if(!a || !b) return 0;
	var rad = Math.PI / 180;
	var dLat = (b.lat - a.lat) * rad;
	var dLng = (b.lng - a.lng) * rad;
	var s = Math.sin(dLat / 2) * Math.sin(dLat / 2)
		+ Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
	return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Local planar projection around a reference point, used for segment maths. */
function planar(lat, lng, lat0, lng0){
	return {
		x: (lng - lng0) * 111320 * Math.cos(lat0 * Math.PI / 180),
		y: (lat - lat0) * 110540
	};
}

/* ------------------------------------------------- local storage ("database") */

/**
 * Thin localStorage layer with an in-memory mirror.
 *
 * Tables (all keys share the configured prefix):
 *   trip|<variant>|<day>|<id>  one bus record
 *   leg|<variant>|<legIndex>   leg travel-time samples
 *
 * The mirror keeps the module usable when localStorage is blocked (private
 * mode, quota) - writes simply stay in memory for the lifetime of the page.
 */
function BusPositionStore(options){
	var cfg = DEFAULTS;
	options = options || {};
	this.prefix = options.prefix || cfg.prefix;
	this.maxTripsPerRoute = options.maxTripsPerRoute || cfg.maxTripsPerRoute;
	this.tripTtlMs = options.tripTtlMs || cfg.tripTtlMs;
	this.tripMergeWindowMs = options.tripMergeWindowMs || cfg.tripMergeWindowMs;
	this.etaMatchToleranceMs = options.etaMatchToleranceMs || cfg.etaMatchToleranceMs;
	this.maxLegSamples = options.maxLegSamples || cfg.maxLegSamples;

	this.memory = {};
	this.cache = {};
	this.available = this._probe();
}

BusPositionStore.prototype._probe = function(){
	try{
		global.localStorage.setItem(this.prefix + "probe", "1");
		global.localStorage.removeItem(this.prefix + "probe");
		return true;
	}catch(e){
		return false;
	}
};

BusPositionStore.prototype._get = function(key){
	var raw = this.memory[key];
	if(raw == null){
		if(!this.available) return null;
		try{ raw = global.localStorage.getItem(this.prefix + key); }catch(e){ raw = null; }
		if(raw == null) return null;
	}
	try{ return JSON.parse(raw); }catch(e){ return null; }
};

BusPositionStore.prototype._set = function(key, value){
	var raw;
	try{ raw = JSON.stringify(value); }catch(e){ return false; }
	this.memory[key] = raw;
	if(!this.available) return true;
	try{
		global.localStorage.setItem(this.prefix + key, raw);
		return true;
	}catch(e){
		this.available = false;                 // quota exceeded: keep the mirror only
		return false;
	}
};

BusPositionStore.prototype._del = function(key){
	delete this.memory[key];
	try{ global.localStorage.removeItem(this.prefix + key); }catch(e){}
};

/** Stored keys of one table, without the prefix. */
BusPositionStore.prototype._keys = function(table){
	var pre = this.prefix + table + "|";
	var out = [];
	try{
		for(var i = 0; i < global.localStorage.length; i++){
			var k = global.localStorage.key(i);
			if(k && k.indexOf(pre) === 0) out.push(k.slice(this.prefix.length));
		}
	}catch(e){}
	Object.keys(this.memory).forEach(function (k){
		if(k.indexOf(table + "|") === 0 && out.indexOf(k) < 0) out.push(k);
	});
	return out;
};

/** Stored bus records of one route variant and day, cached per page. */
BusPositionStore.prototype.listTrips = function(routeKey, day){
	var cached = this.cache[routeKey];
	if(cached && cached.day === day) return cached.trips;

	var pre = "trip|" + routeKey + "|";
	var trips = [];
	this._keys("trip").forEach(function (k){
		if(k.indexOf(pre) !== 0) return;
		var t = this._get(k);
		if(!t || t.day !== day) return;
		trips.push(t);
	}, this);

	this.cache[routeKey] = {day: day, trips: trips};
	return trips;
};

/**
 * Closest stored bus of the same variant/day, matched on ETA continuity.
 *
 * The feed has no bus id, so a bus is recognised by the ETAs it already
 * published: when a stored observation of the same stop moved by less than
 * `etaMatchToleranceMs`, it is the same physical bus. The track with most
 * matching stops wins, and one trip can only be claimed once per poll.
 * @param {string} routeKey - route variant key
 * @param {string} day - "YYYY-MM-DD"
 * @param {object} etas - `{stopIndex: timestamp}` of the bus in this poll
 * @param {number} now - reference time
 * @param {object} [claimed] - trip ids already used in this poll
 * @return {object|null} stored trip
 */
BusPositionStore.prototype.matchTrip = function(routeKey, day, etas, now, claimed){
	var trips = this.listTrips(routeKey, day);
	var tol = this.etaMatchToleranceMs;
	var best = null, bestScore = 0, bestSeen = Infinity;
	var keys = Object.keys(etas || {});
	var weak = [];                               // candidates without any ETA overlap
	var newMinSeq = Infinity;

	keys.forEach(function (k){ newMinSeq = Math.min(newMinSeq, parseInt(k, 10) + 1); });

	for(var i = 0; i < trips.length; i++){
		var t = trips[i];
		if(claimed && claimed[t.id]) continue;
		if(now - (t.lastSeen || 0) > this.tripMergeWindowMs) continue;

		var score = 0;
		for(var k = 0; k < keys.length; k++){
			var rec = t.stops[String(parseInt(keys[k], 10) + 1)];
			if(!rec || !rec.eta) continue;
			if(Math.abs(rec.eta - etas[keys[k]]) <= tol) score++;
		}

		if(score){
			if(score > bestScore || (score === bestScore && (t.lastSeen || 0) < bestSeen)){
				best = t;
				bestScore = score;
				bestSeen = t.lastSeen || 0;
			}
			continue;
		}

		// no shared stop any more (usually a bus close to the destination):
		// accept the closest stored bus whose last known stop is not ahead of
		// the stop this track is now driving to
		var maxSeq = 0;
		Object.keys(t.stops).forEach(function (s){ maxSeq = Math.max(maxSeq, parseInt(s, 10)); });
		if(maxSeq && maxSeq <= newMinSeq) weak.push({trip: t, maxSeq: maxSeq, lastSeen: t.lastSeen || 0});
	}

	if(best) return best;
	if(!weak.length) return null;

	weak.sort(function (a, b){ return (b.maxSeq - a.maxSeq) || (a.lastSeen - b.lastSeen); });
	return weak[0].trip;
};

BusPositionStore.prototype.createTrip = function(ctx, day, anchor, now){
	var id = ctx.key + "|" + day + "|" + now + "|" + Math.random().toString(36).slice(2, 7);
	var trip = {
		id: id,
		routeKey: ctx.key,
		day: day,
		co: ctx.co,
		route: ctx.route,
		bound: ctx.bound,
		serviceType: ctx.serviceType,
		anchor: anchor,
		firstSeen: now,
		lastSeen: now,
		stops: {}
	};
	var cached = this.cache[ctx.key];
	if(cached && cached.day === day) cached.trips.push(trip);
	return trip;
};

/** Remember the latest company estimate for one stop of a bus. */
BusPositionStore.prototype.touchStop = function(trip, seq, etaTs, now){
	var rec = trip.stops[seq] || (trip.stops[seq] = {eta: 0, seen: 0, gone: null});
	if(etaTs >= (rec.eta || 0)) rec.eta = etaTs;
	rec.seen = now;
	trip.lastSeen = now;
	return rec;
};

BusPositionStore.prototype.saveTrip = function(trip){
	this._set("trip|" + trip.id, trip);
	var cached = this.cache[trip.routeKey];
	if(cached && cached.day === trip.day){
		var found = cached.trips.filter(function (t){ return t.id === trip.id; })[0];
		if(found && found !== trip) found = Object.assign(found, trip);
		else if(!found) cached.trips.push(trip);
	}
	return trip;
};

/** Drop expired and surplus bus records of one route variant. */
BusPositionStore.prototype.pruneTrips = function(routeKey, day, now){
	var trips = this.listTrips(routeKey, day);
	var self = this;

	trips.sort(function (a, b){ return (a.lastSeen || 0) - (b.lastSeen || 0); });

	var kept = [];
	trips.forEach(function (t){
		var expired = now - (t.lastSeen || 0) > self.tripTtlMs;
		if(expired) self._del("trip|" + t.id);
		else kept.push(t);
	});
	while(kept.length > this.maxTripsPerRoute){
		var old = kept.shift();
		this._del("trip|" + old.id);
	}
	this.cache[routeKey] = {day: day, trips: kept};
	return kept.length;
};

BusPositionStore.prototype.legSamples = function(routeKey, legIndex){
	var rec = this._get("leg|" + routeKey + "|" + legIndex);
	return (rec && rec.samples) || [];
};

BusPositionStore.prototype.addLegSample = function(routeKey, legIndex, seconds){
	if(!isFinite(seconds) || seconds <= 0) return;
	var rec = this._get("leg|" + routeKey + "|" + legIndex) || {samples: []};
	rec.samples.push(Math.round(seconds));
	while(rec.samples.length > this.maxLegSamples) rec.samples.shift();
	this._set("leg|" + routeKey + "|" + legIndex, rec);
};

BusPositionStore.prototype.legMedian = function(routeKey, legIndex){
	var samples = this.legSamples(routeKey, legIndex);
	return samples.length ? median(samples) : null;
};

/* ------------------------------------------------------------- route geometry */

/**
 * Poly-line of the route plus the arc length (metres from the first vertex) of
 * every stop, so a leg fraction can be turned into a route fraction and a
 * latitude/longitude.
 */
function RouteGeometry(){
	this.points = [];
	this.arcs = [];
	this.length = 0;
	this.stopArc = [];
	this.source = "none";
}

RouteGeometry.prototype.setPoints = function(points){
	this.points = [];
	this.arcs = [];
	var total = 0, last = null;

	for(var i = 0; i < points.length; i++){
		var p = points[i];
		if(!isPoint(p)) continue;
		if(last){
			var d = haversine(last, p);
			if(d < 0.5) continue;               // duplicated vertex
			total += d;
		}
		this.points.push({lat: p.lat, lng: p.lng});
		this.arcs.push(total);
		last = p;
	}
	this.length = total;
	return this;
};

RouteGeometry.prototype._segment = function(lat, lng){
	/* Project onto the closest segment; returns arc length + offset. */
	var best = {arc: 0, dist: Infinity};
	var plat = isFinite(lat) ? lat : 0, plng = isFinite(lng) ? lng : 0;

	for(var i = 1; i < this.points.length; i++){
		var a = this.points[i - 1], b = this.points[i];
		var pa = planar(a.lat, a.lng, plat, plng);
		var pb = planar(b.lat, b.lng, plat, plng);
		var dx = pb.x - pa.x, dy = pb.y - pa.y;
		var len2 = dx * dx + dy * dy;
		var t = len2 > 0 ? clamp(-(pa.x * dx + pa.y * dy) / len2, 0, 1) : 0;
		var qx = pa.x + dx * t, qy = pa.y + dy * t;
		var dist = Math.sqrt(qx * qx + qy * qy);
		if(dist < best.dist){
			best.dist = dist;
			best.arc = this.arcs[i - 1] + (this.arcs[i] - this.arcs[i - 1]) * t;
		}
	}
	return best;
};

RouteGeometry.prototype.projectStops = function(stopCoords){
	var out = [], prev = -1;

	for(var i = 0; i < stopCoords.length; i++){
		var c = stopCoords[i];
		var arc = prev;
		if(isPoint(c) && this.points.length){
			arc = this._segment(c.lat, c.lng).arc;
			// the stop order defines the driving order: never let a sloppy
			// projection move a stop behind the previous one
			if(prev >= 0 && arc < prev) arc = prev;
		}
		if(arc < 0) arc = 0;
		out.push(arc);
		prev = arc;
	}
	this.stopArc = out;
	return out;
};

/** Point at a given arc length, linearly interpolated inside the poly-line. */
RouteGeometry.prototype.at = function(arc){
	if(!this.points.length) return null;
	if(this.points.length === 1) return {lat: this.points[0].lat, lng: this.points[0].lng};

	arc = clamp(arc, 0, this.length);
	var lo = 0, hi = this.arcs.length - 1;
	while(lo < hi){
		var mid = (lo + hi) >> 1;
		if(this.arcs[mid] < arc) lo = mid + 1;
		else hi = mid;
	}
	var i = Math.max(1, lo);
	var a = this.points[i - 1], b = this.points[i];
	var span = this.arcs[i] - this.arcs[i - 1];
	var t = span > 0 ? (arc - this.arcs[i - 1]) / span : 0;
	return {lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t};
};

/** Route geometry from the TD waypoint file used by the route map. */
RouteGeometry.fromWaypoints = function(gtfsId, dir, baseUrl){
	if(!gtfsId) return Promise.reject(new Error("no gtfsId"));
	var url = (baseUrl || WAYPOINT_BASE) + gtfsId + "-" + dir + ".json";

	return fetch(url).then(function (r){
		if(!r.ok) throw new Error(url + " -> " + r.status);
		return r.json();
	}).then(function (fc){
		var geometry = fc && fc.features && fc.features[0] && fc.features[0].geometry;
		var coords = geometry && geometry.coordinates;
		if(!coords || !coords.length) throw new Error("waypoint file has no geometry");

		var points = [];
		var add = function (c){
			if(!c || c.length < 2) return;
			points.push({lat: c[1], lng: c[0]});
		};
		if(typeof coords[0][0] === "number"){
			coords.forEach(add);                 // LineString
		}else{
			coords.forEach(function (line){ line.forEach(add); });   // MultiLineString
		}
		var g = new RouteGeometry().setPoints(points);
		if(!g.points.length) throw new Error("waypoint file has no usable vertex");
		g.source = "waypoints";
		return g;
	});
};

/** Fallback geometry: straight lines through the stops. */
RouteGeometry.fromStops = function(stopCoords){
	var g = new RouteGeometry().setPoints(stopCoords || []);
	g.source = "stops";
	return g;
};

/* ------------------------------------------------------- ETA snapshot helpers */

/**
 * Turn the `RawETA` list used by route3 into a plain snapshot:
 *   [{seq, stop, rows:[{ts, co, departed, remark}]}]
 * @param {Array<object>} list - result of ETAList.byroute()
 * @return {Array<object>} one entry per stop
 */
function snapshotOfETA(list){
	var bySeq = {}, out = [];

	(list || []).forEach(function (entry){
		var seq = parseInt(entry && entry.seq, 10);
		if(!(seq > 0)) return;
		var rows = (entry.data && entry.data()) || [];
		if(!rows.length) return;

		var rec = bySeq[seq];
		if(!rec){
			rec = bySeq[seq] = {seq: seq, stop: entry.stop || null, rows: []};
			out.push(rec);
		}
		rows.forEach(function (r){
			if(!r || !r.eta_timestamp) return;
			rec.rows.push({
				ts: r.eta_timestamp,
				co: r.co || "",
				departed: r.departed == null ? null : r.departed,
				remark: r.rmk_tc || ""
			});
		});
	});

	return out.sort(function (a, b){ return a.seq - b.seq; });
}

/** Per-stop, ascending, de-duplicated ETA observations (`{ts, co}`). */
function stopsFromSnapshot(snapshot, nStops){
	var per = [];
	for(var i = 0; i < nStops; i++) per.push([]);

	(snapshot || []).forEach(function (row){
		var idx = parseInt(row.seq, 10) - 1;
		if(!(idx >= 0 && idx < nStops)) return;
		var list = per[idx];
		(row.rows || []).forEach(function (r){
			var ts = typeof r === "number" ? r : (r && r.ts);
			if(!ts || !isFinite(ts)) return;
			var seen = false;
			for(var k = 0; k < list.length; k++){
				if(list[k].ts === ts){ seen = true; break; }
			}
			if(seen) return;
			list.push({ts: ts, co: (r && r.co) || ""});
		});
		list.sort(function (a, b){ return a.ts - b.ts; });
	});
	return per;
}

/**
 * Group the ETAs of every stop into buses.
 *
 * The feed carries no bus id, and a stop only publishes its next few arrivals
 * (KMB and CTB both truncate the list at three), so a bus does not keep its
 * place in the list from one stop to the next: one that is already between stop
 * i and i+1 is missing from stop i's list altogether, and one that just arrived
 * at stop i is missing from i+1's. Aligning the lists by index therefore
 * splices together rows of different buses - with three rows at every stop it
 * produced three "buses" that each carried the first stop's ETA, which is why
 * every marker was drawn at the origin.
 *
 * A bus is matched on *time* instead: its ETA at the next stop has to be about
 * one leg duration later than its ETA at the stop it is coming from. A row
 * without such a predecessor belongs to a bus that is already past that stop,
 * so it starts a track of its own. A track without a successor is not dropped:
 * the bus is between two stops (and may have no ETA published for the next one
 * at all, on an express leg), so it simply keeps its last ETA until that is in
 * the past.
 *
 * The company of each row is kept per stop, because a joint KMB+CTB route
 * publishes both operators' buses in the same list and the map has to draw the
 * matching operator icon for each of them.
 * @param {Array<Array<{ts:number,co:string}>>} perStop - ascending per stop
 * @param {Array<{seconds:number,source:string}>} legs - leg durations used as the prior
 * @param {number} nStops - number of stops of the variant
 * @param {number} now - reference time: a track whose last ETA is in the past is gone
 * @return {Array<object>} tracks, each `{eta:{stopIndex:ts}, co:{stopIndex:company}, lastStop}`
 */
function buildTracks(perStop, legs, nStops, now){
	var tracks = [];
	// window around the expected travel time of the gap between the two stops
	var LO = 0.35, HI = 4;

	/** Travel time of the stops between two indices, in ms. */
	function expectedMs(from, to){
		var total = 0;
		for(var i = from; i < to; i++) total += ((legs[i] ? legs[i].seconds : 90)) * 1000;
		return total > 0 ? total : 90000;
	}

	for(var si = 0; si < perStop.length && si < nStops; si++){
		var etas = perStop[si];
		if(!etas.length) continue;                 // no data for this stop: keep state

		// buses known at an earlier stop, ordered by their ETA there; the
		// assignment is kept monotonic, so a later row never takes an earlier bus
		var prev = tracks.filter(function (t){ return t.lastStop != null; })
			.sort(function (a, b){ return a.eta[a.lastStop] - b.eta[b.lastStop]; });
		var used = [];
		var minK = 0;
		var next = [];

		for(var j = 0; j < etas.length; j++){
			var row = etas[j];
			var match = null, bestMiss = Infinity, bestK = -1;

			// best of the plausible predecessors: the gap closest to one leg,
			// so the bus that has already dropped out of the previous list is
			// not mistaken for the one right behind it
			for(var k = minK; k < prev.length; k++){
				if(used[k]) continue;
				var t = prev[k];
				var want = expectedMs(t.lastStop, si);
				var diff = row.ts - t.eta[t.lastStop];
				if(diff < want * LO || diff > want * HI) continue;
				var miss = Math.abs(diff - want);
				if(miss < bestMiss){ bestMiss = miss; match = t; bestK = k; }
			}
			if(match){
				used[bestK] = true;
				minK = bestK;
			}else{
				match = {eta: {}, co: {}};
			}

			match.eta[si] = row.ts;
			match.co[si] = row.co;
			match.lastStop = si;
			next.push(match);
		}

		// keep the buses that are still on the road although this stop does not
		// list them any more (they left its predecessor and are on their way)
		prev.forEach(function (t, k){
			if(used[k]) return;
			if(t.eta[t.lastStop] > now) next.push(t);
		});

		tracks = next;
	}

	return tracks;
}

/** Index of the first stop of a track whose ETA is still in the future. */
function firstFutureStop(track, nStops, now){
	for(var i = 0; i < nStops; i++){
		var ts = track.eta[i];
		if(ts && ts > now) return i;
	}
	return -1;
}

/* ------------------------------------------------------------ mode B adapters */

var ADAPTERS = {};

/* ---------------------------------------------------------------- BusPosition */

/**
 * @param {object} [options]
 * @param {"eta"|"api"} [options.mode="eta"] - Mode A / Mode B
 * @param {string} [options.adapter] - name of a registered adapter for mode B
 * @param {function} [options.onStep] - optional audit hook, `function(stage, data)`
 */
function BusPosition(options){
	if(!(this instanceof BusPosition)) return new BusPosition(options);
	options = options || {};

	this.version = VERSION;
	this.mode = options.mode === "api" ? "api" : "eta";
	this.adapterName = options.adapter || null;
	this.config = Object.assign({}, DEFAULTS, options);
	this.store = new BusPositionStore(options);
	this.ctx = null;
	this.geometry = null;
	this.last = null;
}

BusPosition.VERSION = VERSION;
BusPosition.DEFAULTS = DEFAULTS;

/** Transform the route3 `ETAList.byroute()` result into an update snapshot. */
BusPosition.snapshot = snapshotOfETA;

/** Register a mode B provider. See bus-position.md for the contract. */
BusPosition.registerAdapter = function (name, adapter){
	if(!name) throw new TypeError("BusPosition.registerAdapter: name required");
	if(!adapter || typeof adapter.locate !== "function"){
		throw new TypeError("BusPosition.registerAdapter: adapter.locate() required");
	}
	ADAPTERS[name] = adapter;
	return adapter;
};

BusPosition.getAdapter = function (name){ return ADAPTERS[name] || null; };

/**
 * Describe the route this instance works on.
 * @param {object} ctx
 * @param {string} ctx.key - route variant key (route3: RT_dt.data.key)
 * @param {string} ctx.co - company signature ("KMB", "CTB", "KMB+CTB" ...)
 * @param {string} ctx.route - route number
 * @param {string} [ctx.bound] - direction of the variant ("I", "O", "OI" ...)
 * @param {number} [ctx.serviceType] - variant ordinal
 * @param {string} [ctx.dir] - single direction letter for the waypoint file
 * @param {string} [ctx.gtfsId] - TD route id, names the waypoint file
 * @param {Array<string>} ctx.stops - stop ids in driving order
 * @param {Array<{lat:number,lng:number}>} ctx.stopCoords - same order as stops
 * @return {object} normalised context
 */
BusPosition.prototype.setRoute = function (ctx){
	if(!ctx || !ctx.stops || !ctx.stops.length){
		throw new TypeError("BusPosition.setRoute: stops required");
	}
	this.ctx = {
		key: ctx.key || [ctx.co || "", ctx.route || "", ctx.bound || "", ctx.serviceType || 1].join("_"),
		co: ctx.co || "",
		route: ctx.route || "",
		bound: ctx.bound || "",
		serviceType: ctx.serviceType == null ? 1 : ctx.serviceType,
		dir: String(ctx.dir || "O").charAt(0),
		gtfsId: ctx.gtfsId || null,
		stops: ctx.stops.slice(),
		stopCoords: (ctx.stopCoords || []).slice()
	};
	this.geometry = null;
	this.last = null;
	return this.ctx;
};

BusPosition.prototype.setMode = function (mode, adapterName){
	this.mode = mode === "api" ? "api" : "eta";
	if(adapterName !== undefined) this.adapterName = adapterName;
	return this.mode;
};

/** Resolve the route geometry once: waypoint file, else straight stop lines. */
BusPosition.prototype.loadGeometry = function (){
	var self = this, ctx = this.ctx;
	if(!ctx) return Promise.reject(new Error("BusPosition: route not set"));
	if(this.geometry) return Promise.resolve(this.geometry);

	var fallback = function (){
		var coords = fillStopCoords(ctx.stopCoords);
		var g = RouteGeometry.fromStops(coords);
		g.projectStops(coords);
		self.geometry = g;
		return g;
	};

	if(!ctx.gtfsId || !ctx.stopCoords.length){
		return Promise.resolve(fallback());
	}

	return RouteGeometry.fromWaypoints(ctx.gtfsId, ctx.dir).then(function (g){
		g.projectStops(fillStopCoords(ctx.stopCoords));
		self.geometry = g;
		return g;
	}).catch(function (error){
		if(global.console && console.log) console.log("BusPosition: waypoints unavailable,", error && error.message);
		return fallback();
	});
};

/* --------------------------------------------------------------- leg durations */

/** Metres between two consecutive stops, or null when unknown. */
BusPosition.prototype._legMetres = function (legIndex){
	var g = this.geometry;
	if(!g || !g.stopArc || g.stopArc.length < legIndex + 2) return null;
	if(!(legIndex >= 0)) return null;
	var d = g.stopArc[legIndex + 1] - g.stopArc[legIndex];
	return d > 0 ? d : null;
};

/**
 * Distance/speed model for a leg: the last-resort duration.
 *
 * Only the minimum is enforced: a leg is as long as its distance takes, and an
 * express leg of 20 km really is an hour at the assumed speed. Capping it at
 * `maxLegSeconds` would shrink the whole route and put every bus on such a leg
 * close to its next stop.
 */
BusPosition.prototype._modelLeg = function (legIndex){
	var d = this._legMetres(legIndex);
	if(d == null) return 90;
	return Math.max(d / this.config.assumedSpeedMps, this.config.minLegSeconds);
};

/** The whole route modelled from the geometry, used as the prior of the tracks. */
BusPosition.prototype._modelLegs = function (){
	var legs = [];
	for(var i = 0; i < this.ctx.stops.length - 1; i++){
		legs.push({seconds: this._modelLeg(i), source: "model"});
	}
	return legs;
};

/** A leg duration is only accepted when it is plausible for its leg length. */
var SNAP_LEG_LO = 0.4, SNAP_LEG_HI = 2.5;

/**
 * Travel-time table of the whole route.
 * Priority per leg: locally observed samples -> ETA differences of this
 * snapshot -> distance/speed model.
 *
 * The snapshot value is a difference between two rows of the same bus, so it is
 * only trusted when it is plausible for the leg: a row matched against the bus
 * in front of it would otherwise shorten the leg, and a route whose legs add up
 * to less than the published remaining time pushes every bus back to the first
 * stop (see _etaOffset).
 */
BusPosition.prototype._legDurations = function (tracks){
	var nStops = this.ctx.stops.length;
	var legs = [];
	if(nStops < 2) return legs;

	// samples from the current snapshot: any bus with an ETA at both stops
	var samples = [];
	for(var k = 0; k < nStops - 1; k++) samples.push([]);
	(tracks || []).forEach(function (t){
		for(var i = 0; i < samples.length; i++){
			var a = t.eta[i], b = t.eta[i + 1];
			if(!a || !b || b <= a) continue;
			samples[i].push((b - a) / 1000);
		}
	});

	for(var i = 0; i < nStops - 1; i++){
		var model = this._modelLeg(i);
		var stored = this.store.legMedian(this.ctx.key, i);
		var snap = samples[i].length ? median(samples[i]) : null;
		if(snap != null && (snap < model * SNAP_LEG_LO || snap > model * SNAP_LEG_HI)) snap = null;

		if(stored != null){
			legs.push({seconds: clamp(stored, this.config.minLegSeconds, this.config.maxLegSeconds), source: "history"});
		}else if(snap != null){
			legs.push({seconds: clamp(snap, this.config.minLegSeconds, this.config.maxLegSeconds), source: "snapshot"});
		}else{
			legs.push({seconds: model, source: "model"});
		}
	}
	return legs;
};

/* ------------------------------------------------------------ persistence */

/**
 * Inferred departure from the origin of a bus: its ETA minus the modelled
 * driving time back to the first stop. This is what identifies a bus across
 * polls, because the feed itself carries no id.
 */
BusPosition.prototype._anchor = function (track, next){
	var eta = track.eta[next];
	if(!(eta > 0)) return null;

	var cum = 0;
	for(var i = 0; i < next; i++){
		var d = this._legMetres(i);
		cum += (d != null ? d / this.config.assumedSpeedMps : 90);
	}
	return eta - cum * 1000;
};

/**
 * Write every tracked bus to localStorage and detect the arrivals that became
 * observable since the previous poll.
 */
BusPosition.prototype._record = function (tracks, perStop, now){
	var self = this, ctx = this.ctx, day = dayOf(now);
	var claimed = {};                            // one stored trip per bus per poll

	tracks.forEach(function (track){
		var next = firstFutureStop(track, ctx.stops.length, now);
		if(next < 0) return;

		var trip = self.store.matchTrip(ctx.key, day, track.eta, now, claimed);
		if(!trip){
			var anchor = self._anchor(track, next);
			if(anchor == null) return;
			trip = self.store.createTrip(ctx, day, anchor, now);
		}
		claimed[trip.id] = true;
		track.tripId = trip.id;                  // stable id while the bus is tracked

		Object.keys(track.eta).forEach(function (key){
			var ts = track.eta[key];
			if(!(ts > 0)) return;
			// stored records are keyed by the 1-based stop sequence, the same
			// numbering the ETA feed and the route rows use
			self.store.touchStop(trip, parseInt(key, 10) + 1, ts, now);
		});

		self._markArrivals(trip, perStop, now);
		self.store.saveTrip(trip);
	});

	this.store.pruneTrips(ctx.key, day, now);
};

/**
 * Mark a stop of a bus as arrived when its ETA is due and the bus is no longer
 * queued there. `gone` is the wall clock of the poll that noticed it, so the
 * observed arrival is bounded by the polling interval - the page promises no
 * better precision, and the bound is stored with the record.
 */
BusPosition.prototype._markArrivals = function (trip, perStop, now){
	var cfg = this.config;
	var routeStops = this.ctx.stops.length;

	Object.keys(trip.stops).forEach(function (key){
		var seq = parseInt(key, 10), rec = trip.stops[key];
		if(!rec || rec.gone || !rec.eta) return;
		if(now - rec.seen > cfg.tripMergeWindowMs) return;   // stale record of a closed session
		if(now < rec.eta + cfg.arrivalGraceMs) return;

		var list = perStop[seq - 1] || [];
		var stillQueued = list.some(function (e){ return Math.abs(e.ts - rec.eta) < 90000; });
		if(stillQueued) return;

		rec.gone = now;
		rec.etaErrorSec = Math.round((now - rec.eta) / 1000);
		// the bus was still queued `seen` ago, so the real arrival lies inside
		// that window; its width is the polling interval, not a promise
		rec.observedWithinSec = Math.max(0, Math.round((now - rec.seen) / 1000));

		var prev = trip.stops[String(seq - 1)];
		var legIndex = seq - 2;
		if(prev && prev.gone && !rec.legSampled && legIndex >= 0 && legIndex < routeStops - 1){
			var span = (rec.gone - prev.gone) / 1000;
			if(span >= cfg.minLegSeconds && span <= cfg.maxLegSeconds){
				this.store.addLegSample(this.ctx.key, legIndex, span);
				rec.legSampled = true;
			}
		}
	}, this);
};

/* --------------------------------------------------------------- mode B calls */

BusPosition.prototype._withTimeout = function (promise, ms){
	return new Promise(function (resolve, reject){
		var done = false;
		var timer = setTimeout(function (){
			if(done) return;
			done = true;
			reject(new Error("adapter timeout"));
		}, ms);

		promise.then(function (v){
			if(done) return;
			done = true;
			clearTimeout(timer);
			resolve(v);
		}, function (e){
			if(done) return;
			done = true;
			clearTimeout(timer);
			reject(e);
		});
	});
};

/** Ask one adapter for the distance to a single stop. */
BusPosition.prototype._locate = function (adapter, stopIndex){
	var ctx = this.ctx;
	var req = {
		co: ctx.co,
		route: ctx.route,
		bound: ctx.bound,
		serviceType: ctx.serviceType,
		stopId: ctx.stops[stopIndex],
		stopIndex: stopIndex,
		stopSeq: stopIndex + 1,
		stops: ctx.stops.slice(),
		now: Date.now(),
		legLengthM: this._legMetres(Math.max(0, stopIndex - 1))
	};

	var promise;
	try{
		promise = Promise.resolve(adapter.locate(req));
	}catch(e){
		return Promise.resolve(null);
	}

	return this._withTimeout(promise, this.config.adapterTimeoutMs).then(function (res){
		if(!res || !isFinite(res.distance)) return null;
		return {distance: Number(res.distance), timestamp: res.timestamp || Date.now(), raw: res};
	}).catch(function (){
		return null;
	});
};

/**
 * Distances to the two stops around the bus: the one it is driving to ("ahead")
 * and the one it has just left ("behind"). Nothing else is requested.
 */
BusPosition.prototype._distances = function (next){
	var adapter = BusPosition.getAdapter(this.adapterName);
	if(!adapter) return Promise.resolve(null);

	var jobs = [this._locate(adapter, next)];
	if(next > 0) jobs.push(this._locate(adapter, next - 1));

	return Promise.all(jobs).then(function (res){
		var ahead = res[0], behind = res[1] || null;
		if(!ahead && !behind) return null;
		return {
			ahead: ahead ? ahead.distance : null,
			behind: behind ? behind.distance : null,
			aheadStopSeq: next + 1,
			behindStopSeq: next > 0 ? next : null,
			measuredAt: Math.max(ahead ? ahead.timestamp : 0, behind ? behind.timestamp : 0) || Date.now()
		};
	});
};

/* --------------------------------------------------------------- positioning */

/**
 * Locate a bus on the leg that contains the remaining time to its next stop.
 * @return {{legIndex:number, legFraction:number, onRoute:boolean}}
 */
BusPosition.prototype._etaOffset = function (next, remainingSec, legs){
	if(next <= 0) return {legIndex: 0, legFraction: 0, onRoute: true};

	var acc = 0;
	for(var k = next - 1; k >= 0; k--){
		var L = legs[k] ? legs[k].seconds : 90;
		acc += L;
		if(remainingSec <= acc){
			return {
				legIndex: k,
				legFraction: clamp01((L - (remainingSec - (acc - L))) / L),
				onRoute: true
			};
		}
	}
	// further away than the modelled run time of the whole route
	return {legIndex: 0, legFraction: 0, onRoute: false};
};

/**
 * Replace the ETA estimate of the leg fraction with the measured distances.
 * With both distances the bus is inside the leg, so their ratio is enough and
 * the provider's absolute scale does not matter.
 */
BusPosition.prototype._distanceOffset = function (next, distances, fallback){
	var legIndex = Math.max(0, next - 1);
	var legLen = this._legMetres(legIndex);
	var ahead = distances.ahead, behind = distances.behind;
	var fraction = null;

	if(ahead != null && behind != null && (ahead + behind) > 0){
		fraction = behind / (behind + ahead);
	}else if(ahead != null && legLen){
		fraction = 1 - ahead / legLen;
	}else if(behind != null && legLen){
		fraction = behind / legLen;
	}
	if(fraction == null) return fallback;

	return {legIndex: legIndex, legFraction: clamp01(fraction), onRoute: true};
};

/** Complete a position object: arc length, route fraction, coordinates. */
BusPosition.prototype._finish = function (position, offset, legs){
	var g = this.geometry;
	var nStops = this.ctx.stops.length;
	var legIndex = clamp(offset.legIndex, 0, Math.max(0, nStops - 2));
	var fraction = clamp01(offset.legFraction);
	var arc = 0;

	if(g && g.stopArc.length){
		var a0 = g.stopArc[legIndex];
		var a1 = g.stopArc[Math.min(legIndex + 1, g.stopArc.length - 1)];
		arc = a0 + Math.max(0, a1 - a0) * fraction;
	}

	var total = g ? g.length : 0;
	position.legIndex = legIndex;
	position.legFraction = round(fraction, 4);
	position.legFromStopIndex = legIndex;
	position.legToStopIndex = legIndex + 1;
	position.legDurationSec = legs[legIndex] ? legs[legIndex].seconds : null;
	position.legDurationSource = legs[legIndex] ? legs[legIndex].source : null;
	position.legProgressPct = Math.round(fraction * 100);
	position.distanceAlongM = Math.round(arc);
	position.routeLengthM = Math.round(total);
	if(total > 0){
		position.routeFraction = round(arc / total, 4);
	}else{
		// no usable geometry (waypoint file and stop coordinates both missing):
		// fall back to the position between the stops so the panel still shows
		// progress along the route - there is no map point without coordinates
		position.routeFraction = round(clamp01((legIndex + fraction) / Math.max(1, nStops - 1)), 4);
	}
	position.routeProgressPct = Math.round(position.routeFraction * 100);

	if(g && total > 0){
		var p = g.at(arc);
		if(p){
			position.lat = p.lat;
			position.lng = p.lng;
		}
	}
	position.confidence = this._confidence(position, offset);
	return position;
};

BusPosition.prototype._confidence = function (position, offset){
	var c = 0.55;

	if(position.legDurationSource === "history") c += 0.25;
	else if(position.legDurationSource === "snapshot") c += 0.15;

	if(position.source === "api") c = 0.9;
	else if(!offset.onRoute) c -= 0.35;

	if(position.remainingSec < 0) c -= 0.2;
	return round(clamp01(c), 2);
};

BusPosition.prototype._trackId = function (track, next){
	// one minute buckets keep the id stable across polls without a bus id
	return "bus|" + next + "|" + Math.round(track.eta[next] / 60000);
};

/**
 * Position of one bus.
 * @param {object} track - `{eta:{stopIndex:timestamp}}`
 * @param {Array<object>} legs - result of _legDurations
 * @param {number} now - reference time
 * @return {Promise<object|null>} position, or null when the bus has already
 *         passed every stop with an ETA
 */
BusPosition.prototype._positionOf = function (track, legs, now){
	var self = this;
	var next = firstFutureStop(track, this.ctx.stops.length, now);
	if(next < 0) return Promise.resolve(null);

	var remainingSec = (track.eta[next] - now) / 1000;
	var offset = this._etaOffset(next, remainingSec, legs);

	var position = {
		// the stored trip id survives across polls; the fallback only applies
		// when nothing could be persisted (storage blocked and no match)
		id: track.tripId || this._trackId(track, next),
		tripId: track.tripId || null,
		co: track.co[next] || "",
		nextStopIndex: next,
		nextStopId: this.ctx.stops[next],
		etaTs: track.eta[next],
		remainingSec: Math.round(remainingSec),
		source: "eta",
		adapter: null,
		etas: Object.assign({}, track.eta)
	};

	if(this.mode !== "api" || !this.adapterName){
		return Promise.resolve(this._finish(position, offset, legs));
	}

	return this._distances(next).then(function (distances){
		if(distances){
			offset = self._distanceOffset(next, distances, offset);
			position.source = "api";
			position.adapter = self.adapterName;
			position.distances = distances;
		}
		return self._finish(position, offset, legs);
	});
};

/* ------------------------------------------------------------------ public API */

/**
 * Estimate the position of every bus visible in a snapshot.
 * @param {Array<object>} snapshot - BusPosition.snapshot() output
 * @param {object} [options] - `{now}` overrides the reference time (tests)
 * @return {Promise<{at, mode, adapter, positions, legs, geometry}>}
 */
BusPosition.prototype.update = function (snapshot, options){
	var self = this, ctx = this.ctx;
	if(!ctx) return Promise.reject(new Error("BusPosition: route not set"));

	var now = (options && options.now) || Date.now();

	return this.loadGeometry().then(function (geometry){
		var perStop = stopsFromSnapshot(snapshot, ctx.stops.length);
		// the modelled legs are the prior that decides which rows belong to the
		// same bus; the travel-time table then refines them
		var tracks = buildTracks(perStop, self._modelLegs(), ctx.stops.length, now);
		var legs = self._legDurations(tracks);

		self._record(tracks, perStop, now);

		return Promise.all(tracks.map(function (track){
			return self._positionOf(track, legs, now);
		})).then(function (list){
			var positions = list.filter(Boolean).sort(function (a, b){
				return a.routeFraction - b.routeFraction || a.nextStopIndex - b.nextStopIndex;
			});
			var out = {
				at: now,
				mode: self.mode,
				adapter: self.adapterName,
				positions: positions,
				legs: legs,
				geometry: geometry ? {
					source: geometry.source,
					lengthM: Math.round(geometry.length),
					stopArc: geometry.stopArc.slice()
				} : null
			};
			self.last = out;
			return out;
		});
	});
};

/**
 * Position of one bus, by its id from a previous update.
 * @param {string} id - position id
 * @return {object|null}
 */
BusPosition.prototype.positionById = function (id){
	if(!this.last) return null;
	return this.last.positions.filter(function (p){ return p.id === id; })[0] || null;
};

/**
 * Position of the bus that is closest to a stop - the next bus to arrive
 * there, which is what a rider at that stop cares about.
 * @param {number} stopIndex - 0-based stop index
 * @return {object|null}
 */
BusPosition.prototype.positionForStop = function (stopIndex){
	if(!this.last) return null;
	var list = this.last.positions;
	var exact = list.filter(function (p){ return p.nextStopIndex === stopIndex; });
	if(exact.length) return exact[0];
	var after = list.filter(function (p){ return p.nextStopIndex > stopIndex; });
	return after.length ? after[0] : (list[list.length - 1] || null);
};

/**
 * Summary of the locally stored observations of this route today: how many
 * buses were stored, the ETA error per stop and the observed leg durations.
 * @return {object}
 */
BusPosition.prototype.analysis = function (){
	if(!this.ctx) return null;
	var now = Date.now();
	var trips = this.store.listTrips(this.ctx.key, dayOf(now));
	var stops = {}, legs = {}, nStops = this.ctx.stops.length;

	trips.forEach(function (trip){
		Object.keys(trip.stops || {}).forEach(function (key){
			var seq = parseInt(key, 10), rec = trip.stops[key];
			if(!rec || rec.gone == null) return;
			var s = stops[seq] || (stops[seq] = {seq: seq, n: 0, errors: []});
			s.n++;
			s.errors.push(Math.round((rec.gone - rec.eta) / 1000));
		});
	});

	for(var i = 0; i < nStops - 1; i++){
		var samples = this.store.legSamples(this.ctx.key, i);
		if(samples.length) legs[i] = {legIndex: i, n: samples.length, medianSec: median(samples)};
	}

	return {
		routeKey: this.ctx.key,
		trips: trips.length,
		storedArrivals: Object.keys(stops).length,
		stops: Object.keys(stops).map(function (k){
			var s = stops[k];
			return {
				seq: s.seq,
				stopId: this.ctx.stops[s.seq - 1] || null,
				n: s.n,
				medianEtaErrorSec: median(s.errors)
			};
		}, this).sort(function (a, b){ return a.seq - b.seq; }),
		legs: Object.keys(legs).map(function (k){ return legs[k]; }).sort(function (a, b){ return a.legIndex - b.legIndex; })
	};
};

/** Delete everything this module stored (all routes, all days). */
BusPosition.clearStore = function (prefix){
	prefix = prefix || STORE_PREFIX;
	try{
		var doomed = [];
		for(var i = 0; i < global.localStorage.length; i++){
			var k = global.localStorage.key(i);
			if(k && k.indexOf(prefix) === 0) doomed.push(k);
		}
		doomed.forEach(function (k){ global.localStorage.removeItem(k); });
		return doomed.length;
	}catch(e){
		return 0;
	}
};

BusPosition.RouteGeometry = RouteGeometry;
BusPosition.Store = BusPositionStore;

global.BusPosition = BusPosition;

})(typeof window !== "undefined" ? window : globalThis);

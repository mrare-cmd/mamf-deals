/* MAMF Deals
   Multifamily (5+ unit) sales in DC, MD, VA, WV, PA and DE from CoStar, behind Microsoft sign-in.

   Data never lives in this repo. After sign-in the page asks the hap-update Worker for the
   private repo's manifest and then each file by blob sha:
     sales.json    {asOf, sales:[row...]}   one row per line (ROW SHAPE below)
     owners.json   {owners:[...]}           the workbook's Top Owners tab (contacts)
     imports.json  {imports:[...]}          log of seeds and browser imports
   regions.json and dc-wards.geojson sit next to this file (no sales data in them).

   ROW SHAPE (tools/build.py FIELDS, same order when written back):
     id st date name addr pf city county zip region ward wardQ quad units price ppu psf cap vac
     yb yr seller buyer lb bb market sub nal mh mhQ alloc geo src upd
   mh = 1: manufactured housing (a mobile home park). Left out of MAMF Deals unless someone asks for it,
   shown on its own Manufactured housing page. mhQ = "park": flagged because another sale of the same
   park came in as MH (tools/mark_mh.py; the importer does the same).
   Anything the page derives lives on underscore keys and is never written. */
(function () {
"use strict";

var API = "https://hap-update.mrareshide.workers.dev";
(function () {   /* local preview: tools/devserver.py stands in for the Worker (or ?api= points elsewhere) */
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) API = new URLSearchParams(location.search).get("api") || location.origin;
})();
var TKEY = "hap_session";
var ROUTE_BASE = "mamfdeals";

var STATES = [
  {k: "DC", name: "District of Columbia", short: "Washington, DC", fips: "11", label: [-77.02, 38.9]},
  {k: "MD", name: "Maryland", short: "Maryland", fips: "24", label: [-77.25, 39.5]},
  {k: "VA", name: "Virginia", short: "Virginia", fips: "51", label: [-78.75, 37.55]},
  {k: "WV", name: "West Virginia", short: "West Virginia", fips: "54", label: [-80.55, 38.62]},
  {k: "PA", name: "Pennsylvania", short: "Pennsylvania", fips: "42", label: [-77.6, 40.92]},
  /* Delaware added 2026-11-30 (Mason); too narrow for its name, so the label sits out in the Atlantic */
  {k: "DE", name: "Delaware", short: "Delaware", fips: "10", label: [-74.78, 38.8]}
];
var ST = {}; STATES.forEach(function (s) { ST[s.k] = s; });
var SERIES = ["#2f4b7c", "#4e8a84", "#c39a45", "#b5643f", "#7c6a9e", "#6e8b3d", "#9c4f6b", "#8a949e"];
var SIZES = [
  {k: "5-19", lo: 5, hi: 19, label: "5–19"}, {k: "20-49", lo: 20, hi: 49, label: "20–49"},
  {k: "50-99", lo: 50, hi: 99, label: "50–99"}, {k: "100-199", lo: 100, hi: 199, label: "100–199"},
  {k: "200+", lo: 200, hi: 1e9, label: "200+"}
];
/* the workbook's brokerage comparison: listing-broker company names containing these */
var FIRMS = [
  {k: "Greysteel", re: /greysteel/i, c: "#1f5fd6"},
  {k: "Marcus & Millichap", re: /marcus\s*&\s*millichap/i, c: "#4e8a84"},
  {k: "CBRE", re: /\bcbre\b/i, c: "#c39a45"},
  {k: "Berkadia", re: /berkadia/i, c: "#b5643f"},
  {k: "Eastdil Secured", re: /eastdil/i, c: "#7c6a9e"}
];
var Y0 = 2019;

/* ------------------------------------------------------------------ state */
var D = {sales: [], owners: [], imports: [], files: {}, byId: {}, regions: null, wards: null, me: null, asOf: "", y1: 2026,
         coKey: null, atlas: null};
var V = {route: "atlas", st: null, tab: "overview", f: null, list: [], map: null, mini: null, drawerList: null, sortBy: {}};

/* ------------------------------------------------------------------ utils */
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]; });
}
function h(tag, attrs, html) {
  var e = document.createElement(tag);
  if (attrs) for (var k in attrs) { if (k === "class") e.className = attrs[k]; else if (attrs[k] != null) e.setAttribute(k, attrs[k]); }
  if (html != null) e.innerHTML = html;
  return e;
}
var nf0 = new Intl.NumberFormat("en-US", {maximumFractionDigits: 0});
function n0(v) { return v == null || isNaN(v) ? "—" : nf0.format(v); }
function money(v) {
  if (v == null || isNaN(v)) return "—";
  var a = Math.abs(v);
  if (a >= 1e9) return "$" + (v / 1e9).toFixed(a >= 1e10 ? 1 : 2) + "B";
  if (a >= 1e6) return "$" + (v / 1e6).toFixed(a >= 1e8 ? 0 : 1) + "M";
  if (a >= 1e3) return "$" + Math.round(v / 1e3) + "K";
  return "$" + Math.round(v);
}
function usd(v) { return v == null || isNaN(v) ? "—" : "$" + nf0.format(Math.round(v)); }
function pct(v, dp) { return v == null || isNaN(v) ? "—" : (v * 100).toFixed(dp == null ? 1 : dp) + "%"; }
var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fdate(iso, short) {
  if (!iso) return "—";
  var y = iso.slice(0, 4), m = +iso.slice(5, 7), d = +iso.slice(8, 10);
  return short ? MON[m - 1] + " " + d + ", ’" + y.slice(2) : MON[m - 1] + " " + d + ", " + y;
}
function dash(v) { return v == null || v === "" ? '<span class="dash">—</span>' : esc(v); }
function plural(n, w, ws) { return n0(n) + " " + (n === 1 ? w : (ws || w + "s")); }
function median(a) {
  if (!a.length) return null;
  var s = a.slice().sort(function (x, y) { return x - y; }), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function debounce(fn, ms) { var t; return function () { var a = arguments, me = this; clearTimeout(t); t = setTimeout(function () { fn.apply(me, a); }, ms); }; }
function progress(p) {
  var el = $("progress");
  if (p == null || p >= 1) { el.style.transform = "scaleX(1)"; setTimeout(function () { el.classList.remove("on"); el.style.transform = "scaleX(0)"; }, 350); return; }
  el.classList.add("on"); el.style.transform = "scaleX(" + Math.max(.05, p) + ")";
}
var _toastT;
function toast(msg, ms) {
  var t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(_toastT); _toastT = setTimeout(function () { t.hidden = true; }, ms || 3600);
}

/* tooltip */
var tipEl;
function tip(html, ev) {
  tipEl = tipEl || $("tip");
  if (!html) { tipEl.hidden = true; return; }
  tipEl.innerHTML = html; tipEl.hidden = false;
  var w = tipEl.offsetWidth, hh = tipEl.offsetHeight, x = ev.clientX + 14, y = ev.clientY + 14;
  if (x + w > innerWidth - 8) x = ev.clientX - w - 14;
  if (y + hh > innerHeight - 8) y = ev.clientY - hh - 14;
  tipEl.style.left = Math.max(8, x) + "px"; tipEl.style.top = Math.max(8, y) + "px";
}

/* ------------------------------------------------- address + id rules (= tools/common.py, read_source.py) */
var ABBR = {street: "st", str: "st", avenue: "ave", av: "ave", place: "pl", road: "rd", terrace: "ter", terr: "ter", drive: "dr",
  court: "ct", boulevard: "blvd", lane: "ln", parkway: "pkwy", circle: "cir", square: "sq", highway: "hwy", pike: "pike", way: "way",
  north: "n", south: "s", east: "e", west: "w", northwest: "nw", northeast: "ne", southwest: "sw", southeast: "se",
  first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th", sixth: "6th", seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th",
  saint: "st", mount: "mt", fort: "ft", roadd: "rd", streeet: "st", stret: "st", avneue: "ave", avenu: "ave", aveune: "ave",
  pky: "pkwy", wy: "way", trce: "trace", crescent: "cres", turnpike: "tpke", tpk: "tpke"};
function normAddr(a) {
  var s = String(a || "").toLowerCase();
  s = s.replace(/\b(n\.?\s?w|n\.?\s?e|s\.?\s?w|s\.?\s?e)\.?(?=\s|$|,)/g, function (m) { return m.replace(/[^nsew]/g, ""); });
  s = s.replace(/[.,#'?]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.split(" ").map(function (w) { return ABBR[w] || w; }).join(" ") : "";
}
function firstStreet(a) {
  var s = String(a || "").replace(/[?]/g, "").trim();
  s = s.split(/\s*(?:;|\/|\|)\s*/)[0];
  s = s.replace(/^(\d+)[a-zA-Z]?\s*-\s*\d+[a-zA-Z]?\b/, "$1");
  var m = /^(\d+)(?:\s*,\s*\d+)+(?:\s*(?:&|and)\s*\d+)?\s+(.*)$/.exec(s);
  if (m) s = m[1] + " " + m[2];
  m = /^(\d+)\s*(?:&|and)\s*\d+\s+(.*)$/.exec(s);
  if (m) s = m[1] + " " + m[2];
  s = s.split(/,|\b(?:apt|unit|ste|suite|bldg)\b/i)[0];
  return s.trim();
}
async function sha1hex(str) {
  var b = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(b)).map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
}
async function saleId(r) {
  return (await sha1hex([r.st, normAddr(r.addr), r.date, r.units || ""].map(function (p) { return p == null ? "" : String(p); }).join("|"))).slice(0, 12);
}
function normCounty(s) { return String(s || "").toLowerCase().replace(/[.'’]/g, "").replace(/\s+/g, " ").trim(); }
var _rmap = {};
function regionMap(st) {
  if (_rmap[st]) return _rmap[st];
  var m = {}, src = (D.regions[st] || {}).map || {};
  for (var k in src) m[normCounty(k)] = src[k];
  return (_rmap[st] = m);
}
function regionOf(st, county) {
  if (st === "DC") return null;
  var R = D.regions[st], c = String(county || "").trim();
  if (st === "WV") return R.named.indexOf(c) > -1 ? c : R.other;
  return regionMap(st)[normCounty(c)] || R.fallback || null;
}
function regionsOf(st) { return st ? (D.regions[st] || {}).order || [] : STATES.map(function (s) { return s.k; }); }
function regionColor(st, reg) {
  var o = regionsOf(st), i = o.indexOf(reg);
  return i < 0 ? "#a7acb3" : SERIES[i % SERIES.length];
}
function pointInRing(x, y, ring) {
  var inside = false;
  for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    var xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function wardOf(geo) {
  if (!geo || !D.wards) return null;
  var x = geo[1], y = geo[0];
  for (var f of D.wards.features) {
    var g = f.geometry, polys = g.type === "MultiPolygon" ? g.coordinates : [g.coordinates];
    for (var p of polys) if (pointInRing(x, y, p[0]) && !p.slice(1).some(function (hh) { return pointInRing(x, y, hh); })) return +f.properties.WARD;
  }
  return null;
}

/* company names: "Matrix Realty, LLC" and "Matrix Realty" are the same party */
function coKey(s) {
  return String(s || "").toLowerCase().replace(/&/g, " and ").replace(/[.,'’"()]/g, " ")
    .replace(/\b(l\s?l\s?c|inc|incorporated|corp|corporation|co|company|l\s?p|llp|ltd|limited|the)\b/g, " ")
    .replace(/\s+/g, " ").trim();
}

/* ------------------------------------------------------------------ SAME-SALE RULES (= tools/rules.py, common.py) */
var SUFFIXES = {st: 1, ave: 1, pl: 1, rd: 1, ter: 1, dr: 1, ct: 1, blvd: 1, ln: 1, pkwy: 1, cir: 1, sq: 1, hwy: 1, way: 1, pike: 1, trace: 1, cres: 1, tpke: 1};
var QUAD = {nw: 1, ne: 1, sw: 1, se: 1};
function houseNums(a) {
  var out = [], s = normAddr(a).replace(/&/g, " , ").replace(/ and /g, " , "), re = /(?<![\w-])(\d{1,6})[a-z]?(?:\s*-\s*(\d{1,6})[a-z]?)?(?=\s|,|$)/g, m;
  while ((m = re.exec(s)) && out.length < 6) {
    var lo = +m[1], hi = m[2] ? +m[2] : lo;
    if (hi < lo && m[2].length < m[1].length) hi = +(m[1].slice(0, m[1].length - m[2].length) + m[2]);
    if (hi < lo || hi - lo > 400) hi = lo;
    out.push([lo, hi]);
  }
  return out;
}
function streetKey(a) {
  var t = normAddr(a).split(/\b(?:apt|unit|ste|suite|bldg)\b/)[0];
  var toks = t.replace(/&/g, " ").split(/\s+/).filter(Boolean);
  while (toks.length && /^(?:\d{1,6}[a-z]?(?:-\d{1,6}[a-z]?)?|-|and|,)$/.test(toks[0])) toks.shift();
  var out = [];
  for (var i = 0; i < toks.length; i++) {
    out.push(toks[i]);
    if (SUFFIXES[toks[i]] && !(i === 0 && i + 1 < toks.length)) { if (i + 1 < toks.length && QUAD[toks[i + 1]]) out.push(toks[i + 1]); break; }
  }
  return out.join(" ");
}
function stParts(k) {
  var t = (k || "").split(/\s+/).filter(Boolean);
  var q = t.length && QUAD[t[t.length - 1]] ? t.pop() : "";
  var suf = t.length > 1 && SUFFIXES[t[t.length - 1]] ? t.pop() : "";
  var d = t.length > 1 && /^[nsew]$/.test(t[0]) ? t.shift() : "";
  return [t.join(""), suf, q, d];
}
function sameStreet(a, b) {
  if (!a || !b) return false;
  var x = stParts(a), y = stParts(b);
  return !!x[0] && x[0] === y[0] && (!x[1] || !y[1] || x[1] === y[1]) && (!x[2] || !y[2] || x[2] === y[2]) && (!x[3] || !y[3] || x[3] === y[3]);
}
function overlap(a, b) { return a.some(function (x) { return b.some(function (y) { return x[0] <= y[1] && y[0] <= x[1]; }); }); }
function sameParty(a, b) { var x = coKey(a), y = coKey(b); return !!x && !!y && (x === y || x.indexOf(y + " ") === 0 || y.indexOf(x + " ") === 0); }
function partiesConflict(a, b) { return ["seller", "buyer"].some(function (f) { return a[f] && b[f] && !sameParty(a[f], b[f]); }); }
function sharedParty(a, b) { return ["seller", "buyer"].some(function (f) { return a[f] && b[f] && sameParty(a[f], b[f]); }); }
function streetGroup(r) { return r.st + "|" + streetKey(r.addr); }
function sameBuilding(a, b) { return normAddr(a.addr) === normAddr(b.addr) || (sameStreet(streetKey(a.addr), streetKey(b.addr)) && overlap(houseNums(a.addr), houseNums(b.addr))); }
function dayGap(a, b) { return Math.abs(Date.parse(a.date) - Date.parse(b.date)) / 864e5; }
function priceClose(a, b) { return !!(a.price && b.price) && Math.abs(a.price - b.price) <= .005 * Math.max(a.price, b.price); }
function sameSale(a, b) {
  if (a.st !== b.st || !sameBuilding(a, b)) return false;
  if (a.units && b.units && a.units !== b.units) return false;
  if (partiesConflict(a, b)) return false;
  var d = dayGap(a, b);
  if (a.price && b.price && (a.price === b.price || priceClose(a, b))) return d <= 45;
  if (!a.price || !b.price) return d <= 10 || (d <= 13 && sharedParty(a, b));
  return d <= 3 && (sharedParty(a, b) || (!!a.pf && !!b.pf));
}
function foldOk(a, b) {
  if (partiesConflict(a, b)) return false;
  return !a.price || !b.price || a.price === b.price || priceClose(a, b) || sharedParty(a, b);
}
function cleanRow(r, maxYear) {
  var m = /\s*\((part of [^)]*)\)\s*(NW|NE|SW|SE)\s*$/i.exec(r.addr || "");
  if (m) { r.pf = m[1].charAt(0).toUpperCase() + m[1].slice(1); r.addr = r.addr.slice(0, m.index).trim(); if (!/\b(NW|NE|SW|SE)$/i.test(r.addr)) r.addr += " " + m[2].toUpperCase(); }
  if (r.yb && !(r.yb >= 1700 && r.yb <= maxYear + 3)) delete r.yb;
  if (r.yr && (!(r.yr >= 1700 && r.yr <= maxYear + 3) || (r.yb && r.yr < r.yb))) delete r.yr;
  var z = String(r.zip || "");
  if (z && !/^\d{5}(-\d{4})?$/.test(z)) { var dg = z.replace(/\D/g, ""); if (dg.length >= 5) r.zip = dg.slice(0, 5); else delete r.zip; }
  return r;
}
/* the whole portfolio's price repeated on buildings of different sizes: split it by units */
function allocPortfolios(rows) {
  var g = {}, n = 0;
  rows.forEach(function (r) { if (r.pf && r.price && !r.alloc) { var k = [r.st, r.date, r.price, r.pf.toLowerCase()].join("|"); (g[k] = g[k] || []).push(r); } });
  Object.keys(g).forEach(function (k) {
    var grp = g[k]; if (grp.length < 2) return;
    var m = /(\d+)\s+property/.exec(k.split("|")[3]); if (m && +m[1] < grp.length) return;
    if (!grp.every(function (r) { return r.units; }) || new Set(grp.map(function (r) { return r.units; })).size < 2) return;
    var tot = grp.reduce(function (t, r) { return t + r.units; }, 0), price = grp[0].price;
    grp.forEach(function (r) { r.price = Math.round(price * r.units / tot); r.ppu = Math.round(r.price / r.units); delete r.psf; r.alloc = 1; });
    n++;
  });
  return n;
}

/* ------------------------------------------------------------------ derive */
function sizeOf(u) { for (var i = 0; i < SIZES.length; i++) if (u >= SIZES[i].lo && u <= SIZES[i].hi) return SIZES[i].k; return null; }
function firmOf(lb) { if (!lb) return null; for (var i = 0; i < FIRMS.length; i++) if (FIRMS[i].re.test(lb)) return FIRMS[i].k; return null; }
/* Brokerages. CoStar's broker field reads "Firm | Firm | Office" and spells one firm many ways, so each name is
   folded into one firm before counting market share (Greysteel Holdings = Greysteel; Thalhimer = Cushman &
   Wakefield; Institutional Property Advisors = Marcus & Millichap). GREA is a different firm (it lists deals
   alongside Greysteel every year). A franchise's office name after its brand ("SVN | Three Rivers…",
   "Colliers | Virginia") is the same firm. A co-listed sale counts for each firm on it. */
var GS = "Greysteel", GS_C = "#1f5fd6";
var BR_SERIES = ["#4e8a84", "#c39a45", "#b5643f", "#7c6a9e", "#6e8b3d", "#9c4f6b", "#5b6f8a", "#a0795a", "#3f7f9f", "#8a949e"];
var BROKER_FOLD = [
  [/greysteel/i, "Greysteel"], [/marcus\s*&?\s*millichap|institutional property advisors/i, "Marcus & Millichap"], [/\bcbre\b/i, "CBRE"],
  [/berkadia/i, "Berkadia"], [/\bjll\b|jones lang/i, "JLL"], [/newmark/i, "Newmark"], [/cushman|thalhimer/i, "Cushman & Wakefield"],
  [/colliers/i, "Colliers"], [/\bsvn\b/i, "SVN"], [/keller\s*williams|^kw\b|^kwr$/i, "Keller Williams"], [/walker\s*&\s*dunlop/i, "Walker & Dunlop"],
  [/northmarq/i, "Northmarq"], [/eastdil/i, "Eastdil Secured"], [/transwestern/i, "Transwestern"], [/long\s*&\s*foster/i, "Long & Foster"],
  [/re\/?max/i, "RE/MAX"], [/coldwell\s*banker/i, "Coldwell Banker"], [/berkshire hathaway/i, "Berkshire Hathaway HomeServices"],
  [/\bexp realty/i, "eXp Realty"], [/weichert/i, "Weichert"], [/avison young/i, "Avison Young"], [/^nai\b/i, "NAI"], [/kislak/i, "The Kislak Company"],
  [/harbor stone/i, "Harbor Stone Advisors"], [/^compass\b/i, "Compass"], [/sands investment/i, "Sands Investment Group"],
  [/lee\s*&\s*associates/i, "Lee & Associates"], [/^century 21\b/i, "Century 21"], [/^ben frederick/i, "Ben Frederick Realty"]
];
var FRANCHISE = {"SVN": 1, "Keller Williams": 1, "Colliers": 1, "RE/MAX": 1, "Coldwell Banker": 1, "Berkshire Hathaway HomeServices": 1, "Weichert": 1, "NAI": 1, "Lee & Associates": 1, "Century 21": 1, "Cushman & Wakefield": 1, "Berkadia": 1, "Marcus & Millichap": 0};
function brokerFirms(v) {
  if (!v) return [];
  var out = [], prevBrand = null;
  String(v).split("|").forEach(function (p) {
    p = p.trim(); if (!p) return;
    var f = null;
    for (var i = 0; i < BROKER_FOLD.length; i++) if (BROKER_FOLD[i][0].test(p)) { f = BROKER_FOLD[i][1]; break; }
    if (!f) {
      if (prevBrand && FRANCHISE[prevBrand]) return;   // the brand's office: same firm
      f = p.replace(/(?:[,\s]+(?:llc|l\.l\.c\.|inc\.?|incorporated|co\.|corp\.?|corporation|ltd\.?|lp|llp|pllc))+$/i, "").trim();
    } else prevBrand = f;
    if (f && out.indexOf(f) < 0) out.push(f);
  });
  return out;
}
function derive(s) {
  s._y = +s.date.slice(0, 4);
  s._sz = sizeOf(s.units || 0);
  s._firm = firmOf(s.lb);
  s._lf = brokerFirms(s.lb); s._bf = brokerFirms(s.bb);
  s._brk = !!(s.lb || s.bb);
  /* price per unit is always price / units (CoStar's column disagrees on ~66 rows) */
  s._ppu = s.price && s.units ? Math.round(s.price / s.units) : null;
  s._sk = coKey(s.seller); s._bk = coKey(s.buyer);
  /* not a market sale: CoStar's non-arms-length flag, a transfer to itself, or a unit / condo transfer
     (under $10K a unit, not part of a portfolio) */
  s._nm = s.nal ? "Non-arms-length: " + s.nal : s._sk && s._sk === s._bk ? "Buyer and seller are the same company"
    : s._ppu && s._ppu < 10000 && !s.pf && !s.mh ? "Under $10K a unit: likely a unit or condo transfer" : null;
  s._q = [s.name, s.addr, s.city, s.zip, s.seller, s.buyer, s.lb, s.bb, s.sub, s.county].filter(Boolean).join(" \u0001 ").toLowerCase();
  return s;
}
function indexAll() {
  D.byId = {}; D.coIdx = {};
  D.sales.forEach(function (s) {
    D.byId[s.id] = s;
    [s._sk, s._bk].forEach(function (k, i) {
      if (!k) return;
      (D.coIdx[k] = D.coIdx[k] || []).push({s: s, role: i ? "b" : "s"});
    });
  });
  D.y1 = Math.max.apply(null, D.sales.map(function (s) { return s._y; }).concat([Y0]));
  D.asOf = D.sales.reduce(function (m, s) { return s.date > m ? s.date : m; }, "");
  D.owners.forEach(function (o) { o._k = coKey(o.company); o._deals = D.coIdx[o._k] || []; });
  D.ownerByKey = {}; D.owners.forEach(function (o) { D.ownerByKey[o._k] = o; });
}

/* ------------------------------------------------------------------ aggregate */
function agg(rows) {
  var n = rows.length, priced = 0, vol = 0, units = 0, ppuSum = 0, ppuN = 0, ppus = [];
  for (var i = 0; i < n; i++) {
    var s = rows[i];
    units += s.units || 0;
    if (s.price) { priced++; vol += s.price; }
    if (s._ppu) { ppuSum += s._ppu; ppuN++; ppus.push(s._ppu); }
  }
  return {n: n, priced: priced, vol: vol, units: units, avg: priced ? vol / priced : null, ppu: ppuN ? ppuSum / ppuN : null,
          ppuMed: median(ppus), ppuN: ppuN};
}
var METRICS = [
  {k: "n", label: "Sales", fmt: n0, of: function (a) { return a.n; }, stack: true},
  {k: "vol", label: "Volume", fmt: money, of: function (a) { return a.vol; }, stack: true},
  {k: "avg", label: "Avg sale", fmt: money, of: function (a) { return a.avg; }},
  {k: "ppu", label: "Avg $/unit", fmt: usd, of: function (a) { return a.ppu; }}
];
var METRIC = {}; METRICS.forEach(function (m) { METRIC[m.k] = m; });
function groupBy(rows, fn) {
  var m = new Map();
  rows.forEach(function (r) { var k = fn(r); if (k == null) return; if (!m.has(k)) m.set(k, []); m.get(k).push(r); });
  return m;
}

/* ------------------------------------------------------------------ filters */
/* PERIODS: a rolling window ending at the newest sale date (12m, 24m), year to date, or a calendar
   year. A filter has either p (one of these) or a year range y0-y1. */
var PERIODS = [{k: "12m", label: "Last 12 months", short: "12 mo"}, {k: "24m", label: "Last 24 months", short: "24 mo"}, {k: "ytd", label: "Year to date", short: "YTD"}];
function dateRange(p) {
  var m = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(p || "");
  return m && !isNaN(Date.parse(m[1])) && !isNaN(Date.parse(m[2])) && m[1] <= m[2] ? [m[1], m[2]] : null;
}
function isoMinus(iso, days) { return new Date(Date.parse(iso) - days * 864e5).toISOString().slice(0, 10); }
function winOf(p) {
  var b = D.asOf, y = +b.slice(0, 4);
  if (p === "12m" || p === "24m") { var d = p === "12m" ? 365 : 730, a = isoMinus(b, d); return {a: a, b: b, pa: isoMinus(a, d), pb: a, label: p === "12m" ? "Last 12 months" : "Last 24 months"}; }
  if (p === "ytd") return {a: (y - 1) + "-12-31", b: b, pa: (y - 2) + "-12-31", pb: (y - 1) + b.slice(4), label: y + " to date"};
  if (/^\d{4}$/.test(p || "")) return {a: (+p - 1) + "-12-31", b: p + "-12-31", pa: (+p - 2) + "-12-31", pb: (+p - 1) + "-12-31", label: String(p)};
  /* a custom range from the Markets date pickers, "from..to" inclusive; the prior period is as many days just before */
  var cr = dateRange(p);
  if (cr) { var a2 = isoMinus(cr[0], 1), len = Math.round((Date.parse(cr[1]) - Date.parse(a2)) / 864e5); return {a: a2, b: cr[1], pa: isoMinus(a2, len), pb: a2, label: "Custom dates"}; }
  return {a: "0000", b: "9999", pa: null, pb: null, label: "Since " + Y0};
}
function winText(w) { return w.pa ? fdate(isoMinus(w.a, -1), true) + " – " + fdate(w.b < D.asOf ? w.b : D.asOf, true) : fdate(Y0 + "-01-01", true) + " – " + fdate(D.asOf, true); }
function fYears(f) {
  if (f.p) { var w = winOf(f.p), out = []; for (var y = +isoMinus(w.a, -1).slice(0, 4); y <= Math.min(D.y1, +w.b.slice(0, 4)); y++) out.push(y); return out; }
  var o = []; for (var yy = f.y0; yy <= f.y1; yy++) o.push(yy); return o;
}
function fPeriodLabel(f) { return f.p ? winOf(f.p).label : f.y0 === Y0 && f.y1 === D.y1 ? "Since " + Y0 : f.y0 === f.y1 ? String(f.y0) : f.y0 + "–" + f.y1; }
function blankFilter(st) { return {st: st, p: null, y0: Y0, y1: D.y1, regs: null, size: null, al: true, q: "", mh: 0}; }
function regOf(s, st) { return st ? s.region : s.st; }
function passes(s, f, skip) {
  if (f.mh === 2 ? !s.mh : !f.mh && s.mh) return false;
  if (f.st && s.st !== f.st) return false;
  if (skip !== "y") {
    if (f.p) { var w = f._w && f._w.k === f.p ? f._w : (f._w = Object.assign({k: f.p}, winOf(f.p))); if (s.date <= w.a || s.date > w.b) return false; }
    else if (s._y < f.y0 || s._y > f.y1) return false;
  }
  if (skip !== "r" && f.regs && !f.regs.has(regOf(s, f.st))) return false;
  if (f.size && !f.size.has(s._sz)) return false;
  if (f.al && s._nm) return false;
  if (f.q && s._q.indexOf(f.q) < 0) return false;
  return true;
}
function filtered(f, skip) { return D.sales.filter(function (s) { return passes(s, f, skip); }); }
function fToQuery(f) {
  var q = [];
  if (f.p) q.push("p=" + f.p);
  else if (f.y0 !== Y0 || f.y1 !== D.y1) q.push("y=" + f.y0 + (f.y1 !== f.y0 ? "-" + f.y1 : ""));
  if (f.regs) q.push("r=" + encodeURIComponent(Array.from(f.regs).join("|")));
  if (f.size) q.push("u=" + encodeURIComponent(Array.from(f.size).join("|")));
  if (!f.al) q.push("al=0");
  if (f.mh === 1) q.push("mh=1");
  if (f.q) q.push("q=" + encodeURIComponent(f.q));
  return q.join("&");
}
function fFromQuery(st, qs) {
  var f = blankFilter(st), p = new URLSearchParams(qs || "");
  var y = /^(\d{4})(?:-(\d{4}))?$/.exec(p.get("y") || "");
  if (y) { f.y0 = Math.max(Y0, +y[1]); f.y1 = Math.min(D.y1, +(y[2] || y[1])); if (f.y1 < f.y0) f.y1 = f.y0; }
  if (PERIODS.some(function (x) { return x.k === p.get("p"); })) f.p = p.get("p");
  if (p.get("r")) { var ok = regionsOf(st); f.regs = new Set(p.get("r").split("|").filter(function (r) { return ok.indexOf(r) > -1; })); if (!f.regs.size) f.regs = null; }
  if (p.get("u")) { f.size = new Set(p.get("u").split("|").filter(function (u) { return SIZES.some(function (z) { return z.k === u; }); })); if (!f.size.size || f.size.size === SIZES.length) f.size = null; }
  f.al = p.get("al") !== "0";
  f.mh = p.get("mh") === "1" ? 1 : 0;
  f.q = (p.get("q") || "").toLowerCase();
  return f;
}
function fCount(f) { return (f.p || f.y0 !== Y0 || f.y1 !== D.y1 ? 1 : 0) + (f.regs ? 1 : 0) + (f.size ? 1 : 0) + (f.al ? 0 : 1) + (f.q ? 1 : 0) + (f.mh === 1 ? 1 : 0); }
function fActive(f) { return fCount(f) > 0; }

/* ------------------------------------------------------------------ routing */
function parseHash() {
  var hs = location.hash.replace(/^#\/?/, ""), qi = hs.indexOf("?"), path = qi < 0 ? hs : hs.slice(0, qi), qs = qi < 0 ? "" : hs.slice(qi + 1);
  var parts = path.split("/").filter(Boolean), r = {route: "atlas", st: null, tab: "overview", qs: qs};
  if (!parts.length) return r;
  var p0 = parts[0].toUpperCase();
  if (ST[p0]) { r.route = "state"; r.st = p0; r.tab = ["overview", "sales", "brokers", "parties"].indexOf(parts[1]) > -1 ? parts[1] : "overview"; return r; }
  if (parts[0] === "sales") { r.route = "sales"; return r; }
  if (parts[0] === "owners") { r.route = "owners"; return r; }
  if (parts[0] === "brokers") { r.route = "brokers"; return r; }
  if (parts[0] === "territories") { r.route = "territories"; return r; }
  if (parts[0] === "mh") { r.route = "mh"; return r; }
  return r;
}
function hrefFor(route, st, tab, f) {
  var p = route === "atlas" ? "#/" : route === "state" ? "#/" + st.toLowerCase() + (tab && tab !== "overview" ? "/" + tab : "") : "#/" + route;
  var q = f ? fToQuery(f) : "";
  return p + (q ? "?" + q : "");
}
function syncUrl() {
  var base = hrefFor(V.route, V.st, V.tab, V.f), d = V.drawerOpen;
  var url = base + (d ? (base.indexOf("?") > -1 ? "&" : "?") + "d=" + encodeURIComponent(d) : "");
  if (location.hash !== url) history.replaceState(null, "", url);
}
function onRoute() {
  var r = parseHash();
  var d = new URLSearchParams(r.qs).get("d");
  V.route = r.route; V.st = r.st; V.tab = r.tab;
  V.brkSel = null;
  /* close a sale left open on the page being left before the new page writes its URL */
  if (!(d && D.byId[d]) && V.drawerOpen) closeDrawer(true);
  V.f = r.route === "state" || r.route === "sales" || r.route === "mh" || r.route === "brokers" ? fFromQuery(r.st, r.qs) : null;
  if (r.route === "mh") V.f.mh = 2;
  if (V.map) { try { V.map.remove(); } catch (e) {} V.map = null; }
  tip(null);
  document.querySelectorAll(".topnav a").forEach(function (a) {
    a.classList.toggle("on", a.dataset.nav === (r.route === "state" ? "atlas" : r.route));
  });
  var app = $("app"); app.innerHTML = "";
  if (r.route === "atlas") renderAtlas(app);
  else if (r.route === "territories") renderAtlas(app, true);
  else if (r.route === "state") renderState(app);
  else if (r.route === "sales") renderAllSales(app);
  else if (r.route === "owners") renderOwners(app);
  else if (r.route === "brokers") renderBrokersPage(app);
  else if (r.route === "mh") renderMH(app);
  document.title = (r.route === "state" ? ST[r.st].short + " · " : r.route === "owners" ? "Owners · " : r.route === "brokers" ? "Brokers · " : r.route === "territories" ? "Territories · " : r.route === "mh" ? "Manufactured housing · " : r.route === "sales" ? "All sales · " : "") + "MAMF Deals";
  if (d && D.byId[d]) openSale(d, null, true); else if (V.drawerOpen) closeDrawer(true);
  window.scrollTo(0, 0);
}

/* ================================================================== ATLAS */
var _topo = null;
function loadTopo() {
  if (!_topo) _topo = fetch("https://cdn.jsdelivr.net/npm/us-atlas@3.0.1/counties-10m.json").then(function (r) { if (!r.ok) throw new Error("map outline " + r.status); return r.json(); });
  return _topo;
}
/* Markets (#/) and Territories (#/territories, its own tab since 2026-12-01) share the period controls */
function renderAtlas(app, terr) {
  var page = h("div", {class: "page"}); app.appendChild(page);
  var ap = new URLSearchParams(parseHash().qs).get("p") || "12m";
  if (!(PERIODS.some(function (x) { return x.k === ap; }) || ap === "all" || /^\d{4}$/.test(ap) || dateRange(ap))) ap = "12m";
  V.ap = ap;
  var w = winOf(ap === "all" ? null : ap);
  /* the Markets page counts market sales, as the market pages do by default */
  var amh = new URLSearchParams(parseHash().qs).get("mh") === "1";
  V.amh = amh;
  var mkt = D.sales.filter(function (s) { return !s._nm && (amh || !s.mh); });
  var cur = mkt.filter(function (s) { return s.date > w.a && s.date <= w.b; });
  var prv = w.pa ? mkt.filter(function (s) { return s.date > w.pa && s.date <= w.pb; }) : null;
  var all = agg(cur), byState = groupBy(cur, function (s) { return s.st; }), prevBy = prv ? groupBy(prv, function (s) { return s.st; }) : null;
  var allBy = groupBy(mkt, function (s) { return s.st; });

  var head = h("div", {class: "atlas-head"});
  head.innerHTML = '<div><h1>' + (terr ? "Territories" : "Markets") + '</h1><p>' + (terr ? "Where Greysteel is not capturing brokered share, region by region · " : "") + n0(all.n) + " sales · " + money(all.vol) + " priced volume · " + esc(w.label) + ", " + winText(w) +
    " · CoStar, 5+ unit buildings, market sales" + (amh ? ", including manufactured housing" : "") + "</p></div>" + '<div class="period"><span class="caps">Period</span><div class="pctl"></div></div>';
  page.appendChild(head);
  var ctl = head.querySelector(".pctl"); ctl.style.cssText = "display:flex;gap:8px;align-items:center;flex-wrap:wrap";
  var seg = h("div", {class: "seg", role: "group", "aria-label": "Period"});
  PERIODS.concat([{k: "all", label: "Since " + Y0}]).forEach(function (x) {
    var b = h("button", {type: "button", "aria-pressed": ap === x.k ? "true" : "false"}, x.k === "ytd" ? "Year to date" : x.label);
    b.onclick = function () { setAtlasPeriod(x.k); };
    seg.appendChild(b);
  });
  /* From / To date pickers (Mason, 2026-11-30, in place of a calendar-year list): they always show the dates
     in effect, and picking either sets a custom range */
  var custom = !PERIODS.some(function (x) { return x.k === ap; }) && ap !== "all";
  var minD = Y0 + "-01-01", maxD = D.asOf;
  var fromV = ap === "all" ? minD : isoMinus(w.a, -1), toV = ap === "all" ? maxD : (w.b < maxD ? w.b : maxD);
  var sel = h("div", {class: "drange" + (custom ? " on" : ""), role: "group", "aria-label": "Custom dates"},
    '<input type="date" aria-label="From" min="' + minD + '" max="' + maxD + '" value="' + fromV + '"><span>to</span>' +
    '<input type="date" aria-label="To" min="' + minD + '" max="' + maxD + '" value="' + toV + '">');
  var dIn = sel.querySelectorAll("input"), kb = false;
  var okD = function (v) { return /^\d{4}-\d{2}-\d{2}$/.test(v) && v >= minD && v <= maxD; };
  var applyD = function (focusI) {
    var a = dIn[0].value, b = dIn[1].value;
    if (!okD(a) || !okD(b)) return;
    if (a > b) { var t = a; a = b; b = t; }
    if (a === fromV && b === toV) return;
    V._dfocus = focusI;
    setAtlasPeriod(a + ".." + b);
  };
  dIn.forEach(function (inp, i) {
    /* a date typed in applies on Enter or on leaving the field (mid-typing it passes through other valid
       dates); one picked from the calendar applies at once */
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { kb = false; applyD(i); } else if (e.key !== "Tab" && e.key !== "Shift") kb = true; });
    inp.addEventListener("change", function () { if (!kb) applyD(i); });
    inp.addEventListener("blur", function () {
      if (!kb) return;
      kb = false;
      setTimeout(function () { var j = Array.prototype.indexOf.call(dIn, document.activeElement); applyD(j > -1 ? j : null); }, 0);
    });
  });
  if (V._dfocus != null) { var fi = V._dfocus; V._dfocus = null; setTimeout(function () { if (dIn[fi].isConnected) dIn[fi].focus(); }, 0); }
  var mhl = h("label", {class: "check", title: "Manufactured housing (mobile home parks) is kept apart from MAMF Deals; tick to count it here too"}, '<input type="checkbox"' + (amh ? " checked" : "") + "> Include manufactured housing");
  mhl.querySelector("input").onchange = function (e) { V.amh = e.target.checked; setAtlasPeriod(ap); };
  ctl.append(seg, sel, mhl);

  if (terr) { V.terrWho = new URLSearchParams(parseHash().qs).get("who") || ""; renderTerritories(page, w, cur, prv, amh, ap, true); return; }
  var grid = h("div", {class: "atlas"}); page.appendChild(grid);
  var left = h("div"); grid.appendChild(left);
  var mapWrap = h("div", {class: "atlas-map"}); left.appendChild(mapWrap);
  mapWrap.innerHTML = '<div class="boot" style="min-height:420px">Drawing the map…</div>';

  var right = h("div"); grid.appendChild(right);
  var led = h("div", {class: "ledger", role: "list"}); right.appendChild(led);
  led.appendChild(h("div", {class: "ledger-h"}, '<span class="caps">Market</span><span class="caps">Sales</span><span class="caps">Volume</span><span class="caps">' + (prv ? "vs prior" : "Avg $/unit") + '</span><span class="caps">By year</span>'));
  var yr = /^\d{4}$/.test(ap) ? +ap : null;
  var inYears = fYears({p: yr || ap === "all" ? null : ap, y0: yr || Y0, y1: yr || D.y1});
  STATES.forEach(function (st) {
    var rows = byState.get(st.k) || [], a = agg(rows), pn = prevBy ? (prevBy.get(st.k) || []).length : null;
    var ch = pn ? (a.n - pn) / pn : null;
    var everyRow = allBy.get(st.k) || [];
    var years = []; for (var y = Y0; y <= D.y1; y++) years.push(everyRow.filter(function (s) { return s._y === y; }).length);
    var mx = Math.max.apply(null, years.concat([1]));
    var row = h("a", {class: "lrow", href: stateHref(st.k, ap), "data-st": st.k, role: "listitem"},
      '<div class="lname">' + esc(st.short) + "<small>" + plural(regionsOf(st.k).length, st.k === "DC" ? "ward" : "region") + "</small></div>" +
      '<div class="v num">' + n0(a.n) + "<small>" + n0(a.units) + " units</small></div>" +
      '<div class="v num">' + money(a.vol) + "<small>" + money(a.ppu) + " per unit</small></div>" +
      (prv ? '<div class="v num">' + (ch == null ? "—" : '<span style="color:' + (ch >= 0 ? "var(--up)" : "var(--down)") + '">' + (ch >= 0 ? "+" : "−") + Math.abs(Math.round(ch * 100)) + "%</span>") + "<small>" + n0(pn) + " before</small></div>"
           : '<div class="v num">' + usd(a.ppu) + "<small>median " + money(a.ppuMed) + "</small></div>") +
      '<div class="spark" aria-hidden="true">' + years.map(function (v, i) { return '<i class="' + (inYears.indexOf(Y0 + i) > -1 ? "cur" : "") + '" style="height:' + Math.max(1, Math.round(v / mx * 26)) + 'px" title="' + (Y0 + i) + ": " + v + '"></i>'; }).join("") + "</div>");
    row.setAttribute("aria-label", st.short + ", " + a.n + " sales");
    row.addEventListener("mouseenter", function () { atlasHot(st.k); });
    row.addEventListener("mouseleave", function () { atlasHot(null); });
    row.addEventListener("focus", function () { atlasHot(st.k); });
    row.addEventListener("blur", function () { atlasHot(null); });
    row.addEventListener("click", function (e) { e.preventDefault(); goState(st.k); });
    led.appendChild(row);
  });
  var tch = prv && prv.length ? (all.n - prv.length) / prv.length : null;
  led.appendChild(h("div", {class: "ledger-foot"}, "<span>" + n0(all.n) + " sales · " + money(all.vol) + (tch != null ? " · " + (tch >= 0 ? "+" : "−") + Math.abs(Math.round(tch * 100)) + "% on the prior period" : "") + "</span><span>Through " + fdate(D.asOf) + "</span>"));

  /* brokered vs direct, by market (Mason, 2026-12-01; v2 the same day: he found v1's unlabeled bar and its
     "Of volume" column confusing, so every number now says what it counts and the bar has a key).
     A sale is brokered when CoStar lists a broker on either side; Greysteel = Greysteel on either side. */
  var bk = h("div", {class: "brk-sum"}); right.appendChild(bk);
  var bkF = blankFilter(null); if (PERIODS.some(function (x) { return x.k === ap; })) bkF.p = ap; else if (/^\d{4}$/.test(ap)) { bkF.y0 = bkF.y1 = +ap; }
  if (amh) bkF.mh = 1;
  bk.appendChild(h("div", {class: "sec-h", style: "margin-bottom:0"}, '<h2>Brokered vs direct</h2><span class="note">' + esc(w.label + ", " + winText(w)) + '</span><span class="tools"><a class="link" href="' + hrefFor("brokers", null, null, bkF) + '">Broker market share</a></span>'));
  bk.appendChild(h("div", {class: "bkkey"}, '<span><i class="g"></i>Greysteel</span><span><i class="b"></i>Other brokers</span><span><i class="d"></i>Direct, no broker</span>'));
  bk.appendChild(h("div", {class: "bkrow hd"}, '<span>Market</span><span>Every sale</span><span class="r">Brokered</span><span class="r">Greysteel</span>'));
  var bkLine = function (label, rs, href, k) {
    var n = rs.length, b = rs.filter(function (s) { return s._brk; }).length, g = rs.filter(isGs).length;
    var r = h(href ? "a" : "div", {class: "bkrow" + (href ? "" : " tot"), href: href || null, "data-st": k || null},
      '<span class="lname">' + esc(label) + '</span><span class="bkbar">' +
      '<i class="g" style="width:' + (n ? g / n * 100 : 0) + '%" title="Greysteel: ' + plural(g, "sale") + '"></i>' +
      '<i class="b" style="width:' + (n ? (b - g) / n * 100 : 0) + '%" title="Other brokers: ' + plural(b - g, "sale") + '"></i>' +
      '<i class="d" style="width:' + (n ? (n - b) / n * 100 : 0) + '%" title="Direct, no broker: ' + plural(n - b, "sale") + '"></i></span>' +
      '<span class="r"><b class="num">' + pct(n ? b / n : null, 0) + '</b><small>' + n0(b) + " of " + plural(n, "sale") + "</small></span>" +
      '<span class="r gsn">' + (g ? '<b class="num">' + plural(g, "deal") + "</b><small>" + pct(b ? g / b : null, b && g / b < .01 ? 1 : 0) + " of brokered</small>" : '<span class="muted">None</span>') + "</span>");
    if (k) { r.addEventListener("mouseenter", function () { atlasHot(k); }); r.addEventListener("mouseleave", function () { atlasHot(null); }); }
    bk.appendChild(r);
  };
  STATES.forEach(function (st) {
    var f = blankFilter(st); if (amh) f.mh = 1;
    bkLine(st.short, byState.get(st.k) || [], hrefFor("state", st.k, "brokers", f), st.k);
  });
  bkLine("All markets", cur, null, null);

  var latest = h("div", {class: "latest"}); right.appendChild(latest);
  latest.appendChild(h("div", {class: "sec-h", style: "margin-bottom:0"}, '<h2>Latest recorded</h2><span class="note">Newest sale dates in CoStar</span><span class="tools"><a class="link" href="#/sales">All sales</a></span>'));
  var recent = D.sales.filter(function (s) { return amh || !s.mh; }).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; }).slice(0, 9);
  recent.forEach(function (s) {
    var r = h("div", {class: "row", tabindex: "0", role: "button"},
      '<span class="d num">' + fdate(s.date, true) + '</span><span class="a"><span class="stchip">' + s.st + "</span>" + esc(s.name || s.addr) + "<small>" + esc(s.name ? s.addr + ", " + (s.city || "") : s.city || "") + "</small></span>" +
      '<span class="p num">' + (s.price ? money(s.price) : '<span class="muted">no price</span>') + ' <span class="muted small">· ' + n0(s.units) + " u</span></span>");
    r.addEventListener("click", function () { openSale(s.id, recent); });
    r.addEventListener("keydown", function (e) { if (e.key === "Enter") openSale(s.id, recent); });
    latest.appendChild(r);
  });

  loadTopo().then(function (topo) { if (V.route === "atlas") drawAtlas(mapWrap, topo, byState); })
    .catch(function (e) { mapWrap.innerHTML = '<div class="boot"><b>The map outline did not load.</b>' + esc(e.message) + " — the market list still works.</div>"; });
}
/* ================================================================== TERRITORIES (front page, 2026-12-01)
   For the senior MD: "a tool to look at different territories and the professionals that are responsible,
   seeing if there is additional market share that we are not capturing." A territory is a region (DC: a ward).
   Brokered = a broker on either side; a firm's share = brokered sales it was on (either side) / brokered sales.
   Missed volume = brokered sales volume Greysteel was not on. Greysteel lead = coverage.json, edited here. */
/* plain lng/lat min-max: d3.geoBounds reads the DC ward polygons (wound the other way) as the whole globe */
function bboxOf(f) {
  var b = [[180, 90], [-180, -90]];
  (function walk(c) { if (typeof c[0] === "number") { if (c[0] < b[0][0]) b[0][0] = c[0]; if (c[0] > b[1][0]) b[1][0] = c[0]; if (c[1] < b[0][1]) b[0][1] = c[1]; if (c[1] > b[1][1]) b[1][1] = c[1]; } else c.forEach(walk); })(f.geometry ? f.geometry.coordinates : f);
  return b;
}
function terrKey(s) { return s.st + "|" + (s.region || ""); }
function terrStats(rows) {
  var b = rows.filter(function (s) { return s._brk; }), g = b.filter(isGs);
  var bA = agg(b), gA = agg(g);
  var fm = new Map();
  b.forEach(function (s) { s._lf.concat(s._bf).filter(function (f, i, a) { return a.indexOf(f) === i; }).forEach(function (f) { if (!fm.has(f)) fm.set(f, []); fm.get(f).push(s); }); });
  var firms = Array.from(fm, function (e) { return {k: e[0], n: e[1].length, vol: agg(e[1]).vol}; }).sort(function (a, c) { return c.n - a.n || c.vol - a.vol; });
  var comp = firms.filter(function (f) { return f.k !== GS; })[0] || null;
  return {n: rows.length, b: b.length, bvol: bA.vol, g: g.length, gvol: gA.vol, sh: b.length ? g.length / b.length : null,
          missed: bA.vol - gA.vol, firms: firms, comp: comp};
}
function ptsTxt(d) { var r = Math.round(d * 100); return r === 0 ? '<span class="muted">0 pts</span>' : '<span class="' + (r > 0 ? "up" : "down") + '">' + (r > 0 ? "+" : "−") + Math.abs(r) + " pts</span>"; }
function leadOf(k) { var c = (D.coverage || {})[k]; return c && c.lead ? c.lead : ""; }
function renderTerritories(page, w, cur, prv, amh, ap, own) {
  var sec = h("section", {class: "terr" + (own ? " own" : ""), id: "territories"}); page.appendChild(sec);
  var hd = h("div", {class: "sec-h"}, "<h2>" + (own ? "Every region" : "Territories") + "</h2><span class=\"note\">Who wins the brokered deals in each region, and the brokered volume Greysteel was not on · " +
    esc(w.label + ", " + winText(w)) + '</span><span class="tools"></span>');
  sec.appendChild(hd);
  /* every territory, also the ones with no sale in the period */
  var keys = [];
  STATES.forEach(function (st) { regionsOf(st.k).forEach(function (r) { keys.push(st.k + "|" + r); }); });
  var byT = groupBy(cur, terrKey), byP = prv ? groupBy(prv, terrKey) : null;
  var T = keys.map(function (k) {
    var p = k.split("|"), s = terrStats(byT.get(k) || []);
    s.k = k; s.st = p[0]; s.r = p[1]; s.lead = leadOf(k);
    var ps = byP ? terrStats(byP.get(k) || []) : null;
    s.dsh = ps && ps.b >= 3 && s.b >= 3 ? s.sh - ps.sh : null;
    return s;
  });
  var TK = {}; T.forEach(function (t) { TK[t.k] = t; });
  var label = function (t) { return t.st === "DC" ? "DC " + t.r : t.r; };
  /* one person's territories (Mason, 2026-12-01): pick a Greysteel lead; ?who= keeps it in the URL */
  var namesOf = function (t) { return t.lead ? t.lead.split(",").map(function (x) { return x.trim(); }).filter(Boolean) : []; };
  var people = []; T.forEach(function (t) { namesOf(t).forEach(function (n) { if (people.indexOf(n) < 0) people.push(n); }); });
  people.sort(function (a, b) { var la = a.split(" ").slice(-1)[0], lb = b.split(" ").slice(-1)[0]; return la !== lb ? (la < lb ? -1 : 1) : (a < b ? -1 : 1); });
  var who = V.terrWho && (V.terrWho === "-" || people.indexOf(V.terrWho) > -1) ? V.terrWho : "";
  var mine = function (t) { return !who || (who === "-" ? !t.lead : namesOf(t).indexOf(who) > -1); };
  var Tf = T.filter(mine), TfK = Tf.map(function (t) { return t.k; });
  var whoSel = h("select", {class: "who" + (who ? " on" : ""), "aria-label": "Greysteel lead"});
  whoSel.innerHTML = '<option value="">Every Greysteel lead</option>' + people.map(function (n) { return '<option value="' + esc(n) + '"' + (n === who ? " selected" : "") + ">" + esc(n) + "</option>"; }).join("") +
    '<option value="-"' + (who === "-" ? " selected" : "") + ">No lead assigned</option>";
  whoSel.onchange = function () { V.terrWho = whoSel.value; V.terrSel = null; setAtlasPeriod(ap); };
  /* in the page header, left of the period controls (Mason, 2026-12-01) */
  var head = page.querySelector(".atlas-head"), pblk = head && head.querySelector(".period");
  if (pblk) {
    head.classList.add("terr-head");
    var wb = h("div", {class: "whoblk"}, '<span class="caps">Greysteel lead</span>');
    wb.appendChild(whoSel); head.insertBefore(wb, pblk);
  } else hd.querySelector(".tools").appendChild(whoSel);
  if (who) {
    var sm = {n: 0, b: 0, bvol: 0, g: 0, missed: 0};
    Tf.forEach(function (t) { sm.n += t.n; sm.b += t.b; sm.bvol += t.bvol; sm.g += t.g; sm.missed += t.missed; });
    var ws = h("div", {class: "who-sum"}, "<b>" + esc(who === "-" ? "No lead assigned" : who) + "</b><span>" + plural(Tf.length, "territory", "territories") + "</span><span>" + n0(sm.n) + " sales, " + n0(sm.b) + " brokered</span><span>" +
      money(sm.bvol) + ' brokered volume</span><span class="gs">Greysteel ' + pct(sm.b ? sm.g / sm.b : null, 0) + " · " + plural(sm.g, "deal") + '</span><span class="miss">' + money(sm.missed) + ' missed</span><button type="button" class="link">Show every lead</button>');
    ws.querySelector("button").onclick = function () { V.terrWho = ""; V.terrSel = null; setAtlasPeriod(ap); };
    sec.appendChild(ws);
  }
  V.terrMet = V.terrMet || "missed";
  segInto(hd.querySelector(".tools"), [{k: "missed", label: "Missed volume"}, {k: "sh", label: "Greysteel share"}, {k: "b", label: "Brokered sales"}],
    function () { return V.terrMet; }, function (k) { V.terrMet = k; paintMap(); });

  var grid = h("div", {class: "terr-grid"}); sec.appendChild(grid);
  var mapEl = h("div", {class: "terr-map"}); grid.appendChild(mapEl);
  var keyEl = h("div", {class: "terr-key"}); mapEl.appendChild(keyEl);
  var det = h("div", {class: "terr-det"}); grid.appendChild(det);
  var tab = h("div"); sec.appendChild(tab);

  var sel = V.terrSel && TK[V.terrSel] && mine(TK[V.terrSel]) ? V.terrSel : (Tf.length ? Tf : T).slice().sort(function (a, b) { return b.missed - a.missed; })[0].k;

  /* ---- detail */
  function drawDetail() {
    var t = TK[sel], st = ST[t.st];
    var f = blankFilter(t.st); f.regs = new Set([t.r]); if (amh) f.mh = 1;
    if (PERIODS.some(function (x) { return x.k === ap; })) f.p = ap; else if (/^\d{4}$/.test(ap)) { f.y0 = f.y1 = +ap; }
    var top = t.firms.slice(0, 8), gs = t.firms.filter(function (x) { return x.k === GS; })[0];
    if (gs && top.indexOf(gs) < 0) top.push(gs);
    var mx = top.length ? top[0].n : 1;
    det.innerHTML = '<div class="td-h"><span class="stchip">' + t.st + "</span><h3>" + esc(label(t)) + '</h3><span class="muted">' + esc(st.short) + "</span></div>" +
      '<div class="td-lead"><span class="muted">Greysteel lead</span> <b id="tdLead">' + (t.lead ? esc(t.lead) : '<span class="muted">Not assigned</span>') + '</b> <button type="button" class="link" id="tdEdit">' + (t.lead ? "Change" : "Assign") + "</button></div>" +
      '<div class="td-kpi">' +
      "<div><b>" + n0(t.n) + "</b><span>sales</span></div>" +
      "<div><b>" + pct(t.n ? t.b / t.n : null, 0) + "</b><span>brokered (" + n0(t.b) + ")</span></div>" +
      "<div><b>" + money(t.bvol) + "</b><span>brokered volume</span></div>" +
      '<div class="gs"><b>' + pct(t.sh, 0) + "</b><span>Greysteel share · " + plural(t.g, "deal") + (t.dsh != null ? " · " + ptsTxt(t.dsh) : "") + "</span></div>" +
      '<div class="miss"><b>' + money(t.missed) + "</b><span>brokered volume Greysteel was not on</span></div></div>" +
      '<div class="td-firms"><div class="muted small">Firms on its brokered sales, either side</div>' +
      (top.length ? top.map(function (x) {
        return '<div class="tf' + (x.k === GS ? " gs" : "") + '"><span class="nm">' + esc(x.k) + '</span><span class="bar"><i style="width:' + (x.n / mx * 100) + '%"></i></span><span class="num">' + pct(t.b ? x.n / t.b : null, 0) + '</span><span class="muted num">' + n0(x.n) + "</span></div>";
      }).join("") : '<p class="muted">No brokered sales in this period.</p>') +
      (t.b && t.b < 5 ? '<p class="muted small">Few brokered sales here, so the shares move a lot with one deal.</p>' : "") + "</div>" +
      '<div class="td-go"><a class="link" href="' + hrefFor("state", t.st, "brokers", f) + '">Every firm and deal here</a><a class="link" href="' + hrefFor("state", t.st, "sales", f) + '">Sales list</a></div>';
    $("tdEdit").onclick = function () { editLead(t); };
  }
  function editLead(t) {
    var host = det.querySelector(".td-lead");
    host.innerHTML = '<span class="muted">Greysteel lead</span> <input type="text" id="tdIn" maxlength="120" placeholder="Name(s)" value="' + esc(t.lead) + '"> <button type="button" class="btn sm" id="tdSave">Save</button> <button type="button" class="link" id="tdCancel">Cancel</button>';
    var inp = $("tdIn"); inp.focus(); inp.select();
    $("tdCancel").onclick = drawDetail;
    var save = async function () {
      var v = inp.value.trim().replace(/\s+/g, " ");
      if (v === t.lead) { drawDetail(); return; }
      $("tdSave").disabled = true; $("tdSave").textContent = "Saving…";
      var next = Object.assign({}, D.coverage || {});
      if (v) next[t.k] = {lead: v, by: D.me ? D.me.email : "", at: new Date().toISOString().slice(0, 10)}; else delete next[t.k];
      var doc = {_note: "Which Greysteel broker covers each territory (key: state|region). Edited on the MAMF Deals front page.", coverage: next};
      try {
        var res = await api("/" + ROUTE_BASE + "/commit", {method: "POST", body: JSON.stringify({message: "Territory lead: " + t.k + " = " + (v || "(none)"), event: "mamfdeals:coverage",
          files: [{path: "coverage.json", content: b64utf8(JSON.stringify(doc, null, 1) + "\n"), base: D.files["coverage.json"] || null}]})});
        D.files["coverage.json"] = res.files["coverage.json"]; D.coverage = next;
        t.lead = v; drawDetail(); drawTable(); toast(v ? label(t) + ": " + v : label(t) + ": lead cleared");
      } catch (e) {
        toast(e.status === 409 ? "Someone else changed a lead just now. Reload and try again." : (e.message || String(e)));
        $("tdSave").disabled = false; $("tdSave").textContent = "Save";
      }
    };
    $("tdSave").onclick = save;
    inp.onkeydown = function (e) { if (e.key === "Enter") save(); if (e.key === "Escape") drawDetail(); };
  }

  /* ---- table */
  var sortK = V.terrSort || "missed", sortD = V.terrSortD || -1;
  var COLS = [
    {k: "name", label: "Territory", v: function (t) { return t.st + label(t); }, td: function (t) { return '<td><span class="stchip">' + t.st + "</span> " + esc(label(t)) + "</td>"; }},
    {k: "lead", label: "Greysteel lead", v: function (t) { return t.lead || "~"; }, td: function (t) { return '<td class="lead">' + (t.lead ? namesOf(t).map(function (n) { return n === who ? "<b>" + esc(n) + "</b>" : esc(n); }).join(", ") : '<span class="dash">—</span>') + "</td>"; }},
    {k: "n", label: "Sales", r: 1, v: function (t) { return t.n; }, td: function (t) { return '<td class="r num">' + n0(t.n) + "</td>"; }},
    {k: "b", label: "Brokered", r: 1, v: function (t) { return t.b; }, td: function (t) { return '<td class="r num">' + n0(t.b) + ' <span class="muted small">' + pct(t.n ? t.b / t.n : null, 0) + "</span></td>"; }},
    {k: "bvol", label: "Brokered volume", r: 1, v: function (t) { return t.bvol; }, td: function (t) { return '<td class="r num">' + money(t.bvol) + "</td>"; }},
    {k: "sh", label: "Greysteel", r: 1, v: function (t) { return t.sh == null ? -1 : t.sh; }, td: function (t) { return '<td class="r num gsc">' + (t.g ? pct(t.sh, 0) + ' <span class="muted small">' + plural(t.g, "deal") + "</span>" : '<span class="dash">—</span>') + "</td>"; }},
    {k: "dsh", label: "Change", r: 1, v: function (t) { return t.dsh == null ? -9 : t.dsh; }, td: function (t) { return '<td class="r num">' + (t.dsh == null ? '<span class="dash">—</span>' : ptsTxt(t.dsh)) + "</td>"; }},
    {k: "comp", label: "Top competitor", v: function (t) { return t.comp ? t.comp.n : -1; }, td: function (t) { return '<td class="co">' + (t.comp ? esc(t.comp.k) + ' <span class="muted small">' + pct(t.b ? t.comp.n / t.b : null, 0) + "</span>" : '<span class="dash">—</span>') + "</td>"; }},
    {k: "missed", label: "Missed volume", r: 1, v: function (t) { return t.missed; }, td: function (t) { return '<td class="r num miss">' + money(t.missed) + "</td>"; }}
  ];
  function drawTable() {
    var c = COLS.filter(function (x) { return x.k === sortK; })[0];
    var rows = Tf.slice().sort(function (a, b) { var x = c.v(a), y = c.v(b); return (x < y ? -1 : x > y ? 1 : 0) * sortD; });
    tab.innerHTML = '<div class="tbl-wrap"><table class="t terr-t"><thead><tr>' + COLS.map(function (x) {
      return '<th class="sort' + (x.r ? " r" : "") + '" data-k="' + x.k + '" title="' + (x.k === "missed" ? "Brokered sales volume Greysteel was not on" : x.k === "sh" ? "Greysteel’s share of brokered sales (either side)" : x.k === "dsh" ? "Greysteel share against the same length of time before" : "") + '">' + x.label + '<span class="ar">' + (x.k === sortK ? (sortD < 0 ? "↓" : "↑") : "") + "</span></th>";
    }).join("") + "</tr></thead><tbody>" + rows.map(function (t) {
      return '<tr class="click' + (t.k === sel ? " on" : "") + '" data-k="' + esc(t.k) + '">' + COLS.map(function (x) { return x.td(t); }).join("") + "</tr>";
    }).join("") + '</tbody></table></div><div class="t-more">' + plural(Tf.length, "territory", "territories") + (who ? " of " + T.length : "") + " · click a row for its firms, a column to sort</div>";
    tab.querySelectorAll("th[data-k]").forEach(function (th) { th.onclick = function () { var k = th.dataset.k; if (k === sortK) sortD = -sortD; else { sortK = k; sortD = k === "name" || k === "lead" ? 1 : -1; } V.terrSort = sortK; V.terrSortD = sortD; drawTable(); }; });
    tab.querySelectorAll("tr[data-k]").forEach(function (tr) { tr.onclick = function () { select(tr.dataset.k, true); sec.scrollIntoView({behavior: "smooth", block: "start"}); }; });
  }
  function select(k, fly) {
    sel = k; V.terrSel = k; drawDetail(); drawTable();
    if (tmap && tmap._ready) {
      if (tmap._sel) tmap.setFeatureState({source: "terr", id: tmap._sel}, {sel: false});
      tmap._sel = k; tmap.setFeatureState({source: "terr", id: k}, {sel: true});
      if (fly && tmap._bounds[k]) tmap.fitBounds(tmap._bounds[k], {padding: 60, maxZoom: TK[k].st === "DC" ? 12.5 : 8.5, duration: 600});
    }
  }

  /* ---- map */
  var tmap = null;
  function metricOf(t) { return V.terrMet === "sh" ? (t.b ? t.sh : null) : V.terrMet === "b" ? t.b : t.missed; }
  function paintMap() {
    var vals = T.map(metricOf).filter(function (v) { return v != null; }), mx = d3.max(vals) || 1;
    var sc = V.terrMet === "sh" ? d3.interpolateRgb("#e8effb", "#1f5fd6") : V.terrMet === "b" ? d3.interpolateRgb("#efede7", "#3a4654") : d3.interpolateRgb("#f6eee2", "#a4502f");
    var col = function (v) { return v == null || !v ? "#f1f0eb" : sc(.12 + .88 * Math.sqrt(v / mx)); };
    if (who) { vals = Tf.map(metricOf).filter(function (v) { return v != null; }); mx = d3.max(vals) || 1; }
    keyEl.innerHTML = '<span>' + (V.terrMet === "sh" ? "Greysteel share of brokered sales" : V.terrMet === "b" ? "Brokered sales" : "Brokered volume Greysteel was not on") + "</span>" +
      '<i style="background:linear-gradient(90deg,' + col(mx * .02) + "," + col(mx * .25) + "," + col(mx) + ')"></i><span class="num">0 – ' + (V.terrMet === "sh" ? pct(mx, 0) : V.terrMet === "b" ? n0(mx) : money(mx)) + "</span>";
    if (!tmap || !tmap._ready) return;
    var expr = ["match", ["get", "k"]];
    T.forEach(function (t) { expr.push(t.k, mine(t) ? col(metricOf(t)) : "#e9e7e1"); });
    expr.push("#f1f0eb");
    tmap.setPaintProperty("terr-fill", "fill-color", expr);
    tmap.setPaintProperty("terr-fill", "fill-opacity", who && TfK.length ? ["match", ["get", "k"], TfK, .88, .35] : .82);
  }
  paintMap(); drawDetail(); drawTable();
  if (!window.maplibregl) { mapEl.insertAdjacentHTML("beforeend", '<div class="map-empty">The map library did not load.</div>'); return; }
  var box = h("div", {class: "terr-gl"}); mapEl.insertBefore(box, keyEl);
  tmap = new maplibregl.Map({container: box, style: STYLE, attributionControl: {compact: true}, fadeDuration: 0, dragRotate: false, pitchWithRotate: false, cooperativeGestures: false,
    center: [-77.6, 39.2], zoom: 5.6, maxZoom: 14, renderWorldCopies: false});
  tmap.addControl(new maplibregl.NavigationControl({showCompass: false}), "top-right");
  tmap.touchZoomRotate.disableRotation();
  V.map = tmap;
  tmap.on("load", function () {
    loadTopo().then(function (topo) {
      if (V.map !== tmap) return;
      var feats = [], bounds = {};
      STATES.forEach(function (st) {
        regionPolygons(st.k, topo).features.forEach(function (f) {
          var k = st.k + "|" + f.properties.r; f.properties = {k: k}; feats.push(f); bounds[k] = bboxOf(f);
        });
      });
      tmap._bounds = bounds;
      var fc = {type: "FeatureCollection", features: feats}, bb = bboxOf(feats.filter(function (f) { return f.properties.k.slice(0, 2) !== "DC"; }).map(function (f) { return f.geometry.coordinates; }));
      if (who && TfK.length) {   /* zoom to the person's territories */
        bb = [[180, 90], [-180, -90]];
        TfK.forEach(function (k) { var b = bounds[k]; if (!b) return; bb[0][0] = Math.min(bb[0][0], b[0][0]); bb[0][1] = Math.min(bb[0][1], b[0][1]); bb[1][0] = Math.max(bb[1][0], b[1][0]); bb[1][1] = Math.max(bb[1][1], b[1][1]); });
      }
      tmap.fitBounds(bb, {padding: 24, duration: 0, maxZoom: 11});
      tmap.addSource("terr", {type: "geojson", data: fc, promoteId: "k"});
      tmap.addLayer({id: "terr-fill", type: "fill", source: "terr", paint: {"fill-color": "#f1f0eb", "fill-opacity": .82}});
      tmap.addLayer({id: "terr-line", type: "line", source: "terr", paint: {
        "line-color": ["case", ["boolean", ["feature-state", "sel"], false], "#15181c", ["boolean", ["feature-state", "hot"], false], "#1f5fd6", "#ffffff"],
        "line-width": ["case", ["boolean", ["feature-state", "sel"], false], 2.4, ["boolean", ["feature-state", "hot"], false], 2, .8]}});
      tmap._ready = true;
      paintMap();
      tmap._sel = sel; tmap.setFeatureState({source: "terr", id: sel}, {sel: true});
      var hot = null, pop = new maplibregl.Popup({closeButton: false, closeOnClick: false, offset: 12, maxWidth: "280px"});
      tmap.on("mousemove", "terr-fill", function (e) {
        var k = e.features[0].properties.k, t = TK[k]; tmap.getCanvas().style.cursor = "pointer";
        if (k !== hot) { if (hot) tmap.setFeatureState({source: "terr", id: hot}, {hot: false}); hot = k; tmap.setFeatureState({source: "terr", id: k}, {hot: true}); }
        if (!t) return;
        pop.setLngLat(e.lngLat).setHTML('<div class="pop"><div class="h">' + esc(label(t)) + " <span class=\"muted\">" + t.st + '</span></div><div class="f"><span>Greysteel <b>' + (t.b ? pct(t.sh, 0) : "—") + "</b></span><span>" + n0(t.b) + " brokered</span></div>" +
          '<div class="a">Missed ' + money(t.missed) + (t.comp ? " · top: " + esc(t.comp.k) : "") + (t.lead ? "<br>Lead: " + esc(t.lead) : "") + "</div></div>").addTo(tmap);
      });
      tmap.on("mouseleave", "terr-fill", function () { if (hot) tmap.setFeatureState({source: "terr", id: hot}, {hot: false}); hot = null; tmap.getCanvas().style.cursor = ""; pop.remove(); });
      tmap.on("click", "terr-fill", function (e) { select(e.features[0].properties.k, false); });
    }).catch(function (e) { console.error("territory map:", e); });
  });
}
function setAtlasPeriod(p) {
  var q = [p === "12m" ? "" : "p=" + p, V.amh ? "mh=1" : "", V.route === "territories" && V.terrWho ? "who=" + encodeURIComponent(V.terrWho) : ""].filter(Boolean).join("&");
  history.replaceState(null, "", (V.route === "territories" ? "#/territories" : "#/") + (q ? "?" + q : ""));
  onRoute();
}
/* a market page opened from the Markets page starts on every year (Mason, 2026-11-30); only the
   manufactured-housing choice carries over */
function stateHref(k) {
  var f = blankFilter(k);
  if (V.amh) f.mh = 1;
  return hrefFor("state", k, null, f);
}
function atlasHot(k) {
  document.querySelectorAll(".st, .st-label, .lrow, .inset-ring").forEach(function (el) { el.classList.toggle("on", !!k && el.dataset.st === k); });
  var A = D.atlas, d = A && k && A.shapeD[k];
  if (A && A.ring && A.ring.isConnected) { if (d) A.ring.setAttribute("d", d); A.ring.classList.toggle("on", !!d); }
}
function goState(k) {
  var A = D.atlas;
  if (!A || matchMedia("(prefers-reduced-motion: reduce)").matches) { location.hash = stateHref(k, V.ap); return; }
  /* zoom the chosen market to fill the frame, then go */
  var b = A.bounds[k], W = A.W, H = A.H, dx = b[1][0] - b[0][0], dy = b[1][1] - b[0][1];
  var sc = Math.min(8, .9 / Math.max(dx / W, dy / H)), tx = W / 2 - sc * (b[0][0] + b[1][0]) / 2, ty = H / 2 - sc * (b[0][1] + b[1][1]) / 2;
  /* the timer covers a background tab, where animation frames (and so the transition's end) never come */
  var done = false, go = function () { if (!done) { done = true; location.hash = stateHref(k, V.ap); } };
  A.g.transition().duration(420).ease(d3.easeCubicInOut).attr("transform", "translate(" + tx + "," + ty + ") scale(" + sc + ")")
    .style("opacity", .35).on("end", go);
  setTimeout(go, 520);
}
function drawAtlas(wrap, topo, byState) {
  var W = 900, H = 640;
  var states = topojson.feature(topo, topo.objects.states).features;
  var focus = states.filter(function (f) { return STATES.some(function (s) { return s.fips === f.id; }); });
  var proj = d3.geoConicConformal().parallels([37.3, 40.6]).rotate([78.4, 0])
    .fitExtent([[30, 30], [W - 150, H - 30]], {type: "FeatureCollection", features: focus});
  proj.clipExtent([[0, 0], [W, H]]);
  var path = d3.geoPath(proj);
  wrap.innerHTML = "";
  var svg = d3.select(wrap).append("svg").attr("viewBox", "0 0 " + W + " " + H).attr("role", "group").attr("aria-label", "Map of the six markets");
  /* neighbours fade out toward the frame, so the six markets read as the subject */
  var defs = svg.append("defs"), rg = defs.append("radialGradient").attr("id", "fade").attr("cx", "46%").attr("cy", "50%").attr("r", "62%");
  rg.append("stop").attr("offset", "55%").attr("stop-color", "#fff");
  rg.append("stop").attr("offset", "100%").attr("stop-color", "#fff").attr("stop-opacity", 0);
  defs.append("mask").attr("id", "fadeMask").append("rect").attr("width", W).attr("height", H).attr("fill", "url(#fade)");
  var g = svg.append("g");
  var ctxStates = states.filter(function (f) { return focus.indexOf(f) < 0; });
  var ctxG = g.append("g").attr("mask", "url(#fadeMask)");
  ctxG.append("g").selectAll("path").data(ctxStates).join("path").attr("class", "ctx").attr("d", path);
  var ctxNames = {"36": "New York", "34": "New Jersey", "39": "Ohio", "21": "Kentucky", "37": "North Carolina", "47": "Tennessee"};
  ctxG.append("g").selectAll("text").data(ctxStates.filter(function (f) { return ctxNames[f.id]; })).join("text").attr("class", "ctx-label")
    .attr("text-anchor", "middle").each(function (f) {
      var c = path.centroid(f); if (!isFinite(c[0])) return;
      var off = {"36": [40, 40], "34": [6, 0], "39": [30, 0], "21": [40, -20], "37": [0, -60], "47": [40, -12]}[f.id] || [0, 0];
      var x = Math.min(W - 40, Math.max(40, c[0] + off[0])), y = Math.min(H - 14, Math.max(16, c[1] + off[1]));
      d3.select(this).attr("x", x).attr("y", y).text(ctxNames[f.id]);
    });
  var stOf = function (f) { return STATES.filter(function (s) { return s.fips === f.id; })[0].k; };
  var shapes = g.append("g").selectAll("path").data(focus.filter(function (f) { return f.id !== "11"; })).join("path")
    .attr("class", "st").attr("d", path).attr("data-st", stOf).attr("tabindex", 0).attr("role", "link")
    .attr("aria-label", function (f) { var k = stOf(f); return ST[k].short + ": " + n0((byState.get(k) || []).length) + " sales"; });
  shapes.on("mouseenter focus", function (e, f) { atlasHot(stOf(f)); }).on("mouseleave blur", function () { atlasHot(null); })
    .on("click", function (e, f) { goState(stOf(f)); })
    .on("keydown", function (e, f) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); goState(stOf(f)); } });
  /* the hovered state's blue outline is drawn on a copy above the map that ignores the mouse: moving the
     shape itself to the front re-fired mouseenter and swallowed the click (Mason, 2026-11-30) */
  var ring = g.append("path").attr("class", "st-ring").attr("aria-hidden", "true");
  var shapeD = {};
  shapes.each(function (f) { shapeD[stOf(f)] = this.getAttribute("d"); });

  /* DC: a dot where it is, and an enlarged inset with its wards */
  var dcF = focus.filter(function (f) { return f.id === "11"; })[0];
  var dcPt = proj([-77.02, 38.9]);
  var inset = [W - 92, H - 160], R = 66;
  var ig = g.append("g").attr("class", "inset").attr("data-st", "DC").style("cursor", "pointer").attr("tabindex", 0).attr("role", "link")
    .attr("aria-label", "Washington, DC: " + n0((byState.get("DC") || []).length) + " sales");
  ig.append("path").attr("class", "leader").attr("d", "M" + dcPt[0] + "," + dcPt[1] + " Q" + (dcPt[0] + 60) + "," + (dcPt[1] + 40) + " " + (inset[0] - R * .72) + "," + (inset[1] - R * .69));
  ig.append("circle").attr("class", "dot-dc").attr("cx", dcPt[0]).attr("cy", dcPt[1]).attr("r", 3);
  ig.append("circle").attr("class", "inset-ring").attr("data-st", "DC").attr("cx", inset[0]).attr("cy", inset[1]).attr("r", R);
  var dproj = d3.geoMercator().fitExtent([[inset[0] - R * .62, inset[1] - R * .62], [inset[0] + R * .62, inset[1] + R * .62]], dcF);
  var dpath = d3.geoPath(dproj);
  ig.append("path").attr("class", "st").attr("data-st", "DC").attr("d", dpath(dcF)).style("pointer-events", "none");
  if (D.wards) ig.append("g").selectAll("path").data(D.wards.features).join("path").attr("d", dpath)
    .attr("fill", "none").attr("stroke", "var(--rule-2)").attr("stroke-width", .7).style("pointer-events", "none");
  ig.on("mouseenter focus", function () { atlasHot("DC"); }).on("mouseleave blur", function () { atlasHot(null); })
    .on("click", function () { goState("DC"); })
    .on("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); goState("DC"); } });

  /* labels */
  var lab = g.append("g");
  STATES.forEach(function (s) {
    var p = s.k === "DC" ? [inset[0], inset[1] + R + 20] : proj(s.label);
    /* Delaware's label sits off the coast, tied to it by a short leader */
    if (s.k === "DE") { var c = proj([-75.09, 38.74]); lab.append("path").attr("class", "leader").attr("d", "M" + c[0] + "," + c[1] + " L" + (p[0] - 5) + "," + (p[1] - 4)); }
    var t = lab.append("text").attr("class", "st-label").attr("data-st", s.k).attr("text-anchor", s.k === "DE" ? "start" : "middle").attr("transform", "translate(" + p[0] + "," + p[1] + ")");
    t.append("tspan").attr("class", "n").attr("x", 0).attr("y", 0).text(s.k === "DC" ? "Washington, DC" : s.short);
    t.append("tspan").attr("class", "c").attr("x", 0).attr("y", 16).text(n0((byState.get(s.k) || []).length) + " sales");
  });
  var bounds = {};
  focus.forEach(function (f) { bounds[stOf(f)] = path.bounds(f); });
  bounds.DC = [[inset[0] - R, inset[1] - R], [inset[0] + R, inset[1] + R]];
  D.atlas = {g: g, bounds: bounds, W: W, H: H, ring: ring.node(), shapeD: shapeD};
  wrap.appendChild(h("div", {class: "atlas-hint"}, matchMedia("(hover: none)").matches ? "Tap a market to open it." : "Hover a market to compare; click to open it."));
}

/* ================================================================== STATE */
function renderState(app) {
  var st = V.st, S = ST[st], rowsAll = D.sales.filter(function (s) { return s.st === st; });
  var page = h("div", {class: "page"}); app.appendChild(page);
  var head = h("div");
  head.innerHTML = '<a class="back" href="#/">← All markets</a>' +
    '<div class="page-head"><div><h1>' + esc(S.short) + '</h1><p class="lede">' + n0(rowsAll.length) + " sales of 5+ unit buildings since " + Y0 + " · " +
    plural(regionsOf(st).length, st === "DC" ? "ward" : "region") + (st === "DC" ? " (2022 boundaries)" : "") + "</p></div></div>";
  page.appendChild(head);
  var tabs = [["overview", "Overview"], ["sales", "Sales"], ["brokers", "Brokers"], ["parties", "Buyers & sellers"]];
  var nav = h("nav", {class: "subnav", "aria-label": S.short + " sections"});
  tabs.forEach(function (t) {
    var a = h("a", {href: hrefFor("state", st, t[0], V.f), class: V.tab === t[0] ? "on" : ""}, t[1]);
    if (V.tab === t[0]) a.setAttribute("aria-current", "page");
    nav.appendChild(a);
  });
  page.appendChild(nav);
  var bar = h("div", {class: "filters"}); page.appendChild(bar);
  var body = h("div"); page.appendChild(body);
  V.body = body; V.bar = bar;
  buildFilterBar(bar, function () { renderStateBody(); });
  renderStateBody();
}
function renderStateBody() {
  var body = V.body; syncUrl();
  updateFilterBar();
  /* keep the map, rebuild the rest */
  if (V.tab === "overview") {
    if (!V.map || !body.querySelector(".over")) { body.innerHTML = ""; overviewSkeleton(body); }
    fillOverview();
  } else {
    if (V.map) { try { V.map.remove(); } catch (e) {} V.map = null; }
    body.innerHTML = "";
    if (V.tab === "sales") salesTable(body, filtered(V.f), false);
    else if (V.tab === "brokers") renderBrokers(body);
    else if (V.tab === "parties") renderParties(body);
  }
}

/* ---------------------------------------------------------------- filter bar */
function buildFilterBar(bar, onChange) {
  V.onF = onChange;
  bar.innerHTML = "";
  var pg = h("div", {class: "fgroup"}, '<span class="caps">Period</span>');
  var pseg = h("div", {class: "seg pseg", role: "group", "aria-label": "Period"});
  PERIODS.concat([{k: "", short: "All"}]).forEach(function (x) {
    var b = h("button", {type: "button", "data-p": x.k, title: x.label || "Every year since " + Y0}, x.short);
    b.addEventListener("click", function () { V.f.p = x.k || null; V.f.y0 = Y0; V.f.y1 = D.y1; V.onF(); });
    pseg.appendChild(b);
  });
  pg.appendChild(pseg); bar.appendChild(pg);
  var yg = h("div", {class: "fgroup"}, '<span class="caps">Or pick years</span>');
  var ys = h("div", {class: "years", role: "group", "aria-label": "Sale years. Click one year, drag or shift-click for a range."});
  for (var y = Y0; y <= D.y1; y++) {
    var b = h("button", {class: "yr", "data-y": y, type: "button"}, "<i></i><span>" + y + "</span>");
    ys.appendChild(b);
  }
  yg.appendChild(ys); bar.appendChild(yg);
  var drag = null;
  ys.addEventListener("pointerdown", function (e) {
    var b = e.target.closest(".yr"); if (!b) return;
    var y = +b.dataset.y, f = V.f;
    e.preventDefault();
    if (e.shiftKey) { drag = {a: f.y0, moved: true}; setYears(Math.min(drag.a, y), Math.max(drag.a, y)); return; }
    drag = {a: y, moved: false, was: f.p ? [0, 0] : [f.y0, f.y1]};
    ys.setPointerCapture(e.pointerId);
  });
  ys.addEventListener("pointermove", function (e) {
    if (!drag) return;
    var el = document.elementFromPoint(e.clientX, e.clientY), b = el && el.closest(".yr");
    if (!b) return;
    var y = +b.dataset.y;
    if (y !== drag.a || drag.moved) { drag.moved = true; setYears(Math.min(drag.a, y), Math.max(drag.a, y), true); }
  });
  ys.addEventListener("pointerup", function () {
    if (!drag) return;
    var d = drag; drag = null;
    if (d.moved) { V.onF(); return; }
    var f = V.f;
    if (d.was[0] === d.a && d.was[1] === d.a) setYears(Y0, D.y1); else setYears(d.a, d.a);
  });
  ys.addEventListener("keydown", function (e) {
    var b = e.target.closest(".yr"); if (!b) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault(); var y = +b.dataset.y, f = V.f;
      if (e.shiftKey) setYears(Math.min(f.y0, y), Math.max(f.y1, y));
      else if (f.y0 === y && f.y1 === y) setYears(Y0, D.y1); else setYears(y, y);
    }
  });

  var rg = h("div", {class: "fgroup"}, '<span class="caps">' + (V.f.st ? (V.f.st === "DC" ? "Wards" : "Regions") : "Markets") + "</span>");
  var chips = h("div", {class: "chips"});
  regionsOf(V.f.st).filter(function (r) { return V.f.mh !== 2 || D.sales.some(function (s) { return s.mh && s.st === r; }); }).forEach(function (r) {
    var c = h("button", {class: "chip", type: "button", "data-r": r, "aria-pressed": "false"},
      '<span class="sw" style="background:' + regionColor(V.f.st, r) + '"></span>' + esc(V.f.st ? r : ST[r].short));
    c.addEventListener("click", function () { toggleRegion(r); });
    c.addEventListener("mouseenter", function () { hotRegion(r); });
    c.addEventListener("mouseleave", function () { hotRegion(null); });
    chips.appendChild(c);
  });
  rg.appendChild(chips); bar.appendChild(rg);

  var sg = h("div", {class: "fgroup"}, '<span class="caps">Units</span>');
  var seg = h("div", {class: "seg", role: "group", "aria-label": "Building size"});
  [{k: null, label: "All"}].concat(SIZES).forEach(function (z) {
    var b = h("button", {type: "button", "data-z": z.k || ""}, z.label);
    b.addEventListener("click", function () { toggleSize(z.k); });
    seg.appendChild(b);
  });
  sg.appendChild(seg); bar.appendChild(sg);

  var og = h("div", {class: "fgroup"}, '<span class="caps">&nbsp;</span>');
  var al = h("label", {class: "check", title: "Leaves out CoStar\u2019s non-arms-length sales, transfers where buyer and seller are the same company, and unit or condo transfers under $10K a unit"},
    '<input type="checkbox"> Market sales only');
  al.querySelector("input").addEventListener("change", function (e) { V.f.al = e.target.checked; V.onF(); });
  og.appendChild(al);
  if (V.f.mh !== 2) {
    var mh = h("label", {class: "check mhchk", title: "Manufactured housing (mobile home parks) is kept apart from MAMF Deals; tick to count it here too"},
      '<input type="checkbox"> Include manufactured housing');
    mh.querySelector("input").addEventListener("change", function (e) { V.f.mh = e.target.checked ? 1 : 0; V.onF(); });
    og.appendChild(mh);
  }
  og.style.cssText = "display:flex;gap:4px 18px;flex-wrap:wrap;align-items:flex-end";
  bar.appendChild(og);

  var reset = h("button", {class: "freset", type: "button"}, '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg><span>Clear filters</span>');
  reset.addEventListener("click", function () { var q = V.f.q; V.f = blankFilter(V.f.st); V.f.q = V.tab === "sales" || V.route === "sales" ? q : ""; V.onF(); });
  bar.appendChild(reset);
  bar.appendChild(h("div", {class: "fsummary", "aria-live": "polite"}));
}
function setYears(a, b, quiet) { V.f.p = null; V.f.y0 = a; V.f.y1 = b; if (quiet) updateFilterBar(); else V.onF(); }
/* multi-select: nothing picked = everything; each click adds or removes one; picking them all (or
   removing the last) goes back to everything */
function toggleIn(set, k, n) {
  var s = new Set(set || []);
  if (s.has(k)) s.delete(k); else s.add(k);
  return !s.size || s.size === n ? null : s;
}
function toggleRegion(r) { V.f.regs = toggleIn(V.f.regs, r, regionsOf(V.f.st).length); V.onF(); }
function toggleSize(k) { V.f.size = k ? toggleIn(V.f.size, k, SIZES.length) : null; V.onF(); }
function updateFilterBar() {
  var bar = V.bar, f = V.f; if (!bar) return;
  var base = filtered(f, "y"), counts = {}, fy = fYears(f);
  bar.querySelectorAll(".pseg button").forEach(function (b) { b.setAttribute("aria-pressed", (b.dataset.p ? f.p === b.dataset.p : !f.p && f.y0 === Y0 && f.y1 === D.y1) ? "true" : "false"); });
  base.forEach(function (s) { counts[s._y] = (counts[s._y] || 0) + 1; });
  var mx = Math.max.apply(null, Object.values(counts).concat([1]));
  bar.querySelectorAll(".yr").forEach(function (b) {
    var y = +b.dataset.y, n = counts[y] || 0;
    b.querySelector("i").style.height = Math.max(2, Math.round(n / mx * 26)) + "px";
    var inR = fy.indexOf(y) > -1;
    b.classList.toggle("in", inR); b.classList.toggle("soft", !!f.p && inR);
    b.setAttribute("aria-pressed", inR ? "true" : "false");
    b.title = y + ": " + plural(n, "sale") + (y === D.y1 ? " (through " + fdate(D.asOf) + ")" : "");
  });
  var rc = {}; filtered(f, "r").forEach(function (s) { var k = regOf(s, f.st); rc[k] = (rc[k] || 0) + 1; });
  bar.querySelectorAll(".chip").forEach(function (c) {
    var r = c.dataset.r, sel = !!f.regs && f.regs.has(r);
    c.setAttribute("aria-pressed", sel ? "true" : "false");
    c.classList.toggle("off", !!f.regs && !sel);
    c.title = (f.st ? r : ST[r].short) + ": " + plural(rc[r] || 0, "sale") + ". Click to " + (sel ? "remove it from" : "add it to") + " the selection.";
  });
  bar.querySelectorAll(".seg button[data-z]").forEach(function (b) { var z = b.dataset.z; b.setAttribute("aria-pressed", (z ? !!f.size && f.size.has(z) : !f.size) ? "true" : "false"); });
  bar.querySelector(".check input").checked = f.al;
  var mhc = bar.querySelector(".mhchk input"); if (mhc) mhc.checked = f.mh === 1;
  var nf = fCount(f), rb = bar.querySelector(".freset");
  rb.classList.toggle("on", nf > 0); rb.disabled = !nf;
  rb.querySelector("span").textContent = nf ? "Clear " + plural(nf, "filter") : "No filters";
  var rows = filtered(f), tot = D.sales.filter(function (s) { return (!f.st || s.st === f.st) && (f.mh === 2 ? s.mh : f.mh || !s.mh); }).length, bits = [];
  if (f.p) bits.push(winOf(f.p).label + " (" + winText(winOf(f.p)) + ")");
  else if (f.y0 !== Y0 || f.y1 !== D.y1) bits.push(f.y0 === f.y1 ? String(f.y0) : f.y0 + "–" + f.y1);
  if (f.regs) bits.push(Array.from(f.regs).map(function (r) { return f.st ? r : ST[r].short; }).join(", "));
  if (f.size) bits.push(SIZES.filter(function (z) { return f.size.has(z.k); }).map(function (z) { return z.label; }).join(", ") + " units");
  if (!f.al) bits.push("incl. non-market transfers");
  if (f.mh === 1) bits.push("incl. manufactured housing");
  if (f.q) bits.push("“" + esc(f.q) + "”");
  bar.querySelector(".fsummary").innerHTML = "Showing <b>" + n0(rows.length) + "</b> of " + n0(tot) + " sales" + (bits.length ? " · " + bits.join(" · ") : "");
}
function hotRegion(r) {
  if (V.map && V.map._hot !== undefined) V.map._setHot(r);
}

/* ---------------------------------------------------------------- overview */
function overviewSkeleton(body) {
  var st = V.st;
  body.innerHTML =
    '<div class="over"><div><div class="mapbox" id="map"><div class="map-mode" id="mapMode"></div><div class="map-legend" id="mapLegend"></div></div></div>' +
    '<div><div class="kpis" id="kpis"></div><div class="disclaimer" id="disc"></div></div></div>' +
    '<section class="sec"><div class="sec-h"><h2>By year</h2><span class="note" id="yrNote"></span><span class="tools" id="yrTools"></span></div><div class="legend" id="yrLegend"></div><div class="chart" id="yrChart"></div></section>' +
    '<section class="sec"><div class="sec-h"><h2>By ' + (!st ? "market" : st === "DC" ? "ward" : "region") + '</h2><span class="note">Click a row to focus the dashboard on it</span></div><div id="regTable"></div></section>' +
    '<section class="sec"><div class="sec-h"><h2>Size and ' + (!st ? "market" : st === "DC" ? "ward" : "region") + '</h2><span class="note" id="szNote"></span><span class="tools" id="szTools"></span></div><div id="szTable"></div></section>' +
    '<div class="cols"><section class="sec"><div class="sec-h"><h2>Brokerages</h2><span class="note">Listing side, as in the workbook</span><span class="tools">' + (st ? '<a class="link" href="' + hrefFor("state", st, "brokers", V.f) + '" id="brkMore">All brokers</a>' : "") + '</span></div><div id="firmTable"></div><div class="legend" id="firmLegend" style="margin-top:18px"></div><div class="chart" id="firmChart"></div></section>' +
    '<section class="sec"><div class="sec-h"><h2>Submarkets</h2><span class="note">CoStar submarkets</span></div><div id="subTable"></div></section></div>' +
    (st === "PA" ? '<section class="sec"><div class="sec-h"><h2>Philadelphia by ZIP</h2><span class="note">Philadelphia County only</span><span class="tools" id="zipTools"></span></div><div id="zipTable"></div></section>' : "");
  V.yrMetric = V.yrMetric || "n"; V.szMetric = V.szMetric || "n"; V.zipMetric = V.zipMetric || "n";
  segInto($("yrTools"), METRICS, function () { return V.yrMetric; }, function (k) { V.yrMetric = k; drawYearChart(); });
  segInto($("szTools"), METRICS, function () { return V.szMetric; }, function (k) { V.szMetric = k; drawSizeTable(); });
  if ($("zipTools")) segInto($("zipTools"), METRICS.slice(0, 2), function () { return V.zipMetric; }, function (k) { V.zipMetric = k; drawZipTable(); });
  initStateMap();
}
function segInto(host, opts, get, set) {
  var seg = h("div", {class: "seg", role: "group"});
  opts.forEach(function (o) {
    var b = h("button", {type: "button", "aria-pressed": get() === o.k ? "true" : "false"}, o.label);
    b.addEventListener("click", function () { set(o.k); seg.querySelectorAll("button").forEach(function (x, i) { x.setAttribute("aria-pressed", opts[i].k === get() ? "true" : "false"); }); });
    seg.appendChild(b);
  });
  host.appendChild(seg);
}
function fillOverview() {
  var f = V.f, rows = filtered(f), a = agg(rows);
  V.rows = rows;
  /* comparison: same window one period earlier, same other filters */
  var span = f.y1 - f.y0 + 1, prev = null, vs = "";
  if (f.p) {
    var w = winOf(f.p);
    prev = agg(filtered(Object.assign({}, f, {p: null}), "y").filter(function (s) { return s.date > w.pa && s.date <= w.pb; }));
    vs = " vs prior period";
  } else if (f.y0 - span >= Y0 && f.y1 < D.y1) {
    prev = agg(filtered(Object.assign({}, f, {y0: f.y0 - span, y1: f.y1 - span})));
    vs = " vs " + (f.y0 - span) + (span > 1 ? "–" + (f.y1 - span) : "");
  }
  function delta(cur, old) {
    if (!prev || old == null || cur == null || !old) return "";
    var d = (cur - old) / old;
    return ' <span class="' + (d >= 0 ? "up" : "down") + '">' + (d >= 0 ? "↑" : "↓") + Math.abs(Math.round(d * 100)) + "%</span>";
  }
  if (!prev) vs = "";
  $("kpis").innerHTML = [
    ["Sales", n0(a.n), plural(a.units, "unit") + delta(a.n, prev && prev.n) + vs],
    ["Priced volume", money(a.vol), n0(a.priced) + " with a price" + delta(a.vol, prev && prev.vol)],
    ["Average sale", money(a.avg), "mean of priced sales" + delta(a.avg, prev && prev.avg)],
    ["Average $/unit", usd(a.ppu), "median " + usd(a.ppuMed) + delta(a.ppu, prev && prev.ppu)],
    ["Largest sale", (function () { var m = rows.reduce(function (b, s) { return (s.price || 0) > (b ? b.price || 0 : 0) ? s : b; }, null); return m ? money(m.price) : "—"; })(),
      (function () { var m = rows.reduce(function (b, s) { return (s.price || 0) > (b ? b.price || 0 : 0) ? s : b; }, null); return m ? '<button class="link" data-open="' + m.id + '">' + esc(m.name || m.addr) + "</button>" : ""; })()],
    ["Median size", n0(median(rows.map(function (s) { return s.units || 0; }))) + " units", "largest " + n0(Math.max.apply(null, rows.map(function (s) { return s.units || 0; }).concat([0]))) + " units"]
  ].map(function (k) { return '<div class="kpi"><div class="k">' + k[0] + '</div><div class="v num">' + k[1] + '</div><div class="s">' + k[2] + "</div></div>"; }).join("");
  $("kpis").querySelectorAll("[data-open]").forEach(function (b) { b.onclick = function () { openSale(b.dataset.open, rows); }; });
  var unpriced = a.n - a.priced, nm = f.al ? filtered(Object.assign({}, f, {al: false})).length - a.n : rows.filter(function (s) { return s._nm; }).length;
  $("disc").innerHTML = (unpriced ? n0(unpriced) + " of these sales have no recorded price; they count toward sales and units but not volume or averages. " : "") +
    (nm ? (f.al ? n0(nm) + ' non-market transfers are left out (non-arms-length, buyer = seller, or under $10K a unit). <button class="link" id="nmShow">Include them</button>. '
                : n0(nm) + ' of these are non-market transfers. <button class="link" id="nmShow">Leave them out</button>. ') : "") +
    "Average $/unit is the mean of each sale’s price per unit.";
  if ($("nmShow")) $("nmShow").onclick = function () { V.f.al = !V.f.al; V.onF(); };
  updateStateMap();
  drawYearChart(); drawRegionTable(); drawSizeTable(); drawFirms(); drawSubmarkets();
  if (V.st === "PA") drawZipTable();
}

/* ---------------------------------------------------------------- year chart */
function drawYearChart() {
  var f = V.f, st = V.st, rows = V.rows, m = METRIC[V.yrMetric];
  var years = fYears(f);
  var regs = regionsOf(st).filter(function (r) { return !f.regs || f.regs.has(r); });
  var by = groupBy(rows, function (s) { return s._y + "|" + regOf(s, st); }), byY = groupBy(rows, function (s) { return s._y; });
  var series = regs.map(function (r) {
    return {key: r, color: regionColor(st, r), vals: years.map(function (y) { var x = by.get(y + "|" + r); return x ? m.of(agg(x)) : (m.stack ? 0 : null); })};
  }).filter(function (s) { return s.vals.some(function (v) { return v; }); });
  var total = years.map(function (y) { var x = byY.get(y); return x ? m.of(agg(x)) : null; });
  $("yrNote").textContent = (m.stack ? "Stacked by " : "Lines by ") + (st === "DC" ? "ward" : "region") + (m.stack ? "" : "; heavy line = all") + (years.indexOf(D.y1) > -1 ? " · " + D.y1 + " runs through " + fdate(D.asOf, true) : "");
  legend($("yrLegend"), series, !m.stack);
  yearChart($("yrChart"), years, series, total, m);
}
function legend(host, series, line) {
  host.innerHTML = series.map(function (s) { return '<span><i class="' + (line ? "ln" : "") + '" style="background:' + s.color + '"></i>' + esc(s.key) + "</span>"; }).join("") +
    (line ? '<span><i class="ln" style="background:var(--ink);height:3px"></i>All</span>' : "");
}
function yearChart(host, years, series, total, m, opt) {
  opt = opt || {};
  var W = Math.max(320, host.clientWidth || 800), H = opt.h || 300, M = {t: 22, r: 12, b: 28, l: 64};
  var x = d3.scaleBand().domain(years).range([M.l, W - M.r]).paddingInner(.28).paddingOuter(.12);
  var stack = m.stack && !opt.line, top;
  if (stack) top = d3.max(years.map(function (y, i) { return d3.sum(series, function (s) { return s.vals[i] || 0; }); })) || 1;
  else top = d3.max(series.map(function (s) { return d3.max(s.vals) || 0; }).concat(total.filter(function (v) { return v != null; }))) || 1;
  var yS = d3.scaleLinear().domain([0, top]).nice(5).range([H - M.b, M.t]);
  host.innerHTML = "";
  var svg = d3.select(host).append("svg").attr("viewBox", "0 0 " + W + " " + H).attr("height", H);
  var tickFmt = m.k === "n" ? d3.format(",") : m.k === "ppu" ? function (v) { return "$" + d3.format(",")(Math.round(v / 1000)) + "K"; } : money;
  var gr = svg.append("g").attr("class", "grid");
  yS.ticks(5).forEach(function (t) {
    gr.append("line").attr("class", t === 0 ? "zero" : "").attr("x1", M.l).attr("x2", W - M.r).attr("y1", yS(t)).attr("y2", yS(t));
    svg.append("g").attr("class", "ax").append("text").attr("x", M.l - 8).attr("y", yS(t) + 4).attr("text-anchor", "end").text(tickFmt(t));
  });
  svg.append("g").attr("class", "ax").selectAll("text").data(years).join("text")
    .attr("x", function (y) { return x(y) + x.bandwidth() / 2; }).attr("y", H - 8).attr("text-anchor", "middle")
    .text(function (y) { return y === D.y1 ? y + "*" : y; });
  if (stack) {
    years.forEach(function (y, i) {
      var acc = 0;
      series.forEach(function (s) {
        var v = s.vals[i] || 0; if (!v) return;
        svg.append("rect").attr("x", x(y)).attr("width", x.bandwidth()).attr("y", yS(acc + v)).attr("height", Math.max(0, yS(acc) - yS(acc + v)))
          .attr("fill", s.color).attr("shape-rendering", "crispEdges");
        acc += v;
      });
      if (acc) svg.append("text").attr("class", "total").attr("x", x(y) + x.bandwidth() / 2).attr("y", yS(acc) - 6).attr("text-anchor", "middle").text(m.k === "n" ? n0(acc) : money(acc));
    });
  } else {
    var line = d3.line().defined(function (d) { return d != null; }).x(function (d, i) { return x(years[i]) + x.bandwidth() / 2; }).y(function (d) { return yS(d); });
    series.forEach(function (s) {
      svg.append("path").attr("d", line(s.vals)).attr("fill", "none").attr("stroke", s.color).attr("stroke-width", 1.6).attr("stroke-linejoin", "round");
      s.vals.forEach(function (v, i) { if (v != null) svg.append("circle").attr("cx", x(years[i]) + x.bandwidth() / 2).attr("cy", yS(v)).attr("r", 2.4).attr("fill", s.color); });
    });
    if (!opt.noTotal) {
      svg.append("path").attr("d", line(total)).attr("fill", "none").attr("stroke", "var(--ink)").attr("stroke-width", 2.6).attr("stroke-linejoin", "round");
      total.forEach(function (v, i) { if (v != null) svg.append("circle").attr("cx", x(years[i]) + x.bandwidth() / 2).attr("cy", yS(v)).attr("r", 3.4).attr("fill", "var(--ink)").attr("stroke", "var(--paper)").attr("stroke-width", 1.5); });
    }
  }
  /* hover columns */
  var cols = svg.append("g");
  years.forEach(function (y, i) {
    var g = cols.append("g").attr("class", "col");
    g.append("rect").attr("class", "hov").attr("x", x(y) - x.step() * x.paddingInner() / 2).attr("width", x.step()).attr("y", M.t - 10).attr("height", H - M.b - M.t + 10);
    g.on("mousemove", function (e) {
      var rows = series.map(function (s) { return [s, s.vals[i]]; }).filter(function (p) { return p[1] != null && p[1] !== 0; }).sort(function (a, b) { return b[1] - a[1]; });
      var html = '<div class="th">' + y + (y === D.y1 ? " · through " + fdate(D.asOf, true) : "") + "</div>" +
        rows.map(function (p) { return '<div class="tr"><span><i style="background:' + p[0].color + '"></i>' + esc(p[0].key) + "</span><span>" + m.fmt(p[1]) + "</span></div>"; }).join("");
      if (total[i] != null && !opt.noTotal) html += '<div class="tr tt"><span>All</span><span>' + m.fmt(stack ? d3.sum(rows, function (p) { return p[1]; }) : total[i]) + "</span></div>";
      tip(html, e);
    }).on("mouseleave", function () { tip(null); });
  });
  if (!host._ro && window.ResizeObserver) {
    var last = W;
    host._ro = new ResizeObserver(debounce(function () { if (Math.abs((host.clientWidth || 0) - last) > 4 && host._redraw) { last = host.clientWidth; host._redraw(); } }, 120));
    host._ro.observe(host);
  }
  host._redraw = function () { yearChart(host, years, series, total, m, opt); };
}

/* ---------------------------------------------------------------- region table */
function inlineBar(v, max, color) {
  return '<div style="display:flex;align-items:center;gap:10px;justify-content:flex-end"><span class="num">' + v[1] + '</span><span style="width:90px;height:8px;background:var(--sunk);border-radius:2px;position:relative;flex:none"><b style="position:absolute;inset:0 auto 0 0;width:' +
    (max ? Math.max(1, v[0] / max * 100) : 0) + "%;background:" + color + ';border-radius:2px"></b></span></div>';
}
function drawRegionTable() {
  var f = V.f, st = V.st, rows = filtered(f, "r"), by = groupBy(rows, function (s) { return regOf(s, st); }), tot = agg(V.rows);
  var regs = regionsOf(st), data = regs.map(function (r) { return {r: r, a: agg(by.get(r) || []), on: !f.regs || f.regs.has(r)}; });
  var mxN = d3.max(data, function (d) { return d.a.n; }), mxV = d3.max(data, function (d) { return d.a.vol; });
  var all = agg(rows);
  var html = '<div class="tbl-wrap"><table class="t"><thead><tr><th>' + (st === "DC" ? "Ward" : "Region") + '</th><th class="r">Sales</th><th class="r">Share</th><th class="r">Volume</th><th class="r">Share</th><th class="r">Avg sale</th><th class="r">Avg $/unit</th><th class="r">Units</th></tr></thead><tbody>';
  data.forEach(function (d) {
    html += '<tr class="click" data-r="' + esc(d.r) + '" style="' + (d.on ? "" : "opacity:.45") + '"><td><span class="chip" style="height:auto;border:0;padding:0;background:none;opacity:1"><span class="sw" style="background:' + regionColor(st, d.r) + '"></span>' + esc(d.r) + "</span></td>" +
      '<td class="r">' + inlineBar([d.a.n, n0(d.a.n)], mxN, regionColor(st, d.r)) + '</td><td class="r muted">' + pct(all.n ? d.a.n / all.n : null, 0) + "</td>" +
      '<td class="r">' + inlineBar([d.a.vol, money(d.a.vol)], mxV, regionColor(st, d.r)) + '</td><td class="r muted">' + pct(all.vol ? d.a.vol / all.vol : null, 0) + "</td>" +
      '<td class="r num">' + money(d.a.avg) + '</td><td class="r num">' + usd(d.a.ppu) + '</td><td class="r num">' + n0(d.a.units) + "</td></tr>";
  });
  html += '</tbody><tfoot><tr><td>' + (f.regs ? "Selected" : "All") + '</td><td class="r num">' + n0(tot.n) + '</td><td></td><td class="r num">' + money(tot.vol) + '</td><td></td><td class="r num">' + money(tot.avg) + '</td><td class="r num">' + usd(tot.ppu) + '</td><td class="r num">' + n0(tot.units) + "</td></tr></tfoot></table></div>";
  $("regTable").innerHTML = html;
  $("regTable").querySelectorAll("tr[data-r]").forEach(function (tr) {
    tr.addEventListener("click", function (e) { toggleRegion(tr.dataset.r, e.ctrlKey || e.metaKey); });
    tr.addEventListener("mouseenter", function () { hotRegion(tr.dataset.r); });
    tr.addEventListener("mouseleave", function () { hotRegion(null); });
  });
}

/* ---------------------------------------------------------------- size x region */
function drawSizeTable() {
  var f = V.f, st = V.st, rows = V.rows, m = METRIC[V.szMetric];
  var regs = regionsOf(st).filter(function (r) { return !f.regs || f.regs.has(r); });
  var by = groupBy(rows, function (s) { return s._sz + "|" + regOf(s, st); });
  var cells = [], mx = 0;
  SIZES.forEach(function (z) { regs.forEach(function (r) { var x = by.get(z.k + "|" + r), v = x ? m.of(agg(x)) : null; cells.push(v); if (v > mx) mx = v; }); });
  $("szNote").textContent = fPeriodLabel(f) + " · " + m.label.toLowerCase() + " by building size";
  var html = '<div class="tbl-wrap"><table class="t heat"><thead><tr><th>Units</th>' + regs.map(function (r) { return '<th class="r">' + esc(r) + "</th>"; }).join("") + '<th class="r">All</th></tr></thead><tbody>';
  SIZES.forEach(function (z) {
    html += "<tr><td>" + z.label + "</td>";
    regs.forEach(function (r) {
      var x = by.get(z.k + "|" + r), v = x ? m.of(agg(x)) : null;
      var a = v && mx ? Math.pow(v / mx, .6) : 0;
      html += '<td class="cell" data-z="' + z.k + '" data-r="' + esc(r) + '" style="background:rgba(47,75,124,' + (a * .32).toFixed(3) + ')">' + (v == null ? '<span class="dash">·</span>' : m.fmt(v)) + "</td>";
    });
    var zr = rows.filter(function (s) { return s._sz === z.k; });
    html += '<td class="cell" style="font-weight:600">' + (zr.length ? m.fmt(m.of(agg(zr))) : "—") + "</td></tr>";
  });
  html += '</tbody><tfoot><tr><td>All</td>' + regs.map(function (r) { var x = rows.filter(function (s) { return regOf(s, st) === r; }); return '<td class="r num">' + (x.length ? m.fmt(m.of(agg(x))) : "—") + "</td>"; }).join("") +
    '<td class="r num">' + (rows.length ? m.fmt(m.of(agg(rows))) : "—") + "</td></tr></tfoot></table></div>";
  $("szTable").innerHTML = html;
  $("szTable").querySelectorAll("td[data-z]").forEach(function (td) {
    td.style.cursor = "pointer";
    td.addEventListener("click", function () { V.f.size = new Set([td.dataset.z]); V.f.regs = new Set([td.dataset.r]); V.onF(); });
    td.title = "Focus on " + td.dataset.z + " units in " + td.dataset.r;
  });
}

/* ---------------------------------------------------------------- brokerages */
function firmRows(rows) {
  return FIRMS.map(function (fm) { var x = rows.filter(function (s) { return s._firm === fm.k; }); return {f: fm, a: agg(x), rows: x}; });
}
function drawFirms() {
  var rows = V.rows, data = firmRows(rows), all = agg(rows);
  var mxN = d3.max(data, function (d) { return d.a.n; }), mxV = d3.max(data, function (d) { return d.a.vol; });
  var html = '<div class="tbl-wrap"><table class="t"><thead><tr><th>Firm</th><th class="r">Sales</th><th class="r">Volume</th><th class="r">Avg $/unit</th><th class="r">Share</th></tr></thead><tbody>';
  data.forEach(function (d) {
    html += '<tr class="' + (d.f.k === "Greysteel" ? "gs" : "") + '"><td>' + esc(d.f.k) + '</td><td class="r">' + inlineBar([d.a.n, n0(d.a.n)], mxN, d.f.c) + '</td><td class="r">' + inlineBar([d.a.vol, money(d.a.vol)], mxV, d.f.c) +
      '</td><td class="r num">' + usd(d.a.ppu) + '</td><td class="r muted">' + pct(all.n ? d.a.n / all.n : null) + "</td></tr>";
  });
  html += "</tbody></table></div>";
  $("firmTable").innerHTML = html;
  var f = V.f, years = fYears(f);
  var series = data.map(function (d) { var by = groupBy(d.rows, function (s) { return s._y; }); return {key: d.f.k, color: d.f.c, vals: years.map(function (y) { return (by.get(y) || []).length; })}; });
  legend($("firmLegend"), series, true);
  $("firmLegend").querySelector("span:last-child").remove();
  if (years.length > 1) yearChart($("firmChart"), years, series, [], METRIC.n, {line: true, noTotal: true, h: 200});
  else $("firmChart").innerHTML = "";
}
function drawSubmarkets() {
  var rows = V.rows, by = groupBy(rows, function (s) { return s.sub || "No submarket"; });
  var data = Array.from(by, function (e) { return {k: e[0], a: agg(e[1]), r: regOf(e[1][0], V.st)}; }).sort(function (a, b) { return b.a.n - a.a.n || b.a.vol - a.a.vol; });
  var host = $("subTable"), lim = host._all ? 1e9 : 12;
  var mx = data.length ? data[0].a.n : 0;
  var html = '<div class="tbl-wrap"><table class="t"><thead><tr><th>Submarket</th><th class="r">Sales</th><th class="r">Volume</th><th class="r">Avg $/unit</th></tr></thead><tbody>';
  data.slice(0, lim).forEach(function (d) {
    html += '<tr class="click" data-k="' + esc(d.k) + '"><td><span class="sw" style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:8px;background:' + regionColor(V.st, d.r) + '"></span>' + esc(d.k) + '</td><td class="r">' + inlineBar([d.a.n, n0(d.a.n)], mx, regionColor(V.st, d.r)) +
      '</td><td class="r num">' + money(d.a.vol) + '</td><td class="r num">' + usd(d.a.ppu) + "</td></tr>";
  });
  html += "</tbody></table></div>" + (data.length > 12 ? '<div class="t-more"><button class="link" id="subAll">' + (host._all ? "Show top 12" : "Show all " + data.length + " submarkets") + "</button></div>" : "");
  host.innerHTML = html;
  if ($("subAll")) $("subAll").onclick = function () { host._all = !host._all; drawSubmarkets(); };
  host.querySelectorAll("tr[data-k]").forEach(function (tr) {
    tr.title = "See these sales";
    tr.onclick = function () { V.f.q = tr.dataset.k.toLowerCase(); location.hash = hrefFor("state", V.st, "sales", V.f); };
  });
}
function drawZipTable() {
  var f = V.f, m = METRIC[V.zipMetric], rows = V.rows.filter(function (s) { return s.county === "Philadelphia"; });
  var years = fYears(f);
  var byZ = groupBy(rows, function (s) { return (s.zip || "").slice(0, 5) || null; });
  var zips = Array.from(byZ.keys()).sort(function (a, b) { return m.of(agg(byZ.get(b))) - m.of(agg(byZ.get(a))); });
  var mx = 0, by = groupBy(rows, function (s) { return (s.zip || "").slice(0, 5) + "|" + s._y; });
  by.forEach(function (v) { var x = m.of(agg(v)); if (x > mx) mx = x; });
  var host = $("zipTable"), lim = host._all ? 1e9 : 15;
  var html = '<div class="tbl-wrap"><table class="t heat"><thead><tr><th>ZIP</th>' + years.map(function (y) { return '<th class="r">' + y + "</th>"; }).join("") + '<th class="r">Total</th></tr></thead><tbody>';
  zips.slice(0, lim).forEach(function (z) {
    html += '<tr><td class="num">' + z + "</td>" + years.map(function (y) { var x = by.get(z + "|" + y), v = x ? m.of(agg(x)) : null, a = v && mx ? Math.pow(v / mx, .6) : 0; return '<td class="cell" style="background:rgba(47,75,124,' + (a * .32).toFixed(3) + ')">' + (v ? m.fmt(v) : '<span class="dash">·</span>') + "</td>"; }).join("") +
      '<td class="cell" style="font-weight:600">' + m.fmt(m.of(agg(byZ.get(z)))) + "</td></tr>";
  });
  html += "</tbody></table></div>" + (zips.length > 15 ? '<div class="t-more"><button class="link" id="zipAll">' + (host._all ? "Show top 15" : "Show all " + zips.length + " ZIP codes") + "</button></div>" : "");
  host.innerHTML = rows.length ? html : '<div class="empty-state">No Philadelphia County sales under these filters.</div>';
  if ($("zipAll")) $("zipAll").onclick = function () { host._all = !host._all; drawZipTable(); };
}

/* ---------------------------------------------------------------- state map */
var STYLE = "https://tiles.openfreemap.org/styles/positron";
function regionPolygons(st, topo) {
  if (!st) {   /* all markets: one polygon per state */
    return {type: "FeatureCollection", features: topojson.feature(topo, topo.objects.states).features
      .filter(function (f) { return STATES.some(function (x) { return x.fips === f.id; }); })
      .map(function (f) { return {type: "Feature", properties: {r: STATES.filter(function (x) { return x.fips === f.id; })[0].k}, geometry: f.geometry}; })};
  }
  if (st === "DC") {
    return {type: "FeatureCollection", features: (D.wards ? D.wards.features : []).map(function (f) { return {type: "Feature", properties: {r: "Ward " + f.properties.WARD}, geometry: f.geometry}; })};
  }
  var S = ST[st], geoms = topo.objects.counties.geometries.filter(function (g) { return String(g.id).slice(0, 2) === S.fips; });
  var byR = {}, fips = D.regions.fips || {};
  geoms.forEach(function (g) {
    var nm = g.properties.name, code = +String(g.id).slice(2), r = fips[g.id];
    if (!r && (st === "VA" || st === "MD") && code >= 510) r = regionMap(st)[normCounty(nm + " city")];
    if (!r) r = regionOf(st, nm);
    if (!r && st === "MD") r = regionMap(st)[normCounty(nm)];
    if (!r) return;
    (byR[r] = byR[r] || []).push(g);
  });
  return {type: "FeatureCollection", features: Object.keys(byR).map(function (r) { return {type: "Feature", properties: {r: r}, geometry: topojson.merge(topo, byR[r])}; })};
}
function initStateMap() {
  var st = V.st, el = $("map");
  if (!window.maplibregl) { el.innerHTML = '<div class="map-empty">The map library did not load.</div>'; return; }
  var S = ST[st];
  var map = new maplibregl.Map({container: el, style: STYLE, attributionControl: {compact: true}, fadeDuration: 0, dragRotate: false, pitchWithRotate: false, cooperativeGestures: false,
    bounds: st === "DC" ? [[-77.12, 38.79], [-76.9, 39.0]] : null, fitBoundsOptions: {padding: 24}, center: [-77.5, 39], zoom: 6, maxZoom: 17.5, renderWorldCopies: false});
  map.addControl(new maplibregl.NavigationControl({showCompass: false}), "top-right");
  map.touchZoomRotate.disableRotation();
  V.map = map; map._hot = null;
  var mode = h("div", {class: "seg", role: "group", "aria-label": "Color points by"});
  V.mapColor = V.mapColor || "region";
  [["region", !st ? "Market" : st === "DC" ? "Ward" : "Region"], ["ppu", "$/unit"], ["year", "Year"]].forEach(function (o) {
    var b = h("button", {type: "button", "aria-pressed": V.mapColor === o[0] ? "true" : "false"}, o[1]);
    b.onclick = function () { V.mapColor = o[0]; mode.querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); }); updateStateMap(); };
    mode.appendChild(b);
  });
  $("mapMode").appendChild(mode);
  map.on("load", function () {
    loadTopo().then(function (topo) {
      if (V.map !== map) return;
      var polys = regionPolygons(st, topo);
      var bb = d3.geoBounds(polys);
      if (st !== "DC" && isFinite(bb[0][0])) map.fitBounds(bb, {padding: 24, duration: 0});
      map.addSource("regions", {type: "geojson", data: polys, promoteId: "r"});
      var colorExpr = ["match", ["get", "r"]];
      regionsOf(st).forEach(function (r) { colorExpr.push(r, regionColor(st, r)); });
      colorExpr.push("#a7acb3");
      map.addLayer({id: "reg-fill", type: "fill", source: "regions", paint: {"fill-color": colorExpr,
        "fill-opacity": ["case", ["boolean", ["feature-state", "hot"], false], .22, ["boolean", ["feature-state", "off"], false], .015, .07]}});
      map.addLayer({id: "reg-line", type: "line", source: "regions", paint: {"line-color": ["case", ["boolean", ["feature-state", "hot"], false], "#1f5fd6", "#6b717a"],
        "line-width": ["case", ["boolean", ["feature-state", "hot"], false], 2.2, .9], "line-opacity": .8}});
      map.addSource("sales", {type: "geojson", data: {type: "FeatureCollection", features: []}});
      map.addLayer({id: "pts", type: "circle", source: "sales", paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, ["interpolate", ["linear"], ["get", "u"], 5, 2.2, 50, 3.6, 300, 6.5], 12, ["interpolate", ["linear"], ["get", "u"], 5, 4, 50, 7, 300, 13]],
        "circle-color": ["get", "c"], "circle-opacity": .86, "circle-stroke-color": "#ffffff", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 6, .5, 12, 1.2]}});
      map.addLayer({id: "pts-hot", type: "circle", source: "sales", filter: ["==", ["get", "id"], ""], paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 7, 12, 13], "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": "#1f5fd6", "circle-stroke-width": 2.2}});
      var hovered = null, pop = new maplibregl.Popup({closeButton: false, closeOnClick: false, offset: 10, maxWidth: "300px"});
      map.on("mousemove", "pts", function (e) {
        var p = e.features[0].properties; map.getCanvas().style.cursor = "pointer";
        map.setFilter("pts-hot", ["==", ["get", "id"], p.id]);
        var s = D.byId[p.id]; if (!s) return;
        pop.setLngLat(e.features[0].geometry.coordinates).setHTML('<div class="pop"><div class="h">' + esc(s.name || s.addr) + '</div><div class="a">' + esc((s.name ? s.addr + ", " : "") + (s.city || "")) +
          '</div><div class="f"><span><b>' + (s.price ? money(s.price) : "No price") + "</b></span><span>" + n0(s.units) + " units</span><span>" + fdate(s.date, true) + '</span></div><div class="go muted">Click for details</div></div>').addTo(map);
      });
      map.on("mouseleave", "pts", function () { map.getCanvas().style.cursor = ""; map.setFilter("pts-hot", ["==", ["get", "id"], ""]); pop.remove(); });
      map.on("click", "pts", function (e) { var id = e.features[0].properties.id; pop.remove(); openSale(id, V.rows.filter(function (s) { return s.geo; })); e.originalEvent._pt = true; });
      map.on("mousemove", "reg-fill", function (e) {
        if (map.queryRenderedFeatures(e.point, {layers: ["pts"]}).length) { setHot(null); return; }
        var r = e.features[0].properties.r; if (r !== hovered) { setHot(r); }
        if (!map.getCanvas().style.cursor) map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", "reg-fill", function () { setHot(null); map.getCanvas().style.cursor = ""; });
      map.on("click", "reg-fill", function (e) { if (e.originalEvent._pt) return; if (map.queryRenderedFeatures(e.point, {layers: ["pts"]}).length) return; toggleRegion(e.features[0].properties.r, e.originalEvent.ctrlKey || e.originalEvent.metaKey); });
      function setHot(r) {
        if (hovered) map.setFeatureState({source: "regions", id: hovered}, {hot: false});
        hovered = r;
        if (r) map.setFeatureState({source: "regions", id: r}, {hot: true});
        if (V.bar) V.bar.querySelectorAll(".chip").forEach(function (c) { c.classList.toggle("hot", c.dataset.r === r); });
      }
      map._setHot = setHot; map._hot = null;
      map._ready = true;
      updateStateMap();
    }).catch(function () {});
  });
}
var YR_C = d3.interpolateRgb("#d9d4c7", "#2f4b7c");
var PPU_C = d3.interpolateRgbBasis(["#e7dfc8", "#c39a45", "#b5643f", "#6d2f2a"]);
function updateStateMap() {
  var map = V.map, f = V.f, st = V.st; if (!map || !map._ready) return;
  var rows = V.rows, colorOf, leg;
  if (V.mapColor === "ppu") {
    var vals = rows.map(function (s) { return s._ppu; }).filter(Boolean).sort(d3.ascending);
    var q = vals.length ? [d3.quantile(vals, .05), d3.quantile(vals, .5), d3.quantile(vals, .95)] : [0, 1, 2];
    var sc = d3.scaleLinear().domain([q[0], q[2]]).clamp(true);
    colorOf = function (s) { return s._ppu ? PPU_C(sc(s._ppu)) : "#b9bdc3"; };
    leg = '<div class="row"><span>' + usd(q[0]) + '</span><span style="flex:1;height:8px;border-radius:2px;background:linear-gradient(90deg,' + [0, .33, .66, 1].map(PPU_C).join(",") + ')"></span><span>' + usd(q[2]) + '</span></div><div class="muted">Median ' + usd(q[1]) + " per unit · grey = no price</div>";
  } else if (V.mapColor === "year") {
    var fy = fYears(f), ya = fy[0], yb = fy[fy.length - 1], span = Math.max(1, yb - ya);
    colorOf = function (s) { return YR_C((s._y - ya) / span); };
    leg = '<div class="row"><span>' + ya + '</span><span style="flex:1;height:8px;border-radius:2px;background:linear-gradient(90deg,' + YR_C(0) + "," + YR_C(1) + ')"></span><span>' + yb + "</span></div>";
  } else {
    colorOf = function (s) { return regionColor(st, regOf(s, st)); };
    leg = (!st ? "Markets" : st === "DC" ? "Wards" : "Regions") + " shaded; click one to focus it";
  }
  var feats = [];
  rows.forEach(function (s) { if (s.geo) feats.push({type: "Feature", properties: {id: s.id, u: s.units || 5, c: colorOf(s)}, geometry: {type: "Point", coordinates: [s.geo[1], s.geo[0]]}}); });
  feats.sort(function (a, b) { return b.properties.u - a.properties.u; });
  map.getSource("sales").setData({type: "FeatureCollection", features: feats});
  regionsOf(st).forEach(function (r) { try { map.setFeatureState({source: "regions", id: r}, {off: !!f.regs && !f.regs.has(r)}); } catch (e) {} });
  var nog = rows.length - feats.length;
  $("mapLegend").innerHTML = leg + '<div class="sz muted">Size: <i style="width:5px;height:5px"></i>5 <i style="width:9px;height:9px"></i>50 <i style="width:14px;height:14px"></i>300 units</div>' +
    (nog ? '<div class="muted">' + plural(nog, "sale") + " without a map location</div>" : "");
}

/* ---------------------------------------------------------------- sales table */
var SALE_COLS = [
  {k: "date", label: "Sold", sort: function (s) { return s.date; }, td: function (s) { return '<td class="num dt">' + fdate(s.date, true) + "</td>"; }},
  {k: "st", label: "State", only: "all", sort: function (s) { return s.st; }, td: function (s) { return '<td><span class="stchip">' + s.st + "</span></td>"; }},
  {k: "addr", label: "Property", sort: function (s) { return (s.name || s.addr || "").toLowerCase(); },
    td: function (s) { return '<td class="addr"><b>' + esc(s.name || s.addr) + "</b><span>" + esc((s.name ? s.addr + " · " : "") + (s.city || "") + (s.pf ? " · " + s.pf.replace(/^Part of (a |an )?/i, "") : "")) + "</span></td>"; }},
  {k: "region", label: "Region", sort: function (s) { return s.region || ""; }, td: function (s) { return '<td><span class="sw" style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:7px;background:' + regionColor(s.st, s.region) + '"></span>' + dash(s.region) + "</td>"; }},
  {k: "units", label: "Units", r: 1, sort: function (s) { return s.units || 0; }, td: function (s) { return '<td class="r num">' + n0(s.units) + "</td>"; }},
  {k: "price", label: "Price", r: 1, sort: function (s) { return s.price || -1; }, td: function (s) { return '<td class="r num">' + (s.price ? usd(s.price) : '<span class="dash">—</span>') + "</td>"; }},
  {k: "ppu", label: "$/unit", r: 1, sort: function (s) { return s._ppu || -1; }, td: function (s) { return '<td class="r num">' + (s._ppu ? usd(s._ppu) : '<span class="dash">—</span>') + "</td>"; }},
  {k: "cap", label: "Cap", r: 1, sort: function (s) { return s.cap || -1; }, td: function (s) { return '<td class="r num">' + (s.cap ? s.cap.toFixed(2) + "%" : '<span class="dash">—</span>') + "</td>"; }},
  {k: "seller", label: "Seller", sort: function (s) { return (s.seller || "~").toLowerCase(); }, td: function (s) { return '<td class="co" title="' + esc(s.seller || "") + '">' + dash(s.seller) + "</td>"; }},
  {k: "buyer", label: "Buyer", sort: function (s) { return (s.buyer || "~").toLowerCase(); }, td: function (s) { return '<td class="co" title="' + esc(s.buyer || "") + '">' + dash(s.buyer) + "</td>"; }},
  {k: "lb", label: "Listing broker", sort: function (s) { return (s.lb || "~").toLowerCase(); }, td: function (s) { return '<td class="co" title="' + esc(s.lb || "") + '">' + dash(s.lb) + "</td>"; }}
];
function salesTable(host, rows, global) {
  var key = global ? "all" : "st";
  var sb = V.sortBy[key] || (V.sortBy[key] = {k: "date", dir: -1});
  var cols = SALE_COLS.filter(function (c) { return !c.only || global; });
  var sec = h("section", {class: "sec", style: "margin-top:22px"}); host.appendChild(sec);
  var head = h("div", {class: "sec-h"});
  head.innerHTML = "<h2>" + n0(rows.length) + " sales</h2>" + '<span class="note">Click a row for the full record. Sort by any column.</span><span class="tools"></span>';
  sec.appendChild(head);
  var search = h("input", {class: "tsearch", type: "search", placeholder: "Filter by address, party, broker…", "aria-label": "Filter these sales"});
  search.value = V.f.q || "";
  search.addEventListener("input", debounce(function () { V.f.q = search.value.trim().toLowerCase(); var pos = search.selectionStart; V.onF(); var s2 = host.querySelector(".tsearch"); if (s2) { s2.focus(); try { s2.setSelectionRange(pos, pos); } catch (e) {} } }, 220));
  var csv = h("button", {class: "btn sm", type: "button"}, "Download CSV");
  csv.addEventListener("click", function () { downloadCsv(sorted(), global ? "MAMF Deals - all markets" : "MAMF Deals - " + ST[V.st].short); });
  head.querySelector(".tools").append(search, csv);
  if (!rows.length) { sec.appendChild(h("div", {class: "empty-state"}, "<b>No sales match.</b>" + (fActive(V.f) ? 'Try widening the years or <button class="link" id="emptyClear">clearing the filters</button>.' : ""))); var ec = $("emptyClear"); if (ec) ec.onclick = function () { V.f = blankFilter(V.f.st); V.onF(); }; return; }
  function sorted() {
    var c = cols.filter(function (x) { return x.k === sb.k; })[0] || cols[0];
    return rows.slice().sort(function (a, b) { var x = c.sort(a), y = c.sort(b); return (x < y ? -1 : x > y ? 1 : 0) * sb.dir || (a.date < b.date ? 1 : -1); });
  }
  var list = sorted();
  var wrap = h("div", {class: "tbl-wrap"}), tbl = h("table", {class: "t"});
  tbl.innerHTML = "<thead><tr>" + cols.map(function (c) {
    return '<th class="sort' + (c.r ? " r" : "") + '" data-k="' + c.k + '" aria-sort="' + (sb.k === c.k ? (sb.dir > 0 ? "ascending" : "descending") : "none") + '">' + c.label + ' <span class="ar">' + (sb.k === c.k ? (sb.dir > 0 ? "↑" : "↓") : "") + "</span></th>";
  }).join("") + "</tr></thead><tbody></tbody>";
  wrap.appendChild(tbl); sec.appendChild(wrap);
  tbl.querySelectorAll("th.sort").forEach(function (th) {
    th.tabIndex = 0;
    var go = function () { var k = th.dataset.k; if (sb.k === k) sb.dir = -sb.dir; else { sb.k = k; sb.dir = ["date", "units", "price", "ppu", "cap"].indexOf(k) > -1 ? -1 : 1; } host.innerHTML = ""; salesTable(host, rows, global); };
    th.addEventListener("click", go); th.addEventListener("keydown", function (e) { if (e.key === "Enter") go(); });
  });
  var tb = tbl.querySelector("tbody"), shown = 0, more = h("div", {class: "t-more"});
  sec.appendChild(more);
  function page() {
    var html = "", end = Math.min(list.length, shown + 150);
    for (var i = shown; i < end; i++) html += '<tr class="click" data-id="' + list[i].id + '">' + cols.map(function (c) { return c.td(list[i]); }).join("") + "</tr>";
    tb.insertAdjacentHTML("beforeend", html); shown = end;
    more.textContent = shown < list.length ? "Showing " + n0(shown) + " of " + n0(list.length) + " · scroll for more" : n0(list.length) + " sales";
  }
  page();
  tb.addEventListener("click", function (e) { var tr = e.target.closest("tr[data-id]"); if (tr) openSale(tr.dataset.id, list); });
  if (window.IntersectionObserver) {
    var io = new IntersectionObserver(function (en) { if (en[0].isIntersecting && shown < list.length) page(); }, {rootMargin: "600px"});
    io.observe(more);
  }
}
function downloadCsv(rows, name) {
  var F = [["Sale date", "date"], ["State", "st"], ["Property name", "name"], ["Address", "addr"], ["Portfolio", "pf"], ["City", "city"], ["County", "county"], ["ZIP", "zip"],
    ["Region", "region"], ["Units", "units"], ["Sale price", "price"], ["Price per unit", "_ppu"], ["Price per SF", "psf"], ["Cap rate", "cap"], ["Vacancy", "vac"],
    ["Year built", "yb"], ["Year renovated", "yr"], ["Seller", "seller"], ["Buyer", "buyer"], ["Listing broker", "lb"], ["Buyer's broker", "bb"], ["Market", "market"],
    ["Submarket", "sub"], ["Non-arms-length", "nal"], ["Latitude", "lat"], ["Longitude", "lng"]];
  var q = function (v) { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  var out = [F.map(function (f) { return f[0]; }).join(",")].concat(rows.map(function (s) {
    return F.map(function (f) { return q(f[1] === "lat" ? (s.geo || [])[0] : f[1] === "lng" ? (s.geo || [])[1] : s[f[1]]); }).join(",");
  })).join("\r\n");
  var a = h("a", {href: URL.createObjectURL(new Blob(["﻿" + out], {type: "text/csv"})), download: name + " " + new Date().toISOString().slice(0, 10) + ".csv"});
  document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  toast(plural(rows.length, "sale") + " downloaded");
}

/* ---------------------------------------------------------------- brokers (market tab and the Brokers page)
   Mason, 2026-12-01: brokered vs direct, a market-share summary, a firm-by-region heatmap with Greysteel pinned
   and highlighted, and a firm's deals in a colour-coded list that opens from any firm or heatmap cell.
   Share = a firm's sales (or volume) / sales with a broker on that side. Co-listed sales count for each firm. */
function sideFirms(s, side) { return side === "bb" ? s._bf : s._lf; }
function isGs(s) { return s._lf.indexOf(GS) > -1 || s._bf.indexOf(GS) > -1; }
function firmTally(rows, side) {
  var m = new Map();
  rows.forEach(function (s) { sideFirms(s, side).forEach(function (f) { if (!m.has(f)) m.set(f, []); m.get(f).push(s); }); });
  return m;
}
function shareOf(a, base, met) { return met === "vol" ? (base.vol ? a.vol / base.vol : null) : (base.n ? a.n / base.n : null); }
function firmColors(names) {
  var m = {}, i = 0;
  names.forEach(function (n) { m[n] = n === GS ? GS_C : i < BR_SERIES.length ? BR_SERIES[i++] : "#c5c9cf"; });
  return m;
}
function renderBrokers(body) {
  var st = V.st, side = V.brkSide || "lb", met = V.brkMet || "n";
  var rows = filtered(V.f), rowsR = filtered(V.f, "r");
  var sideRows = rows.filter(function (s) { return sideFirms(s, side).length; });
  var base = agg(sideRows), all = agg(rows);
  var tally = firmTally(rows, side);
  var firms = Array.from(tally, function (e) { return {k: e[0], rows: e[1], a: agg(e[1])}; })
    .sort(function (a, b) { return (met === "vol" ? b.a.vol - a.a.vol : 0) || b.a.n - a.a.n || b.a.vol - a.a.vol; });
  var rank = {}; firms.forEach(function (f, i) { rank[f.k] = i + 1; });
  var colors = firmColors(firms.slice(0, 10).map(function (f) { return f.k; }).concat(rank[GS] ? [GS] : []));
  var colorOf = function (k) { return colors[k] || "#c5c9cf"; };
  var sideWord = side === "bb" ? "buyer’s" : "listing";

  /* 1. summary */
  var sec = h("section", {class: "sec", style: "margin-top:22px"}); body.appendChild(sec);
  var hd = h("div", {class: "sec-h"}, "<h2>Market share</h2><span class=\"note\">" + (side === "bb" ? "Buyer’s side" : "Listing (seller’s) side") +
    ", share of sales with a " + sideWord + " broker · co-listed sales count for each firm</span><span class=\"tools\"></span>");
  sec.appendChild(hd);
  segInto(hd.querySelector(".tools"), [{k: "lb", label: "Listing side"}, {k: "bb", label: "Buyer side"}], function () { return V.brkSide || "lb"; }, function (k) { V.brkSide = k; V.brkSel = null; body.innerHTML = ""; renderBrokers(body); });
  segInto(hd.querySelector(".tools"), [{k: "n", label: "Sales"}, {k: "vol", label: "Volume"}], function () { return V.brkMet || "n"; }, function (k) { V.brkMet = k; body.innerHTML = ""; renderBrokers(body); });
  var brk = rows.filter(function (s) { return s._brk; }), bA = agg(brk), gsRows = tally.get(GS) || [], gA = agg(gsRows);
  var kpi = h("div", {class: "bkpi"});
  kpi.innerHTML =
    "<div><span>Brokered</span><b>" + pct(all.n ? bA.n / all.n : null, 0) + "</b><small>" + n0(bA.n) + " of " + n0(all.n) + " sales · " + pct(all.vol ? bA.vol / all.vol : null, 0) + " of volume</small></div>" +
    "<div><span>Direct, no broker</span><b>" + pct(all.n ? (all.n - bA.n) / all.n : null, 0) + "</b><small>" + n0(all.n - bA.n) + " sales · " + money(all.vol - bA.vol) + "</small></div>" +
    "<div><span>With a " + sideWord + " broker</span><b>" + n0(base.n) + "</b><small>" + money(base.vol) + " · " + n0(firms.length) + " firms</small></div>" +
    '<div class="gs"><span>Greysteel</span><b>' + pct(shareOf(gA, base, met)) + "</b><small>" + (gsRows.length ? n0(gA.n) + " sales · " + money(gA.vol) + " · rank #" + rank[GS] : "No " + sideWord + " deals in this view") + "</small></div>";
  sec.appendChild(kpi);
  var top = firms.slice(0, 10);
  if (rank[GS] > 10) top.push(firms[rank[GS] - 1]);
  var shown = top.reduce(function (m, f) { return m + (met === "vol" ? f.a.vol : f.a.n); }, 0), tot = met === "vol" ? base.vol : base.n;
  var bar = h("div", {class: "sharebar", role: "img", "aria-label": "Market share of the top firms"});
  var key = h("div", {class: "sharekey"});
  top.forEach(function (f) {
    var v = met === "vol" ? f.a.vol : f.a.n, sh = tot ? v / tot : 0;
    var seg = h("i", {style: "width:" + (sh * 100) + "%;background:" + colorOf(f.k), class: f.k === GS ? "gs" : ""});
    seg.addEventListener("mousemove", function (e) { tip("<b>" + esc(f.k) + "</b><br>" + pct(sh) + " · " + plural(f.a.n, "sale") + " · " + money(f.a.vol), e); });
    seg.addEventListener("mouseleave", function () { tip(null); });
    seg.addEventListener("click", function () { tip(null); openFirm(f.k, null); });
    bar.appendChild(seg);
    var b = h("button", {type: "button", class: f.k === GS ? "gs" : ""}, '<span class="sw" style="background:' + colorOf(f.k) + '"></span>' + esc(f.k) + ' <span class="muted num">' + pct(sh) + "</span>");
    b.addEventListener("click", function () { openFirm(f.k, null); });
    key.appendChild(b);
  });
  if (tot > shown) { bar.appendChild(h("i", {style: "width:" + ((tot - shown) / tot * 100) + "%;background:var(--sunk)", title: "Every other firm"})); key.appendChild(h("span", {class: "muted"}, '<span class="sw" style="background:var(--sunk);border:1px solid var(--rule-2)"></span>' + n0(firms.length - top.length) + " other firms " + pct((tot - shown) / tot))); }
  sec.append(bar, key);

  /* 2. heatmap: firms × regions (a market) or × markets (the Brokers page) */
  var cols = st ? regionsOf(st) : STATES.map(function (s) { return s.k; });
  if (V.f.regs) cols = cols.filter(function (c) { return V.f.regs.has(c); });
  var colLabel = function (c) { return st ? c : ST[c].short; };
  var byCol = groupBy(rowsR, function (s) { return regOf(s, st); });
  var colBase = {}, colAll = {};
  cols.forEach(function (c) { var r = byCol.get(c) || []; colAll[c] = r; colBase[c] = agg(r.filter(function (s) { return sideFirms(s, side).length; })); });
  var hmFirms = firms.slice(0, 15).filter(function (f) { return f.k !== GS; });
  if (rank[GS]) hmFirms.unshift(firms[rank[GS] - 1]);
  var cells = hmFirms.map(function (f) {
    var by = groupBy(f.rows, function (s) { return regOf(s, st); });
    return cols.map(function (c) { var a = agg(by.get(c) || []); return {a: a, sh: shareOf(a, colBase[c], met)}; }).concat([{a: f.a, sh: shareOf(f.a, base, met), all: true}]);
  });
  var mx = d3.max(cells, function (r) { return d3.max(r, function (x) { return x.sh || 0; }); }) || 1;
  var sec2 = h("section", {class: "sec"}); body.appendChild(sec2);
  sec2.appendChild(h("div", {class: "sec-h"}, "<h2>Market share by " + (st ? (st === "DC" ? "ward" : "region") : "market") + "</h2><span class=\"note\">Each cell is the firm’s share of " + (met === "vol" ? "priced volume" : "sales") + " with a " + sideWord + " broker there. Click a cell or a firm for its deals.</span>"));
  var neutral = d3.interpolateRgb("#f3f2ee", "#3a4654"), blue = d3.interpolateRgb("#e8effb", "#1f5fd6");
  var t = '<div class="tbl-wrap"><table class="hm"><thead><tr><th class="f"></th>' + cols.map(function (c) { return "<th>" + esc(colLabel(c)) + "</th>"; }).join("") + '<th class="all">All</th></tr></thead><tbody>';
  t += '<tr class="base"><td class="f">Brokered, any side</td>' + cols.map(function (c) { var r = colAll[c], b = r.filter(function (s) { return s._brk; }).length; return "<td title=\"" + n0(b) + " of " + n0(r.length) + ' sales">' + (r.length ? pct(b / r.length, 0) : "—") + "</td>"; }).join("") + '<td class="all">' + pct(all.n ? bA.n / all.n : null, 0) + "</td></tr>";
  t += '<tr class="base"><td class="f">Sales with a ' + sideWord + " broker</td>" + cols.map(function (c) { return "<td>" + n0(colBase[c].n) + "</td>"; }).join("") + '<td class="all">' + n0(base.n) + "</td></tr>";
  hmFirms.forEach(function (f, i) {
    var gs = f.k === GS, sc = gs ? blue : neutral;
    t += '<tr class="' + (gs ? "gs" : "") + '"><td class="f" data-f="' + esc(f.k) + '"><span class="rk">' + rank[f.k] + '</span><span class="sw" style="background:' + colorOf(f.k) + '"></span>' + esc(f.k) + "</td>";
    cells[i].forEach(function (x, j) {
      var v = x.sh, tt = v ? Math.pow(v / mx, .75) : 0;
      var col = j < cols.length ? cols[j] : "";
      t += '<td class="' + (x.all ? "all" : "") + '" data-f="' + esc(f.k) + '" data-c="' + esc(col) + '" style="' + (v ? "background:" + sc(.06 + tt * .94) + ";color:" + (tt > .55 ? "#fff" : "var(--ink)") : "color:var(--ink-4)") + '" title="' +
        esc(f.k) + (col ? " in " + esc(colLabel(col)) : "") + ": " + plural(x.a.n, "sale") + ", " + money(x.a.vol) + '">' + (v ? pct(v, v < .1 ? 1 : 0) : "·") + "</td>";
    });
    t += "</tr>";
  });
  t += "</tbody></table></div>";
  var hm = h("div"); hm.innerHTML = t; sec2.appendChild(hm);
  hm.querySelectorAll("td[data-f]").forEach(function (td) { td.addEventListener("click", function () { openFirm(td.dataset.f, td.dataset.c || null); }); });

  /* 3. a firm's deals */
  var panel = h("div", {id: "brkDeals"}); sec2.appendChild(panel);
  function openFirm(k, col, quiet) {
    V.brkSel = {k: k, col: col};
    var list = (tally.get(k) || []).filter(function (s) { return !col || regOf(s, st) === col; }).slice().sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var a = agg(list), b = col ? colBase[col] : base, c = colorOf(k);
    hm.querySelectorAll("td.on").forEach(function (x) { x.classList.remove("on"); });
    hm.querySelectorAll("td[data-f]").forEach(function (x) { if (x.dataset.f === k && (x.dataset.c || null) === col && !x.classList.contains("f")) x.classList.add("on"); });
    var rowsHtml = list.map(function (s) {
      var other = sideFirms(s, side).filter(function (f) { return f !== k; }), opp = sideFirms(s, side === "lb" ? "bb" : "lb");
      return '<tr class="click" data-id="' + s.id + '"><td class="dt num">' + fdate(s.date, true) + '</td><td class="addr"><b>' + esc(s.name || s.addr) + "</b><span>" + esc((s.name ? s.addr + ", " : "") + (s.city || "")) + "</span></td>" +
        "<td>" + (st ? esc(s.region || "") : '<span class="stchip">' + s.st + "</span> " + esc(s.region || "")) + '</td><td class="r num">' + n0(s.units) + '</td><td class="r num">' + (s.price ? money(s.price) : '<span class="dash">—</span>') + '</td><td class="r num">' + (s._ppu ? usd(s._ppu) : '<span class="dash">—</span>') + "</td>" +
        '<td class="co">' + (other.length ? "with " + esc(other.join(", ")) : "") + (opp.length ? '<span class="muted">' + (other.length ? " · " : "") + (side === "lb" ? "buyer’s: " : "listing: ") + esc(opp.join(", ")) + "</span>" : "") + "</td></tr>";
    }).join("");
    panel.innerHTML = '<div class="fpanel" style="--c:' + c + '"><div class="fh"><span class="sw" style="background:' + c + '"></span><h3>' + esc(k) + (col ? ' <span class="muted">in ' + esc(colLabel(col)) + "</span>" : "") + "</h3>" +
      '<span class="muted">' + plural(a.n, "sale") + " · " + money(a.vol) + " · " + pct(shareOf(a, b, met)) + " share · avg " + usd(a.ppu) + "/unit</span>" +
      '<button type="button" class="link fx">Close</button></div><div class="fl"><table class="t"><thead><tr><th>Date</th><th>Property</th><th>' + (st ? "Region" : "Market") + '</th><th class="r">Units</th><th class="r">Price</th><th class="r">$/unit</th><th>Other brokers</th></tr></thead><tbody>' +
      (rowsHtml || '<tr><td colspan="7" class="muted">No deals in this view.</td></tr>') + "</tbody></table></div></div>";
    panel.querySelector(".fx").onclick = function () { V.brkSel = null; panel.innerHTML = ""; hm.querySelectorAll("td.on").forEach(function (x) { x.classList.remove("on"); }); };
    panel.querySelectorAll("tr[data-id]").forEach(function (tr) { tr.onclick = function () { openSale(tr.dataset.id, list); }; });
    if (!quiet) panel.scrollIntoView({behavior: "smooth", block: "nearest"});
  }

  /* 4. every brokerage */
  var sec3 = h("section", {class: "sec"}); body.appendChild(sec3);
  sec3.appendChild(h("div", {class: "sec-h"}, "<h2>Every brokerage</h2><span class=\"note\">" + (side === "lb" ? "Listing side" : "Buyer’s side") + ", firm names folded across CoStar’s spellings. Click a firm for its deals.</span>"));
  partyTable(sec3, firms.map(function (f) { return {k: f.k, a: f.a, last: f.rows.reduce(function (m, s) { return s.date > m ? s.date : m; }, "")}; }), "Brokerage", base,
    function (k) { openFirm(k, null); }, n0(all.n - bA.n) + " sales (" + pct(all.n ? (all.n - bA.n) / all.n : 0, 0) + ") had no broker on either side.");
  if (V.brkSel && tally.has(V.brkSel.k)) openFirm(V.brkSel.k, V.brkSel.col && cols.indexOf(V.brkSel.col) > -1 ? V.brkSel.col : null, true);
}
function partyTable(host, data, label, all, onClick, foot, gsBold) {
  var lim = 40, mx = data.length ? data[0].a.n : 0;
  var wrap = h("div");
  host.appendChild(wrap);
  function draw() {
    var html = '<div class="tbl-wrap"><table class="t"><thead><tr><th style="width:40px" class="r">#</th><th>' + label + '</th><th class="r">Sales</th><th class="r">Volume</th><th class="r">Share of volume</th><th class="r">Avg $/unit</th><th class="r">Latest</th></tr></thead><tbody>';
    data.slice(0, lim).forEach(function (d, i) {
      html += '<tr class="click' + (/greysteel/i.test(d.k) ? " gs" : "") + '" data-k="' + esc(d.k) + '"><td class="r muted num">' + (i + 1) + "</td><td>" + esc(d.k) + '</td><td class="r">' + inlineBar([d.a.n, n0(d.a.n)], mx, "var(--ink-3)") +
        '</td><td class="r num">' + money(d.a.vol) + '</td><td class="r muted">' + pct(all.vol ? d.a.vol / all.vol : null) + '</td><td class="r num">' + usd(d.a.ppu) + '</td><td class="r muted num">' + fdate(d.last, true) + "</td></tr>";
    });
    html += "</tbody></table></div>" + '<div class="t-more">' + (data.length > lim ? '<button class="link">Show ' + Math.min(100, data.length - lim) + " more of " + n0(data.length) + "</button>" : n0(data.length) + " " + label.toLowerCase() + "s") + (foot ? " · " + foot : "") + "</div>";
    wrap.innerHTML = html;
    var b = wrap.querySelector(".t-more button"); if (b) b.onclick = function () { lim += 100; draw(); };
    wrap.querySelectorAll("tr[data-k]").forEach(function (tr) { tr.onclick = function () { onClick(tr.dataset.k); }; });
  }
  draw();
}

/* ---------------------------------------------------------------- parties tab */
function renderParties(body) {
  var rows = filtered(V.f), all = agg(rows);
  var cols = h("div", {class: "cols"}); body.appendChild(cols);
  [["seller", "Most active sellers", "Seller"], ["buyer", "Most active buyers", "Buyer"]].forEach(function (p) {
    var sec = h("section", {class: "sec", style: "margin-top:22px"}); cols.appendChild(sec);
    sec.appendChild(h("div", {class: "sec-h"}, "<h2>" + p[1] + '</h2><span class="note">CoStar’s true ' + p[2].toLowerCase() + " company</span>"));
    var by = groupBy(rows, function (s) { return s[p[0]] || null; });
    var merged = new Map();
    by.forEach(function (v, k) { var key = coKey(k); var e = merged.get(key); if (!e) merged.set(key, e = {k: k, rows: []}); e.rows = e.rows.concat(v); });
    var data = Array.from(merged.values(), function (e) { return {k: e.k, a: agg(e.rows), last: e.rows.reduce(function (m, s) { return s.date > m ? s.date : m; }, "")}; })
      .sort(function (a, b) { return b.a.n - a.a.n || b.a.vol - a.a.vol; });
    var none = rows.filter(function (s) { return !s[p[0]]; }).length;
    partyTable(sec, data, p[2], all, function (k) { openCompany(k); }, n0(none) + " with none recorded");
  });
}

/* ================================================================== ALL SALES */
function renderAllSales(app) {
  var page = h("div", {class: "page"}); app.appendChild(page);
  page.appendChild(h("div", {class: "page-head"}, '<div><h1>All sales</h1><p class="lede">Every market in one list. Narrow it with the filters, then download what you see.</p></div>'));
  var bar = h("div", {class: "filters"}); page.appendChild(bar);
  var body = h("div"); page.appendChild(body);
  V.bar = bar; V.body = body;
  buildFilterBar(bar, function () { syncUrl(); updateFilterBar(); body.innerHTML = ""; salesTable(body, filtered(V.f), true); });
  syncUrl(); updateFilterBar(); salesTable(body, filtered(V.f), true);
}

/* ================================================================== BROKERS
   Every market in one view: brokered vs direct, market share, the firm-by-market heatmap (Mason, 2026-12-01). */
function renderBrokersPage(app) {
  V.st = null; V.tab = "brokers";
  var page = h("div", {class: "page"}); app.appendChild(page);
  page.appendChild(h("div", {class: "page-head"}, '<div><h1>Brokers</h1><p class="lede">Who sells the region’s apartment buildings: brokered against direct deals, each firm’s share, and where. Greysteel is in blue.</p></div>'));
  var bar = h("div", {class: "filters"}); page.appendChild(bar);
  var body = h("div"); page.appendChild(body);
  V.bar = bar; V.body = body;
  function refresh() { syncUrl(); updateFilterBar(); body.innerHTML = ""; renderBrokers(body); }
  buildFilterBar(bar, refresh);
  refresh();
}

/* ================================================================== MANUFACTURED HOUSING
   One sheet: the same dashboard as a market page, across all six markets, with the sales list
   underneath. Units here are home sites. */
function renderMH(app) {
  V.st = null; V.tab = "overview";
  var page = h("div", {class: "page"}); app.appendChild(page);
  var all = D.sales.filter(function (s) { return s.mh; });
  page.appendChild(h("div", {class: "page-head"}, '<div><h1>Manufactured housing</h1><p class="lede">' + n0(all.length) + " mobile home park sales in " + (function (ks) { return ks.length > 1 ? ks.slice(0, -1).join(", ") + " and " + ks[ks.length - 1] : ks.join(""); })(STATES.filter(function (x) { return all.some(function (s) { return s.st === x.k; }); }).map(function (x) { return x.k; })) + " since " + Y0 +
    ". Kept out of MAMF Deals; tick “Include manufactured housing” on any other page to count them there. Units are home sites.</p></div>"));
  var bar = h("div", {class: "filters"}); page.appendChild(bar);
  var body = h("div"); page.appendChild(body);
  var list = h("div"); page.appendChild(list);
  V.bar = bar; V.body = body;
  function refresh() {
    syncUrl(); updateFilterBar();
    if (!V.map || !body.querySelector(".over")) { body.innerHTML = ""; overviewSkeleton(body); }
    fillOverview();
    list.innerHTML = ""; salesTable(list, V.rows, true);
  }
  buildFilterBar(bar, refresh);
  refresh();
}

/* ================================================================== OWNERS */
function renderOwners(app) {
  var page = h("div", {class: "page"}); app.appendChild(page);
  var withDeals = D.owners.filter(function (o) { return o._deals.length; }).length;
  page.appendChild(h("div", {class: "page-head"}, '<div><h1>Owners</h1><p class="lede">The team’s top-owner list with contacts. Deal counts are live: every sale where the owner is CoStar’s true buyer or seller (' +
    n0(withDeals) + " of " + n0(D.owners.length) + " owners matched by name).</p></div>"));
  var tools = h("div", {class: "filters", style: "align-items:center"});
  var q = h("input", {class: "tsearch", type: "search", placeholder: "Find a company or person…", "aria-label": "Find an owner", style: "width:320px"});
  var stSel = h("div", {class: "seg", role: "group", "aria-label": "Active in"});
  V.ownSt = V.ownSt || "";
  [["", "All markets"]].concat(STATES.map(function (s) { return [s.k, s.k]; })).forEach(function (o) {
    var b = h("button", {type: "button", "aria-pressed": V.ownSt === o[0] ? "true" : "false"}, o[1]);
    b.onclick = function () { V.ownSt = o[0]; stSel.querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); }); draw(); };
    stSel.appendChild(b);
  });
  var omh = h("label", {class: "check", title: "Count manufactured housing (mobile home park) deals too"}, '<input type="checkbox"' + (V.ownMh ? " checked" : "") + "> Include manufactured housing");
  omh.querySelector("input").onchange = function (e) { V.ownMh = e.target.checked; draw(); };
  tools.append(q, stSel, omh); page.appendChild(tools);
  var host = h("div", {style: "margin-top:16px"}); page.appendChild(host);
  var sb = V.ownSort || (V.ownSort = {k: "t", dir: -1});
  function stats(o) {
    var d = o._deals.filter(function (p) { return V.ownMh || !p.s.mh; }), st = V.ownSt;
    var x = st ? d.filter(function (p) { return p.s.st === st; }) : d;
    var disp = x.filter(function (p) { return p.role === "s"; }).length, acq = x.length - disp;
    var last = x.reduce(function (m, p) { return p.s.date > m ? p.s.date : m; }, "");
    var by = {}; d.forEach(function (p) { by[p.s.st] = (by[p.s.st] || 0) + 1; });
    return {t: x.length, d: disp, a: acq, last: last, by: by};
  }
  function draw() {
    var term = q.value.trim().toLowerCase();
    var list = D.owners.map(function (o) { return {o: o, s: stats(o)}; }).filter(function (e) {
      if (V.ownSt && !e.s.t) return false;
      if (!term) return true;
      return [e.o.company, e.o.principal, e.o.junior, e.o.principalContact].join(" ").toLowerCase().indexOf(term) > -1;
    });
    var keyf = {company: function (e) { return e.o.company.toLowerCase(); }, t: function (e) { return e.s.t; }, d: function (e) { return e.s.d; }, a: function (e) { return e.s.a; }, last: function (e) { return e.s.last; }}[sb.k];
    list.sort(function (a, b) { var x = keyf(a), y = keyf(b); return (x < y ? -1 : x > y ? 1 : 0) * sb.dir || a.o.company.localeCompare(b.o.company); });
    var th = function (k, l, r) { return '<th class="sort' + (r ? " r" : "") + '" data-k="' + k + '">' + l + ' <span class="ar">' + (sb.k === k ? (sb.dir > 0 ? "↑" : "↓") : "") + "</span></th>"; };
    var html = '<div class="tbl-wrap"><table class="t"><thead><tr>' + th("company", "Company") + "<th>Principal</th><th>Team</th><th>Markets</th>" + th("t", "Deals", 1) + th("d", "Sold", 1) + th("a", "Bought", 1) + th("last", "Latest", 1) + "</tr></thead><tbody>";
    list.forEach(function (e) {
      var o = e.o, s = e.s;
      html += '<tr class="click" data-k="' + esc(o._k) + '"><td><b style="font-weight:500">' + esc(o.company) + '</b></td><td class="contact">' + dash(o.principal) +
        (o.principalContact ? '<div class="muted small contact">' + esc(o.principalContact) + "</div>" : "") + '</td><td class="small">' + (o.junior ? esc(o.junior).replace(/\n/g, "<br>") : '<span class="dash">—</span>') + "</td>" +
        "<td>" + STATES.map(function (st) { var n = s.by[st.k] || 0; return '<span class="stchip" title="' + st.short + ": " + plural(n, "deal") + '" style="' + (n ? "border-color:var(--ink-2);color:var(--ink)" : "opacity:.3") + '">' + st.k + (n ? " " + n : "") + "</span>"; }).join("") + "</td>" +
        '<td class="r num"><b style="font-weight:600">' + (s.t || '<span class="dash">0</span>') + '</b></td><td class="r num">' + (s.d || "") + '</td><td class="r num">' + (s.a || "") + '</td><td class="r muted num">' + (s.last ? fdate(s.last, true) : "") + "</td></tr>";
    });
    html += "</tbody></table></div>";
    host.innerHTML = list.length ? html : '<div class="empty-state"><b>No owners match.</b>Try another name.</div>';
    host.querySelectorAll("th.sort").forEach(function (th) { th.onclick = function () { var k = th.dataset.k; if (sb.k === k) sb.dir = -sb.dir; else { sb.k = k; sb.dir = k === "company" ? 1 : -1; } draw(); }; });
    host.querySelectorAll("tr[data-k]").forEach(function (tr) { tr.onclick = function () { openCompany(D.ownerByKey[tr.dataset.k].company); }; });
  }
  q.addEventListener("input", debounce(draw, 150));
  draw();
}

/* ================================================================== DRAWER */
function openDrawer(html) {
  var d = $("drawer");
  $("drawerBody").innerHTML = html;
  d.classList.add("open"); d.setAttribute("aria-hidden", "false"); $("scrim").hidden = false;
  d.scrollTop = 0;
  if (!d.contains(document.activeElement)) d.focus({preventScroll: true});
}
function closeDrawer(quiet) {
  var d = $("drawer");
  d.classList.remove("open"); d.setAttribute("aria-hidden", "true"); $("scrim").hidden = true;
  if (V.mini) { try { V.mini.remove(); } catch (e) {} V.mini = null; }
  V.drawerOpen = null;
  if (!quiet) syncUrl();
}
function openSale(id, list, quiet) {
  var s = D.byId[id]; if (!s) return;
  if (list) V.drawerList = list;
  var L = V.drawerList || [], i = L.indexOf(s);
  V.drawerOpen = id;
  var same = D.sales.filter(function (x) { return x !== s && x.st === s.st && normAddr(firstStreet(x.addr)) === normAddr(firstStreet(s.addr)) && (x.city || "") === (s.city || ""); })
    .sort(function (a, b) { return a.date < b.date ? 1 : -1; });
  var co = function (name, role) {
    if (!name) return '<span class="dash">Not recorded</span>';
    var o = D.ownerByKey[coKey(name)];
    return '<button class="link" data-co="' + esc(name) + '">' + esc(name) + "</button>" + (o ? ' <span class="muted small">· on the owners list</span>' : "");
  };
  var ll = s.geo ? s.geo[0] + "," + s.geo[1] : null;
  var html = '<div class="dw"><div class="meta"><span class="stchip">' + s.st + "</span><span>" + fdate(s.date) + "</span><span>·</span><span>" + esc(s.region || "") + "</span>" + (s.mh ? '<span class="mhtag">Manufactured housing</span>' : "") + "</div>" +
    "<h3>" + esc(s.name || s.addr) + '</h3><div class="addr">' + esc((s.name ? s.addr + ", " : "") + [s.city, s.st].filter(Boolean).join(", ") + (s.zip ? " " + s.zip.slice(0, 5) : "")) + "</div>" +
    (s.pf ? '<div class="pf">' + esc(s.pf) + (s.alloc ? " · CoStar put the whole portfolio’s price on each building; this is its share by units" : s.price ? " · price is CoStar’s allocation to this building" : "") + "</div>" : "") +
    (s._nm ? '<div class="pf" style="color:var(--down)">Not counted as a market sale. ' + esc(s._nm) + "</div>" : "") +
    '<div class="price"><div><b class="num">' + (s.price ? usd(s.price) : "No price") + "</b><span>Sale price</span></div>" +
    '<div><b class="num">' + (s._ppu ? usd(s._ppu) : "—") + "</b><span>Per unit</span></div>" +
    '<div><b class="num">' + n0(s.units) + "</b><span>Units</span></div>" + (s.cap ? '<div><b class="num">' + s.cap.toFixed(2) + "%</b><span>Cap rate</span></div>" : "") + "</div>" +
    (s.geo ? '<div class="minimap" id="mini"></div>' : '<div class="muted small" style="margin:14px 0">No map location for this address.</div>') +
    "<h4>Parties</h4><dl><dt>Seller</dt><dd>" + co(s.seller, "s") + "</dd><dt>Buyer</dt><dd>" + co(s.buyer, "b") + "</dd>" +
    "<dt>Listing broker</dt><dd>" + dash(s.lb) + "</dd><dt>Buyer’s broker</dt><dd>" + dash(s.bb) + "</dd></dl>" +
    "<h4>Property</h4><dl>" +
    [["Year built", s.yb], ["Renovated", s.yr], ["Price per SF", s.psf ? usd(s.psf) : null], ["Vacancy at sale", s.vac != null ? s.vac + "%" : null],
     ["Submarket", s.sub], ["CoStar market", s.market], ["County", s.county], [s.st === "DC" ? "Ward" : "Region", s.st === "DC" ? (s.ward ? "Ward " + s.ward + (s.quad ? " · " + s.quad : "") + (s.wardQ ? " (from submarket)" : "") : null) : s.region],
     ["Source", s.src ? (s.src.indexOf("wb:") === 0 ? "MAMF Deals workbook, " + fdate(s.src.slice(3)) : "CoStar export, " + fdate(s.src.slice(7))) + (s.upd ? "; updated by export " + fdate(s.upd.slice(7)) : "") : null]]
      .filter(function (p) { return p[1] != null && p[1] !== ""; }).map(function (p) { return "<dt>" + p[0] + "</dt><dd>" + esc(p[1]) + "</dd>"; }).join("") + "</dl>" +
    (same.length ? "<h4>Other sales of this building</h4><div class=\"deals\">" + same.map(function (x) { return '<div class="row" data-id="' + x.id + '"><span class="d num">' + fdate(x.date, true) + "</span><span>" + esc(x.buyer || "Buyer not recorded") + '</span><span class="num">' + (x.price ? money(x.price) : "—") + "</span></div>"; }).join("") + "</div>" : "") +
    '<div class="acts">' + (ll ? '<a class="btn sm" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(s.addr + ", " + (s.city || "") + ", " + s.st) + '">Google Maps</a><a class="btn sm" target="_blank" rel="noopener" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=' + ll + '">Street View</a>' : "") +
    '<button class="btn sm" id="copyLink">Copy link</button></div>' +
    (L.length > 1 && i > -1 ? '<div class="nav"><button class="link" id="dPrev"' + (i ? "" : " disabled") + '>← Previous</button><span>' + n0(i + 1) + " of " + n0(L.length) + ' · <kbd>J</kbd>/<kbd>K</kbd></span><button class="link" id="dNext"' + (i < L.length - 1 ? "" : " disabled") + ">Next →</button></div>" : "") + "</div>";
  openDrawer(html);
  var b = $("drawerBody");
  b.querySelectorAll("[data-co]").forEach(function (x) { x.onclick = function () { openCompany(x.dataset.co); }; });
  b.querySelectorAll(".deals .row[data-id]").forEach(function (x) { x.onclick = function () { openSale(x.dataset.id); }; });
  if ($("dPrev")) $("dPrev").onclick = function () { if (i > 0) openSale(L[i - 1].id); };
  if ($("dNext")) $("dNext").onclick = function () { if (i < L.length - 1) openSale(L[i + 1].id); };
  $("copyLink").onclick = function () { syncUrl(); navigator.clipboard.writeText(location.href).then(function () { toast("Link copied"); }); };
  if (s.geo && window.maplibregl) {
    if (V.mini) { try { V.mini.remove(); } catch (e) {} }
    V.mini = new maplibregl.Map({container: "mini", style: STYLE, center: [s.geo[1], s.geo[0]], zoom: 15.2, interactive: true, cooperativeGestures: false, attributionControl: {compact: true}, fadeDuration: 0});
    var el = h("div"); el.style.cssText = "width:14px;height:14px;border-radius:50%;background:#1f5fd6;border:2.5px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.25)";
    new maplibregl.Marker({element: el}).setLngLat([s.geo[1], s.geo[0]]).addTo(V.mini);
  }
  if (!quiet) syncUrl();
  if (V.map && V.map._ready && s.geo) V.map.setFilter("pts-hot", ["==", ["get", "id"], s.id]);
  document.querySelectorAll(".t tr.sel").forEach(function (tr) { tr.classList.remove("sel"); });
  var tr = document.querySelector('.t tr[data-id="' + id + '"]'); if (tr) tr.classList.add("sel");
}
function openCompany(name) {
  var k = coKey(name), deals = (D.coIdx[k] || []).slice().sort(function (a, b) { return a.s.date < b.s.date ? 1 : -1; }), o = D.ownerByKey[k];
  var sold = deals.filter(function (p) { return p.role === "s"; }), bought = deals.filter(function (p) { return p.role === "b"; });
  var av = agg(bought.map(function (p) { return p.s; })), sv = agg(sold.map(function (p) { return p.s; }));
  var byS = {}; deals.forEach(function (p) { byS[p.s.st] = (byS[p.s.st] || 0) + 1; });
  V.drawerOpen = null; syncUrl();
  var html = '<div class="dw"><div class="meta"><span>' + (o ? "On the team’s owners list" : "Buyer / seller") + "</span></div><h3>" + esc(o ? o.company : name) + "</h3>" +
    '<div class="addr">' + STATES.filter(function (s) { return byS[s.k]; }).map(function (s) { return s.short + " " + byS[s.k]; }).join(" · ") + "</div>" +
    '<div class="price"><div><b class="num">' + n0(bought.length) + "</b><span>Bought · " + money(av.vol) + '</span></div><div><b class="num">' + n0(sold.length) + "</b><span>Sold · " + money(sv.vol) + "</span></div></div>" +
    (o ? "<h4>Contacts</h4><dl>" + [["Principal", o.principal], ["Contact", o.principalContact], ["Team", o.junior], ["Team contact", o.juniorContact]]
      .filter(function (p) { return p[1]; }).map(function (p) { return "<dt>" + p[0] + '</dt><dd class="contact">' + linkify(p[1]) + "</dd>"; }).join("") + "</dl>" : "") +
    "<h4>Deals</h4>" + (deals.length ? '<div class="deals">' + deals.map(function (p) {
      var s = p.s; return '<div class="row" data-id="' + s.id + '"><span class="d num">' + fdate(s.date, true) + '</span><span><span class="role ' + p.role + '">' + (p.role === "s" ? "Sold" : "Bought") + "</span>" + (s.mh ? '<span class="mhtag sm">MH</span>' : "") + esc(s.name || s.addr) + ' <span class="muted small">' + esc(s.city || "") + ", " + s.st + '</span></span><span class="num">' + (s.price ? money(s.price) : "—") + "</span></div>";
    }).join("") + "</div>" : '<p class="muted">No sales in the data name this company as CoStar’s true buyer or seller. CoStar may record it under a different entity name.</p>') + "</div>";
  openDrawer(html);
  var list = deals.map(function (p) { return p.s; });
  $("drawerBody").querySelectorAll(".deals .row").forEach(function (x) { x.onclick = function () { openSale(x.dataset.id, list); }; });
}
function linkify(t) {
  return esc(t).replace(/([\w.+-]+@[\w-]+\.[\w.]+)/g, '<a href="mailto:$1">$1</a>').replace(/(\d{3})[.\-\s](\d{3})[.\-\s](\d{4})/g, '<a href="tel:+1$1$2$3">$1.$2.$3</a>');
}

/* ================================================================== SEARCH */
function wireSearch() {
  var q = $("q"), box = $("qres"), sel = -1, opts = [];
  function close() { box.hidden = true; sel = -1; }
  function mark(text, term) { var t = esc(text), i = t.toLowerCase().indexOf(esc(term)); return i < 0 ? t : t.slice(0, i) + "<mark>" + t.slice(i, i + esc(term).length) + "</mark>" + t.slice(i + esc(term).length); }
  function run() {
    var term = q.value.trim().toLowerCase();
    if (term.length < 2) { close(); return; }
    var sales = [], cos = new Map();
    for (var i = 0; i < D.sales.length && sales.length < 7; i++) { var s = D.sales[i]; if (s._q.indexOf(term) > -1) sales.push(s); }
    D.owners.forEach(function (o) { if (cos.size < 4 && (o.company.toLowerCase().indexOf(term) > -1 || (o.principal || "").toLowerCase().indexOf(term) > -1)) cos.set(o._k, {name: o.company, n: o._deals.length, owner: true}); });
    if (cos.size < 4) for (var k in D.coIdx) {
      if (cos.size >= 4) break;
      if (k.indexOf(term) > -1 && !cos.has(k)) { var p = D.coIdx[k][0]; cos.set(k, {name: p.role === "s" ? p.s.seller : p.s.buyer, n: D.coIdx[k].length}); }
    }
    var html = "", n = 0; opts = [];
    if (sales.length) {
      html += '<div class="grp caps">Sales</div>';
      sales.forEach(function (s) { opts.push({t: "s", id: s.id}); html += '<div class="opt" role="option" data-i="' + (n++) + '"><span class="stchip">' + s.st + "</span>" + (s.mh ? '<span class="mhtag sm">MH</span>' : "") + "<b>" + mark(s.name || s.addr, term) + '</b><span class="muted">' + esc(s.city || "") + " · " + fdate(s.date, true) + "</span></div>"; });
    }
    if (cos.size) {
      html += '<div class="grp caps">Companies</div>';
      cos.forEach(function (c) { opts.push({t: "c", name: c.name}); html += '<div class="opt" role="option" data-i="' + (n++) + '"><b>' + mark(c.name, term) + '</b><span class="muted">' + plural(c.n, "deal") + (c.owner ? " · owners list" : "") + "</span></div>"; });
    }
    if (!n) html = '<div class="empty">Nothing matches “' + esc(term) + "”.</div>";
    else html += '<div class="opt" role="option" data-i="' + n + '"><span class="muted" style="margin:0">See every sale matching “' + esc(term) + "” →</span></div>", opts.push({t: "all", q: term});
    box.innerHTML = html; box.hidden = false; sel = -1;
    box.querySelectorAll(".opt").forEach(function (el) { el.onmousedown = function (e) { e.preventDefault(); pick(+el.dataset.i); }; });
  }
  function pick(i) {
    var o = opts[i]; if (!o) return;
    close(); q.blur();
    if (o.t === "s") openSale(o.id, null);
    else if (o.t === "c") openCompany(o.name);
    else { var f = blankFilter(null); f.q = o.q; location.hash = hrefFor("sales", null, null, f); }
  }
  q.addEventListener("input", debounce(run, 120));
  q.addEventListener("focus", run);
  q.addEventListener("blur", function () { setTimeout(close, 120); });
  q.addEventListener("keydown", function (e) {
    var els = box.querySelectorAll(".opt");
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); if (!els.length) return;
      sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + els.length) % els.length;
      els.forEach(function (x, j) { x.setAttribute("aria-selected", j === sel ? "true" : "false"); });
      els[sel].scrollIntoView({block: "nearest"});
    } else if (e.key === "Enter") { e.preventDefault(); pick(sel < 0 ? (opts.length ? (opts[0].t === "all" ? 0 : opts.length - 1) : -1) : sel); }
    else if (e.key === "Escape") { q.value = ""; close(); q.blur(); }
  });
}

/* ================================================================== IMPORT */
var IMP_COLS = {"property name": "name", "property address": "addr", "property city": "city", "property state": "st", "property county": "county",
  "number of units": "units", "sale price": "price", "seller (true) company": "seller", "buyer (true) company": "buyer", "listing broker company": "lb",
  "market": "market", "submarket name": "sub", "buyers broker company": "bb", "price per sf": "psf", "price per unit": "ppu", "actual cap rate": "cap",
  "property zip code": "zip", "sale date": "date", "non-arms length reasons": "nal", "vacancy": "vac", "year built": "yb", "year renovated": "yr"};
var IMP_NUM = {units: 1, price: 1, psf: 1, ppu: 1, cap: 1, vac: 1, yb: 1, yr: 1};
var FIELDS = ["id", "st", "date", "name", "addr", "pf", "city", "county", "zip", "region", "ward", "wardQ", "quad", "units", "price", "ppu", "psf", "cap", "vac",
  "yb", "yr", "seller", "buyer", "lb", "bb", "market", "sub", "nal", "mh", "mhQ", "alloc", "geo", "src", "upd"];
function impNum(v) {
  if (v == null || v === "") return null;
  var f = typeof v === "number" ? v : parseFloat(String(v).replace(/[$,%\s]/g, ""));
  if (!isFinite(f)) return null;
  return f === Math.round(f) ? f : Math.round(f * 1e4) / 1e4;
}
function impDate(v) {
  if (typeof v === "number") { var d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 864e5); return d.toISOString().slice(0, 10); }
  var s = String(v || "").trim(), m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0");
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? m[0] : null;
}
function impRow(hdr, vals) {
  var r = {};
  hdr.forEach(function (hh, i) {
    var f = IMP_COLS[String(hh || "").trim().toLowerCase()]; if (!f || f in r) return;
    var v = vals[i];
    if (typeof v === "string") { v = v.replace(/\s+/g, " ").trim(); if (!v) v = null; }
    if (v == null) return;
    if (IMP_NUM[f]) v = impNum(v); else if (f === "date") v = impDate(v); else v = String(v);
    if (v != null) r[f] = v;
  });
  if (!r.addr || !r.date) return null;
  var m = /\s*\((part of [^)]*)\)\s*$/i.exec(r.addr);
  if (m) { r.pf = m[1].charAt(0).toUpperCase() + m[1].slice(1); r.addr = r.addr.slice(0, m.index).trim(); }
  if (r.name === "Multi-Property Sale") delete r.name;
  r.st = String(r.st || "").toUpperCase();
  return r;
}
function openImport() {
  var dlg = $("imp");
  if (!window.XLSX) { toast("The spreadsheet reader is still loading. Try again in a moment."); return; }
  dlg.innerHTML = '<div class="dlg-h"><h2 id="impTitle">Add a CoStar export</h2></div><div class="dlg-b">' +
    '<p class="muted" style="margin:0 0 14px">Export sales from CoStar with the usual MAMF columns (any date range; overlap is fine). Sales already here are matched and updated, new ones are added, mapped and assigned a region. Nothing is saved until you publish.</p>' +
    '<label class="check" style="margin:0 0 12px"><input type="checkbox" id="impMh"> These are manufactured housing (mobile home park) sales</label>' +
    '<label class="drop" id="drop" tabindex="0"><b>Drop the .xlsx here</b>or click to choose a file<input type="file" accept=".xlsx,.xls,.csv" hidden></label>' +
    '<div id="impOut"></div></div><div class="dlg-f"><button class="btn ghost" id="impCancel">Cancel</button><button class="btn primary" id="impGo" disabled>Publish</button></div>';
  dlg.showModal();
  var drop = $("drop"), inp = drop.querySelector("input");
  $("impCancel").onclick = function () { dlg.close(); };
  drop.addEventListener("dragover", function (e) { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", function () { drop.classList.remove("over"); });
  drop.addEventListener("drop", function (e) { e.preventDefault(); drop.classList.remove("over"); if (e.dataTransfer.files[0]) readImport(e.dataTransfer.files[0]); });
  drop.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); inp.click(); } });
  inp.addEventListener("change", function () { if (inp.files[0]) readImport(inp.files[0]); });
}
function impSteps(list) {
  $("impOut").innerHTML = '<ul class="steps">' + list.map(function (s) { return '<li class="' + (s[1] || "") + '">' + s[0] + "</li>"; }).join("") + "</ul>" + (list._p != null ? '<div class="bar-p"><b style="width:' + Math.round(list._p * 100) + '%"></b></div>' : "");
}
async function readImport(file) {
  var steps = [["Reading " + esc(file.name), "now"]]; impSteps(steps);
  $("drop").hidden = true;
  try {
    var wb = XLSX.read(await file.arrayBuffer(), {type: "array", cellDates: false});
    var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header: 1, raw: true, defval: null});
    var hi = aoa.findIndex(function (r) { return r && r.some(function (v) { return String(v || "").trim().toLowerCase() === "property address"; }); });
    if (hi < 0) throw new Error("No “Property Address” column found. Is this a CoStar sale comps export?");
    var hdr = aoa[hi], need = ["sale date", "property state", "number of units"];
    var hl = hdr.map(function (x) { return String(x || "").trim().toLowerCase(); });
    var missing = need.filter(function (n) { return hl.indexOf(n) < 0; });
    if (missing.length) throw new Error("The export is missing " + missing.join(", ") + ".");
    /* the export's own date (CoStar puts it in the file name): an older export never overwrites newer data */
    var fdm = /(\d{4}-\d{2}-\d{2})/.exec(file.name), fileDay = fdm ? fdm[1] : new Date().toISOString().slice(0, 10);
    var tag = "costar:" + fileDay, yNow = new Date().getFullYear();
    var newerThanFile = function (x) { var t = String(x.upd || x.src || "").replace(/^\w+:/, ""); return t > fileDay; };
    var rows = aoa.slice(hi + 1).map(function (v) { var r = impRow(hdr, v); return r && cleanRow(r, yNow); }).filter(Boolean);
    steps[0] = ["Read " + plural(rows.length, "row") + " from " + esc(file.name), "done"];
    var skipped = {state: 0, small: 0};
    rows = rows.filter(function (r) { if (!ST[r.st]) { skipped.state++; return false; } if (r.units && r.units < 5) { skipped.small++; return false; } return true; });
    /* SAME-SALE RULES: the same id and foldOk, else sameSale against the street (re-dated, re-split, rounded) */
    var byBase = {}; D.sales.forEach(function (s) { var b = s.id.replace(/-\d+$/, ""); (byBase[b] = byBase[b] || []).push(s); });
    var bySt = {}; D.sales.forEach(function (s) { var k = streetGroup(s); (bySt[k] = bySt[k] || []).push(s); });
    var plan = {add: [], upd: [], same: 0}, newBySt = {}, usedIds = {};
    var isMh = !!($("impMh") && $("impMh").checked), cityK = function (x) { return normAddr(x.city || ""); };
    /* the same park sale already here as multifamily, often with renamed parties or other unit counts */
    var mhTwin = function (x) {
      return (bySt[streetGroup(x)] || []).filter(function (s) {
        return cityK(s) === cityK(x) && sameBuilding(s, x) && dayGap(s, x) <= 10 &&
          (!partiesConflict(s, x) || (s.price && s.price === x.price) || priceClose(s, x) || (s.units && s.units === x.units));
      })[0];
    };
    var knownPark = function (x) { return (bySt[streetGroup(x)] || []).some(function (s) { return s.mh && cityK(s) === cityK(x) && sameBuilding(s, x); }); };
    for (var r of rows) {
      r.src = tag;
      var base = await saleId(r), cands = (byBase[base] || []).concat(plan.add.filter(function (x) { return x.id.replace(/-\d+$/, "") === base; }));
      var hit = cands.filter(function (s) { return foldOk(s, r); })[0];
      var sg = streetGroup(r);
      if (!hit) hit = (bySt[sg] || []).concat(newBySt[sg] || []).filter(function (s) { return sameSale(s, r); })[0];
      if (!hit && isMh) hit = mhTwin(r);
      if (isMh) r.mh = 1;
      else if (!hit && knownPark(r)) { r.mh = 1; r.mhQ = "park"; }   /* a new sale of a park already known as MH */
      if (hit && plan.add.indexOf(hit) > -1) { plan.same++; continue; }       /* the same sale twice in one export */
      if (hit && newerThanFile(hit)) { if (r.mh && !hit.mh) plan.upd.push({s: hit, ch: {mh: 1}}); else plan.same++; continue; }
      if (hit) {
        var ch = {};
        for (var k in r) {
          if (k === "src" || r[k] == null || hit[k] === r[k]) continue;
          if (hit.alloc && (k === "price" || k === "ppu" || k === "psf")) continue;   /* keep the by-units split */
          ch[k] = r[k];
        }
        if (isMh && hit.mhQ) ch.mhQ = null;
        if (Object.keys(ch).length) plan.upd.push({s: hit, ch: ch}); else plan.same++;
      } else {
        var n = 1, id = base;
        while (D.byId[id] || usedIds[id]) id = base + "-" + (++n);
        r.id = id; usedIds[id] = 1;
        (newBySt[sg] = newBySt[sg] || []).push(r);
        r.region = regionOf(r.st, r.county);
        if (r.st === "DC") { var qm = /\b(NW|NE|SW|SE)\b\.?\s*$/.exec(String(r.addr).toUpperCase()); if (qm) r.quad = qm[1]; }
        plan.add.push(r);
      }
    }
    allocPortfolios(plan.add);
    if (location.hostname === "localhost") window.__plan = plan;   /* local testing only */
    /* every other sale of an MH park is MH too */
    if (isMh) {
      var touched = new Set(plan.upd.map(function (u) { return u.s; }));
      plan.add.concat(plan.upd.map(function (u) { return u.s; })).forEach(function (p0) {
        (bySt[streetGroup(p0)] || []).forEach(function (s) {
          if (!s.mh && !touched.has(s) && cityK(s) === cityK(p0) && sameBuilding(s, p0)) { plan.upd.push({s: s, ch: {mh: 1, mhQ: "park"}}); touched.add(s); }
        });
      });
    }
    var nMh = plan.add.filter(function (r) { return r.mh; }).length + plan.upd.filter(function (u) { return u.ch.mh; }).length;
    steps.push(["Matched against " + n0(D.sales.length) + " sales: <b>" + n0(plan.add.length) + " new</b>, " + n0(plan.upd.length) + " updated, " + n0(plan.same) + " already here" +
      (nMh ? " · <b>" + n0(nMh) + " manufactured housing</b> (kept off MAMF Deals)" : "") + (skipped.state ? " · " + skipped.state + " outside DC/MD/VA/WV/PA/DE skipped" : "") + (skipped.small ? " · " + skipped.small + " under 5 units skipped" : ""), "done"]);
    impSteps(steps);
    if (plan.add.length) {
      steps.push(["Finding map locations", "now"]); steps._p = 0; impSteps(steps);
      var todo = plan.add.filter(function (r) { return /^\d/.test(firstStreet(r.addr)); }), done = 0, hit2 = 0;
      for (var i = 0; i < todo.length; i += 10) {
        var chunk = todo.slice(i, i + 10);
        try {
          var res = await api("/" + ROUTE_BASE + "/geocode", {method: "POST", body: JSON.stringify({items: chunk.map(function (r, j) { return {k: String(j), a: firstStreet(r.addr), c: r.city || "", s: r.st, z: (r.zip || "").slice(0, 5)}; })})});
          chunk.forEach(function (r, j) { var g = res.results && res.results[String(j)]; if (g) { r.geo = [Math.round(g.lat * 1e6) / 1e6, Math.round(g.lng * 1e6) / 1e6]; hit2++; } });
        } catch (e) { /* leave unmapped */ }
        done += chunk.length; steps._p = done / todo.length; steps[steps.length - 1] = ["Finding map locations: " + done + " of " + todo.length, "now"]; impSteps(steps);
      }
      steps._p = null;
      plan.add.forEach(function (r) {
        if (r.st !== "DC") return;
        var w = wardOf(r.geo);
        if (!w && r.sub) { var c = {}; D.sales.forEach(function (s) { if (s.st === "DC" && s.sub === r.sub && s.ward) c[s.ward] = (c[s.ward] || 0) + 1; }); var best = Object.keys(c).sort(function (a, b) { return c[b] - c[a]; })[0]; if (best) { w = +best; r.wardQ = "submarket"; } }
        if (w) { r.ward = w; r.region = "Ward " + w; }
      });
      steps[steps.length - 1] = ["Mapped " + hit2 + " of " + plan.add.length + " new sales", "done"];
    }
    var byS = {}; plan.add.forEach(function (r) { byS[r.st] = (byS[r.st] || 0) + 1; });
    if (plan.add.length) steps.push(["New by market: " + STATES.filter(function (s) { return byS[s.k]; }).map(function (s) { return s.k + " " + byS[s.k]; }).join(" · ") +
      " · dates " + fdate(plan.add.reduce(function (m, r) { return r.date < m ? r.date : m; }, "9999"), true) + " to " + fdate(plan.add.reduce(function (m, r) { return r.date > m ? r.date : m; }, ""), true), "done"]);
    impSteps(steps);
    var go = $("impGo");
    if (!plan.add.length && !plan.upd.length) { steps.push(["Nothing new to publish: every sale in this export is already here.", "done"]); impSteps(steps); go.textContent = "Close"; go.disabled = false; go.onclick = function () { $("imp").close(); }; return; }
    go.disabled = false; go.textContent = "Publish " + plural(plan.add.length, "new sale") + (plan.upd.length ? " + " + plan.upd.length + " updates" : "");
    go.onclick = function () { publishImport(plan, file.name, tag, steps, rows.length); };
  } catch (e) {
    steps.push([esc(e.message || String(e)), "err"]); impSteps(steps);
    $("drop").hidden = false;
  }
}
function serializeSales(list, asOf) {
  var rows = list.map(function (s) { var o = {}; FIELDS.forEach(function (k) { if (s[k] != null && s[k] !== "") o[k] = s[k]; }); return JSON.stringify(o); });
  return "{" + JSON.stringify("asOf") + ":" + JSON.stringify(asOf) + "," + JSON.stringify("sales") + ":[\n" + rows.join(",\n") + "\n]}\n";
}
function b64utf8(str) {
  var bytes = new TextEncoder().encode(str), out = "", CH = 0x8000;
  for (var i = 0; i < bytes.length; i += CH) out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(out);
}
async function publishImport(plan, fname, tag, steps, nrows) {
  var go = $("impGo"); go.disabled = true; go.textContent = "Publishing…";
  steps.push(["Saving to the shared data", "now"]); impSteps(steps);
  try {
    /* apply to copies, so a failed save leaves the page as it was */
    var next = D.sales.map(function (s) { return s; }), upd = new Map(plan.upd.map(function (u) { return [u.s, u.ch]; }));
    next = next.map(function (s) {
      var ch = upd.get(s); if (!ch) return s;
      var c = Object.assign({}, s, ch, {upd: tag});
      if (ch.county) c.region = s.st === "DC" ? s.region : regionOf(s.st, c.county);
      return c;
    }).concat(plan.add);
    next.sort(function (a, b) { return a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.st !== b.st ? (a.st < b.st ? 1 : -1) : (a.addr < b.addr ? 1 : a.addr > b.addr ? -1 : 0); });
    var asOf = next.reduce(function (m, s) { return s.date > m ? s.date : m; }, "");
    var imports = D.imports.concat([{at: new Date().toISOString(), by: D.me.email, file: fname, rows: nrows, added: plan.add.length, updated: plan.upd.length, dupes: plan.same}]);
    var res = await api("/" + ROUTE_BASE + "/commit", {method: "POST", body: JSON.stringify({
      message: "CoStar import: " + fname + " (" + plan.add.length + " new, " + plan.upd.length + " updated)", event: "mamfdeals:import",
      files: [{path: "sales.json", content: b64utf8(serializeSales(next, asOf)), base: D.files["sales.json"] || null},
              {path: "imports.json", content: b64utf8(JSON.stringify({imports: imports}, null, 1) + "\n"), base: D.files["imports.json"] || null}]})});
    D.files["sales.json"] = res.files["sales.json"]; D.files["imports.json"] = res.files["imports.json"];
    D.sales = next.map(derive);
    D.imports = imports; indexAll();
    steps[steps.length - 1] = ["Published. Everyone sees the new sales on their next load.", "done"]; impSteps(steps);
    go.textContent = "Done"; go.disabled = false; go.onclick = function () { $("imp").close(); };
    toast(plural(plan.add.length, "sale") + " added" + (plan.upd.length ? ", " + plan.upd.length + " updated" : ""));
    onRoute();
  } catch (e) {
    var msg = e.status === 409 ? "Someone else saved a change while you were importing. Reload the page and import again; nothing was saved." : (e.message || String(e));
    steps[steps.length - 1] = [esc(msg), "err"]; impSteps(steps);
    go.textContent = "Try again"; go.disabled = false;
  }
}
async function showHistory() {
  var dlg = $("imp");
  dlg.innerHTML = '<div class="dlg-h"><h2 id="impTitle">Import history</h2></div><div class="dlg-b" id="histB"><p class="muted">Loading…</p></div><div class="dlg-f"><button class="btn" id="histX">Close</button></div>';
  dlg.showModal(); $("histX").onclick = function () { dlg.close(); };
  var rows = D.imports.slice().reverse();
  $("histB").innerHTML = '<div class="tbl-wrap"><table class="t"><thead><tr><th>When</th><th>File</th><th>By</th><th class="r">New</th><th class="r">Updated</th></tr></thead><tbody>' +
    rows.map(function (r) { return '<tr><td class="num">' + fdate(String(r.at).slice(0, 10), true) + '</td><td class="co" title="' + esc(r.file) + '">' + esc(r.file) + '</td><td class="small">' + esc(String(r.by).replace(/@.*/, "")) + '</td><td class="r num">' + n0(r.added) + '</td><td class="r num">' + n0(r.updated) + "</td></tr>"; }).join("") +
    "</tbody></table></div>";
}

/* ================================================================== API + BOOT */
async function api(path, opt) {
  opt = opt || {};
  var t = null; try { t = localStorage.getItem(TKEY); } catch (e) {}
  var r = await fetch(API + path, Object.assign({cache: "no-store"}, opt, {headers: Object.assign({Authorization: "Bearer " + t}, opt.body ? {"Content-Type": "application/json"} : {})}));
  var j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok || (j && j.ok === false)) { var err = new Error((j && j.error) || ("Request failed (" + r.status + ")")); err.status = r.status; throw err; }
  return j;
}
async function boot() {
  progress(.1);
  var app = $("app");
  app.innerHTML = '<div class="boot"><div><b>Loading sales</b>One moment.</div></div>';
  var statics = Promise.all([fetch("regions.json?v=3").then(function (r) { return r.json(); }), fetch("dc-wards.geojson?v=1").then(function (r) { return r.json(); })]);
  var man = await api("/" + ROUTE_BASE + "/manifest?load=1");
  D.files = man.files || {};
  progress(.3);
  var get = function (f) { return api("/" + ROUTE_BASE + "/data/" + f + (D.files[f] ? "?v=" + D.files[f] : "")).then(function (j) { progress(.7); return j; }); };
  var got = await Promise.all([get("sales.json"), get("owners.json"), D.files["imports.json"] ? get("imports.json") : Promise.resolve({imports: []}), statics,
    D.files["coverage.json"] ? get("coverage.json").catch(function () { return {}; }) : Promise.resolve({})]);
  D.coverage = got[4].coverage || {};
  D.regions = got[3][0]; D.wards = got[3][1];
  D.sales = (got[0].sales || []).map(derive);
  D.owners = got[1].owners || []; D.imports = got[2].imports || [];
  indexAll();
  progress(1);
  loadTopo();   /* warm the outline */
  window.addEventListener("hashchange", onRoute);
  onRoute();
}

function wireChrome() {
  $("importBtn").onclick = openImport;
  $("histBtn").onclick = function () { $("userMenu").hidden = true; showHistory(); };
  $("drawerX").onclick = function () { closeDrawer(); };
  $("scrim").onclick = function () { closeDrawer(); };
  var ub = $("userBtn"), um = $("userMenu");
  ub.onclick = function (e) { e.stopPropagation(); um.hidden = !um.hidden; ub.setAttribute("aria-expanded", String(!um.hidden)); };
  document.addEventListener("click", function (e) { if (!e.target.closest(".user")) { um.hidden = true; ub.setAttribute("aria-expanded", "false"); } });
  document.addEventListener("keydown", function (e) {
    var typing = /INPUT|TEXTAREA|SELECT/.test((e.target.tagName || "")) || e.target.isContentEditable;
    if (e.key === "Escape") { if ($("drawer").classList.contains("open")) { closeDrawer(); e.preventDefault(); } um.hidden = true; return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "/") { e.preventDefault(); $("q").focus(); $("q").select(); }
    if ($("drawer").classList.contains("open")) {
      if (e.key === "j" || e.key === "ArrowDown") { var n = $("dNext"); if (n && !n.disabled) { e.preventDefault(); n.click(); } }
      if (e.key === "k" || e.key === "ArrowUp") { var p = $("dPrev"); if (p && !p.disabled) { e.preventDefault(); p.click(); } }
    }
  });
  wireSearch();
}

/* sign-in, same Worker and token as the other Greysteel tools */
(function () {
  function tokenGet() { try { return localStorage.getItem(TKEY); } catch (e) { return null; } }
  function tokenSet(t) { try { t ? localStorage.setItem(TKEY, t) : localStorage.removeItem(TKEY); } catch (e) {} }
  function msg(m, ok) { var el = $("gateMsg"); el.textContent = m || ""; el.className = "gate-msg" + (ok ? " ok" : ""); }
  function showGate(m) { $("gate").hidden = false; $("top").hidden = true; $("app").innerHTML = ""; $("gateBtn").disabled = false; msg(m || "", !m); }
  $("gateBtn").onclick = function () { $("gateBtn").disabled = true; msg("Taking you to Microsoft…", true); location.href = API + "/login?return=" + encodeURIComponent(location.origin + location.pathname); };
  $("signOut").onclick = function () { tokenSet(null); location.href = location.origin + location.pathname; };
  var returned = false, m = /[#&]auth=([^&]+)/.exec(location.hash || "");
  if (m) { tokenSet(decodeURIComponent(m[1])); returned = true; try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {} }
  var t = tokenGet();
  if (!t) { showGate(""); return; }
  $("app").innerHTML = '<div class="boot"><div><b>' + (returned ? "Signing you in" : "Checking your sign-in") + "</b>One moment.</div></div>";
  fetch(API + "/me", {headers: {Authorization: "Bearer " + t}, cache: "no-store"}).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }).then(function (a) {
    if (!a || !a.ok) { tokenSet(null); showGate(returned ? "Sign-in did not complete. Please try again." : ""); return; }
    D.me = a;
    var full = a.name || a.email, parts = full.indexOf(",") > -1 ? full.split(",").reverse() : full.split(/\s+/);
    $("userBtn").textContent = ((parts[0] || "").trim().charAt(0) + ((parts[parts.length - 1] || "").trim().charAt(0) || "")).toUpperCase();
    $("umName").textContent = full; $("umEmail").textContent = a.email;
    $("top").hidden = false; $("gate").hidden = true;
    wireChrome();
    boot().catch(function (e) {
      progress(1);
      var hint = /\((403|404)\)/.test(e.message) ? "The sign-in Worker cannot read the private data repo mrare-cmd/mamf-deals-data yet. Its GitHub token needs that repo added." : e.message;
      $("app").innerHTML = '<div class="boot"><div><b>Could not load the sales.</b>' + esc(hint) + '<br><button class="btn sm" style="margin-top:12px" onclick="location.reload()">Try again</button></div></div>';
    });
  });
})();
})();

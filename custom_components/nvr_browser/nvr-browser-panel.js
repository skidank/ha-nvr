// NVR Browser — flat newest-first gallery panel for the home-grown /config/nvr clips.
// Vanilla custom element (no build step). HA injects `hass`; we use hass.callApi
// for the authed event list and plain <img>/<video> for thumbs/playback.

class NvrBrowserPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._events = [];
    this._seen = new Set();
    this._offset = 0;
    this._limit = 60;
    this._loading = false;
    this._done = false;
    this._camera = "";
    this._object = "";
    this._start = "";   // inclusive YYYY-MM-DD, "" = no lower bound
    this._end = "";     // inclusive YYYY-MM-DD, "" = no upper bound
    this._dayList = [];
    this._daySet = new Set();
    this._minDay = "";       // oldest available day (lower bound for the picker)
    this._maxDay = "";       // newest available day (upper bound for the picker)
    this._viewMonth = null;  // {y, m} month currently shown in the calendar popup
    this._pickStart = "";    // first-click anchor while picking a range
    this._calOpen = false;
    this._cameras = new Set();
    this._objects = new Set();
    this._booted = false;
    this._basePath = "";   // page path the panel mounted at; guards URL re-syncs
    // Stable handler refs so they can be removed in disconnectedCallback. These
    // live on `document`/`window`, which outlive the element, so leaving them
    // attached would leak every torn-down panel instance (and fire its handlers
    // app-wide). They read state lazily, so they're safe before _boot() runs.
    this._onLocationChanged = () => this._syncFromUrl();
    this._onDocClick = (e) => {
      if (!this._calOpen) return;   // closes the calendar popup on an outside click
      const path = e.composedPath();
      if (!path.includes(this._cal) && !path.includes(this._calbtn)) this._closeCalendar();
    };
    this._onKeydown = (e) => { if (e.key === "Escape") { this._closeLightbox(); this._closePair(); } };
  }

  // The element may be torn down and rebuilt, OR kept and re-attached, when the
  // user navigates away and back — HA's choice, and not one we want to depend on.
  // Listening for navigations (HA's `location-changed` + browser back/forward)
  // and re-attachment makes deep links apply either way: a fresh element reads
  // params in _boot(); a reused one picks them up here. The document-level popup
  // handlers are (re)bound here too so a re-attached cached instance keeps them
  // (re-adding the same ref is a no-op, so this can't double-register).
  connectedCallback() {
    window.addEventListener("location-changed", this._onLocationChanged);
    window.addEventListener("popstate", this._onLocationChanged);
    document.addEventListener("click", this._onDocClick);
    document.addEventListener("keydown", this._onKeydown);
    if (this._booted) {
      this._syncFromUrl();   // re-attached cached instance
      // The observer was disconnected on detach; re-arm infinite scroll.
      if (this._observer) this._observer.observe(this.shadowRoot.getElementById("sentinel"));
    }
  }

  disconnectedCallback() {
    window.removeEventListener("location-changed", this._onLocationChanged);
    window.removeEventListener("popstate", this._onLocationChanged);
    document.removeEventListener("click", this._onDocClick);
    document.removeEventListener("keydown", this._onKeydown);
    if (this._observer) this._observer.disconnect();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._booted) {
      this._booted = true;
      this._boot();
    }
  }

  // Filters that round-trip through the page URL: param name <-> state field,
  // with an optional validator. This is the single source of truth for which
  // filters are deep-linkable/shareable — add a row to expose a new one. Param
  // names intentionally match the events API (camera/object/start/end).
  _filterParams() {
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
    return [
      { param: "camera", field: "_camera" },
      { param: "object", field: "_object" },
      { param: "start", field: "_start", valid: isDate },
      { param: "end", field: "_end", valid: isDate },
    ];
  }

  // Read filter state from the page URL so the panel can be deep-linked, e.g.
  // /nvr-browser?camera=front_door&object=person&start=2026-06-01&end=2026-06-08.
  // Called once on boot, before the first fetch, so the initial load is filtered.
  _applyUrlParams() {
    const P = new URLSearchParams(window.location.search);
    for (const { param, field, valid } of this._filterParams()) {
      const v = P.get(param);
      if (v && (!valid || valid(v))) this[field] = v;
    }
    // Pre-seed the facet sets so a deep-linked value shows in its dropdown even
    // if no matching event reveals that facet (e.g. the filter matches nothing).
    if (this._camera) this._cameras.add(this._camera);
    if (this._object) this._objects.add(this._object);
  }

  // Reflect the active filters back into the page URL (without navigating), so
  // the current view is shareable/bookmarkable. replaceState keeps each filter
  // change out of the back-history; we preserve HA's router state object.
  _syncUrl() {
    const P = new URLSearchParams();
    for (const { param, field } of this._filterParams()) {
      if (this[field]) P.set(param, this[field]);
    }
    const qs = P.toString();
    const url = window.location.pathname + (qs ? `?${qs}` : "");
    try {
      window.history.replaceState(window.history.state, "", url);
    } catch (e) {
      /* non-fatal: URL just won't update; the filters still apply */
    }
  }

  // Re-read filters from the URL and, if they changed, apply them and reload.
  // Fires on in-app navigation, browser back/forward, and re-attachment. Guarded
  // so navigating to a *different* panel (URL no longer ours) is ignored, and a
  // no-op when nothing changed — which also breaks the replaceState feedback loop
  // (_reset -> _syncUrl writes the same URL without firing a navigation event).
  _syncFromUrl() {
    if (!this._booted) return;
    if (window.location.pathname !== this._basePath) return;
    const P = new URLSearchParams(window.location.search);
    let changed = false;
    for (const { param, field, valid } of this._filterParams()) {
      let v = P.get(param) || "";
      if (v && valid && !valid(v)) v = "";   // drop a malformed value
      if (this[field] !== v) { this[field] = v; changed = true; }
    }
    if (!changed) return;
    if (this._camera) this._cameras.add(this._camera);
    if (this._object) this._objects.add(this._object);
    this._renderSelect(this._cams, [...this._cameras].sort(), "_camera", "All cameras");
    this._renderSelect(this._objs, [...this._objects].sort(), "_object", "All objects");
    this._syncDateControls();
    this._reset();
  }

  _boot() {
    this._applyUrlParams();
    this._basePath = window.location.pathname;
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; height: 100%; background: var(--primary-background-color, #111); color: var(--primary-text-color, #e1e1e1); }
        .bar { position: sticky; top: 0; z-index: 5; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
               padding: 10px 14px; background: var(--app-header-background-color, var(--primary-color, #1a1a1a));
               color: var(--app-header-text-color, #fff); box-shadow: 0 2px 6px rgba(0,0,0,.4); }
        .bar .title { font-size: 18px; font-weight: 600; margin-right: 6px; }
        .bar .spacer { flex: 1; }
        .label { opacity: .7; font-size: 12px; text-transform: uppercase; letter-spacing: .5px; margin: 0 2px 0 6px; }
        .sel { background: rgba(255,255,255,.12); color: inherit; border: 1px solid rgba(255,255,255,.35);
               border-radius: 6px; padding: 3px 6px; font-size: 13px; color-scheme: dark; }
        .calwrap { position: relative; display: inline-flex; }
        .iconbtn { cursor: pointer; border: 1px solid rgba(255,255,255,.35); border-radius: 6px;
                   padding: 3px 8px; font-size: 13px; line-height: 1.4; background: rgba(255,255,255,.12); color: inherit; }
        .iconbtn.on { background: #fff; border-color: #fff; }
        .cal { position: absolute; top: calc(100% + 6px); left: 0; z-index: 20; width: 236px;
               background: #1f1f1f; color: #e1e1e1; border: 1px solid rgba(255,255,255,.18);
               border-radius: 10px; padding: 10px; box-shadow: 0 8px 24px rgba(0,0,0,.5); }
        .cal[hidden] { display: none; }
        .calhd { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
        .calmon { font-size: 13px; font-weight: 600; }
        .navbtn { cursor: pointer; background: transparent; border: 1px solid rgba(255,255,255,.25);
                  color: inherit; border-radius: 6px; padding: 2px 8px; font-size: 13px; }
        .calgrid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
        .calwk .wd { text-align: center; font-size: 11px; opacity: .55; padding: 2px 0; }
        .caldays { margin-top: 2px; }
        .day { cursor: pointer; background: transparent; border: 1px solid transparent; color: inherit;
               border-radius: 6px; padding: 4px 0; font-size: 12px; position: relative;
               font-variant-numeric: tabular-nums; }
        .day.empty { visibility: hidden; cursor: default; }
        .day:hover:not(.disabled):not(.empty) { background: rgba(255,255,255,.12); }
        .day.has::after { content: ""; position: absolute; bottom: 3px; left: 50%; transform: translateX(-50%);
                          width: 3px; height: 3px; border-radius: 50%; background: #6cb6ff; }
        .day.inrange { background: rgba(108,182,255,.18); }
        .day.sel { background: #6cb6ff; color: #000; border-color: #6cb6ff; }
        .day.sel.has::after { background: #000; }
        .day.disabled { opacity: .25; cursor: default; }
        .calft { margin-top: 8px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .calhint { font-size: 11px; opacity: .5; }
        .btn { cursor: pointer; border: 1px solid rgba(255,255,255,.35); border-radius: 6px; padding: 4px 10px;
               background: transparent; color: inherit; font-size: 13px; }
        .grid { display: grid; gap: 12px; padding: 14px;
                grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); }
        .card { background: var(--card-background-color, #1c1c1c); color: var(--primary-text-color, #e1e1e1); border-radius: 10px; overflow: hidden; cursor: pointer; position: relative;
                box-shadow: 0 1px 4px rgba(0,0,0,.5); transition: transform .08s ease; }
        .card:hover { transform: translateY(-2px); }
        .thumb { width: 100%; aspect-ratio: 16 / 9; object-fit: cover; display: block; background: #222; }
        .meta { padding: 7px 9px; font-size: 13px; display: flex; flex-direction: column; gap: 3px; }
        .meta .when { font-variant-numeric: tabular-nums; }
        .meta .cam { opacity: .75; font-size: 12px; }
        .badges { position: absolute; top: 6px; left: 6px; display: flex; gap: 4px; }
        .badge { font-size: 11px; color: #fff; background: rgba(0,0,0,.65); border: 1px solid rgba(255,255,255,.4);
                 border-radius: 10px; padding: 1px 7px; text-transform: capitalize; }
        .badge.person { background: #c0392b; border-color: #e74c3c; }
        .badge.cat { background: #8e44ad; border-color: #9b59b6; }
        .status { text-align: center; padding: 20px; opacity: .6; font-size: 14px; }
        .sentinel { height: 1px; }
        /* lightbox */
        .lb { position: fixed; inset: 0; z-index: 50; background: rgba(0,0,0,.9); display: none;
              align-items: center; justify-content: center; flex-direction: column; gap: 12px; padding: 20px; }
        .lb.show { display: flex; }
        .lb video { max-width: 92vw; max-height: 78vh; border-radius: 8px; background: #000; }
        .lb .info { color: #ddd; font-size: 14px; display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
        .lb a { color: #6cb6ff; text-decoration: none; }
        .lb .x { position: absolute; top: 14px; right: 18px; font-size: 30px; cursor: pointer; color: #fff; line-height: 1; }
        /* pair-a-TV dialog */
        .pair { position: fixed; inset: 0; z-index: 60; background: rgba(0,0,0,.85); display: none;
                align-items: center; justify-content: center; padding: 20px; }
        .pair.show { display: flex; }
        .pair .box { background: #1f1f1f; color: #e1e1e1; border: 1px solid rgba(255,255,255,.18);
                     border-radius: 12px; padding: 22px; width: 360px; max-width: 92vw;
                     box-shadow: 0 8px 24px rgba(0,0,0,.5); display: flex; flex-direction: column; gap: 12px; }
        .pair h3 { margin: 0; font-size: 17px; }
        .pair p { margin: 0; font-size: 13px; opacity: .75; line-height: 1.45; }
        .pair input { font-size: 24px; letter-spacing: 6px; text-align: center; text-transform: uppercase;
                      padding: 8px; border-radius: 8px; border: 1px solid rgba(255,255,255,.35);
                      background: rgba(255,255,255,.1); color: inherit; font-variant-numeric: tabular-nums; }
        .pair .row { display: flex; gap: 8px; justify-content: flex-end; }
        .pair .msg { font-size: 13px; min-height: 16px; }
        .pair .msg.err { color: #ff8a80; }
        .pair .msg.ok { color: #7fdd8a; }
      </style>
      <div class="bar">
        <span class="title">NVR</span>
        <span class="label">Day</span>
        <select class="sel" id="day" title="Jump to a day"></select>
        <div class="calwrap">
          <button class="iconbtn" id="calbtn" title="Pick a date range" aria-haspopup="true">📅</button>
          <div class="cal" id="cal" hidden></div>
        </div>
        <span class="label">Camera</span>
        <select class="sel" id="cams" title="Filter by camera"></select>
        <span class="label">Object</span>
        <select class="sel" id="objs" title="Filter by object"></select>
        <span class="spacer"></span>
        <button class="btn" id="pairbtn" title="Authorize a TV / Roku app">Pair TV</button>
        <button class="btn" id="refresh">Refresh</button>
      </div>
      <div class="grid" id="grid"></div>
      <div class="status" id="status"></div>
      <div class="sentinel" id="sentinel"></div>
      <div class="lb" id="lb">
        <span class="x" id="lbx">&times;</span>
        <video id="lbv" controls playsinline></video>
        <div class="info" id="lbi"></div>
      </div>
      <div class="pair" id="pair">
        <div class="box">
          <h3>Pair a TV</h3>
          <p>Open the NVR app on your Roku and enter the code it shows below. The
             TV will sign in and stay signed in.</p>
          <input id="paircode" maxlength="6" autocomplete="off" autocapitalize="characters"
                 spellcheck="false" placeholder="------" aria-label="Pairing code">
          <div class="msg" id="pairmsg"></div>
          <div class="row">
            <button class="btn" id="paircancel">Cancel</button>
            <button class="btn" id="pairgo">Pair</button>
          </div>
        </div>
      </div>`;

    this._grid = this.shadowRoot.getElementById("grid");
    this._status = this.shadowRoot.getElementById("status");
    this._day = this.shadowRoot.getElementById("day");
    this._calbtn = this.shadowRoot.getElementById("calbtn");
    this._cal = this.shadowRoot.getElementById("cal");
    this._cams = this.shadowRoot.getElementById("cams");
    this._objs = this.shadowRoot.getElementById("objs");
    this._lb = this.shadowRoot.getElementById("lb");
    this._lbv = this.shadowRoot.getElementById("lbv");
    this._lbi = this.shadowRoot.getElementById("lbi");
    this._pair = this.shadowRoot.getElementById("pair");
    this._paircode = this.shadowRoot.getElementById("paircode");
    this._pairmsg = this.shadowRoot.getElementById("pairmsg");

    this._day.addEventListener("change", () => this._onDaySelect());
    this._cams.addEventListener("change", () => { this._camera = this._cams.value; this._reset(); });
    this._objs.addEventListener("change", () => { this._object = this._objs.value; this._reset(); });
    // Seed with the "All" option plus any facet already known from a deep-linked
    // filter (_applyUrlParams pre-seeds the sets); the rest fill in as events arrive.
    this._renderSelect(this._cams, [...this._cameras].sort(), "_camera", "All cameras");
    this._renderSelect(this._objs, [...this._objects].sort(), "_object", "All objects");
    this._calbtn.addEventListener("click", () => this._toggleCalendar());
    // Outside-click (close calendar) and Escape (close lightbox) live on
    // `document`, so they're registered/removed in connected/disconnectedCallback.
    this.shadowRoot.getElementById("refresh").addEventListener("click", () => { this._loadFacets(); this._reset(); });
    this.shadowRoot.getElementById("lbx").addEventListener("click", () => this._closeLightbox());
    this._lb.addEventListener("click", (e) => { if (e.target === this._lb) this._closeLightbox(); });
    this.shadowRoot.getElementById("pairbtn").addEventListener("click", () => this._openPair());
    this.shadowRoot.getElementById("paircancel").addEventListener("click", () => this._closePair());
    this.shadowRoot.getElementById("pairgo").addEventListener("click", () => this._submitPair());
    this._pair.addEventListener("click", (e) => { if (e.target === this._pair) this._closePair(); });
    this._paircode.addEventListener("keydown", (e) => { if (e.key === "Enter") this._submitPair(); });

    this._observer = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) this._loadMore(); },
      { rootMargin: "600px" }
    );
    this._observer.observe(this.shadowRoot.getElementById("sentinel"));

    this._loadDays();
    this._loadFacets();
    this._loadMore();
  }

  // Fill the camera/object dropdowns from everything on disk, not just the
  // events loaded so far — otherwise a camera with no recent clips is missing
  // until you scroll back to one. Merge-only, so deep-link-seeded values and
  // names from loaded events are kept. Called on boot and Refresh only (not every
  // filter change): it's a whole-tree walk, and a filter change can't add names.
  async _loadFacets() {
    try {
      const data = await this._hass.callApi("GET", "nvr_browser/facets");
      this._mergeFacets((data && data.cameras) || [], (data && data.objects) || []);
    } catch (err) {
      /* fall back to facets discovered from loaded events */
    }
  }

  async _loadDays() {
    try {
      const data = await this._hass.callApi("GET", "nvr_browser/days");
      const days = (data && data.days) || [];
      this._dayList = days;
      this._daySet = new Set(days);
      if (days.length) {
        this._maxDay = days[0];                 // newest-first
        this._minDay = days[days.length - 1];
      }
      this._syncDateControls();
    } catch (err) {
      /* the date controls are a convenience; ignore failures */
    }
  }

  // Rebuild the Day <select> from the available days and reflect the current
  // start/end selection. The dropdown handles single-day jumps ("All days" or
  // one day); a multi-day range picked in the calendar shows as a synthetic,
  // non-reusable option so the control never lies about what's filtered.
  _syncDateControls() {
    const sel = this._day;
    const isRange = this._start && this._end && this._start !== this._end;
    sel.innerHTML = "";
    const opt = (label, value) => {
      const o = document.createElement("option");
      o.textContent = label;
      o.value = value;
      sel.appendChild(o);
    };
    opt("All days", "");
    if (isRange) opt(this._rangeLabel(this._start, this._end), "__range__");
    for (const d of this._dayList) opt(this._dayLabel(d), d);
    sel.value = isRange ? "__range__" : (this._start || "");
    // light up the calendar button whenever any date filter is active
    this._calbtn.classList.toggle("on", !!(this._start || this._end));
    if (this._calOpen) this._renderCalendar();
  }

  _onDaySelect() {
    const v = this._day.value;
    if (v === "__range__") return;  // synthetic label for an active range; no-op
    this._start = this._end = v || "";
    this._syncDateControls();
    this._reset();
  }

  _dayLabel(d) {
    // "2026-06-14" -> "Jun 14"
    const [y, m, day] = d.split("-").map(Number);
    const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][m - 1] || d;
    return `${mon} ${day}`;
  }

  _rangeLabel(s, e) {
    return `${this._dayLabel(s)} – ${this._dayLabel(e)}`;
  }

  _toggleCalendar() {
    if (this._calOpen) this._closeCalendar();
    else this._openCalendar();
  }

  _openCalendar() {
    // open on the month of the current selection, else the newest available day
    const ref = this._end || this._start || this._maxDay;
    if (ref) {
      this._viewMonth = { y: +ref.slice(0, 4), m: +ref.slice(5, 7) - 1 };
    } else {
      const now = new Date();
      this._viewMonth = { y: now.getFullYear(), m: now.getMonth() };
    }
    this._pickStart = "";
    this._calOpen = true;
    this._cal.hidden = false;
    this._renderCalendar();
  }

  _closeCalendar() {
    this._calOpen = false;
    this._pickStart = "";   // discard a half-finished range pick
    this._cal.hidden = true;
  }

  _renderCalendar() {
    const MON = ["January","February","March","April","May","June",
                 "July","August","September","October","November","December"];
    const { y, m } = this._viewMonth;
    const pad = (n) => String(n).padStart(2, "0");
    const firstWeekday = new Date(y, m, 1).getDay();   // 0=Sun .. local DOW
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const anchor = this._pickStart;   // start day highlighted between the two clicks

    let html = `
      <div class="calhd">
        <button class="navbtn" data-nav="-1" title="Previous month">‹</button>
        <span class="calmon">${MON[m]} ${y}</span>
        <button class="navbtn" data-nav="1" title="Next month">›</button>
      </div>
      <div class="calgrid calwk">
        ${["S","M","T","W","T","F","S"].map((d) => `<span class="wd">${d}</span>`).join("")}
      </div>
      <div class="calgrid caldays">`;
    for (let i = 0; i < firstWeekday; i++) html += `<span class="day empty"></span>`;
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${y}-${pad(m + 1)}-${pad(d)}`;
      const inBounds = (!this._minDay || iso >= this._minDay) &&
                       (!this._maxDay || iso <= this._maxDay);
      let cls = "day";
      if (!inBounds) cls += " disabled";
      if (this._daySet.has(iso)) cls += " has";   // a dot marks days with clips
      if (anchor) {
        if (iso === anchor) cls += " sel";
      } else if (iso === this._start || iso === this._end) {
        cls += " sel";
      } else if (this._start && this._end && iso > this._start && iso < this._end) {
        cls += " inrange";
      }
      html += `<button class="${cls}" data-day="${iso}"${inBounds ? "" : " disabled"}>${d}</button>`;
    }
    html += `</div>
      <div class="calft">
        <button class="navbtn" data-clear="1">All days</button>
        <span class="calhint">${anchor ? "Pick the end day" : "Pick start, then end"}</span>
      </div>`;
    this._cal.innerHTML = html;

    this._cal.querySelectorAll("[data-nav]").forEach((b) =>
      b.addEventListener("click", () => this._navMonth(+b.dataset.nav)));
    this._cal.querySelector("[data-clear]").addEventListener("click", () => {
      this._start = this._end = "";
      this._closeCalendar();
      this._syncDateControls();
      this._reset();
    });
    this._cal.querySelectorAll(".day[data-day]:not(.disabled)").forEach((b) =>
      b.addEventListener("click", () => this._pickDay(b.dataset.day)));
  }

  _navMonth(delta) {
    let { y, m } = this._viewMonth;
    m += delta;
    if (m < 0) { m = 11; y -= 1; }
    else if (m > 11) { m = 0; y += 1; }
    this._viewMonth = { y, m };
    this._renderCalendar();
  }

  _pickDay(iso) {
    if (!this._pickStart) {
      // first click anchors the start; re-render to highlight it, await the end
      this._pickStart = iso;
      this._renderCalendar();
      return;
    }
    let s = this._pickStart, e = iso;
    if (e < s) { const t = s; s = e; e = t; }   // clicked before the anchor → swap
    this._start = s;
    this._end = e;
    this._closeCalendar();
    this._syncDateControls();
    this._reset();
  }

  _reset() {
    this._syncUrl();
    this._events = [];
    this._seen.clear();
    this._offset = 0;
    this._done = false;
    this._grid.innerHTML = "";
    this._loadMore();
  }

  // Is the load-more sentinel within the IntersectionObserver's 600px margin of
  // the viewport? Used to keep filling when the observer won't re-fire (see below).
  _sentinelInView() {
    const s = this.shadowRoot && this.shadowRoot.getElementById("sentinel");
    if (!s) return false;
    return s.getBoundingClientRect().top <= (window.innerHeight || 0) + 600;
  }

  async _loadMore() {
    if (this._loading || this._done) return;
    this._loading = true;
    this._status.textContent = "Loading…";
    const params = new URLSearchParams({ offset: this._offset, limit: this._limit });
    if (this._camera) params.set("camera", this._camera);
    if (this._object) params.set("object", this._object);
    if (this._start) params.set("start", this._start);
    if (this._end) params.set("end", this._end);
    let ok = false;
    try {
      const data = await this._hass.callApi("GET", `nvr_browser/events?${params}`);
      const events = (data && data.events) || [];
      if (events.length < this._limit) this._done = true;
      this._offset += events.length;
      for (const ev of events) {
        if (this._seen.has(ev.id)) continue;
        this._seen.add(ev.id);
        this._events.push(ev);
        this._addFacets(ev);
        this._grid.appendChild(this._card(ev));
      }
      this._status.textContent = this._done
        ? (this._events.length ? `${this._events.length} clips` : "No clips match.")
        : "";
      ok = true;
    } catch (err) {
      this._status.textContent = `Error: ${err && err.message ? err.message : err}`;
    } finally {
      this._loading = false;
    }
    // The IntersectionObserver only fires on intersection *transitions*. If a
    // page renders but the sentinel never leaves the viewport (few results, or a
    // tall/wide screen where 60 cards don't fill it), no further event fires and
    // scrolling stalls. So after a successful load, keep going while the sentinel
    // is still in view. Guarded on `ok` so a failing endpoint isn't hammered.
    if (ok && !this._done && this._sentinelInView()) this._loadMore();
  }

  _addFacets(ev) {
    this._mergeFacets(ev.camera ? [ev.camera] : [], ev.objects || []);
  }

  // Add any new camera/object names and re-render only the dropdowns that grew.
  _mergeFacets(cameras, objects) {
    let camAdded = false, objAdded = false;
    for (const c of cameras) {
      if (c && !this._cameras.has(c)) { this._cameras.add(c); camAdded = true; }
    }
    for (const o of objects) {
      if (o && !this._objects.has(o)) { this._objects.add(o); objAdded = true; }
    }
    if (camAdded) this._renderSelect(this._cams, [...this._cameras].sort(), "_camera", "All cameras");
    if (objAdded) this._renderSelect(this._objs, [...this._objects].sort(), "_object", "All objects");
  }

  // Rebuild a filter <select> from the discovered facet values, keeping the
  // current selection. The "All" option (value "") clears the filter.
  _renderSelect(sel, values, field, allLabel) {
    sel.innerHTML = "";
    const opt = (label, value) => {
      const o = document.createElement("option");
      o.textContent = label;
      o.value = value;
      sel.appendChild(o);
    };
    opt(allLabel, "");
    for (const v of values) opt(v, v);
    sel.value = this[field] || "";
  }

  // Escape a value for safe interpolation into innerHTML. camera/object/date/time
  // all originate from folder & file names on disk, so they're untrusted HTML —
  // a name containing <, >, &, " or ' must not break out of its element/attribute.
  _esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  _card(ev) {
    const card = document.createElement("div");
    card.className = "card";
    const badges = (ev.objects || [])
      .map((o) => {
        // The object name doubles as a CSS class (.badge.person etc.); only emit
        // it as a class when it's a safe token, but always escape the visible text.
        const cls = /^[A-Za-z0-9_-]+$/.test(o) ? ` ${o}` : "";
        return `<span class="badge${cls}">${this._esc(o)}</span>`;
      })
      .join("");
    card.innerHTML = `
      ${badges ? `<div class="badges">${badges}</div>` : ""}
      <img class="thumb" loading="lazy" src="${this._esc(ev.thumb)}" alt="">
      <div class="meta">
        <span class="when">${this._esc(ev.time)} &middot; ${this._esc(ev.date)}</span>
        <span class="cam">${this._esc(ev.camera)}</span>
      </div>`;
    card.addEventListener("click", () => this._openLightbox(ev));
    return card;
  }

  _openLightbox(ev) {
    this._lbv.src = ev.url;   // set via property — no HTML parsing, so safe as-is
    const objs = (ev.objects || []).join(", ");
    // the clip URL is now /api/.../clip?path=…&authSig=… (no .mp4 suffix), so set
    // an explicit download name to keep a sensible filename + extension
    const fname = `${ev.date}_${(ev.time || "").replace(/:/g, "-")}_${ev.camera}.mp4`;
    // Escape everything interpolated into innerHTML — camera/datetime/objects are
    // filesystem-derived (see _esc), and the URL goes into an href attribute.
    this._lbi.innerHTML =
      `<span>${this._esc(ev.camera)} &middot; ${this._esc(ev.datetime)}` +
      `${objs ? " &middot; " + this._esc(objs) : ""}</span>` +
      `<a href="${this._esc(ev.url)}" download="${this._esc(fname)}">Download</a>`;
    this._lb.classList.add("show");
    this._lbv.play().catch(() => {});
  }

  _closeLightbox() {
    if (!this._lb) return;   // Escape can fire before _boot() builds the lightbox
    this._lb.classList.remove("show");
    this._lbv.pause();
    this._lbv.removeAttribute("src");
    this._lbv.load();
  }

  // --- Pair a TV: approve a code shown on a Roku, minting it a long-lived token.
  _openPair() {
    this._paircode.value = "";
    this._setPairMsg("", "");
    this._pair.classList.add("show");
    this._paircode.focus();
  }

  _closePair() {
    if (!this._pair) return;   // Escape can fire before _boot() builds the dialog
    this._pair.classList.remove("show");
  }

  _setPairMsg(text, kind) {
    if (!this._pairmsg) return;
    this._pairmsg.textContent = text;   // textContent, not innerHTML — never parse server text
    this._pairmsg.className = "msg" + (kind ? " " + kind : "");
  }

  async _submitPair() {
    const code = (this._paircode.value || "").trim().toUpperCase();
    if (!code) { this._setPairMsg("Enter the code shown on your TV.", "err"); return; }
    this._setPairMsg("Pairing…", "");
    try {
      await this._hass.callApi("POST", "nvr_browser/pair/approve", { code });
      this._setPairMsg("Paired! Your TV will connect in a few seconds.", "ok");
      setTimeout(() => this._closePair(), 2500);
    } catch (err) {
      // callApi rejects with the response body ({message} from json_message) or
      // an Error; surface whatever message we can without trusting its shape.
      const m = (err && (err.message || (err.body && err.body.message))) || "";
      this._setPairMsg(m || "Pairing failed — check the code and try again.", "err");
    }
  }
}

customElements.define("nvr-browser-panel", NvrBrowserPanel);

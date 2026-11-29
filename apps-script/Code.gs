const GBFS_BASE = 'https://api.cyclocity.fr/contracts/dublin/gbfs/';
const POLL_MINUTES = 1;
const STATIONS_REFRESH_MS = 24 * 3600 * 1000;
const EARTH_RADIUS_M = 6371000;
const NEARBY_MAX_M   = 1000;   // only stations within 1 km
const NEARBY_COUNT   = 5;      // keep the closest 5
const STALE_MS = 2 * 60 * 1000; // 2 min inactivity
const TREND_WINDOW_S   = 30 * 60;   // fit the trend on the last 30 minutes of counts
const TREND_MIN_POINTS = 5;         // fewer points than this -> no trend yet (rate 0)
const HISTORY_KEY      = 'BIKE_HISTORY';

function setup() {
  teardown();
  ScriptApp.newTrigger('pollBikes').timeBased().everyMinutes(POLL_MINUTES).create();
  refreshStations_(true);
  pollBikes();
  Logger.log('Trigger installed: pollBikes every %s minute(s)', POLL_MINUTES);
}

function teardown() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'pollBikes')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function setupAnalysis() {
  teardownAnalysis();
  ScriptApp.newTrigger('analyse').timeBased().everyMinutes(1).create();
  Logger.log('Trigger installed: analyse every minute');
}

function teardownAnalysis() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'analyse')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

// Adds this snapshot's bike counts to a rolling history in CacheService
// and returns it (oldest first), trimmed to the last TREND_WINDOW_S seconds.
function updateHistory_(snapshot) {
  const cache = CacheService.getScriptCache();
  const raw = cache.get(HISTORY_KEY);
  let history = raw ? JSON.parse(raw) : [];

  const t = Math.round(snapshot.gbfsLastUpdated.getTime() / 1000);
  const counts = {};
  Object.keys(snapshot.stations).forEach(id => { counts[id] = snapshot.stations[id].bikes; });
  history.push({ t: t, bikes: counts });

  history = history.filter(h => t - h.t <= TREND_WINDOW_S);
  cache.put(HISTORY_KEY, JSON.stringify(history), 21600);   // 6 h, the cache maximum
  return history;
}

// Trend (bikes per minute) for every station, fitted with slope_
function stationRates_(history) {
  const rates = {};
  if (history.length === 0) return rates;
  const latest = history[history.length - 1];
  Object.keys(latest.bikes).forEach(id => {
    const points = history
      .filter(h => h.bikes[id] !== null && h.bikes[id] !== undefined)
      .map(h => ({ t: (h.t - latest.t) / 60, y: h.bikes[id] }));   // minutes, 0 = now
    const rate = points.length >= TREND_MIN_POINTS ? slope_(points) : 0;
    rates[id] = Math.round(rate * 1000) / 1000;
  });
  return rates;
}

function pollBikes() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { Logger.log('Previous run still active – skipping'); return; }
  try {
    const props = PropertiesService.getScriptProperties();
    const fetchedAt = new Date();
    const status = fetchJson_(GBFS_BASE + 'station_status.json');
    const lastUpdated = status.last_updated;

    if (String(lastUpdated) === props.getProperty('LAST_GBFS_UPDATE')) {
      Logger.log('Feed unchanged (last_updated=%s) – nothing written', lastUpdated);
      return;
    }

    refreshStations_(false);
    const snapshot = buildSnapshot_(status, fetchedAt);
    const rates = stationRates_(updateHistory_(snapshot));
    const id = String(lastUpdated);
    commit_([
      writeOf_('bikes_snapshots/' + id, snapshot),
      writeOf_('bikes_latest/current', Object.assign({ snapshotId: id, rates: rates }, snapshot)),
    ]);
    props.setProperty('LAST_GBFS_UPDATE', String(lastUpdated));
    Logger.log('Wrote snapshot %s: %s stations, %s bikes, %s docks free (feed age %ss)',
      id, snapshot.stationCount, snapshot.totals.bikes, snapshot.totals.docks,
      Math.round(fetchedAt.getTime() / 1000 - lastUpdated));
  } finally {
    lock.releaseLock();
  }
}

function analyse(){
  const users = activeUsers_();
  if (users.length === 0) return;
  const clamp = (value, min, max) => (value < min ? min : value > max ? max : value);
  const bikes = getDoc_('bikes_latest/current');
  const info  = getDoc_('bike_stations/info');
  const writes = [];

  users.forEach(user => {
    const speed = user.speed > 0.5 ? user.speed : 1.4;
    const mode = speed > 3 ? 'cycling' : 'walking';

    const options = nearestStations_(user, info, bikes)
      .filter(s => s.bikes !== null)
      .map(s => {
        const etaMin = s.distanceM * 1.3 / speed / 60;
        const rate = bikes.rates[s.id] ?? 0;
        const predictedBikes = clamp(s.bikes + rate * etaMin, 0, s.capacity);
        const predictedDocks = clamp(s.docks - rate * etaMin, 0, s.capacity);
        return {
          id:             s.id,
          name:           s.name,
          distanceM:      s.distanceM,
          etaMin:         Math.round(etaMin * 10) / 10,
          bikes:          s.bikes,
          docks:          s.docks,
          rate:           rate,
          predictedBikes: predictedBikes,
          predictedDocks: predictedDocks,
          renting:        s.renting,
          returning:      s.returning,
        };
      });

    const usable = o => mode === 'cycling'
      ? o.returning && o.predictedDocks >= 0.5
      : o.renting   && o.predictedBikes >= 0.5;
    
    const nearest = options[0];
    const recommended = options.find(usable);

    let alert = false;
    let message;
    if (!recommended) {
      alert = true;
      message = 'No station within 1 km is predicted to have ' +
                (mode === 'cycling' ? 'a free dock' : 'a bike') + ' when you arrive';
    } else if (recommended.id !== nearest.id) {
      alert = true;
      message = nearest.name + ' will likely be ' + (mode === 'cycling' ? 'full' : 'empty') +
                ', go to ' + recommended.name + ' (' + recommended.etaMin + ' min)';
    } else {
      message = 'Go to ' + recommended.name + ' (' + recommended.etaMin + ' min)';
    }

    writes.push(writeOf_('recommendations/' + user._id, {
      uid:          user._id,
      computedAt:   new Date(),
      fixTimestamp: user.timestamp,
      latitude:     user.latitude,
      longitude:    user.longitude,
      mode:         mode,
      nearest:      nearest ?? null,
      recommended:  recommended ?? null,
      options:      options,
      alert:        alert,
      message:      message,
    }));
  });

  if (writes.length > 0)
    commit_(writes);
  Logger.log('Wrote %s recommendation(s)', writes.length);
}

function slope_(points){
  let tSum = 0;
  let ySum = 0;
  for (const p of points) {
    tSum += p.t;
    ySum += p.y;
  }
  const tAvg = tSum / points.length;
  const yAvg = ySum / points.length;
  let top = 0;
  let bottom = 0;
  for (const p of points) {
    top    += (p.t - tAvg) * (p.y - yAvg);
    bottom += (p.t - tAvg) ** 2;
  }
  return bottom === 0 ? 0 : top / bottom;
}

function haversine_(lat1, lon1, lat2, lon2){
    const toRad = deg => deg * (Math.PI / 180);
    const rLat1 = toRad(lat1);
    const rLon1 = toRad(lon1);
    const rLat2 = toRad(lat2);
    const rLon2 = toRad(lon2);

    const a =
      Math.sin((rLat2 - rLat1) / 2) ** 2 +
      Math.cos(rLat1) * Math.cos(rLat2) * Math.sin((rLon2 - rLon1) / 2) ** 2;

    return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

// The closest stations to a user, nearest first, with their live counts.
// Can return an empty array if no station is within NEARBY_MAX_M.
function nearestStations_(user, info, bikes) {
  return Object.keys(info.stations)
    .map(id => {
      const s    = info.stations[id];
      const live = bikes.stations[id] || {};   // a station can be missing from the status feed
      return {
        id:        id,
        name:      s.name,
        lat:       s.lat,
        lon:       s.lon,
        capacity:  s.capacity,
        distanceM: Math.round(haversine_(user.latitude, user.longitude, s.lat, s.lon)),
        bikes:     live.bikes ?? null,
        docks:     live.docks ?? null,
        renting:   live.renting !== false,
        returning: live.returning !== false,
      };
    })
    .filter(s => s.distanceM <= NEARBY_MAX_M)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, NEARBY_COUNT);
}

function activeUsers_() {
  return runQuery_('latest', 'active', 'EQUAL', true)
    .filter(u => Date.now() - u.updatedAt.getTime() < STALE_MS);
}

function buildSnapshot_(status, fetchedAt) {
  const stations = {};
  const totals = { bikes: 0, docks: 0, bikesDisabled: 0, docksDisabled: 0, renting: 0 };
  status.data.stations.forEach(s => {
    const types = {};
    (s.vehicle_types_available || []).forEach(v => { types[v.vehicle_type_id] = v.count; });
    const st = {
      bikes:         num_(s.num_bikes_available, s.num_vehicles_available),
      docks:         num_(s.num_docks_available),
      bikesDisabled: num_(s.num_bikes_disabled, s.num_vehicles_disabled),
      docksDisabled: num_(s.num_docks_disabled),
      renting:       bool_(s.is_renting),
      returning:     bool_(s.is_returning),
      installed:     bool_(s.is_installed),
      lastReported:  toSeconds_(s.last_reported),
      vehicleTypes:  types,
    };
    stations[String(s.station_id)] = st;
    totals.bikes         += st.bikes || 0;
    totals.docks         += st.docks || 0;
    totals.bikesDisabled += st.bikesDisabled || 0;
    totals.docksDisabled += st.docksDisabled || 0;
    totals.renting       += st.renting ? 1 : 0;
  });
  return {
    source:          GBFS_BASE + 'station_status.json',
    gbfsLastUpdated: new Date(toSeconds_(status.last_updated) * 1000),
    gbfsTtl:         num_(status.ttl),
    fetchedAt:       fetchedAt,
    stationCount:    status.data.stations.length,
    totals:          totals,
    stations:        stations,
  };
}

function refreshStations_(force) {
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty('STATIONS_FETCHED_AT') || 0);
  if (!force && Date.now() - last < STATIONS_REFRESH_MS) return;

  const info = fetchJson_(GBFS_BASE + 'station_information.json');
  const stations = {};
  info.data.stations.forEach(s => {
    stations[String(s.station_id)] = {
      name:     text_(s.name),
      address:  text_(s.address),
      lat:      s.lat,
      lon:      s.lon,
      capacity: num_(s.capacity),
    };
  });
  commit_([writeOf_('bike_stations/info', {
    source:       GBFS_BASE + 'station_information.json',
    fetchedAt:    new Date(),
    stationCount: info.data.stations.length,
    stations:     stations,
  })]);
  props.setProperty('STATIONS_FETCHED_AT', String(Date.now()));
  Logger.log('Refreshed station information (%s stations)', info.data.stations.length);
}

function text_(v) { return Array.isArray(v) ? (v[0] ? v[0].text : null) : (v === undefined ? null : v); }
function num_(a, b) { const v = a !== undefined ? a : b; return v === undefined ? null : v; }
function bool_(v) { return v === undefined ? null : (v === true || v === 1 || v === '1'); }
function toSeconds_(v) {
  if (v === undefined || v === null) return null;
  return typeof v === 'number' ? v : Math.round(new Date(v).getTime() / 1000);
}


function fetchJson_(url, params) {
  const res = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, params || {}));
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('HTTP ' + code + ' from ' + url.split('?')[0] + ': ' + res.getContentText().slice(0, 300));
  }
  return JSON.parse(res.getContentText());
}

function config_() {
  const p = PropertiesService.getScriptProperties();
  const c = {
    apiKey:    p.getProperty('FIREBASE_API_KEY'),
    projectId: p.getProperty('FIREBASE_PROJECT_ID'),
    email:     p.getProperty('POLLER_EMAIL'),
    password:  p.getProperty('POLLER_PASSWORD'),
  };
  Object.keys(c).forEach(k => { if (!c[k]) throw new Error('Missing script property for ' + k); });
  return c;
}

function idToken_(forceRefresh) {
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    const cached = cache.get('ID_TOKEN');
    if (cached) return cached;
  }
  const c = config_();
  const res = fetchJson_(
    'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + c.apiKey, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ email: c.email, password: c.password, returnSecureToken: true }),
    });
  cache.put('ID_TOKEN', res.idToken, 3000);
  return res.idToken;
}


function docName_(path) {
  return 'projects/' + config_().projectId + '/databases/(default)/documents/' + path;
}

function writeOf_(path, obj) {
  return {
    update: { name: docName_(path), fields: toFields_(obj) },
    updateTransforms: [{ fieldPath: 'receivedAt', setToServerValue: 'REQUEST_TIME' }],
  };
}

function commit_(writes) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + config_().projectId +
              '/databases/(default)/documents:commit';
  const send = token => UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ writes: writes }),
    muteHttpExceptions: true,
  });
  let res = send(idToken_(false));
  if (res.getResponseCode() === 401 || res.getResponseCode() === 403) res = send(idToken_(true));
  if (res.getResponseCode() !== 200) {
    throw new Error('Firestore commit failed: HTTP ' + res.getResponseCode() + ' ' +
                    res.getContentText().slice(0, 500));
  }
  return JSON.parse(res.getContentText());
}

function toFields_(obj) {
  const fields = {};
  Object.keys(obj).forEach(k => { if (obj[k] !== undefined) fields[k] = toValue_(obj[k]); });
  return fields;
}

function toValue_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Object.prototype.toString.call(v) === '[object Date]') return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue_) } };
  return { mapValue: { fields: toFields_(v) } };
}

function docsUrl_() {
  return 'https://firestore.googleapis.com/v1/projects/' + config_().projectId +
         '/databases/(default)/documents';
}

// Sends an authenticated request, retries once with a fresh token on 401/403
// and returns the parsed JSON. A GET for a document that doesn't exist returns null.
function request_(url, method, body) {
  const send = token => {
    const opts = {
      method: method,
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true,
    };
    if (body !== undefined) {
      opts.contentType = 'application/json';
      opts.payload = JSON.stringify(body);
    }
    return UrlFetchApp.fetch(url, opts);
  };
  let res = send(idToken_(false));
  if (res.getResponseCode() === 401 || res.getResponseCode() === 403) res = send(idToken_(true));
  if (res.getResponseCode() === 404 && method === 'get') return null;
  if (res.getResponseCode() !== 200) {
    throw new Error('Firestore ' + method.toUpperCase() + ' failed: HTTP ' + res.getResponseCode() + ' ' +
                    res.getContentText().slice(0, 500));
  }
  return JSON.parse(res.getContentText());
}

// One document by path, e.g. getDoc_('bikes_latest/current'). Returns null if it doesn't exist.
function getDoc_(path) {
  const doc = request_(docsUrl_() + '/' + path, 'get');
  return doc ? fromDoc_(doc) : null;
}

// Documents of a collection, optionally filtered on one field,
// e.g. runQuery_('latest', 'active', 'EQUAL', true). Returns plain objects.
function runQuery_(collectionId, fieldPath, op, value) {
  const structuredQuery = { from: [{ collectionId: collectionId }] };
  if (fieldPath) {
    structuredQuery.where = {
      fieldFilter: { field: { fieldPath: fieldPath }, op: op, value: toValue_(value) },
    };
  }
  const rows = request_(docsUrl_() + ':runQuery', 'post', { structuredQuery: structuredQuery });
  return rows.filter(r => r.document).map(r => fromDoc_(r.document));
}

// Firestore document -> plain object, with the document ID (e.g. the uid) in _id
function fromDoc_(doc) {
  const obj = fromFields_(doc.fields);
  obj._id = doc.name.split('/').pop();
  return obj;
}

// Reverse of toFields_
function fromFields_(fields) {
  const obj = {};
  Object.keys(fields || {}).forEach(k => { obj[k] = fromValue_(fields[k]); });
  return obj;
}

// Reverse of toValue_
function fromValue_(v) {
  if ('nullValue' in v)      return null;
  if ('booleanValue' in v)   return v.booleanValue;
  if ('integerValue' in v)   return Number(v.integerValue);
  if ('doubleValue' in v)    return Number(v.doubleValue);
  if ('stringValue' in v)    return v.stringValue;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('arrayValue' in v)     return (v.arrayValue.values || []).map(x => fromValue_(x));
  if ('mapValue' in v)       return fromFields_(v.mapValue.fields);
  if ('geoPointValue' in v)  return v.geoPointValue;
  if ('referenceValue' in v) return v.referenceValue;
  if ('bytesValue' in v)     return v.bytesValue;
  return undefined;
}
